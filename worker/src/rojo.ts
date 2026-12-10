// Rojo pour les places de test, sur la machine du Worker :
//   - le plugin Rojo patche (worker/rojo-bridge/RojoRPM-<version>.rbxm, voir son README) est copie dans les plugins de Studio avant de l'ouvrir ;
//   - « rojo serve » tourne dans le dossier de la branche du chat, sur un port libre, le temps de la reservation ;
//   - le Worker connecte le Studio de la place a ce serveur en appelant CoreGui.RpmRojoBridge via execute_luau (aucune boucle dans le plugin).
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { WORKER_DIR } from './config.ts'

// --- plugin ----------------------------------------------------------------------------------------------------------------------------
export const ROJO_BRIDGE_DIR = join(WORKER_DIR, 'rojo-bridge')
export const PLUGIN_FILE = 'RojoManagedPlugin.rbxm' // le nom de « rojo plugin install » : jamais deux Rojo a la fois
export const BACKUP_SUFFIX = '.rpm-backup'

export interface RojoPluginPaths { bundledDir: string; pluginsDir: string }

/** Ou se trouvent le plugin patche du depot et les plugins de Studio ; null si Studio n'a pas de dossier de plugins connu (pas Windows). */
export function rojoPluginPaths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): RojoPluginPaths | null {
  if (platform !== 'win32' || !env.LOCALAPPDATA) return null
  return { bundledDir: ROJO_BRIDGE_DIR, pluginsDir: join(env.LOCALAPPDATA, 'Roblox', 'Plugins') }
}

/** Version du plugin patche livre avec le Worker (RojoRPM-<version>.rbxm), ou null. */
export function bundledRojoVersion(bundledDir: string = ROJO_BRIDGE_DIR): string | null {
  const f = existsSync(bundledDir) ? readdirSync(bundledDir).filter((x) => /^RojoRPM-.+\.rbxm$/.test(x)).sort().at(-1) : undefined
  return f ? /^RojoRPM-(.+)\.rbxm$/.exec(f)![1] : null
}

/**
 * Le plugin et « rojo serve » doivent parler la meme version : Rojo 7.7.1 lit les reponses du serveur en MessagePack, un serveur plus ancien (7.7.0-rc.1)
 * repond en JSON, et le plugin echoue avec « attempt to index number with 'protocolVersion' » (le « { » du JSON lu comme l'entier 123). Verifie le
 * 2026-12-08. On exige donc la meme version majeure.mineure.correctif, pre-version comprise.
 */
export const rojoVersionsMatch = (server: string, plugin: string) => server.trim().replace(/^v/, '') === plugin.trim().replace(/^v/, '')

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

/**
 * Installe le plugin patche s'il n'est pas deja en place. Le plugin d'origine est garde une fois (.rpm-backup).
 * Renvoie ce qui a ete fait ; les Studio deja ouverts gardent leur plugin, seuls les prochains chargent le nouveau.
 */
export function ensureRojoPlugin(p: RojoPluginPaths): { status: 'installed' | 'up-to-date' | 'missing'; version: string | null } {
  const bundled = existsSync(p.bundledDir) ? readdirSync(p.bundledDir).filter((f) => /^RojoRPM-.+\.rbxm$/.test(f)).sort().at(-1) : undefined
  if (!bundled) return { status: 'missing', version: null }
  const version = /^RojoRPM-(.+)\.rbxm$/.exec(bundled)![1]
  const source = join(p.bundledDir, bundled)
  const target = join(p.pluginsDir, PLUGIN_FILE)
  if (existsSync(target) && sha(target) === sha(source)) return { status: 'up-to-date', version }
  mkdirSync(p.pluginsDir, { recursive: true })
  if (existsSync(target) && !existsSync(target + BACKUP_SUFFIX)) copyFileSync(target, target + BACKUP_SUFFIX)
  copyFileSync(source, target)
  return { status: 'installed', version }
}

// --- rojo serve ------------------------------------------------------------------------------------------------------------------------
/** Le projet Rojo d'un dossier : default.project.json, sinon le seul *.project.json a sa racine. */
export function findRojoProject(dir: string): string | null {
  if (existsSync(join(dir, 'default.project.json'))) return 'default.project.json'
  const all = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.project.json')) : []
  return all.length === 1 ? all[0] : null
}

/** Un port local libre (le systeme en choisit un). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.unref()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => { const a = s.address(); const port = typeof a === 'object' && a ? a.port : 0; s.close(() => resolve(port)) })
  })
}

export interface RojoServer { port: number; project: string; stop(): Promise<void>; /** Version de rojo qui sert (« rojo --version » dans le dossier), ou null. */ version?: string | null }

