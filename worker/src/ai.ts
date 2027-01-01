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
import { BALANCING_HINT } from './balancing-context.ts'
import { openClaude, openCodex, reportCodex, type ClaudeAccount } from './ai-account.ts'
import { attachmentList, attachmentsBlock, deliverAttachments, type Delivered } from './attachments.ts'
import { resolveCodex, type CodexCli } from './codex.ts'
import { codexHelperModel, effortOk } from './ai-catalog.ts'
import { codexContext, describeCodexEvent, runCodex } from './codex-chat.ts'
import { SAFE as GIT_SAFE, agentGit, gitTool } from './git-tool.ts'
import { imageTools } from './image-tools.ts'
import { libraryTools } from './library-tools.ts'
import { modelTools } from './model-tools.ts'
import { meshyTools } from './meshy-tools.ts'
import { soundTools } from './sound-tools.ts'
import { SOFTWARE_LABEL, software3dOf, type Software3d } from './sculta.ts'
import { ModelSync, uploadModels, type ModelResult } from './models.ts'
import { modelPublishTools, parseModels } from './model-publish-tools.ts'
import { boardContext, boardTools } from './board-tools.ts'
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
  /** Choix du nom d'un chat a partir de son premier message (par defaut : un appel court du CLI, modele AI_TITLE_MODEL ou « haiku »). */
  nameChat?: (prompt: string, ctx: Pick<JobContext, 'signal'>) => Promise<string | null>
  /** Classement d'une demande (simple ou grosse) pour verifier le mode du chat (par defaut : un appel court du CLI, modele AI_TITLE_MODEL ou « haiku »). null : pas d'avis. */
  classify?: (prompt: string, ctx: Pick<JobContext, 'signal'>) => Promise<Triage | null>
  /** Taille de contexte (tokens) au-dela de laquelle la conversation est resumee en fin de tour et la suivante repart d'un contexte neuf ; 0 = jamais. Defaut : AI_RELAY_TOKENS, sinon 150 000. */
  relayTokens?: number
  /** CLI Codex (par defaut `codex`) : chats dont l'IA choisie est Codex, et generation d'images ; false : desactive. Les tests y mettent un faux CLI. */
  codex?: CodexCli | false
  timeoutMs?: number
  /** Plafonds PAR MESSAGE (une invocation du CLI) : nombre de tours et cout estime en dollars ; 0 = pas de plafond. Defaut : variables AI_MAX_TURNS et AI_MAX_BUDGET_USD, sans plafond si elles sont absentes. */
  maxTurns?: number
  maxBudgetUsd?: number
  /** Outils autorises pour l'IA (regles de permissions Claude Code). */
  allow?: string[]
  deny?: string[]
}

// Par defaut : lire / modifier des fichiers, chercher, et git pour commiter. Pas de push (c'est le Worker qui pousse), pas d'acces reseau, pas de commandes quelconques.
// Les motifs « git * push » couvrent aussi `git -C <dossier> push` : l'IA commite dans les dossiers du projet par -C.
export const DEFAULT_ALLOW = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(git *)']
export const DEFAULT_DENY = ['Bash(git push *)', 'Bash(git push)', 'Bash(git * push *)', 'Bash(git * push)', 'Bash(git remote *)', 'Bash(git * remote *)', 'Bash(*rogit*)', 'WebFetch', 'WebSearch']
/** Nos outils (serveur « rpm », voir chat-tools.ts) : les seuls outils MCP autorises. */
export const TOOL_ALLOW = ['mcp__rpm__ui_preview', 'mcp__rpm__project', 'mcp__rpm__library_search', 'mcp__rpm__library_get', 'mcp__rpm__library_publish', 'mcp__rpm__model_build', 'mcp__rpm__model_search', 'mcp__rpm__model_get', 'mcp__rpm__model_texture', 'mcp__rpm__model_publish', 'mcp__rpm__board_list', 'mcp__rpm__board_read', 'mcp__rpm__board_search', 'mcp__rpm__board_create', 'mcp__rpm__board_delete', 'mcp__rpm__board_restore', 'mcp__rpm__image_generate', 'mcp__rpm__image_reference', 'mcp__rpm__meshy_generate', 'mcp__rpm__meshy_texture', 'mcp__rpm__meshy_reduce', 'mcp__rpm__sound_generate', 'mcp__rpm__sound_search', 'mcp__rpm__sound_publish', 'mcp__rpm__test_place']

const MAX_PROMPT = 20_000
const MAX_DIFF = 30_000
const MAX_TEXT = 40_000
const MAX_NOTE = 16_000 // comptes rendus ecrits par le Host (relais, changement d'IA, tours coupes)
// Premier caractere alphanumerique : une valeur ne peut jamais etre prise pour une option du CLI (« --... »).
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** IA qui repond : Claude Code, ou Codex (voir codex-chat.ts). */
export type Provider = 'claude' | 'codex'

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
    case 'Delete': return `Suppression de ${relPath(input.file_path, cwd)}`
    case 'NotebookEdit': return `Modification de ${relPath(input.notebook_path, cwd)}`
    case 'Glob': return `Recherche de fichiers : ${String(input.pattern ?? '')}`
    case 'Grep': return `Recherche : ${String(input.pattern ?? '')}`
    case 'Bash': case 'PowerShell': return `Commande : ${String(input.command ?? '')}`
    case 'Task': case 'Agent': return `Sous-agent : ${String(input.description ?? '')}`
    case 'TodoWrite': return 'Mise a jour de la liste de taches'
    case 'mcp__rpm__ui_preview': return `Capture de ${String(input.file ?? '')}${input.root === 'sandbox' ? ' (atelier)' : ''}`
    case 'mcp__rpm__project': return input.action === 'open_branch' ? 'Ouverture de la branche de travail du projet' : input.action === 'sync_main' ? 'Fusion de la branche principale dans la branche de travail' : input.action === 'balancing' ? 'Lecture des conventions de balancing' : 'Lecture du projet'
    case 'mcp__rpm__git': return `Commande : git ${clip((Array.isArray(input.args) ? input.args : []).map((a) => (/^[^\s"]+$/.test(String(a)) ? String(a) : `"${String(a)}"`)).join(' '), 250)}`
    case 'mcp__rpm__image_generate': return `Generation d'image : ${clip(String(input.prompt ?? ''), 120)}`
    case 'mcp__rpm__image_reference': return input.id ? "Lecture d'une image validee" : "Images validees par l'utilisateur"
    case 'mcp__rpm__meshy_generate': return input.task ? `Meshy : suite de la generation « ${String(input.name ?? '')} »` : `Meshy : generation du maillage « ${String(input.name ?? '')} »`
    case 'mcp__rpm__meshy_texture': return `Meshy : texture de « ${String(input.name ?? '')} »`
    case 'mcp__rpm__board_list': return 'Contexte : liste des boards'
    case 'mcp__rpm__board_read': return input.item ? `Contexte : lecture de l'element #${String(input.item)}` : `Contexte : lecture du board ${input.board ? String(input.board) : "d'accueil"}`
    case 'mcp__rpm__board_search': return `Contexte : recherche « ${clip(String(input.query ?? ''), 80)} »`
    case 'mcp__rpm__board_delete': return `Contexte : suppression de ${Array.isArray(input.ids) ? input.ids.length : 0} element(s)`
    case 'mcp__rpm__board_restore': return `Contexte : restauration de ${Array.isArray(input.ids) ? input.ids.length : 0} element(s)`
    case 'mcp__rpm__board_create': return `Contexte : pose de ${Array.isArray(input.items) ? input.items.length : 0} element(s)`
    case 'mcp__rpm__sound_generate': return `${input.kind === 'music' ? 'Creation d\'une musique' : 'Creation d\'un son'} : ${clip(String(input.title ?? ''), 80)}`
    case 'mcp__rpm__sound_search': return input.query ? `Recherche d'un son : ${clip(String(input.query), 80)}` : 'Liste des sons disponibles'
    case 'mcp__rpm__sound_publish': return `Publication de ${Array.isArray(input.ids) ? input.ids.length : 0} son(s) sur Roblox`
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

