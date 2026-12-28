// Generation d'images par Codex (CLI d'OpenAI, installe sur cette machine et connecte a ChatGPT) : `codex exec` demande a SON outil d'image integre (`image_gen`) de
// creer UNE image ; Codex l'ecrit dans <CODEX_HOME>/generated_images/<id du fil>/ et nous la lisons la. Rien n'est ecrit dans un projet : Codex tourne dans un dossier
// temporaire vide, avec un bac a sable en LECTURE SEULE (il n'a besoin ni d'ecrire des fichiers ni de lancer des programmes).
//
// L'outil integre exige un abonnement ChatGPT qui l'autorise (le plan gratuit ne l'a pas) : sans lui, Codex dessine « a la main » avec du code ; on le detecte (aucun fichier
// produit) et on le dit clairement. Le prompt passe par l'entree standard ; les autres arguments sont constants ou des chemins que nous avons crees.
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobCancelled } from './jobs.ts'

export interface CodexCli { cmd: string; args: string[] }
export const DEFAULT_CODEX: CodexCli = { cmd: 'codex', args: [] }
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_REFERENCES = 4
const TIMEOUT_MS = 8 * 60_000
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i

export class CodexError extends Error {}

export const codexHome = (env: NodeJS.ProcessEnv = process.env) => env.CODEX_HOME || join(homedir(), '.codex')

export function killTree(pid: number | undefined) {
  if (!pid) return
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
  else { try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* deja termine */ } } }
}

export const spawnOpts = (cli: CodexCli, cwd: string, env?: NodeJS.ProcessEnv) => {
  // Sous Windows, `codex` peut etre un script .cmd (npm) : il faut un shell. (Un chemin d'executable complet n'en a pas besoin.)
  const viaShell = process.platform === 'win32' && cli.cmd === 'codex'
  return { viaShell, opts: { cwd, env: env ?? process.env, shell: viaShell, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] } }
}
export const quote = (a: string, viaShell: boolean) => (viaShell && /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)

const availability = new Map<string, Promise<string | null>>()
/** Version de Codex si le CLI est installe et repond (sinon null). Un succes est memorise ; un echec ne l'est pas (installation ou PATH corriges ensuite). */
export function codexVersion(cli: CodexCli = DEFAULT_CODEX): Promise<string | null> {
  const key = `${cli.cmd}\0${cli.args.join('\0')}`
  let p = availability.get(key)
  if (!p) {
    p = new Promise<string | null>((resolve) => {
      const { viaShell, opts } = spawnOpts(cli, process.cwd())
      let out = ''
      try {
        const child = spawn(cli.cmd, [...cli.args, '--version'].map((a) => quote(a, viaShell)), { ...opts, detached: false })
        const t = setTimeout(() => { killTree(child.pid); resolve(null) }, 15_000)
        child.stdout.on('data', (d: Buffer) => { if (out.length < 2000) out += d.toString('utf8') })
        child.on('error', () => { clearTimeout(t); resolve(null) })
        child.on('close', (code) => { clearTimeout(t); resolve(code === 0 ? (/\d+(?:\.\d+)+/.exec(out)?.[0] ?? 'inconnue') : null) })
        child.stdin.on('error', () => {})
        child.stdin.end()
      } catch { resolve(null) }
    })
    availability.set(key, p)
    void p.then((v) => { if (v === null && availability.get(key) === p) availability.delete(key) })
  }
  return p
}

/** Emplacements habituels de l'executable quand `codex` n'est pas dans le PATH du Worker (lance depuis un autre contexte que ton terminal). */
export function codexCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const home = env.USERPROFILE ?? env.HOME ?? homedir()
  if (platform === 'win32') return [join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'), join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm', 'codex.cmd')]
  return [join(home, '.local', 'bin', 'codex'), join(home, '.npm-global', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex']
}

/** Le CLI Codex qui repond sur cette machine : celui demande, sinon un emplacement habituel ; null si aucun. */
export async function resolveCodex(cli: CodexCli = DEFAULT_CODEX): Promise<{ cli: CodexCli; version: string } | null> {
  const v = await codexVersion(cli)
  if (v) return { cli, version: v }
  if (cli.cmd !== DEFAULT_CODEX.cmd) return null
  for (const f of codexCandidates()) {
    if (!existsSync(f)) continue
    const alt = { cmd: f, args: cli.args }
    const av = await codexVersion(alt)
    if (av) return { cli: alt, version: av }
  }
  return null
}
/** Pour les tests : oublie les detections memorisees. */
export const forgetCodexDetection = () => availability.clear()

// Deux generations au plus en meme temps sur cette machine (chacune lance un processus Codex et consomme les limites d'usage de l'abonnement).
const MAX_PARALLEL = 2
let active = 0
const waiting: (() => void)[] = []
async function slot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw new JobCancelled()
  if (active >= MAX_PARALLEL) {
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal.removeEventListener('abort', cancel); resolve() }
      const cancel = () => { const i = waiting.indexOf(go); if (i >= 0) waiting.splice(i, 1); reject(new JobCancelled()) }
      waiting.push(go)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
  active++
  let done = false
  return () => { if (done) return; done = true; active--; waiting.shift()?.() }
}

/** La consigne donnee a Codex : une seule image, par son outil integre, sans code ni fichier. */
export function codexPrompt(request: string, o: { transparent?: boolean; references?: number }): string {
  return [
    'Use your built-in image_gen tool to generate exactly ONE image for the request below.',
    'Never draw the image with code or scripts and never write or edit files: only call image_gen. If image_gen is not available, say so in one sentence and stop.',
    o.references ? `The attached image(s) are visual references: follow their style, subject or composition as the request says.` : '',
    o.transparent ? 'The background must be transparent (keep the generated alpha channel).' : '',
    'When the image is generated, answer with one short sentence.',
    '',
    'REQUEST:',
    request,
  ].filter(Boolean).join('\n')
}