export interface ServeOptions {
  /** Commande rojo (par defaut « rojo » : l'outil du projet, via aftman/rokit, d'apres le dossier). */
  cmd?: string
  fetchImpl?: typeof fetch
  readyTimeoutMs?: number
  spawnImpl?: typeof spawn
}

/** Lance « rojo serve » dans `dir` et attend qu'il reponde. */
export async function serveRojo(dir: string, o: ServeOptions & { project?: string | null } = {}): Promise<RojoServer> {
  // le projet d'un emplacement (places/<nom>/<nom>.project.json), sinon celui de la racine
  const project = o.project ?? findRojoProject(dir)
  if (!project) throw new Error("aucun projet Rojo a la racine de la branche (default.project.json ou un seul *.project.json)")
  if (!/^[\w./-]{1,200}\.project\.json$/.test(project) || project.includes('..') || !existsSync(join(dir, project))) throw new Error(`projet Rojo introuvable sur la branche : ${project}`)
  const port = await freePort()
  // la version du rojo du projet (aftman / rokit d'apres le dossier) : comparee a celle du plugin si la connexion echoue
  const version = o.spawnImpl ? null : await new Promise<string | null>((res) => execFile(o.cmd ?? 'rojo', ['--version'], { cwd: dir, windowsHide: true, timeout: 15_000 }, (e, out) => res(e ? null : /Rojo\s+(\S+)/i.exec(String(out))?.[1] ?? null)))
  const doSpawn = o.spawnImpl ?? spawn
  const child: ChildProcess = doSpawn(o.cmd ?? 'rojo', ['serve', project, '--port', String(port)], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const keep = (d: Buffer | string) => { output = (output + String(d)).slice(-2000) }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)
  let exited: string | null = null
  child.on('error', (e) => { exited = e.message })
  child.on('exit', (code) => { exited ??= `code ${code}` })

  const stop = async () => {
    if (child.exitCode !== null || !child.pid) return
    // aftman / rokit lancent le vrai rojo en sous-processus : on arrete tout l'arbre
    if (process.platform === 'win32') await new Promise<void>((res) => spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('exit', () => res()).on('error', () => res()))
    else child.kill('SIGTERM')
  }

  const doFetch = o.fetchImpl ?? fetch
  const deadline = Date.now() + (o.readyTimeoutMs ?? 60_000)
  while (Date.now() < deadline) {
    if (exited) throw new Error(`rojo serve s'est arrete (${exited}) : ${output.trim().slice(-400) || 'aucune sortie'}`)
    try {
      const res = await doFetch(`http://127.0.0.1:${port}/api/rojo`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return { port, project, stop, version }
    } catch { /* pas encore pret */ }
    await new Promise((r) => setTimeout(r, 500))
  }
  await stop()
  throw new Error(`rojo serve ne repond pas apres ${Math.round((o.readyTimeoutMs ?? 60_000) / 1000)} s : ${output.trim().slice(-400) || 'aucune sortie'}`)
}

// --- connexion de Studio ---------------------------------------------------------------------------------------------------------------
export interface RojoStatus { status: string; port: string; projectName: string | null; error: string | null }

/** Code Luau qui appelle le bridge du plugin (execute_luau) ; le resultat est un JSON, ou « ERR: ... ». */
export function bridgeCode(command: 'connect' | 'disconnect' | 'status', port?: number): string {
  if (command === 'connect' && !(Number.isInteger(port) && port! > 0 && port! < 65536)) throw new Error('Port invalide.')
  const args = command === 'connect' ? `, ${port}` : ''
  return `local bridge = game:GetService("CoreGui"):WaitForChild("RpmRojoBridge", 20)
if not bridge then return "ERR:bridge" end
local ok, result = pcall(bridge.Invoke, bridge, "${command}"${args})
if not ok then return "ERR:" .. tostring(result) end
return game:GetService("HttpService"):JSONEncode(result)`
}

/** Lit la reponse du bridge. */
export function parseBridge(text: string): RojoStatus {
  if (text.startsWith('ERR:bridge')) throw new Error("le plugin Rojo de ce Studio n'a pas RpmBridge (plugin patche absent, ou un autre plugin Rojo actif : desactive le Rojo du Creator Store)")
  if (text.startsWith('ERR:')) throw new Error(`plugin Rojo : ${text.slice(4, 300)}`)
  let j: Record<string, unknown>
  try { j = JSON.parse(text) as Record<string, unknown> } catch { throw new Error(`reponse inattendue du plugin Rojo : ${text.slice(0, 200)}`) }
  return { status: typeof j.status === 'string' ? j.status : '', port: String(j.port ?? ''), projectName: typeof j.projectName === 'string' ? j.projectName : null, error: typeof j.error === 'string' ? j.error.slice(0, 300) : null }
}