/** Somme de deux couts : null si aucun n'est connu (Codex n'en donne pas). */
const addCost = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0))
const field = (p: unknown, key: string): unknown => (p && typeof p === 'object' ? (p as Record<string, unknown>)[key] : undefined)

interface ClaudeResult { text: string; sessionId: string | null; costUsd: number | null; durationMs: number | null; turns: number | null; /** Un plafond (tours ou cout) a interrompu la reponse. */ limit?: 'turns' | 'budget'; /** Taille du contexte a la derniere etape (tokens). */ contextTokens?: number | null }

export type AgentMode = 'executant' | 'orchestrateur'
export interface Triage { complex: boolean; reason: string }
/** Seuil par defaut du relais (tokens de contexte). */
export const RELAY_TOKENS = 150_000
/** Une demande plus courte (« continue », « ok, vas-y ») n'est pas classee : elle poursuit le travail en cours. */
export const TRIAGE_MIN_CHARS = 40

/**
 * Taille du contexte d'une etape du flux : l'usage d'un message de l'agent PRINCIPAL (ceux des sous-agents portent parent_tool_use_id) =
 * entree + cache relu + cache ecrit. null si l'evenement n'en porte pas.
 */
export function contextTokensOf(obj: unknown): number | null {
  const j = obj as { type?: string; parent_tool_use_id?: unknown; message?: { usage?: Record<string, unknown> } }
  if (j?.type !== 'assistant' || j.parent_tool_use_id || !j.message?.usage) return null
  const u = j.message.usage
  const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0)
  const t = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens')
  return t > 0 ? t : null
}

const triagePrompt = (message: string) => `Tu classes la demande d'un utilisateur a un agent IA qui developpe son jeu Roblox (code Luau, interfaces, modeles 3D, images, tests dans Studio).
SIMPLE : une question, une discussion, une retouche ou une petite tache en quelques etapes (une image, un modele, un correctif localise, la suite de la tache en cours).
COMPLEXE : une grosse tache en plusieurs etapes lourdes (implementer une fonctionnalite entiere ou un systeme, plusieurs modeles ou animations a la suite, beaucoup de fichiers a lire et modifier, generation puis integration puis tests).
Reponds UNIQUEMENT par un objet JSON sur une ligne, sans outil : {"complexite": "simple" ou "complexe", "raison": "<une phrase courte en francais>"}

Demande :
"""
${message.slice(0, 3000).replace(/"""/g, '"')}
"""`

/** Lit la reponse du classement ; null si illisible. */
export function parseTriage(raw: string): Triage | null {
  const m = /\{[\s\S]*\}/.exec(raw)
  if (!m) return null
  try {
    const j = JSON.parse(m[0]) as Record<string, unknown>
    const c = String(j.complexite ?? j.complexity ?? '').toLowerCase()
    if (c !== 'simple' && c !== 'complexe' && c !== 'complex') return null
    return { complex: c !== 'simple', reason: typeof j.raison === 'string' ? j.raison.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 240) : '' }
  } catch { return null }
}

/** Consignes propres au mode de l'agent (dans le contexte : changer de mode renvoie le contexte). */
export const modeContext = (mode: AgentMode) => mode === 'orchestrateur'
  ? `MODE ORCHESTRATEUR : tu es le CHEF DE PROJET de ce chat. Tout ton contexte est relu a chaque etape : garde-le PETIT. Delegue chaque GROSSE etape a un sous-agent (outil Agent, type general-purpose) et ne garde que son compte rendu : generer et choisir des images, un modele 3D (model_build, Meshy), implementer une fonctionnalite, tester dans Studio, explorer beaucoup de fichiers. Fais toi-meme les petites choses : repondre, une retouche de quelques lignes, lire un fichier court.
BRIEF D'UN SOUS-AGENT : il ne voit PAS cette conversation. Commence chaque brief par « Lis d'abord _rpm/contexte.md (regles et chemins de ce chat). », puis donne l'objectif precis, les fichiers, images et modeles concernes (chemins exacts), les decisions et preferences de l'utilisateur utiles, ce qui est hors perimetre, et ce qu'il doit te renvoyer : un compte rendu de 15 lignes au plus (fait / pas fait, fichiers modifies, chemins des images et modeles produits, problemes), plus les blocs rpm-ui / rpm-model / rpm-page a montrer, recopies tels quels ; ni image ni long extrait dans le compte rendu.
FAIS-LUI CONFIANCE : ne relis pas ses fichiers ni ses images pour verifier (c'est ce qui remplit ton contexte). L'utilisateur voit lui-meme les images generees, les modeles et les apercus : c'est lui qui valide. Si un sous-agent signale un doute, relance-le avec un brief precis ou pose la question a l'utilisateur.
PARALLELE : des etapes independantes peuvent tourner en meme temps (plusieurs appels Agent dans le meme message), sauf si elles touchent les memes fichiers ou Studio (une seule place de test par chat : un seul sous-agent a la fois dessus).
TA REPONSE FINALE : resume en quelques phrases et RECOPIE les blocs rpm-ui / rpm-model / rpm-page renvoyes par les sous-agents (sinon l'utilisateur ne les voit pas).
`
  : `MODE EXECUTANT : fais le travail toi-meme. Pour une exploration large (beaucoup de fichiers a parcourir), tu peux confier la recherche a un sous-agent (outil Agent) qui te rend un resume.
`

/** Le contexte du chat pour les sous-agents de l'orchestrateur, depose dans l'atelier (_rpm/contexte.md) a chaque tour : memes regles, sans le role de chef. */
export const subagentContext = (context: string) => `${context.replace(/\[Demande\]\s*$/, '').replace(/^MODE ORCHESTRATEUR[\s\S]*?^TA REPONSE FINALE[^\n]*\n/m, '')}
TU ES UN SOUS-AGENT : l'agent principal t'a confie une etape. Fais-la entierement, puis rends-lui un compte rendu COURT (15 lignes au plus : fait / pas fait, fichiers modifies, chemins des images et modeles produits, problemes) avec les blocs rpm-ui / rpm-model / rpm-page a montrer, recopies tels quels. Pas d'image ni de long extrait dans ce compte rendu.
`

export const relayPrompt = (tokens: number) => `[Relais automatique]
Cette conversation devient longue (contexte d'environ ${Math.round(tokens / 1000)}k tokens) : la suite continuera dans une conversation NEUVE qui ne verra que ton compte rendu ci-dessous.
Reponds UNIQUEMENT par un compte rendu de relais (400 mots au plus) : la demande en cours et son objectif, ce qui est fait, les decisions et preferences de l'utilisateur, les fichiers, images et modeles cles (chemins exacts), la place de test eventuelle, et ce qui reste a faire. N'appelle aucun outil et n'ajoute aucun bloc rpm-*.`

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

/** Attente maximale des sous-agents encore en arriere-plan quand Claude a fini son tour. Par defaut, `claude -p` les coupe au bout de 10 min, sans erreur : le chat s'arretait en plein travail. */
export const BACKGROUND_WAIT_MS = 2 * 60 * 60_000

