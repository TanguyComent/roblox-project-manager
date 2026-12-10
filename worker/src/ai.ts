// Requetes IA : la tache `ai.chat` prepare le dossier de la branche (voir git.ts), lance le CLI Claude Code dessus avec le message de l'utilisateur,
// puis renvoie la reponse, les commits et le diff. Le travail est commite et pousse sur la branche dediee : jamais sur la branche principale.
//
// Securite : le prompt passe par l'entree standard (jamais dans la ligne de commande), les autres arguments sont constants ou valides, et les droits
// de l'IA sont limites par un fichier de reglages (lecture / edition de fichiers + git hors push) ; tout ce qui demanderait une autorisation est refuse.
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Git } from './git.ts'
import { GitError } from './git.ts'
import { JobCancelled, type JobContext, type JobHandler } from './jobs.ts'
import { attachmentList, attachmentsBlock, deliverAttachments, type Delivered } from './attachments.ts'
import { resolveCodex, type CodexCli } from './codex.ts'
import { imageTools } from './image-tools.ts'
import { libraryTools } from './library-tools.ts'
import { modelTools } from './model-tools.ts'
import { meshyTools } from './meshy-tools.ts'
import { ModelSync, uploadModels, type ModelResult } from './models.ts'
import { modelPublishTools } from './model-publish-tools.ts'
import { vaultContext, vaultTools } from './vault-tools.ts'
import { chatTools, type ChatToolsState } from './chat-tools.ts'
import { placeTools } from './place-tools.ts'
import { createStudio, STUDIO_STATE_FILE } from './studio.ts'
import { bundledRojoVersion, rojoPluginPaths, serveRojo, type RojoServer } from './rojo.ts'
import { startCompiler, type Compiler } from './compile.ts'
import { studioTools } from './studio-tools.ts'
import { buildPreviews, fixRequest, type PreviewResult } from './preview.ts'
import { ToolServer } from './tools.ts'
import { WORKER_DIR } from './config.ts'

export interface AiOptions {
  git: Git
  /** Dossier de l'emulateur d'UI (par defaut ../ui-emulator) et du plugin Claude qui apprend a l'IA a construire et afficher des UI (par defaut ../ui-framework/plugin). */
  emulatorDir?: string
  /** Roblox Studio de cette machine (places de test : ouverture a la reservation, fermeture a la liberation). */
  studio?: import('./studio.ts').Studio
  /** MCP de Studio de cette machine (attente de Studio pret, outils studio_* de l'IA) ; null : pas de Studio pilotable. */
  studioMcp?: import('./studio-mcp.ts').StudioMcp | null
  /** Lancement de « rojo serve » pour le sync des places de test (remplacable en test). */
  serveRojo?: (dir: string, project: string | null) => Promise<RojoServer>
  /** Compilateur d'un emplacement pour le sync des places de test (remplacable en test). */
  compileSlot?: (dir: string, slot: string) => Promise<Compiler>
  pluginDir?: string
  /** Passes de correction automatique quand un apercu echoue (0 = aucune). */
  fixRounds?: number
  /** Serveur des outils donnes a l'IA (capture d'UI, acces au projet) ; un par Worker, demarre au premier besoin. */
  toolServer?: ToolServer
  /** Commande du CLI (par defaut `claude`). Les tests y mettent un faux CLI. */
  claude?: { cmd: string; args: string[] }
  /** CLI Codex (par defaut `codex`) pour la generation d'images ; false : desactivee. Les tests y mettent un faux CLI. */
  codex?: CodexCli | false
  timeoutMs?: number
  /** Plafonds PAR MESSAGE (une invocation du CLI) : nombre de tours et cout estime en dollars ; 0 = pas de plafond. Defaut : variables AI_MAX_TURNS (60) et AI_MAX_BUDGET_USD (20 : un filet de securite contre un bug, pas une limite de travail). */
  maxTurns?: number
  maxBudgetUsd?: number
  /** Outils autorises pour l'IA (regles de permissions Claude Code). */
  allow?: string[]
  deny?: string[]
}

// Par defaut : lire / modifier des fichiers, chercher, et git pour commiter. Pas de push (c'est le Worker qui pousse), pas d'acces reseau, pas de commandes quelconques.
// Les motifs « git * push » couvrent aussi `git -C <dossier> push` : l'IA commite dans les dossiers du projet par -C.
export const DEFAULT_ALLOW = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(git *)']
export const DEFAULT_DENY = ['Bash(git push *)', 'Bash(git push)', 'Bash(git * push *)', 'Bash(git * push)', 'Bash(git remote *)', 'Bash(git * remote *)', 'WebFetch', 'WebSearch']
/** Nos outils (serveur « rpm », voir chat-tools.ts) : les seuls outils MCP autorises. */
export const TOOL_ALLOW = ['mcp__rpm__ui_preview', 'mcp__rpm__project', 'mcp__rpm__library_search', 'mcp__rpm__library_get', 'mcp__rpm__library_publish', 'mcp__rpm__model_build', 'mcp__rpm__model_search', 'mcp__rpm__model_get', 'mcp__rpm__model_texture', 'mcp__rpm__model_publish', 'mcp__rpm__vault_search', 'mcp__rpm__vault_read', 'mcp__rpm__vault_write', 'mcp__rpm__vault_attach', 'mcp__rpm__image_generate', 'mcp__rpm__image_reference', 'mcp__rpm__meshy_generate', 'mcp__rpm__meshy_texture', 'mcp__rpm__meshy_reduce', 'mcp__rpm__test_place']

const MAX_PROMPT = 20_000
const MAX_DIFF = 30_000
const MAX_TEXT = 40_000
// Premier caractere alphanumerique : une valeur ne peut jamais etre prise pour une option du CLI (« --... »).
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max']

