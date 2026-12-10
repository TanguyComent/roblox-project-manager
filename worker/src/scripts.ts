// Scripts npm des projets (template multi-places) : « npm run createPlace -- <nom> <port> », « npm run dev -- <nom> »...
// Ils appellent « sh ./bin/....sh » : sous Windows, sh vient de Git (Git\usr\bin ou Git\bin), qui n'est pas toujours dans le PATH des programmes.
// On l'y ajoute pour ces scripts. Les arguments passes ici sont des valeurs verifiees (noms d'emplacements, ports) : npm passe par un shell.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { JobCancelled, type JobContext } from './jobs.ts'

let cachedEnv: Promise<NodeJS.ProcessEnv> | null = null

/** Dossier contenant sh.exe (Git pour Windows) ; null si sh est deja dans le PATH ou introuvable. */
async function gitShDir(): Promise<string | null> {
  const inPath = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).some((d) => d && existsSync(join(d, 'sh.exe')))
  if (inPath) return null
  const execPath = await new Promise<string>((res) => execFile('git', ['--exec-path'], { windowsHide: true }, (e, out) => res(e ? '' : String(out).trim())))
  // ex. C:/Program Files/Git/mingw64/libexec/git-core -> C:/Program Files/Git
  const root = execPath ? dirname(dirname(dirname(execPath))) : 'C:\\Program Files\\Git'
  for (const d of [join(root, 'usr', 'bin'), join(root, 'bin')]) if (existsSync(join(d, 'sh.exe'))) return d
  return null
}

/** Environnement des scripts npm : PATH complete par le sh de Git sous Windows. */
export function scriptEnv(): Promise<NodeJS.ProcessEnv> {
  cachedEnv ??= (async () => {
    if (process.platform !== 'win32') return { ...process.env }
    const dir = await gitShDir()
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
    return dir ? { ...process.env, [key]: `${dir}${delimiter}${process.env[key] ?? ''}` } : { ...process.env }
  })()
  return cachedEnv
}

/** Le script npm `name` du package.json de `dir` (null s'il n'existe pas). */
export function npmScript(dir: string, name: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    const s = pkg.scripts?.[name]
    return typeof s === 'string' ? s : null
  } catch { return null }
}

const SAFE_ARG = /^[A-Za-z0-9._:-]{1,64}$/

/** Lance « npm <args> » dans `dir` (arguments surs uniquement) ; renvoie le processus, sans l'attendre. */
export async function spawnNpm(dir: string, args: string[]): Promise<ChildProcess> {
  for (const a of args) if (!SAFE_ARG.test(a) && a !== '--') throw new Error(`Argument refuse : ${a}`)
  return spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: dir, env: await scriptEnv(), shell: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Lance « npm <args> » et attend la fin ; leve une erreur avec la fin de la sortie si la commande echoue. */
export async function runNpm(dir: string, args: string[], ctx: Pick<JobContext, 'signal'>, timeoutMs = 600_000): Promise<string> {
  const child = await spawnNpm(dir, args)
  let out = ''
  const keep = (d: Buffer) => { out = (out + String(d)).slice(-4000) }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)
  const stop = () => { if (child.pid) void killTree(child.pid) }
  ctx.signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, timeoutMs)
  try {
    const code = await new Promise<number | null>((res, rej) => { child.on('error', rej); child.on('exit', res) })
    if (ctx.signal.aborted) throw new JobCancelled()
    if (code !== 0) throw new Error(`npm ${args.join(' ')} a echoue (code ${code}) : ${out.trim().slice(-600) || 'aucune sortie'}`)
    return out
  } finally { clearTimeout(timer); ctx.signal.removeEventListener('abort', stop) }
}

/** Arrete un processus et ses enfants (npm et sh lancent les vrais outils en sous-processus). */
export function killTree(pid: number): Promise<void> {
  return new Promise<void>((res) => {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('exit', () => res()).on('error', () => res())
    else { try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch { /* deja arrete */ } } res() }
  })
}

/** Lance un outil du projet (yarn...) avec le meme environnement que les scripts npm, et attend la fin. */
export async function runTool(cmd: 'yarn', dir: string, args: string[], ctx: Pick<JobContext, 'signal'>, timeoutMs = 600_000): Promise<string> {
  for (const a of args) if (!SAFE_ARG.test(a)) throw new Error(`Argument refuse : ${a}`)
  const child = spawn(process.platform === 'win32' ? `${cmd}.cmd` : cmd, args, { cwd: dir, env: await scriptEnv(), shell: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const keep = (d: Buffer) => { out = (out + String(d)).slice(-4000) }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)
  const stop = () => { if (child.pid) void killTree(child.pid) }
  ctx.signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, timeoutMs)
  try {
    const code = await new Promise<number | null>((res, rej) => { child.on('error', rej); child.on('exit', res) })
    if (ctx.signal.aborted) throw new JobCancelled()
    if (code !== 0) throw new Error(`${cmd} ${args.join(' ')} a echoue (code ${code}) : ${out.trim().slice(-600) || 'aucune sortie'}`)
    return out
  } finally { clearTimeout(timer); ctx.signal.removeEventListener('abort', stop) }
}