export function runClaude(cmd: string, args: string[], cwd: string, prompt: string, ctx: Pick<JobContext, 'signal'>, timeoutMs: number, onLine?: (obj: unknown) => void, account?: Pick<ClaudeAccount, 'label' | 'env' | 'seen'>): Promise<string> {
  return new Promise((resolve, reject) => {
    // Sous Windows, `claude` est souvent un script .cmd (npm) : il faut un shell. Les arguments sont des constantes ou des valeurs validees ; le prompt passe par stdin.
    const viaShell = process.platform === 'win32' && cmd === 'claude'
    const finalArgs = viaShell ? args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)) : args
    // MCP_TOOL_TIMEOUT : nos outils peuvent etre longs (reservation d'une place : publication + demarrage de Studio) ; le Worker les borne lui-meme a 10 min
    const child = spawn(cmd, finalArgs, { cwd, shell: viaShell, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], env: { ...(account?.env ?? process.env), MCP_TOOL_TIMEOUT: String(11 * 60_000), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(BACKGROUND_WAIT_MS) } })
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
        account?.seen(obj)
        onLine?.(obj)
      } catch { /* ligne partielle ou illisible : ignoree */ }
    }
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); ctx.signal.removeEventListener('abort', onAbort); fn() }
    const onAbort = () => { killTree(child.pid); finish(() => reject(new JobCancelled())) }
    // timeoutMs = 0 : pas de duree maximale (une reponse de chat peut etre longue ; l'annulation de la tache arrete Claude)
    const timer = timeoutMs > 0 ? setTimeout(() => { killTree(child.pid); finish(() => reject(new GitError(`Claude n'a pas termine en ${Math.round(timeoutMs / 60000)} min : interrompu.`))) }, timeoutMs) : undefined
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
      // sinon, l'erreur la plus utile : le resultat final du CLI (limite atteinte, connexion...), avant stderr qui peut ne contenir qu'un avertissement
      let said = ''
      let subtype = ''
      try {
        const j = JSON.parse(lastResult || out.trim()) as { result?: unknown; subtype?: unknown; errors?: unknown }
        said = typeof j.result === 'string' && j.result ? j.result : Array.isArray(j.errors) ? j.errors.join(' | ') : ''
        subtype = typeof j.subtype === 'string' ? j.subtype : ''
      } catch { /* pas de resultat, ou texte brut */ }
      const detail = said || err.trim() || subtype || out.trim()
      const hint = account?.label && /401|authenticat|not logged in|expired|invalid.{0,20}(token|key)/i.test(detail) ? ` Compte « ${account.label} » : remplace son jeton sur la page Compte du site.` : ''
      reject(new GitError(`Claude s'est arrete avec le code ${code} : ${detail.slice(0, 600)}${hint}`))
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
export const PLACES_CONTEXT = `PLACES DE TEST ROBLOX : le jeu a des EMPLACEMENTS (lobby, game... : un dossier places/<emplacement> du depot chacun). Pour tester ton travail dans Studio, reserve une place pour l'emplacement que tu modifies avec test_place(action="lease", place="<emplacement>") : Studio s'ouvre dessus, sur ta machine, avec l'emplacement compile et ton code deja synchronise par Rojo. Elle part de ta BRANCHE ROGIT : RoGit versionne la 3D (Workspace, Lighting, terrain...) objet par objet, hors de git ; chaque chat a sa branche (une par emplacement), creee depuis main (la 3D de DEVELOP, la reference) a sa premiere reservation. Quand tu as fini, libere-la : test_place(action="release", test=true) pour que l'utilisateur teste ce que tu as fait (elle est publiee et reste a toi ; apres son retour, lease te la rend), ou test=false si ca ne vaut pas un test. Ne ferme jamais Studio toi-meme (c'est automatique). SAUVEGARDE : a la liberation, la derniere sauvegarde de la place est COMMITEE sur ta branche RoGit (et publiee pour le test) ; c'est la seule sauvegarde de ta 3D, ce qui n'est pas sauvegarde est perdu quand Studio se ferme : la liberation sauvegarde d'office, mais sauvegarde toi-meme (studio_save_place) apres chaque etape importante, et arrete le mode Play avant. Un tour termine sans liberation rend la place disponible (apres commit).
FUSIONS (code et 3D) : tu ne fusionnes JAMAIS que DANS ta branche, jamais l'inverse.
- Le CODE : project(action="sync_main") fusionne la branche principale du depot git dans ta branche git.
- La 3D : test_place(action="rogit_merge", place="<emplacement>") fusionne main (la 3D de DEVELOP) dans TA branche RoGit. Tu n'as acces qu'a ta branche RoGit : jamais a main, ni a la branche d'un autre chat. Si l'utilisateur te demande de RECUPERER LES CHANGEMENTS 3D DE DEVELOP (ou la map, les decors, le terrain de DEVELOP) : pour chaque emplacement concerne, test_place(action="rogit_status") puis test_place(action="rogit_merge"), SANS place reservee pour cet emplacement (libere-la d'abord avec test=false : ca commite son etat). En cas de conflits, la fusion est annulee et tu recois la liste : rappelle rogit_merge avec une resolution pour CHACUN (ours = ta branche, theirs = DEVELOP), en demandant a l'utilisateur quand le choix n'est pas evident. Ta prochaine reservation repart de la branche fusionnee.
- Si l'utilisateur te demande de te SYNCHRONISER (ou de te mettre a jour avec main / DEVELOP) : fais les deux, sync_main pour le code et rogit_merge pour chaque emplacement dont tu as une branche RoGit.
- Vers DEVELOP et la branche principale : c'est l'UTILISATEUR qui fusionne, avec le bouton « Merger dans main » du chat (une case pour le code, une pour la 3D). Il le refuse tant que ta branche n'a pas tout ce que main contient : synchronise-toi d'abord quand il te le demande.
DEVELOP (la reference) : tu n'y as jamais acces. Pour changer sa map (decors, terrain, eclairage, modeles), fais la modification sur ta place de test (meme emplacement), sauvegarde, libere-la en test, puis dis a l'utilisateur qu'il peut la verifier et la fusionner (bouton « Merger dans main », case 3D) : DEVELOP est ensuite reconstruite avec le code de la branche principale et la 3D de main.
`

/** Consignes Meshy (modeles 3D generes a partir d'une image validee) : ajoutees au contexte quand le Worker est relie au Host. */
export const MESHY_CONTEXT = `MESHY (modeles 3D a partir d'une image), en TROIS etapes validees chacune par l'utilisateur dans la fenetre du modele : 1) meshy_generate : MAILLAGE sans texture et sans limite de triangles, a partir d'une image de ce chat (jointe par l'utilisateur, de sa bibliotheque, ou generee) ; QUAND L'UTILISATEUR TE DEMANDE EXPLICITEMENT un modele Meshy a partir d'une image, c'est sa validation : lance-le directement, sans lui demander de valider l'image ; 2) meshy_texture, apres validation du maillage ; 3) meshy_reduce, apres validation du modele texture : reduction vers un nombre de triangles utilisable sur Roblox (20 000 au plus), qui donne le modele final. Ne retouche pas le modele avant la reduction. Les credits Meshy coutent cher : ne lance une etape que si l'utilisateur la demande ou accepte ta proposition (s'il ne l'a pas demandee, propose-la et attends sa reponse), une fois, sans boucle. Le rig, les animations et les variantes de couleur, tu les fais TOI-MEME dans Blender sur le modele final (model_build avec software="blender" et base=...), pas avec Meshy. Si Meshy n'est pas configure ou refuse, ne reessaie pas : dis-le a l'utilisateur en une phrase et propose model_build.
`