type Step = { kind: 'thinking' | 'tool' | 'text'; text: string }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// Chemins affiches relativement au dossier de travail (pas de chemin absolu de la machine dans les journaux).
function relPath(p: unknown, cwd: string): string {
  const s = String(p ?? '').replace(/\\/g, '/')
  const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  return s.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? s.slice(base.length + 1) : s
}

function toolSummary(name: string, input: Record<string, unknown>, cwd: string): string {
  switch (name) {
    case 'Read': return `Lecture de ${relPath(input.file_path, cwd)}`
    case 'Edit': case 'MultiEdit': return `Modification de ${relPath(input.file_path, cwd)}`
    case 'Write': return `Ecriture de ${relPath(input.file_path, cwd)}`
    case 'NotebookEdit': return `Modification de ${relPath(input.notebook_path, cwd)}`
    case 'Glob': return `Recherche de fichiers : ${String(input.pattern ?? '')}`
    case 'Grep': return `Recherche : ${String(input.pattern ?? '')}`
    case 'Bash': case 'PowerShell': return `Commande : ${String(input.command ?? '')}`
    case 'Task': case 'Agent': return `Sous-agent : ${String(input.description ?? '')}`
    case 'TodoWrite': return 'Mise a jour de la liste de taches'
    case 'mcp__rpm__ui_preview': return `Capture de ${String(input.file ?? '')}${input.root === 'sandbox' ? ' (atelier)' : ''}`
    case 'mcp__rpm__project': return input.action === 'open_branch' ? 'Ouverture de la branche de travail du projet' : input.action === 'sync_main' ? 'Fusion de la branche principale dans la branche de travail' : 'Lecture du projet'
    case 'mcp__rpm__image_generate': return `Generation d'image : ${clip(String(input.prompt ?? ''), 120)}`
    case 'mcp__rpm__image_reference': return input.id ? "Lecture d'une image validee" : "Images validees par l'utilisateur"
    case 'mcp__rpm__meshy_generate': return input.task ? `Meshy : suite de la generation « ${String(input.name ?? '')} »` : `Meshy : generation du maillage « ${String(input.name ?? '')} »`
    case 'mcp__rpm__meshy_texture': return `Meshy : texture de « ${String(input.name ?? '')} »`
    case 'mcp__rpm__meshy_reduce': return `Meshy : reduction de « ${String(input.name ?? '')} »`
    default: return name
  }
}

/** Etapes visibles d'un evenement du flux `--output-format stream-json` : pensee, appel d'outil, texte. Le reste est ignore. */
export function describeStreamEvent(obj: unknown, cwd: string): Step[] {
  const j = obj as { type?: string; message?: { content?: unknown } }
  if (j?.type !== 'assistant' || !Array.isArray(j.message?.content)) return []
  const steps: Step[] = []
  for (const b of j.message!.content as Record<string, unknown>[]) {
    if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) steps.push({ kind: 'thinking', text: clip(b.thinking.trim(), 8000) })
    else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) steps.push({ kind: 'text', text: clip(b.text.trim(), 6000) })
    else if (b.type === 'tool_use' && typeof b.name === 'string') steps.push({ kind: 'tool', text: clip(toolSummary(b.name, (b.input ?? {}) as Record<string, unknown>, cwd), 300) })
  }
  return steps
}

const field = (p: unknown, key: string): unknown => (p && typeof p === 'object' ? (p as Record<string, unknown>)[key] : undefined)

interface ClaudeResult { text: string; sessionId: string | null; costUsd: number | null; durationMs: number | null; turns: number | null; /** Un plafond (tours ou cout) a interrompu la reponse. */ limit?: 'turns' | 'budget' }

/** Le contexte complet (regles, atelier, branche) est renvoye au plus tous les N messages meme s'il n'a pas change : la compaction automatique de Claude peut en resumer les details. */
export const CONTEXT_REFRESH = 10
const envNum = (name: string, fallback: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && v >= 0 ? v : fallback }

// Le CLI affiche un seul objet JSON (--output-format json) ; on lit le dernier objet de la sortie pour ignorer d'eventuels avertissements avant.
export function parseClaudeOutput(out: string): ClaudeResult {
  const candidates = [out.trim(), ...out.trim().split(/\r?\n/).reverse()]
  for (const c of candidates) {
    if (!c.startsWith('{')) continue
    try {
      const j = JSON.parse(c) as Record<string, unknown>
      if (j.type !== 'result' && typeof j.result !== 'string') continue
      const text = typeof j.result === 'string' ? j.result : ''
      // un plafond atteint n'est pas un echec : le travail deja fait est conserve et la conversation reprend avec « continue »
      if (j.subtype === 'error_max_turns' || j.subtype === 'error_max_budget_usd') {
        return {
          text: typeof j.result === 'string' ? j.result.slice(0, MAX_TEXT) : '', sessionId: typeof j.session_id === 'string' && SESSION_ID.test(j.session_id) ? j.session_id : null,
          costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null, durationMs: typeof j.duration_ms === 'number' ? j.duration_ms : null, turns: typeof j.num_turns === 'number' ? j.num_turns : null,
          limit: j.subtype === 'error_max_turns' ? 'turns' : 'budget',
        }
      }
      if (j.is_error === true) throw new GitError(`Claude a signale une erreur : ${text.slice(0, 500) || String(j.subtype ?? 'erreur')}`)
      return {
        text: text.slice(0, MAX_TEXT),
        sessionId: typeof j.session_id === 'string' && SESSION_ID.test(j.session_id) ? j.session_id : null,
        costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
        durationMs: typeof j.duration_ms === 'number' ? j.duration_ms : null,
        turns: typeof j.num_turns === 'number' ? j.num_turns : null,
      }
    } catch (e) { if (e instanceof GitError) throw e }
  }
  throw new GitError(`Reponse de Claude illisible : ${out.trim().slice(0, 300) || '(vide)'}`)
}

