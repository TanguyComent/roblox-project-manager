// Construction d'un modele 3D avec Blender (sans fenetre) a partir d'un script Python ecrit par l'IA : voir blender/runner.py (analyse du script, execution, export GLB, trois rendus).
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_DIR } from './config.ts'

export const RUNNER = join(WORKER_DIR, 'blender', 'runner.py')
export const VIEWS = ['iso', 'face', 'cote'] as const

export interface ModelStats { objects: number; vertices: number; triangles: number; size: number[]; materials: number }
export interface ModelAnimation { name: string; duration: number; channels: number; fps?: number; /** fichier FBX de cette animation (maillage + squelette + une seule action) */ fbx?: string; /** personnage R15 : KeyframeSequence Roblox (.rbxmx), importee a la place du FBX */ rbxmx?: string; /** R15 : os cles (les autres restent libres pour la marche...) */ bones?: string[] }
export interface RigInfo { bones: { name: string; parent: string | null }[]; armature: string; mesh: string }
export interface BuildReport { ok: boolean; error: string | null; stats: ModelStats | null; files: Record<string, string>; blender: string | null; seconds?: number; animations?: ModelAnimation[]; /** squelette construit par le runner (null : modele sans os) */ rig?: RigInfo | null; strips?: string[]; /** part des pixels qui bougent, par animation (planches de rendu) */ motion?: Record<string, number>; /** avertissements du runner (sommets sans poids...) */ warnings?: string[] }
export interface BuildResult extends BuildReport { dir: string }

/** Chemin de l'executable Blender de cette machine (PATH, puis les installations habituelles), ou null. */
export function findBlender(env: NodeJS.ProcessEnv = process.env, platform = process.platform, exists: (p: string) => boolean = existsSync, listDir: (p: string) => string[] = (p) => readdirSync(p)): string | null {
  if (env.BLENDER_PATH && exists(env.BLENDER_PATH)) return env.BLENDER_PATH
  const list: string[] = []
  if (platform === 'win32') {
    const base = join(env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation')
    try { list.push(...listDir(base).filter((n) => /^Blender/i.test(n)).sort().reverse().map((n) => join(base, n, 'blender.exe'))) } catch { /* dossier absent */ }
    list.push(join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'))
  } else if (platform === 'darwin') list.push('/Applications/Blender.app/Contents/MacOS/Blender')
  else list.push('/usr/bin/blender', '/snap/bin/blender')
  const found = list.find((p) => exists(p))
  return found ?? null
}

/** `blender` est-il sur le PATH ? (repli quand aucune installation connue n'existe) */
export const blenderOnPath = (): Promise<boolean> => new Promise((resolve) => { execFile('blender', ['--version'], { timeout: 15_000, windowsHide: true }, (e) => resolve(!e)) })

export async function resolveBlender(): Promise<string | null> {
  return findBlender() ?? ((await blenderOnPath()) ? 'blender' : null)
}

function killTree(pid: number | undefined) {
  if (!pid) return
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
  else { try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* deja termine */ } } }
}

/**
 * Execute le script dans Blender (un processus par modele, dossier de travail dedie) et lit son rapport. Ne leve jamais pour une erreur du script : elle est dans `error`.
 * Le script est ecrit tel quel dans le dossier ; c'est runner.py qui l'analyse avant de l'executer.
 */
export function buildModel(o: { blender: string; script: string; dir: string; signal: AbortSignal; timeoutMs?: number; maxTriangles?: number; runner?: string; name?: string; /** GLB de depart, importe par le runner avant le script */ base?: string | null; /** exports seuls, sans rendu */ convertOnly?: boolean }): Promise<BuildResult> {
  mkdirSync(o.dir, { recursive: true })
  const scriptFile = join(o.dir, 'script.py')
  const argsFile = join(o.dir, 'args.json')
  writeFileSync(scriptFile, o.script, 'utf8')
  writeFileSync(argsFile, JSON.stringify({ script: scriptFile, out: o.dir, maxTriangles: o.maxTriangles ?? 200_000, name: o.name ?? 'model', ...(o.base ? { base: o.base } : {}), ...(o.convertOnly ? { convertOnly: true } : {}) }))
  const empty = (error: string): BuildResult => ({ ok: false, error, stats: null, files: {}, blender: null, dir: o.dir })
  return new Promise((resolve) => {
    if (o.signal.aborted) return resolve(empty('Annule.'))
    const child = spawn(o.blender, ['-b', '--factory-startup', '--disable-autoexec', '-noaudio', '--python', o.runner ?? RUNNER, '--', argsFile], {
      cwd: o.dir, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    const keep = (d: Buffer) => { if (out.length < 20_000) out += d.toString('utf8') }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let done = false
    const end = (r: BuildResult) => { if (done) return; done = true; clearTimeout(timer); o.signal.removeEventListener('abort', onAbort); resolve(r) }
    const onAbort = () => { killTree(child.pid); end(empty('Annule.')) }
    // pas de duree maximale par defaut : une construction peut etre longue (annulation de la tache = arret de Blender)
    const timer = o.timeoutMs ? setTimeout(() => { killTree(child.pid); end(empty(`Blender n'a pas termine en ${Math.round(o.timeoutMs! / 1000)} s : interrompu (script trop long ou boucle infinie ?).`)) }, o.timeoutMs) : undefined
    o.signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', (e: NodeJS.ErrnoException) => end(empty(e.code === 'ENOENT' ? "Blender est introuvable sur cette machine." : `Impossible de lancer Blender : ${e.message}`)))
    child.on('close', () => {
      const f = join(o.dir, 'report.json')
      if (!existsSync(f)) return end(empty(`Blender s'est arrete sans rapport : ${out.trim().split(/\r?\n/).slice(-6).join(' | ').slice(0, 600) || '(aucune sortie)'}`))
      try { end({ ...(JSON.parse(readFileSync(f, 'utf8')) as BuildReport), dir: o.dir }) } catch { end(empty('Rapport de Blender illisible.')) }
    })
  })
}