/** Consignes des sons (ElevenLabs) : ajoutees au contexte quand le Worker est relie au Host. */
export const SOUND_CONTEXT = `SONS : l'utilisateur a une bibliotheque de sons (effets et musiques, tous projets confondus). Quand le jeu a besoin d'un son, sound_search D'ABORD ; si rien ne convient, sound_generate en cree un avec ElevenLabs, sans demander d'accord ; ne cree que ce qui sert (credits). Tu n'entends aucun son : l'utilisateur ecoute et juge. sound_publish le met sur Roblox et te donne le rbxassetid:// a ecrire dans SoundId (jamais invente). Si ElevenLabs n'est pas configure ou refuse, ne reessaie pas : dis-le en une phrase et continue sans ce son (la bibliotheque, elle, marche toujours).
`

/** Consignes d'usage de la generation d'images (Codex) : ajoutees au contexte seulement si ce Worker sait generer des images. */
export const IMAGE_GEN_CONTEXT = `IMAGES GENEREES (Codex) : image_generate cree des images que l'utilisateur voit sous ta reponse. Utilise-le LIBREMENT, sans demander d'accord (son abonnement couvre la generation, environ une minute par image). Tu peux aussi publier sur Roblox (library_publish, model_publish) et construire des modeles (model_build) sans validation. Seul Meshy demande l'accord de l'utilisateur (voir MESHY).
- INTERFACE : si un ecran a besoin d'une illustration, d'une icone ou d'un fond absent de la bibliotheque (library_search d'abord), genere-le (sujet seul, fond transparent si c'est un element, aucun texte dans l'image), vois-le, puis utilise sa reference provisoire rbxlib://<id> dans l'apercu ; a l'integration dans le projet, library_publish la publie (elle entre d'office dans la bibliotheque).
- MODELE 3D : une image de reference aide beaucoup. Si l'utilisateur n'en a pas fourni, genere-en une toi-meme (personnage ou objet entier, trois quarts, fond uni), regarde-la et construis le modele d'apres elle avec model_build, SANS attendre de validation. Si l'utilisateur a valide une image (image_reference la liste), suis-la.
`

const contextBlock = (o: { atelier: string; project: ChatPayload['project']; reference: string | null; worktree: string | null; open: boolean; boards?: Record<string, unknown> | null; images?: boolean; meshy?: boolean; sounds?: boolean; mode?: AgentMode; software3d?: Software3d; codexSkills?: string | null }) => `[Contexte automatique]
Ton dossier de travail est l'ATELIER de ce chat : ${o.atelier}
C'est un espace libre (copie du kit de composants du studio quand il y en a un), jamais pousse sur GitHub : ideal pour discuter et imaginer des interfaces avec de FAUSSES donnees.
${o.project ? `Le projet « ${o.project.slug} » (depot GitHub) est accessible par l'outil project :
- project(action="read") : copie en LECTURE SEULE de la branche principale (${o.reference}). Lis-y le code et les composants existants ; n'y modifie JAMAIS rien (tout est restaure apres ton tour).
- project(action="open_branch") : cree la branche de travail de ce chat (« ${o.project.branch} ») dans ${o.worktree} : c'est la qu'on modifie le vrai projet, avec des chemins absolus. Commit et push sont faits automatiquement ; pour commiter toi-meme : git -C "<dossier>" add -A, puis git -C "<dossier>" commit. Ne fais jamais de git push, ni de git merge / pull / fetch toi-meme.
- project(action="sync_main") : fusionne la branche principale a jour dans ta branche (le CODE ; pour la 3D, voir FUSIONS plus bas). C'est l'utilisateur qui fusionne ta branche dans la branche principale (bouton « Merger dans main ») : quand il te demande de te synchroniser, ou si ta branche est en retard, appelle sync_main, resous les conflits eventuels, verifie que tout compile, puis commite.
${o.open ? `La branche de travail est DEJA ouverte : ${o.worktree}` : "La branche de travail n'est pas encore ouverte."}` : "Ce projet n'a pas de depot GitHub : tu travailles uniquement dans l'atelier."}

Regles de travail :
1. Simple question, discussion, analyse : reponds. N'ouvre pas de branche et ne touche pas au projet.
2. L'utilisateur te demande de CODER, MODIFIER ou CORRIGER quelque chose dans le projet : ouvre la branche (project open_branch) IMMEDIATEMENT, sans demander la permission, implemente, puis montre le resultat. Ne demande jamais « puis-je creer une branche ? ».
3. L'utilisateur te demande un CONCEPT, une MAQUETTE, une idee ou une UI a partir de zero : fais-la dans l'atelier avec de fausses donnees, VERIFIE-la avec l'outil ui_preview (tu vois la capture) et corrige jusqu'a ce que le rendu soit bon, montre-la avec un bloc rpm-ui (root "sandbox"), puis ARRETE-TOI : demande a l'utilisateur de valider le concept. N'implemente RIEN dans le projet avant sa validation.
4. Une fois le concept valide (ou si l'utilisateur te demande directement de l'integrer) : ouvre la branche, integre-le dans le projet avec les vrais composants et les vraies donnees, verifie avec ui_preview (root "project"), puis montre le resultat.
Tu n'as pas de shell general (seul git est autorise) : lis avec Read / Glob / Grep, ecris avec Write / Edit (Write cree les dossiers manquants : inutile de faire mkdir ou ls).
MODELES 3D : si l'utilisateur te demande un modele 3D, construis-le avec model_build. LOGICIEL 3D PAR DEFAUT de l'utilisateur : ${SOFTWARE_LABEL[o.software3d ?? 'blender']}. S'il ne precise pas de logiciel, utilise celui-la ; s'il en nomme un (Blender ou Sculta), utilise celui qu'il demande (parametre software). ${o.software3d === 'sculta' ? 'Ecris alors un script Sculta-Pipe, pas du Python. ' : ''}Squelettes, animations et textures passent toujours par Blender (software="blender"), et un modele existant se modifie dans le logiciel de son script (tu vois trois rendus, corrige jusqu'a ce que ce soit bon) puis montre-le avec un bloc \`\`\`rpm-model {"file": "_models/<nom>.glb", "title": "..."}\`\`\` : il est alors ajoute a sa bibliotheque de modeles. Le skill rpm-3d detaille la methode.
MODIFIER UN MODELE 3D EXISTANT : ne le REFAIS jamais. Toute retouche (forme, couleurs, piece, animation, correction) est une nouvelle VERSION du meme modele : MEME \`name\` dans model_build, avec \`changes\` (ce qui change), en partant de son script ACTUEL (modele de ce chat : _versions/<nom>.py ou .sculta ; autre modele : model_search puis model_get) dont tu ne changes que ce qui est demande. L'outil te montre la version actuelle a cote de ton essai : tout le reste doit etre identique. Pas de nom en plus (« -anime », « -v2 », « -color »...) : l'historique est garde et l'utilisateur peut revenir en arriere. Un modele a part (\`separate: true\`) seulement si l'utilisateur en veut un AUTRE.
ANIMATIONS 3D ET ROBLOX : un modele = un MAILLAGE (rigge ou non) + des ANIMATIONS (un fichier chacune). Tu SAIS animer (cette consigne remplace toute ancienne indication disant le contraire) : construis des pieces SEPAREES et NOMMEES (Head, Torso, ArmL, ArmR, LegL, LegR, Sword...) avec leur pivot aux articulations ; chaque piece devient un os, et animation(nom, fps) puis a.key(piece, image, rotation=en degres, location=decalage) declarent des animations nommees (Idle, Walk, Attack...), jouables dans la visionneuse. rig() demande le squelette sans animation. Pour AJOUTER une animation a un modele existant : model_search puis model_get (il te donne son script), puis model_build avec ce script complete (meme name) : le maillage n'est pas reimporte. Pour IMPORTER sur Roblox (maillage et/ou animations, chacune avec son identifiant) : model_publish, de toi-meme des que l'utilisateur le demande ou que le jeu en a besoin.
ANIMATIONS R15 (animations de personnages joueurs, jouables sur n'importe quel avatar R15) : la bibliotheque contient un rig R15 (model_search « R15 »). model_get le depose (_library/<slug>.blend) et te donne son script ; puis model_build avec software="blender", name = ce slug, base = _library/<slug>.blend et ce script COMPLETE (garde les animations existantes). Le script anime les CONTROLEURS de \`armature\` par leur nom, jamais les os R15 eux-memes (ils suivent le rig) : TORSO (tout le corps), LowTorso (bassin), UpTorso (buste), HEAD (tete), FK_UpperArm / FK_LowerArm / FK_Hand .L ou .R (bras en FK), IK_Hand.L/.R et POLE_ARM.L/.R (bras en IK), IK_LEG.L/.R (pied, la jambe suit), POLE_LEG.L/.R (direction du genou), FOOT_ROLL.L/.R (derouler le pied). Par defaut bras et jambes sont en IK : la main et le pied restent fixes dans le monde quand le corps bouge. Pour animer un bras par rotations, passe-le en FK au debut du script : armature.pose.bones['PROPERTIES']['ARM_IK_FK.R'] = 0.0 (idem .L ; LEG_IK_FK.L/.R pour les jambes) ; ce reglage vaut pour toutes les animations du modele. a.key(controleur, image, rotation=(x, y, z) en degres, location=decalage) : axes du PERSONNAGE au repos (X = sa droite, Y = devant lui, Z = en haut). Exemples : bras droit leve sur le cote FK_UpperArm.R rotation=(0, -90, 0), bras gauche (0, 90, 0), bras tendu devant (90, 0, 0) ; tete tournee vers sa gauche HEAD rotation=(0, 0, 40) ; accroupi TORSO location=(0, 0, -0.8), jambes en IK. Seuls les os qui BOUGENT sont importes (le resultat de model_build les liste) : les autres restent libres, donc une attaque du haut du corps se joue par-dessus la marche. En IK, tourner le buste deplace aussi le bras dont la main reste fixe dans le monde : pour un geste qui ne doit pas toucher l'autre bras, passe ce bras en FK (il suit le buste sans etre importe). Regarde la planche de chaque animation. Le bloc rpm-model PROPOSE la modification du rig a l'utilisateur ; une fois validee, model_publish (id du rig, animations : [nom]) importe l'animation, a charger sur l'Animator du Humanoid.
${o.project ? BALANCING_HINT + PLACES_CONTEXT : ''}${boardContext(o.boards ?? null)}IMAGES : l'utilisateur a une bibliotheque d'images (icones, fonds...). Des qu'une interface a besoin d'une image, appelle library_search AVANT d'en inventer une ; si une image convient, library_get la recupere (tu la vois) et te donne la reference EXACTE a mettre dans la propriete Image : recopie-la telle quelle. Quand tu INTEGRES un concept valide dans le projet (branche ouverte), appelle library_publish : il publie sur Roblox les images utilisees et remplace les references provisoires rbxlib:// par les vrais rbxassetid:// dans le code ; n'ecris jamais un rbxassetid:// toi-meme.
${o.images ? IMAGE_GEN_CONTEXT : ''}${o.meshy ? MESHY_CONTEXT : ''}${o.sounds ? SOUND_CONTEXT : ''}Pour MONTRER une interface a l'utilisateur, termine ta reponse par un bloc \`\`\`rpm-ui contenant {"file": "<story depuis la racine du depot>", "root": "sandbox|project", "viewport": "UI Labs|Desktop|Tablette|Telephone", "title": "<titre>"}. Le skill rpm-ui detaille tout : utilise-le.
PAGES DANS LE CHAT : pour MONTRER quelque chose de visuel qui n'est pas une interface du jeu (palette de couleurs avec ses nuances, comparaison de styles, schema, tableau, petit outil interactif), ecris dans ta reponse un bloc \`\`\`rpm-page contenant une page HTML COMPLETE et AUTONOME (CSS et JavaScript en ligne, images en data: seulement ; aucun fichier, aucune ressource externe ni requete reseau : tout cela est bloque ; 40 Ko au plus, garde-la simple) : elle s'affiche directement dans le chat, dans un cadre isole. Donne-lui un <title>. Ne cree jamais une page HTML sur le disque pour donner son chemin a l'utilisateur : il ne peut pas l'ouvrir (le Worker n'est pas sur sa machine).
${modeContext(o.mode ?? 'executant')}${o.codexSkills ? codexContext(o.codexSkills) : ''}A la fin, resume en quelques phrases ce que tu as fait.

[Demande]
`