function killTree(pid: number | undefined) {
  if (!pid) return
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
  else { try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* deja termine */ } } }
}

export function runClaude(cmd: string, args: string[], cwd: string, prompt: string, ctx: Pick<JobContext, 'signal'>, timeoutMs: number, onLine?: (obj: unknown) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    // Sous Windows, `claude` est souvent un script .cmd (npm) : il faut un shell. Les arguments sont des constantes ou des valeurs validees ; le prompt passe par stdin.
    const viaShell = process.platform === 'win32' && cmd === 'claude'
    const finalArgs = viaShell ? args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)) : args
    // MCP_TOOL_TIMEOUT : nos outils peuvent etre longs (reservation d'une place : publication + demarrage de Studio) ; le Worker les borne lui-meme a 10 min
    const child = spawn(cmd, finalArgs, { cwd, shell: viaShell, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MCP_TOOL_TIMEOUT: String(11 * 60_000) } })
    let out = ''
    let err = ''
    let pendingLine = ''
    let lastResult = ''
    let done = false
    // Flux : une ligne JSON par evenement. On les transmet au fur et a mesure et on garde la ligne « result » finale.
    const handleLine = (line: string) => {
      const t = line.trim()
      if (!t.startsWith('{')) return
      try {
        const obj = JSON.parse(t) as { type?: string }
        if (obj.type === 'result') lastResult = t
        onLine?.(obj)
      } catch { /* ligne partielle ou illisible : ignoree */ }
    }
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); ctx.signal.removeEventListener('abort', onAbort); fn() }
    const onAbort = () => { killTree(child.pid); finish(() => reject(new JobCancelled())) }
    const timer = setTimeout(() => { killTree(child.pid); finish(() => reject(new GitError(`Claude n'a pas termine en ${Math.round(timeoutMs / 60000)} min : interrompu.`))) }, timeoutMs)
    if (ctx.signal.aborted) return onAbort()
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d: Buffer) => {
      const text = d.toString('utf8')
      if (out.length < 2_000_000) out += text
      pendingLine += text
      const lines = pendingLine.split('\n')
      pendingLine = lines.pop() ?? ''
      for (const l of lines) handleLine(l)
    })
    child.stderr.on('data', (d: Buffer) => { if (err.length < 20_000) err += d.toString('utf8') })
    child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new GitError(e.code === 'ENOENT' ? "Le CLI « claude » est introuvable sur cette machine." : `Impossible de lancer Claude : ${e.message}`))))
    child.on('close', (code) => finish(() => {
      handleLine(pendingLine)
      // un plafond (tours, budget) atteint : le CLI reel sort avec le code 1 mais ecrit un resultat « error_max_* » ; ce n'est pas un echec (voir parseClaudeOutput)
      if (code === 0 || /"subtype":"error_max_(turns|budget_usd)"/.test(lastResult)) return resolve(lastResult || out)
      // sinon, l'erreur la plus utile : le resultat final du CLI, et non le debut de son flux
      if (lastResult && !err.trim()) { try { const j = JSON.parse(lastResult) as { result?: unknown; subtype?: unknown; errors?: unknown }; const m = typeof j.result === 'string' && j.result ? j.result : Array.isArray(j.errors) ? j.errors.join(' | ') : String(j.subtype ?? ''); if (m) return reject(new GitError(`Claude s'est arrete avec le code ${code} : ${m.slice(0, 600)}`)) } catch { /* illisible */ } }
      // Claude ecrit parfois son erreur en JSON sur stdout : on la lit pour un message utile.
      let detail = err.trim() || out.trim()
      try { const j = JSON.parse(out.trim()) as { result?: unknown }; if (typeof j.result === 'string') detail = j.result } catch { /* texte brut */ }
      reject(new GitError(`Claude s'est arrete avec le code ${code} : ${detail.slice(0, 600)}`))
    }))
    child.stdin.on('error', () => { /* le processus a pu se terminer avant d'avoir tout lu */ })
    child.stdin.end(prompt)
  })
}

interface ChatPayload {
  chatId: number
  /** Le projet du chat (depot GitHub). `open` : la branche de travail est deja ouverte (un tour precedent l'a ouverte). null : pas de depot, atelier seul. */
  project: { slug: string; url: string; branch: string; base: string | null; open: boolean } | null
  /** Depot de maquette dont l'atelier est copie a sa creation (null : atelier vide). */
  atelier: { url: string; base: string | null } | null
}

function chatPayload(p: unknown): ChatPayload {
  const chatId = field(p, 'chatId')
  if (typeof chatId !== 'number' || !Number.isInteger(chatId) || chatId < 1) throw new GitError('Identifiant de chat invalide.')
  const proj = field(p, 'project')
  let project: ChatPayload['project'] = null
  if (proj !== undefined && proj !== null) {
    const slug = field(proj, 'slug')
    const url = field(proj, 'url')
    const branch = field(proj, 'branch')
    if (typeof slug !== 'string' || typeof url !== 'string' || typeof branch !== 'string') throw new GitError('Projet invalide.')
    const base = field(proj, 'base')
    project = { slug, url, branch, base: typeof base === 'string' && base ? base : null, open: field(proj, 'open') === true }
  }
  const at = field(p, 'atelier')
  let atelier: ChatPayload['atelier'] = null
  if (at !== undefined && at !== null) {
    const url = field(at, 'url')
    if (typeof url !== 'string') throw new GitError('Depot de maquette invalide.')
    const base = field(at, 'base')
    atelier = { url, base: typeof base === 'string' && base ? base : null }
  }
  return { chatId, project, atelier }
}