export interface GenerateOptions {
  prompt: string
  transparent?: boolean
  /** Chemins d'images de reference (fichiers de l'atelier, deja verifies par l'appelant). */
  references?: string[]
  signal: AbortSignal
  cli?: CodexCli
  home?: string
  /** Environnement de Codex (compte choisi sur le site) ; par defaut celui du Worker. */
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}
export interface Generated { data: Buffer; mime: string; summary: string }

const mimeOf = (b: Buffer) => (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b.length > 3 && b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp' : null)

/** Genere UNE image avec Codex. Leve CodexError (message pour l'IA) ou JobCancelled. */
export async function generateImage(o: GenerateOptions): Promise<Generated> {
  const cli = o.cli ?? DEFAULT_CODEX
  const home = o.home ?? codexHome()
  const release = await slot(o.signal)
  const work = mkdtempSync(join(tmpdir(), 'rpm-codex-'))
  let threadDir: string | null = null
  try {
    const args = [...cli.args, 'exec', '--json', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-C', work]
    for (const r of (o.references ?? []).slice(0, MAX_REFERENCES)) args.push('-i', r)
    args.push('-')
    const { viaShell, opts } = spawnOpts(cli, work, o.env)
    const started = Date.now()
    const run = await new Promise<{ threadId: string | null; message: string; failure: string }>((resolve, reject) => {
      let threadId: string | null = null
      let message = ''
      let failure = ''
      let err = ''
      let pending = ''
      let settled = false
      const child = spawn(cli.cmd, args.map((a) => quote(a, viaShell)), opts)
      const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); o.signal.removeEventListener('abort', onAbort); fn() }
      const onAbort = () => { killTree(child.pid); finish(() => reject(new JobCancelled())) }
      const timer = setTimeout(() => { killTree(child.pid); finish(() => reject(new CodexError(`Codex n'a pas termine en ${Math.round((o.timeoutMs ?? TIMEOUT_MS) / 60000)} min : interrompu.`))) }, o.timeoutMs ?? TIMEOUT_MS)
      o.signal.addEventListener('abort', onAbort, { once: true })
      const line = (l: string) => {
        const t = l.trim()
        if (!t.startsWith('{')) return
        try {
          const j = JSON.parse(t) as { type?: string; thread_id?: unknown; item?: { type?: string; text?: unknown }; message?: unknown; error?: { message?: unknown } }
          if (j.type === 'thread.started' && typeof j.thread_id === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(j.thread_id)) threadId = j.thread_id
          else if (j.type === 'item.completed' && j.item?.type === 'agent_message' && typeof j.item.text === 'string') message = j.item.text.slice(0, 600)
          else if ((j.type === 'error' || j.type === 'turn.failed') && !failure) failure = String(typeof j.message === 'string' ? j.message : j.error?.message ?? '').slice(0, 400)
        } catch { /* ligne partielle ou illisible */ }
      }
      child.stdout.on('data', (d: Buffer) => { pending += d.toString('utf8'); const ls = pending.split('\n'); pending = ls.pop() ?? ''; if (pending.length > 1_000_000) pending = ''; for (const l of ls) line(l) })
      child.stderr.on('data', (d: Buffer) => { if (err.length < 4000) err += d.toString('utf8') })
      child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new CodexError(e.code === 'ENOENT' ? "Le CLI « codex » est introuvable sur cette machine." : `Impossible de lancer Codex : ${e.message}`))))
      child.on('close', (code) => finish(() => { line(pending); if (code !== 0 && !threadId) reject(new CodexError(`Codex s'est arrete avec le code ${code} : ${(failure || err).trim().slice(0, 400)}`)); else resolve({ threadId, message, failure }) }))
      child.stdin.on('error', () => {})
      child.stdin.end(codexPrompt(o.prompt, { transparent: o.transparent, references: (o.references ?? []).length }))
    })
    if (o.signal.aborted) throw new JobCancelled()
    // les fichiers produits : dans le dossier de CE fil ; a defaut (fil inconnu), tout fichier recent du dossier des images generees
    const root = join(home, 'generated_images')
    const candidates: string[] = []
    const scan = (d: string) => { try { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isFile() && IMAGE_EXT.test(e.name) && statSync(p).mtimeMs >= started - 2000) candidates.push(p) } } catch { /* absent */ } }
    if (run.threadId) { threadDir = join(root, run.threadId); scan(threadDir) }
    else if (existsSync(root)) for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory()) scan(join(root, e.name))
    candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    for (const f of candidates) {
      const size = statSync(f).size
      if (size > MAX_IMAGE_BYTES) continue
      const data = readFileSync(f)
      const mime = mimeOf(data)
      if (mime) return { data, mime, summary: run.message }
    }
    throw new CodexError(`Codex n'a produit aucune image${run.message ? ` (il repond : « ${run.message.slice(0, 200)} »)` : ''}${run.failure ? ` : ${run.failure}` : ''}. `
      + "Causes frequentes : l'abonnement ChatGPT n'autorise pas la generation d'images dans Codex, la limite d'usage est atteinte, ou la demande a ete refusee. Dis-le a l'utilisateur au lieu de dessiner l'image toi-meme.")
  } finally {
    release()
    // (un processus tue peut tenir encore son dossier quelques instants sous Windows : le nettoyage ne doit jamais masquer le vrai resultat)
    const clean = (p: string) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* nettoye plus tard par le systeme */ } }
    clean(work)
    if (threadDir) clean(threadDir) // notre copie suffit : on ne laisse pas les images s'accumuler dans le dossier de Codex
  }
}