/** Le nom d'un chat : 2 a 6 mots tires du premier message, sans guillemets ni ponctuation finale ; null si rien d'utilisable. */
export function cleanTitle(raw: string): string | null {
  const line = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''
  const t = line.replace(/^(titre|title)\s*:\s*/i, '').replace(/[*_`#"«»“”]/g, '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/[\s.!?;:,…-]+$/, '').trim()
  if (!t) return null
  return t.length > 60 ? t.slice(0, 60).replace(/\s+\S*$/, '') || t.slice(0, 60) : t
}
// Pas d'exemple de titre dans la consigne : un petit modele les recopie (« Palette du lobby » a donne « Lobby : ajouter au mauvais »).
const titlePrompt = (message: string) => `Voici le premier message d'un utilisateur a un assistant qui developpe son jeu Roblox. Ecris le titre de cette conversation : 2 a 6 mots en francais qui resument le SUJET de la demande, comme le nom d'une tache. Reponds uniquement par le titre, sans guillemets, sans ponctuation finale, sans outil.

Message :
"""
${message.slice(0, 2000).replace(/"""/g, '"')}
"""`
/** Branche renvoyee par le Host : un nom de branche git sur, sinon ignore. */
const BRANCH_OK = (b: string) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(b) && !b.includes('..') && !b.includes('//') && !b.endsWith('/') && !b.endsWith('.lock')

const reserve = (dir: string) => { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }) }

/** Commits de la branche absents de GitHub (d'apres le dernier fetch). Branche supprimee de GitHub apres un push : 0, elle n'est pas recreee sans nouveau travail. */
async function unpushedCommits(git: (args: string[]) => Promise<string>, branch: string): Promise<number> {
  const [upstream, track = ''] = (await git(['for-each-ref', '--format=%(upstream)%09%(upstream:track)', `refs/heads/${branch}`])).trim().split('\t')
  if (upstream && track === '[gone]') return 0
  return Number((await git(['rev-list', '--count', 'HEAD', '--not', ...(upstream ? [upstream] : ['--remotes=origin'])])).trim()) || 0
}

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
      const provider = (field(ctx.payload, 'provider') || 'claude') as Provider
      if (provider !== 'claude' && provider !== 'codex') throw new GitError('IA inconnue.')
      const aiName = provider === 'codex' ? 'Codex' : 'Claude'
      const effort = field(ctx.payload, 'effort')
      if (effort !== undefined && effort !== null && effort !== '' && !effortOk(provider, effort)) throw new GitError('Niveau d\'effort invalide.')
      const model = field(ctx.payload, 'model')
      if (model !== undefined && model !== null && model !== '' && (typeof model !== 'string' || !MODEL.test(model))) throw new GitError('Modele invalide.')
      const push = field(ctx.payload, 'push') !== false
      const mode: AgentMode = field(ctx.payload, 'mode') === 'orchestrateur' ? 'orchestrateur' : 'executant'
      const checkMode = field(ctx.payload, 'checkMode') === true
      const prevTokens = field(ctx.payload, 'contextTokens')
      const relayNoteRaw = field(ctx.payload, 'relayNote')
      const relayNote = typeof relayNoteRaw === 'string' ? relayNoteRaw.slice(0, MAX_NOTE).trim() : ''
      // ce qui a ete coupe depuis la derniere reponse terminee (ecrit par le Host, voir interruptedNote dans host/src/chats.ts)
      const interruptedRaw = field(ctx.payload, 'interrupted')
      const interrupted = typeof interruptedRaw === 'string' ? interruptedRaw.slice(0, MAX_NOTE).trim() : ''
      const relayAt = o.relayTokens ?? envNum('AI_RELAY_TOKENS', RELAY_TOKENS)
      const maxTurns = o.maxTurns ?? envNum('AI_MAX_TURNS', 0)
      const maxBudget = o.maxBudgetUsd ?? envNum('AI_MAX_BUDGET_USD', 0)
      const p = chatPayload(ctx.payload)

      let report = async () => {} // pourcentages d'utilisation du compte, envoyes au Host meme si la reponse echoue (limite atteinte)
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

        // Codex : pour repondre (si c'est l'IA du chat), et pour generer des images quelle que soit l'IA
        const codexCli = o.codex === false ? null : (o.codex ?? { cmd: 'codex', args: [] })
        const codexFound = codexCli && (ctx.imageApi || provider === 'codex') ? await resolveCodex(codexCli) : null
        if (provider === 'codex' && !codexFound) throw new GitError('Le CLI « codex » ne repond pas sur ce Worker : installe-le, connecte-toi avec « codex login », ou choisis Claude pour ce chat.')
        // le compte choisi sur le site (sinon celui de cette machine) ; sans compte Codex utilisable, un chat Claude continue sans generation d'images
        const claudeAccount = provider === 'claude' ? await openClaude(ctx) : null
        const codexAccount = codexFound ? await openCodex(ctx).catch((e: unknown) => {
          if (provider === 'codex') throw e
          ctx.event('warn', `Generation d'images indisponible : ${e instanceof Error ? e.message : 'erreur'}`)
          return null
        }) : null
        let codexUsed = provider === 'codex'
        report = async () => { await claudeAccount?.report(); if (codexUsed && codexAccount) await reportCodex(ctx, codexAccount, codexFound!.cli) }
        // petites questions sans outil (classement, nom du chat) : a l'IA du chat, pour ne pas dependre de l'autre
        const ask = async (text: string, c: Pick<JobContext, 'signal'>): Promise<string> => provider === 'codex'
          ? (await runCodex({ cli: codexFound!.cli, cwd, prompt: text, model: process.env.AI_CODEX_TITLE_MODEL || codexHelperModel(), effort: 'low', oneShot: true, timeoutMs: 60_000, account: codexAccount! }, c)).text
          : parseClaudeOutput(await runClaude(claude.cmd, [...claude.args, '-p', '--output-format', 'json', '--model', process.env.AI_TITLE_MODEL || 'haiku', '--max-turns', '1'], cwd, text, c, 60_000, undefined, claudeAccount!)).text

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

        // 1 bis bis. verification du mode : un petit modele classe la demande (simple ou grosse), en meme temps que le choix du nom ; si elle ne correspond pas
        // au mode du chat, rien n'est lance : le Host pose la question a l'utilisateur, qui garde la decision (la meme demande est relancee sans verification).
        const triage = checkMode && prompt.trim().length >= TRIAGE_MIN_CHARS
          ? (o.classify ?? (async (m, c) => parseTriage(await ask(triagePrompt(m), c))))(prompt, ctx)
            .catch((e: unknown) => { if (e instanceof JobCancelled || ctx.signal.aborted) throw e; ctx.event('warn', `Classement de la demande impossible (${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}) : le mode choisi est garde.`); return null })
          : Promise.resolve(null)
        // une annulation pendant le choix du nom sort avant « await triage » : sans ceci, le rejet du classement n'est lu par personne et Node arrete tout le Worker
        triage.catch(() => {})

        // 1 ter. premier message : l'IA nomme le chat (titre a gauche, et nom de la branche, qui n'est pas encore ouverte). Un echec garde le titre provisoire.
        if (field(ctx.payload, 'nameChat') === true && ctx.chatTitleApi) {
          ctx.event('info', 'Choix du nom du chat…')
          try {
            const name = await (o.nameChat ?? (async (m, c) => cleanTitle(await ask(titlePrompt(m), c))))(prompt, ctx)
            if (name) {
              const r = await ctx.chatTitleApi(name)
              if (p.project && BRANCH_OK(r.branch)) p.project.branch = r.branch
              ctx.event('info', `Chat nomme : ${r.title}`)
            }
          } catch (e) {
            if (e instanceof JobCancelled || ctx.signal.aborted) throw e
            ctx.event('warn', `Nom du chat non choisi (${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}) : le titre provisoire reste.`)
          }
        }
        const verdict = await triage
        const suggested: AgentMode | null = verdict ? (verdict.complex ? 'orchestrateur' : 'executant') : null
        if (suggested && suggested !== mode) {
          ctx.event('info', `Demande ${verdict!.complex ? 'complexe' : 'simple'} : le mode ${suggested} est propose.`)
          return { text: '', chatId: p.chatId, modeCheck: { chosen: mode, suggested, reason: verdict!.reason } }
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

        // 3. l'IA, avec des droits limites et NOS outils (capture d'UI, acces au projet) a l'exclusion de tout autre serveur d'outils de la machine
        const dir = mkdtempSync(join(tmpdir(), 'rpm-claude-'))
        const software3d = software3dOf(field(ctx.payload, 'software3d')) // reglage « Default 3D software » du compte
        const pluginDir = o.pluginDir ?? join(WORKER_DIR, '..', 'ui-framework', 'plugin')
        // contexte du projet (boards) : l'arborescence va dans le bloc de contexte. Meme sans depot GitHub (p.project est alors nul) : le Host retrouve le projet par le chat
        const boardInfo = ctx.boardApi ? await ctx.boardApi.list().catch((e: unknown) => { ctx.event('warn', `Contexte du projet indisponible : ${e instanceof Error ? e.message.slice(0, 120) : 'erreur'}`); return null }) : null
        const boards = ctx.boardApi && boardInfo ? boardTools({ ctx, api: ctx.boardApi, atelier: cwd }) : []
        // generation d'images : seulement si Codex est installe sur ce Worker
        const imagesOn = !!codexFound && !!codexAccount && !!ctx.imageApi
        if (codexCli && ctx.imageApi && !codexFound) ctx.event('warn', "Generation d'images indisponible : le CLI « codex » ne repond pas sur ce Worker (installe-le, connecte-toi avec « codex login », puis relance le Worker).")
        const modelSync = ctx.modelSink ? new ModelSync(cwd, ctx.modelSink, ctx.event) : undefined
        // places de test : seulement pour un chat rattache a un projet ; une place laissee en travail est liberee en fin de tour (le Host la commite dans RoGit)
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
        const session = await toolServer.register([...chat, ...(provider === 'codex' && p.project ? [gitTool(state)] : []), ...modelTools({ ctx, atelier: cwd, defaultSoftware: software3d, find: async (title) => (ctx.modelsApi ? parseModels(await ctx.modelsApi.search({ query: title })) : []) }), ...modelPublishTools({ ctx, api: ctx.modelsApi, sync: modelSync, atelier: cwd }), ...boards, ...(imagesOn ? imageTools({ ctx, atelier: cwd, codex: codexFound!.cli, account: codexAccount!, onGenerate: () => { codexUsed = true } }) : []), ...(ctx.meshyApi ? meshyTools({ ctx, atelier: cwd, sync: modelSync }) : []), ...(ctx.soundApi ? soundTools({ ctx, api: ctx.soundApi }) : []), ...libraryTools({ ctx, atelier: cwd, project: () => ({ open: state.branchOpen, dir: paths && state.branchOpen ? paths.worktree : null }) }), ...(places ? places.tools : []), ...studio], ctx.signal)
        let result: ClaudeResult
        let contextHash = ''
        let contextSent = true
        let previews: PreviewResult[] = []
        let models: ModelResult[] = []
        let fixed = false
        let relay: string | null = null
        try {
          const settings = join(dir, 'settings.json')
          // `git` : pour Codex seulement (Claude lance git lui-meme, voir DEFAULT_ALLOW)
          const ourTools = [...TOOL_ALLOW, ...(provider === 'codex' && p.project ? ['mcp__rpm__git'] : []), ...studio.map((t) => `mcp__rpm__${t.name}`)]
          writeFileSync(settings, JSON.stringify({ permissions: { allow: [...(o.allow ?? DEFAULT_ALLOW), ...ourTools], deny: o.deny ?? DEFAULT_DENY } }))
          const mcp = join(dir, 'mcp.json')
          writeFileSync(mcp, JSON.stringify({ mcpServers: { rpm: { type: 'http', url: session.url, headers: { Authorization: `Bearer ${session.token}` } } } }), { mode: 0o600 })
          if (provider === 'codex' && (maxTurns > 0 || maxBudget > 0)) ctx.event('warn', 'AI_MAX_TURNS et AI_MAX_BUDGET_USD ne s\'appliquent pas a Codex : cette reponse n\'a pas de plafond.')
          // La conversation est annoncee au Host des que l'IA y travaille, pas seulement a la fin : un tour coupe (arret, limite, panne) reste ainsi dans la conversation
          // que le message suivant reprend. Pas avant : une IA qui refuse de demarrer ne doit pas remplacer la conversation precedente.
          let conversation = typeof sessionId === 'string' ? sessionId : null
          let working = false
          const announce = () => { if (working && conversation) ctx.session?.({ provider, sessionId: conversation, contextHash, contextSent, branch: state.branchOpen }) }
          const follow = (id: unknown, works: boolean) => {
            if (typeof id === 'string' && SESSION_ID.test(id)) conversation = id
            if (works && !working) { working = true; announce() }
          }
          state.onBranchOpen = announce
          const codexTurn = async (text: string, resume: string | null): Promise<ClaudeResult> => {
            const r = await runCodex({
              cli: codexFound!.cli, cwd, prompt: text, model: model as string | null, effort: effort as string | null, resume, timeoutMs: o.timeoutMs ?? 0, account: codexAccount!,
              writable: paths ? [paths.worktree] : [], gitDirs: [cwd, ...(paths ? [paths.worktree, paths.repo] : [])],
              tools: { url: session.url, token: session.token, names: ourTools.map((t) => t.replace('mcp__rpm__', '')) },
              onEvent: (obj) => { const j = obj as { type?: string; thread_id?: unknown }; follow(j.thread_id, !!j.type?.startsWith('item.')); for (const s of describeCodexEvent(obj, (name, input) => toolSummary(name, input, cwd))) ctx.event('info', s.text, s.kind) },
            }, ctx)
            return { text: r.text.slice(0, MAX_TEXT), sessionId: r.sessionId, costUsd: null, durationMs: r.durationMs, turns: null, contextTokens: r.contextTokens }
          }
          const turn = async (text: string, resume: string | null, extra?: string[]) => {
            if (provider === 'codex') return codexTurn(text, resume)
            const args = [...claude.args, '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--settings', settings,
              '--mcp-config', mcp, '--strict-mcp-config']
            for (const d of paths ? [paths.worktree, paths.repo] : []) args.push('--add-dir', d)
            if (existsSync(join(pluginDir, '.claude-plugin', 'plugin.json'))) args.push('--plugin-dir', pluginDir)
            if (resume) args.push('--resume', resume)
            if (model) args.push('--model', model as string)
            if (effort) args.push('--effort', effort as string)
            if (maxTurns > 0 && !extra?.includes('--max-turns')) args.push('--max-turns', String(Math.floor(maxTurns)))
            if (maxBudget > 0) args.push('--max-budget-usd', String(maxBudget))
            if (extra) args.push(...extra)
            let lastText = ''
            let tokens: number | null = null
            const parsed = parseClaudeOutput(await runClaude(claude.cmd, args, cwd, text, ctx, o.timeoutMs ?? 0, (obj) => {
              // « <synthetic> » : message ecrit par le CLI lui-meme (limite atteinte...), l'IA n'a pas travaille
              const j = obj as { type?: string; session_id?: unknown; message?: { model?: unknown } }
              follow(j.session_id, j.type === 'assistant' && j.message?.model !== '<synthetic>')
              tokens = contextTokensOf(obj) ?? tokens
              for (const s of describeStreamEvent(obj, cwd)) { ctx.event('info', s.text, s.kind); if (s.kind === 'text') lastText = s.text }
            }, claudeAccount!))
            if (parsed.limit && !parsed.text) parsed.text = lastText // un plafond ne laisse pas de resultat final : on garde ce que l'IA avait deja ecrit
            parsed.contextTokens = tokens
            return parsed
          }
          const context = () => contextBlock({ atelier: cwd, project: p.project, reference: paths?.repo ?? null, worktree: paths?.worktree ?? null, open: state.branchOpen, boards: boardInfo, images: imagesOn, meshy: !!ctx.meshyApi, sounds: !!ctx.soundApi, mode, software3d, codexSkills: provider === 'codex' ? join(pluginDir, 'skills') : null })
          const build = (text: string) => {
            if (!ctx.uploadPreview) return Promise.resolve([] as PreviewResult[])
            const roots = { project: paths ? (state.branchOpen ? paths.worktree : state.referenceReady ? paths.repo : undefined) : undefined, sandbox: cwd }
            return buildPreviews(text, { project: roots.project, sandbox: roots.sandbox, emulatorDir: o.emulatorDir, images: join(cwd, '_library'), upload: ctx.uploadPreview, signal: ctx.signal, event: ctx.event })
          }
          ctx.event('info', sessionId ? `${aiName} reprend la conversation…` : `${aiName} demarre…`)
          // Le contexte (regles, atelier, branche : ~900 tokens) n'est envoye que s'il a change, au demarrage d'une conversation, ou tous les CONTEXT_REFRESH messages :
          // la conversation Claude le garde en memoire, le renvoyer a chaque message le ferait s'accumuler dans l'historique.
          const contextText = context()
          contextHash = createHash('sha1').update(contextText).digest('hex').slice(0, 16)
          const previousHash = field(ctx.payload, 'contextHash')
          const age = field(ctx.payload, 'contextAge')
          contextSent = !sessionId || previousHash !== contextHash || typeof age !== 'number' || age >= CONTEXT_REFRESH
          // apres un relais : la conversation neuve repart du compte rendu laisse par la precedente
          const relayBlock = !sessionId && relayNote ? `[Relais de la conversation precedente]\n${relayNote}\n\n` : ''
          const interruptedBlock = interrupted ? `[Reponse interrompue]\n${interrupted}\n\n` : ''
          const notes = relayBlock + interruptedBlock
          // orchestrateur : ses sous-agents ne voient pas la conversation ; ils lisent les regles du chat dans l'atelier
          if (mode === 'orchestrateur') { mkdirSync(join(cwd, '_rpm'), { recursive: true }); writeFileSync(join(cwd, '_rpm', 'contexte.md'), subagentContext(contextText)) }
          if (relayBlock) ctx.event('info', 'Conversation neuve : elle repart du compte rendu de relais.')
          if (interrupted) ctx.event('info', "L'IA est prevenue que la reponse precedente a ete coupee, et de ce qui etait deja fait.")
          result = await turn((contextSent ? contextText : '[Demande]\n') + notes + attachmentsBlock(delivered) + (notes ? `[Message actuel de l'utilisateur]\n` : '') + prompt, sessionId as string | null)
          if (result.limit) result.text = `${result.text ? `${result.text}\n\n` : ''}⚠️ ${result.limit === 'turns' ? `Limite de ${maxTurns} tours atteinte` : `Plafond de ${maxBudget} $ atteint`} : je me suis arrete ici pour controler la consommation. Ecris « continue » pour poursuivre (le travail deja fait est conserve).`
          previews = await build(result.text)
          if (modelSync) models = await uploadModels(result.text, modelSync, ctx.event)
          const problems = result.limit ? '' : fixRequest(previews)
          if (problems && result.sessionId && (o.fixRounds ?? 1) > 0) {
            ctx.event('info', "Un apercu pose probleme : l'IA le corrige…")
            const first = result
            result = await turn(`[Retour automatique]\nLes apercus demandes ont ces problemes :\n${problems}\nCorrige la story (ou les composants), verifie avec ui_preview, puis montre-la de nouveau avec un bloc rpm-ui.`, first.sessionId)
            result = { ...result, sessionId: result.sessionId ?? first.sessionId, costUsd: addCost(first.costUsd, result.costUsd), durationMs: (first.durationMs ?? 0) + (result.durationMs ?? 0), turns: (first.turns ?? 0) + (result.turns ?? 0) }
            previews = await build(result.text)
            fixed = true
          }
          // relais : au-dela du seuil, la conversation (dont le cache est encore chaud) est resumee ; le message suivant repart d'un contexte neuf avec ce resume
          const size = result.contextTokens ?? (typeof prevTokens === 'number' ? prevTokens : 0)
          if (relayAt > 0 && size >= relayAt && result.sessionId && !ctx.signal.aborted) {
            ctx.event('info', `Contexte de ${Math.round(size / 1000)}k tokens : resume de la conversation pour repartir d'un contexte neuf…`)
            try {
              const r = await turn(relayPrompt(size), result.sessionId, ['--max-turns', '4'])
              const note = r.text.trim()
              if (note) { relay = note.slice(0, 6000); ctx.event('info', 'Conversation relayee : la prochaine reponse repartira de ce resume.') }
              result = { ...result, costUsd: addCost(result.costUsd, r.costUsd), durationMs: (result.durationMs ?? 0) + (r.durationMs ?? 0) }
            } catch (e) {
              if (e instanceof JobCancelled || ctx.signal.aborted) throw e
              ctx.event('warn', `Relais impossible (${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}) : la conversation continue telle quelle.`)
            }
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
        let leftover = 0
        let pushed = false
        let pushError: string | null = null
        let head: string | null = null
        if (p.project && state.branchOpen) {
          const { slug, branch } = p.project
          const git = (args: string[]) => o.git.exec(slug, branch, args, ctx)
          // une fusion de la branche principale (project sync_main) laissee en cours : terminee si les conflits sont resolus, sinon annulee
          // (jamais de marqueur de conflit commite par le commit automatique ci-dessous)
          const merge = await o.git.finishMerge(slug, branch, ctx, provider === 'codex' ? GIT_SAFE : undefined).catch((e: unknown) => { if (e instanceof JobCancelled) throw e; return { state: 'none' as const, files: [] as string[] } })
          if (merge.state === 'aborted') ctx.event('warn', `Fusion de la branche principale annulee : conflits non resolus dans ${merge.files.slice(0, 5).join(', ')}${merge.files.length > 5 ? '…' : ''}. Demande a l'IA de relancer la synchronisation.`)
          else if (merge.state === 'committed') ctx.event('info', 'Fusion de la branche principale terminee (conflits resolus).')
          const status = ['status', '--porcelain', '--ignore-submodules=dirty']
          const dirty = (await git(status)).trim()
          // commit des oublis ; celui de Codex porte le debut de la demande, et passe par agentGit (ni hook ni depot imbrique, voir git-tool.ts)
          const commitMessage = provider === 'codex' ? clip(prompt.trim().split('\n')[0].replace(/[\u0000-\u001f]/g, ' '), 72) : 'Modifications de la conversation IA (non commitees par l\'IA)'
          if (dirty) {
            try {
              if (provider === 'codex') {
                await agentGit(o.git, slug, branch, ['add', '-A'], ctx).catch((e: unknown) => { if (e instanceof JobCancelled) throw e; ctx.event('warn', e instanceof Error ? e.message : String(e)) })
                await agentGit(o.git, slug, branch, ['commit', '-q', '-m', commitMessage], ctx)
              } else {
                await git(['add', '-A'])
                await git(['-c', 'user.name=RPM Worker', '-c', 'user.email=worker@rpm.local', 'commit', '-q', '-m', commitMessage])
              }
            } catch { /* rien a commiter ou configuration git manquante : on garde les modifications telles quelles */ }
          }
          head = (await git(['rev-parse', 'HEAD'])).trim()
          const start = state.startHead ?? head
          const changed = head !== start
          const range = `${start}..${head}`
          commits = changed ? (await git(['log', '--first-parent', '--format=%h %s', '-n', '30', range])).split('\n').filter(Boolean) : []
          diffStat = changed ? (await git(['diff', '--stat', range])).trim().slice(0, 4000) : ''
          diff = changed ? (await git(['diff', range])).slice(0, MAX_DIFF) : ''
          leftover = (await git(status)).split('\n').filter(Boolean).length
          // commits d'une reponse coupee (arret, limite, panne) : deja la au debut de ce tour, donc invisibles pour `changed`, mais jamais pousses
          const waiting = push && !changed ? await unpushedCommits(git, branch) : 0
          if (waiting) ctx.event('info', `${waiting} commit(s) d'une reponse precedente ne sont pas encore sur GitHub : envoi de la branche.`)
          if (push && (changed || waiting)) {
            try { await o.git.handlers['git.push']({ ...ctx, payload: { project: slug, branch, token: field(ctx.payload, 'token') } }); pushed = true }
            catch (e) { if (e instanceof JobCancelled) throw e; pushError = e instanceof Error ? e.message.slice(0, 400) : String(e) }
          }
        }
        return {
          text: result.text, provider, sessionId: result.sessionId, costUsd: result.costUsd, durationMs: result.durationMs, turns: result.turns,
          limit: result.limit ?? null, contextHash, contextSent, models, mode, contextTokens: result.contextTokens ?? null, relay,
          chatId: p.chatId, project: p.project?.slug ?? null,
          // la branche n'existe (pour l'utilisateur) qu'une fois ouverte ; `branchOpened` : ouverte pendant CE tour
          branch: state.branchOpen ? p.project!.branch : null, branchOpened: state.branchOpen && !p.project?.open, atelierSeeded: atelier.seeded,
          head: head ? head.slice(0, 8) : null, commits, diffStat, diff, leftoverFiles: leftover, pushed, pushError,
          previews: previews.map((r) => ({ n: r.n, title: r.title, file: r.file, viewport: r.viewport, root: r.root, ok: r.ok, error: r.error, previewId: r.previewId, nodes: r.nodes, errors: r.errors, missing: r.missing })), previewFixed: fixed,
        }
      }
      try { return await o.git.withAtelier(p.chatId, () => (p.project ? o.git.withProject(p.project.slug, work) : work())) } finally { await report() }
    },
  }
}