/** Places de test : reservation, liberation (en test ou non), la 3D. */
export const PLACES_CONTEXT = `PLACES DE TEST ROBLOX : le jeu a des EMPLACEMENTS (lobby, game... : un dossier places/<emplacement> du depot chacun). Pour tester ton travail dans Studio, reserve une place pour l'emplacement que tu modifies avec test_place(action="lease", place="<emplacement>") : Studio s'ouvre dessus, sur ta machine, avec l'emplacement compile et ton code deja synchronise par Rojo. Elle part de la place DEVELOP de l'emplacement (la reference 3D), ou du fichier places/<emplacement>/Template.rbxl de ta branche s'il existe. Quand tu as fini, libere-la : test_place(action="release", test=true) pour que l'utilisateur teste ce que tu as fait (elle est publiee et reste a toi ; apres son retour, lease te la rend), ou test=false si ca ne vaut pas un test. Ne ferme jamais Studio toi-meme (c'est automatique), mais sauvegarde la place avant de liberer. Un tour termine sans liberation rend la place disponible. Si tu modifies l'environnement 3D (terrain, decors, objets poses dans Workspace), appelle test_place(action="mark_3d") : a la liberation, l'etat de la place sera sauvegarde dans le Template.rbxl de l'emplacement sur ta branche. Une modification de CODE seule ne demande ni mark_3d ni Template.rbxl.
DEVELOP (la reference) : tu n'y as jamais acces directement. Si l'utilisateur te demande de changer la map de DEVELOP (changement PUREMENT 3D : decors, terrain, eclairage, modeles), ecris un script Luau idempotent qui fait ce changement, reserve ta place de test du meme emplacement et propose-le : test_place(action="develop_propose", title=..., script=...) (il y est execute et verifie : aucun script, aucune interface). Fais-y tes modifications 3D destinees a DEVELOP PAR CE SCRIPT, pas a la main. Puis sauvegarde, libere la place en test et demande a l'utilisateur de tester et de valider. Seulement quand il a valide ce numero : test_place(action="develop_apply", patch=<numero>) (le Worker l'applique en quelques minutes et rend DEVELOP aussitot).
`

/** Consignes Meshy (modeles 3D generes a partir d'une image validee) : ajoutees au contexte quand le Worker est relie au Host. */
export const MESHY_CONTEXT = `MESHY (modeles 3D a partir d'une image), en TROIS etapes validees chacune par l'utilisateur dans la fenetre du modele : 1) meshy_generate : MAILLAGE sans texture et sans limite de triangles, a partir d'une image de ce chat (jointe par l'utilisateur, de sa bibliotheque, ou generee) ; QUAND L'UTILISATEUR TE DEMANDE EXPLICITEMENT un modele Meshy a partir d'une image, c'est sa validation : lance-le directement, sans lui demander de valider l'image ; 2) meshy_texture, apres validation du maillage ; 3) meshy_reduce, apres validation du modele texture : reduction vers un nombre de triangles utilisable sur Roblox (20 000 au plus), qui donne le modele final. Ne retouche pas le modele avant la reduction. Les credits Meshy coutent cher : ne lance une etape que si l'utilisateur la demande ou accepte ta proposition (s'il ne l'a pas demandee, propose-la et attends sa reponse), une fois, sans boucle. Le rig, les animations et les variantes de couleur, tu les fais TOI-MEME dans Blender sur le modele final (model_build avec base=...), pas avec Meshy. Si Meshy n'est pas configure ou refuse, ne reessaie pas : dis-le a l'utilisateur en une phrase et propose model_build.
`

/** Consignes d'usage de la generation d'images (Codex) : ajoutees au contexte seulement si ce Worker sait generer des images. */
export const IMAGE_GEN_CONTEXT = `IMAGES GENEREES (Codex) : image_generate cree des images que l'utilisateur voit sous ta reponse (il peut les agrandir, les ajouter a sa bibliotheque ou les valider) ; chaque generation prend environ une minute et use ses limites d'abonnement : n'en genere pas a la legere.
- INTERFACE : si un ecran a besoin d'une illustration, d'une icone ou d'un fond absent de la bibliotheque (library_search d'abord), genere-le (sujet seul, fond transparent si c'est un element, aucun texte dans l'image), vois-le, puis utilise sa reference provisoire rbxlib://<id> dans l'apercu. Dis a l'utilisateur d'ajouter l'image a sa bibliotheque pour qu'elle puisse etre publiee sur Roblox a l'integration.
- MODELE 3D : si l'utilisateur veut un modele 3D et n'a pas d'image, PROPOSE d'abord d'en generer une (image_generate : personnage ou objet entier, trois quarts, fond uni), puis attends qu'il la valide (bouton « Valider comme reference »). Ne lance model_build qu'apres cette validation : appelle image_reference pour recuperer l'image validee, observe-la et modelise d'apres elle. S'il demande directement un modele sans image, construis-le sans en generer.
`

const contextBlock = (o: { atelier: string; project: ChatPayload['project']; reference: string | null; worktree: string | null; open: boolean; vault?: { index: string; count: number; pinned?: string } | null; images?: boolean; meshy?: boolean }) => `[Contexte automatique]
Ton dossier de travail est l'ATELIER de ce chat : ${o.atelier}
C'est un espace libre (copie du kit de composants du studio quand il y en a un), jamais pousse sur GitHub : ideal pour discuter et imaginer des interfaces avec de FAUSSES donnees.
${o.project ? `Le projet « ${o.project.slug} » (depot GitHub) est accessible par l'outil project :
- project(action="read") : copie en LECTURE SEULE de la branche principale (${o.reference}). Lis-y le code et les composants existants ; n'y modifie JAMAIS rien (tout est restaure apres ton tour).
- project(action="open_branch") : cree la branche de travail de ce chat (« ${o.project.branch} ») dans ${o.worktree} : c'est la qu'on modifie le vrai projet, avec des chemins absolus. Commit et push sont faits automatiquement ; pour commiter toi-meme : git -C "<dossier>" add -A, puis git -C "<dossier>" commit. Ne fais jamais de git push, ni de git merge / pull / fetch toi-meme.
- project(action="sync_main") : fusionne la branche principale a jour dans ta branche. C'est l'utilisateur qui fusionne ta branche dans la branche principale (bouton « Merger dans main ») : quand il te demande de te synchroniser, ou si ta branche est en retard, appelle sync_main, resous les conflits eventuels, verifie que tout compile, puis commite.
${o.open ? `La branche de travail est DEJA ouverte : ${o.worktree}` : "La branche de travail n'est pas encore ouverte."}` : "Ce projet n'a pas de depot GitHub : tu travailles uniquement dans l'atelier."}

Regles de travail :
1. Simple question, discussion, analyse : reponds. N'ouvre pas de branche et ne touche pas au projet.
2. L'utilisateur te demande de CODER, MODIFIER ou CORRIGER quelque chose dans le projet : ouvre la branche (project open_branch) IMMEDIATEMENT, sans demander la permission, implemente, puis montre le resultat. Ne demande jamais « puis-je creer une branche ? ».
3. L'utilisateur te demande un CONCEPT, une MAQUETTE, une idee ou une UI a partir de zero : fais-la dans l'atelier avec de fausses donnees, VERIFIE-la avec l'outil ui_preview (tu vois la capture) et corrige jusqu'a ce que le rendu soit bon, montre-la avec un bloc rpm-ui (root "sandbox"), puis ARRETE-TOI : demande a l'utilisateur de valider le concept. N'implemente RIEN dans le projet avant sa validation.
4. Une fois le concept valide (ou si l'utilisateur te demande directement de l'integrer) : ouvre la branche, integre-le dans le projet avec les vrais composants et les vraies donnees, verifie avec ui_preview (root "project"), puis montre le resultat.
Tu n'as pas de shell general (seul git est autorise) : lis avec Read / Glob / Grep, ecris avec Write / Edit (Write cree les dossiers manquants : inutile de faire mkdir ou ls).
MODELES 3D : si l'utilisateur te demande un modele 3D, construis-le avec model_build (script Blender ; tu vois trois rendus, corrige jusqu'a ce que ce soit bon) puis montre-le avec un bloc \`\`\`rpm-model {"file": "_models/<nom>.glb", "title": "..."}\`\`\` : il est alors ajoute a sa bibliotheque de modeles. Le skill rpm-3d detaille la methode.
ANIMATIONS 3D ET ROBLOX : un modele = un MAILLAGE (rigge ou non) + des ANIMATIONS (un fichier chacune). Tu SAIS animer (cette consigne remplace toute ancienne indication disant le contraire) : construis des pieces SEPAREES et NOMMEES (Head, Torso, ArmL, ArmR, LegL, LegR, Sword...) avec leur pivot aux articulations ; chaque piece devient un os, et animation(nom, fps) puis a.key(piece, image, rotation=en degres, location=decalage) declarent des animations nommees (Idle, Walk, Attack...), jouables dans la visionneuse. rig() demande le squelette sans animation. Pour AJOUTER une animation a un modele existant : model_search puis model_get (il te donne son script), puis model_build avec ce script complete (meme name) : le maillage n'est pas reimporte. Pour IMPORTER sur Roblox (maillage et/ou animations, chacune avec son identifiant) : model_publish, de toi-meme des que l'utilisateur le demande ou que le jeu en a besoin.
${o.project ? PLACES_CONTEXT : ''}${vaultContext(o.vault ?? null)}IMAGES : l'utilisateur a une bibliotheque d'images (icones, fonds...). Des qu'une interface a besoin d'une image, appelle library_search AVANT d'en inventer une ; si une image convient, library_get la recupere (tu la vois) et te donne la reference EXACTE a mettre dans la propriete Image : recopie-la telle quelle. Quand tu INTEGRES un concept valide dans le projet (branche ouverte), appelle library_publish : il publie sur Roblox les images utilisees et remplace les references provisoires rbxlib:// par les vrais rbxassetid:// dans le code ; n'ecris jamais un rbxassetid:// toi-meme.
${o.images ? IMAGE_GEN_CONTEXT : ''}${o.meshy ? MESHY_CONTEXT : ''}Pour MONTRER une interface a l'utilisateur, termine ta reponse par un bloc \`\`\`rpm-ui contenant {"file": "<story depuis la racine du depot>", "root": "sandbox|project", "viewport": "UI Labs|Desktop|Tablette|Telephone", "title": "<titre>"}. Le skill rpm-ui detaille tout : utilise-le.
A la fin, resume en quelques phrases ce que tu as fait.

[Demande]
`

const reserve = (dir: string) => { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }) }

export function aiHandlers(o: AiOptions): Record<string, JobHandler> {
  const claude = o.claude ?? { cmd: 'claude', args: [] }
  const toolServer = o.toolServer ?? new ToolServer()
  return {
    async 'ai.chat'(ctx) {
      const prompt = field(ctx.payload, 'prompt')
      if (typeof prompt !== 'string' || !prompt.trim()) throw new GitError('Message vide.')
      if (prompt.length > MAX_PROMPT) throw new GitError(`Message trop long (${MAX_PROMPT} caracteres maximum).`)
      const sessionId = field(ctx.payload, 'sessionId')
      if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId))) throw new GitError('Identifiant de session invalide.')
      const effort = field(ctx.payload, 'effort')
      if (effort !== undefined && effort !== null && effort !== '' && !EFFORT.includes(effort as string)) throw new GitError('Niveau d\'effort invalide.')
      const model = field(ctx.payload, 'model')
      if (model !== undefined && model !== null && model !== '' && (typeof model !== 'string' || !MODEL.test(model))) throw new GitError('Modele invalide.')
      const push = field(ctx.payload, 'push') !== false
      const maxTurns = o.maxTurns ?? envNum('AI_MAX_TURNS', 60)
      const maxBudget = o.maxBudgetUsd ?? envNum('AI_MAX_BUDGET_USD', 20)
      const p = chatPayload(ctx.payload)

      const work = async () => {
        // 1. l'ATELIER du chat : dossier de travail de l'IA, stable (la conversation Claude est rattachee a ce dossier)
        ctx.event('info', "Preparation de l'atelier…")
        let atelier: { path: string; seeded: boolean }
        try { atelier = await o.git.ensureAtelier(p.chatId, p.atelier, ctx) } catch (e) {
          if (e instanceof JobCancelled) throw e
          ctx.event('warn', `Kit de composants indisponible (${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}) : atelier vide.`)
          atelier = await o.git.ensureAtelier(p.chatId, null, ctx)
        }
        const cwd = atelier.path

        // 1 bis. fichiers joints : telecharges dans <atelier>/_uploads (un echec n'arrete pas la conversation)
        let delivered: Delivered[] = []
        const wanted = attachmentList(ctx.payload)
        if (wanted.length) {
          if (!ctx.downloadAttachment) ctx.event('warn', 'Ce Worker ne sait pas telecharger les fichiers joints.')
          else {
            ctx.event('info', `Telechargement de ${wanted.length} fichier(s) joint(s)…`)
            delivered = await deliverAttachments(cwd, wanted, ctx.downloadAttachment, (t) => ctx.event('warn', t))
          }
        }

        // 2. le projet : dossiers reserves d'avance (pour que l'IA puisse y lire / ecrire), branche ouverte seulement si elle l'a deja ete
        const paths = p.project ? o.git.projectPaths(p.project.slug, p.project.branch) : null
        if (paths) { reserve(paths.repo); reserve(paths.worktree) }
        const state: ChatToolsState = {
          git: o.git, ctx, atelier: cwd, emulatorDir: o.emulatorDir, branchOpen: false, startHead: null, token: typeof field(ctx.payload, 'token') === 'string' ? field(ctx.payload, 'token') as string : null,
          referenceReady: !!paths && existsSync(join(paths.repo, '.git')),
          project: p.project ? { slug: p.project.slug, url: p.project.url, branch: p.project.branch, base: p.project.base } : null,
        }
        if (p.project?.open) {
          ctx.event('info', 'Preparation de la branche…')
          await o.git.handlers['git.prepare']({ ...ctx, payload: { project: p.project.slug, url: p.project.url, branch: p.project.branch, ...(p.project.base ? { base: p.project.base } : {}) } })
          state.branchOpen = true
          state.referenceReady = true
          state.startHead = (await o.git.exec(p.project.slug, p.project.branch, ['rev-parse', 'HEAD'], ctx)).trim()
        }

        // 3. Claude, avec des droits limites et NOS outils (capture d'UI, acces au projet) a l'exclusion de tout autre serveur d'outils de la machine
        const dir = mkdtempSync(join(tmpdir(), 'rpm-claude-'))
        const pluginDir = o.pluginDir ?? join(WORKER_DIR, '..', 'ui-framework', 'plugin')
        // contexte du projet (vault) : les titres vont dans le bloc de contexte, les notes se lisent a la demande ; seulement pour un chat rattache a un projet
        const vaultInfo = ctx.vaultApi && p.project ? await ctx.vaultApi.index().catch((e: unknown) => { ctx.event('warn', `Contexte du projet indisponible : ${e instanceof Error ? e.message.slice(0, 120) : 'erreur'}`); return null }) : null
        const vault = ctx.vaultApi && p.project && vaultInfo ? vaultTools({ ctx, api: ctx.vaultApi, projectDir: () => (paths ? (state.branchOpen ? paths.worktree : state.referenceReady ? paths.repo : null) : null) }) : null
        // generation d'images : seulement si Codex est installe sur ce Worker
        const codexCli = o.codex === false ? null : (o.codex ?? { cmd: 'codex', args: [] })
        const codexFound = codexCli && ctx.imageApi ? await resolveCodex(codexCli) : null
        const imagesOn = !!codexFound
        if (codexCli && ctx.imageApi && !codexFound) ctx.event('warn', "Generation d'images indisponible : le CLI « codex » ne repond pas sur ce Worker (installe-le, connecte-toi avec « codex login », puis relance le Worker).")
        const modelSync = ctx.modelSink ? new ModelSync(cwd, ctx.modelSink, ctx.event) : undefined
        // places de test : seulement pour un chat rattache a un projet ; une place laissee en travail est liberee en fin de tour (avant le commit : Template.rbxl)
        const chat = chatTools(state)
        const places = p.project ? placeTools({
          ctx, api: ctx.placesApi,
          studio: o.studio ?? createStudio({ mcp: o.studioMcp ?? null, rojoPlugin: rojoPluginPaths(), stateFile: join(WORKER_DIR, STUDIO_STATE_FILE), log: (t) => ctx.event('info', t) }),
          project: () => ({ open: state.branchOpen, dir: paths && state.branchOpen ? paths.worktree : null }),
          // le sync Rojo a besoin du dossier de la branche : elle est ouverte comme le ferait l'IA (project open_branch)
          openBranch: async () => { const r = await chat.find((t) => t.name === 'project')!.run({ action: 'open_branch' }, ctx.signal); if (r.isError) throw new Error((r.content[0] as { text?: string }).text ?? 'erreur'); return paths ? paths.worktree : null },
          serve: o.serveRojo ?? ((dir, project) => serveRojo(dir, { project })),
          rojoPluginVersion: bundledRojoVersion(),
          compile: o.compileSlot ?? ((dir, slot) => startCompiler(dir, slot, ctx)),
        }) : null
        // outils Studio de l'IA : relayes vers l'instance de SA place de test (jamais une autre)
        const studio = places && ctx.placesApi && o.studioMcp ? await studioTools({ mcp: o.studioMcp, instance: places.instance }).catch((e: unknown) => { ctx.event('warn', `Outils Studio indisponibles : ${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}`); return [] }) : []
        const session = await toolServer.register([...chat, ...modelTools({ ctx, atelier: cwd }), ...modelPublishTools({ ctx, api: ctx.modelsApi, sync: modelSync, atelier: cwd }), ...(vault ? vault.tools : []), ...(imagesOn ? imageTools({ ctx, atelier: cwd, codex: codexFound!.cli }) : []), ...(ctx.meshyApi ? meshyTools({ ctx, atelier: cwd, sync: modelSync }) : []), ...libraryTools({ ctx, atelier: cwd, project: () => ({ open: state.branchOpen, dir: paths && state.branchOpen ? paths.worktree : null }) }), ...(places ? places.tools : []), ...studio], ctx.signal)
        let result: ClaudeResult
        let contextHash = ''
        let contextSent = true
        let previews: PreviewResult[] = []
        let models: ModelResult[] = []
        let fixed = false
        try {
          const settings = join(dir, 'settings.json')
          writeFileSync(settings, JSON.stringify({ permissions: { allow: [...(o.allow ?? DEFAULT_ALLOW), ...TOOL_ALLOW, ...studio.map((t) => `mcp__rpm__${t.name}`)], deny: o.deny ?? DEFAULT_DENY } }))
          const mcp = join(dir, 'mcp.json')
          writeFileSync(mcp, JSON.stringify({ mcpServers: { rpm: { type: 'http', url: session.url, headers: { Authorization: `Bearer ${session.token}` } } } }), { mode: 0o600 })
          const turn = async (text: string, resume: string | null) => {
            const args = [...claude.args, '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--settings', settings,
              '--mcp-config', mcp, '--strict-mcp-config']
            for (const d of paths ? [paths.worktree, paths.repo] : []) args.push('--add-dir', d)
            if (existsSync(join(pluginDir, '.claude-plugin', 'plugin.json'))) args.push('--plugin-dir', pluginDir)
            if (resume) args.push('--resume', resume)
            if (model) args.push('--model', model as string)
            if (effort) args.push('--effort', effort as string)
            if (maxTurns > 0) args.push('--max-turns', String(Math.floor(maxTurns)))
            if (maxBudget > 0) args.push('--max-budget-usd', String(maxBudget))
            let lastText = ''
            const parsed = parseClaudeOutput(await runClaude(claude.cmd, args, cwd, text, ctx, o.timeoutMs ?? 30 * 60_000, (obj) => { for (const s of describeStreamEvent(obj, cwd)) { ctx.event('info', s.text, s.kind); if (s.kind === 'text') lastText = s.text } }))
            if (parsed.limit && !parsed.text) parsed.text = lastText // un plafond ne laisse pas de resultat final : on garde ce que l'IA avait deja ecrit
            return parsed
          }
          const context = () => contextBlock({ atelier: cwd, project: p.project, reference: paths?.repo ?? null, worktree: paths?.worktree ?? null, open: state.branchOpen, vault: vaultInfo, images: imagesOn, meshy: !!ctx.meshyApi })
          const build = (text: string) => {
            if (!ctx.uploadPreview) return Promise.resolve([] as PreviewResult[])
            const roots = { project: paths ? (state.branchOpen ? paths.worktree : state.referenceReady ? paths.repo : undefined) : undefined, sandbox: cwd }
            return buildPreviews(text, { project: roots.project, sandbox: roots.sandbox, emulatorDir: o.emulatorDir, images: join(cwd, '_library'), upload: ctx.uploadPreview, signal: ctx.signal, event: ctx.event })
          }
          ctx.event('info', sessionId ? 'Claude reprend la conversation…' : 'Claude demarre…')
          // Le contexte (regles, atelier, branche : ~900 tokens) n'est envoye que s'il a change, au demarrage d'une conversation, ou tous les CONTEXT_REFRESH messages :
          // la conversation Claude le garde en memoire, le renvoyer a chaque message le ferait s'accumuler dans l'historique.
          const contextText = context()
          contextHash = createHash('sha1').update(contextText).digest('hex').slice(0, 16)
          const previousHash = field(ctx.payload, 'contextHash')
          const age = field(ctx.payload, 'contextAge')
          contextSent = !sessionId || previousHash !== contextHash || typeof age !== 'number' || age >= CONTEXT_REFRESH
          const stateBlock = !sessionId && vaultInfo?.state ? `[Etat du suivi du projet]\n${vaultInfo.state}\n\n` : ''
          result = await turn((contextSent ? contextText : '[Demande]\n') + stateBlock + attachmentsBlock(delivered) + prompt, sessionId as string | null)
          if (result.limit) result.text = `${result.text ? `${result.text}\n\n` : ''}⚠️ ${result.limit === 'turns' ? `Limite de ${maxTurns} tours atteinte` : `Plafond de ${maxBudget} $ atteint`} : je me suis arrete ici pour controler la consommation. Ecris « continue » pour poursuivre (le travail deja fait est conserve).`
          previews = await build(result.text)
          if (modelSync) models = await uploadModels(result.text, modelSync, ctx.event)
          const problems = result.limit ? '' : fixRequest(previews)
          if (problems && result.sessionId && (o.fixRounds ?? 1) > 0) {
            ctx.event('info', "Un apercu pose probleme : l'IA le corrige…")
            const first = result
            result = await turn(`[Retour automatique]\nLes apercus demandes ont ces problemes :\n${problems}\nCorrige la story (ou les composants), verifie avec ui_preview, puis montre-la de nouveau avec un bloc rpm-ui.`, first.sessionId)
            result = { ...result, sessionId: result.sessionId ?? first.sessionId, costUsd: (first.costUsd ?? 0) + (result.costUsd ?? 0), durationMs: (first.durationMs ?? 0) + (result.durationMs ?? 0), turns: (first.turns ?? 0) + (result.turns ?? 0) }
            previews = await build(result.text)
            fixed = true
          }
        } finally {
          session.dispose(); rmSync(dir, { recursive: true, force: true })
          // meme si le tour echoue ou est annule : la place ne doit pas rester en travail, ni Studio ouvert
          await places?.finish().catch((e: unknown) => ctx.event('warn', `Liberation de la place de test impossible : ${e instanceof Error ? e.message.slice(0, 200) : 'erreur'}`))
        }

        // 4. la copie en lecture seule du projet est remise a zero ; la branche (si elle est ouverte) est sauvegardee : commit des oublis, diff, push
        if (p.project) {
          const touched = await o.git.cleanReference(p.project.slug, ctx).catch(() => 0)
          if (touched) ctx.event('warn', `${touched} fichier(s) modifie(s) dans la copie en lecture seule du projet : restaures.`)
        }
        let commits: string[] = []
        let diffStat = ''
        let diff = ''
        let changedFiles: string[] = []
        let leftover = 0
        let pushed = false
        let pushError: string | null = null
        let head: string | null = null
        if (p.project && state.branchOpen) {
          const { slug, branch } = p.project
          const git = (args: string[]) => o.git.exec(slug, branch, args, ctx)
          // une fusion de la branche principale (project sync_main) laissee en cours : terminee si les conflits sont resolus, sinon annulee
          // (jamais de marqueur de conflit commite par le commit automatique ci-dessous)
          const merge = await o.git.finishMerge(slug, branch, ctx).catch((e: unknown) => { if (e instanceof JobCancelled) throw e; return { state: 'none' as const, files: [] as string[] } })
          if (merge.state === 'aborted') ctx.event('warn', `Fusion de la branche principale annulee : conflits non resolus dans ${merge.files.slice(0, 5).join(', ')}${merge.files.length > 5 ? '…' : ''}. Demande a l'IA de relancer la synchronisation.`)
          else if (merge.state === 'committed') ctx.event('info', 'Fusion de la branche principale terminee (conflits resolus).')
          const dirty =(await git(['status', '--porcelain'])).trim()
          if (dirty) {
            try {
              await git(['add', '-A'])
              await git(['-c', 'user.name=RPM Worker', '-c', 'user.email=worker@rpm.local', 'commit', '-q', '-m', 'Modifications de la conversation IA (non commitees par l\'IA)'])
            } catch { /* rien a commiter ou configuration git manquante : on garde les modifications telles quelles */ }
          }
          head = (await git(['rev-parse', 'HEAD'])).trim()
          const start = state.startHead ?? head
          const changed = head !== start
          const range = `${start}..${head}`
          commits = changed ? (await git(['log', '--first-parent', '--format=%h %s', '-n', '30', range])).split('\n').filter(Boolean) : []
          diffStat = changed ? (await git(['diff', '--stat', range])).trim().slice(0, 4000) : ''
          diff = changed ? (await git(['diff', range])).slice(0, MAX_DIFF) : ''
          changedFiles = changed ? (await git(['diff', '--name-only', range])).split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 40) : []
          leftover = (await git(['status', '--porcelain'])).split('\n').filter(Boolean).length
          if (push && changed) {
            try { await o.git.handlers['git.push']({ ...ctx, payload: { project: slug, branch, token: field(ctx.payload, 'token') } }); pushed = true }
            catch (e) { if (e instanceof JobCancelled) throw e; pushError = e instanceof Error ? e.message.slice(0, 400) : String(e) }
          }
        }
        // contexte du projet : fichiers modifies rattaches aux notes utilisees, fichiers cles disparus, ligne du journal (sans travail pour l'IA)
        if (vault && ctx.vaultApi) {
          const t = vault.turn
          const summary = commits.length || t.wrote.size ? result.text.replace(/```[\s\S]*?```/g, ' ').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 280) : ''
          if (summary || (changedFiles.length && t.touched.size) || t.missing.size) {
            await ctx.vaultApi.touch({ noteIds: [...t.touched], files: changedFiles, summary, missing: [...t.missing].map(([id, paths]) => ({ id, paths })) }).catch((e: unknown) => ctx.event('warn', `Contexte du projet : mise a jour impossible (${e instanceof Error ? e.message.slice(0, 120) : 'erreur'})`))
          }
        }
        return {
          text: result.text, sessionId: result.sessionId, costUsd: result.costUsd, durationMs: result.durationMs, turns: result.turns,
          limit: result.limit ?? null, contextHash, contextSent, models,
          chatId: p.chatId, project: p.project?.slug ?? null,
          // la branche n'existe (pour l'utilisateur) qu'une fois ouverte ; `branchOpened` : ouverte pendant CE tour
          branch: state.branchOpen ? p.project!.branch : null, branchOpened: state.branchOpen && !p.project?.open, atelierSeeded: atelier.seeded,
          head: head ? head.slice(0, 8) : null, commits, diffStat, diff, leftoverFiles: leftover, pushed, pushError,
          previews: previews.map((r) => ({ n: r.n, title: r.title, file: r.file, viewport: r.viewport, root: r.root, ok: r.ok, error: r.error, previewId: r.previewId, nodes: r.nodes, errors: r.errors, missing: r.missing })), previewFixed: fixed,
        }
      }
      return o.git.withAtelier(p.chatId, () => (p.project ? o.git.withProject(p.project.slug, work) : work()))
    },
  }
}
