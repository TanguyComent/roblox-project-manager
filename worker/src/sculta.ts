// Construction d'un modele 3D avec Sculta (https://github.com/wrong-nebula/sculta : modeleur en ligne de commande, sans fenetre) a partir d'un script Sculta-Pipe ecrit par l'IA.
// Sculta construit la geometrie et les materiaux (GLB) et fait les trois rendus. Il ne sait faire ni squelette, ni animation, ni FBX, ni retouche de texture : c'est le role de Blender.
// Le FBX pour Roblox est fait par Blender s'il est installe (conversion sans rendu) ; sinon le modele n'a que son GLB, que Roblox accepte aussi.
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BuildResult, ModelStats } from './blender.ts'

/** Logiciels 3D que model_build sait utiliser. */
export type Software3d = 'blender' | 'sculta'
export const SOFTWARE_LABEL: Record<Software3d, string> = { blender: 'Blender', sculta: 'Sculta' }
/** Logiciel par defaut recu du Host (reglage « Default 3D software » du compte) ; toute autre valeur : Blender. */
export const software3dOf = (v: unknown): Software3d => (v === 'sculta' ? 'sculta' : 'blender')

/** Executables possibles hors du PATH (SCULTA_PATH, puis le dossier de l'installeur officiel). */
export function scultaFiles(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const home = env.USERPROFILE ?? env.HOME ?? ''
  const exe = platform === 'win32' ? 'sculta.exe' : 'sculta'
  return [
    ...(env.SCULTA_PATH ? [env.SCULTA_PATH] : []),
    ...(platform === 'win32' ? [join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'sculta', 'bin', exe)] : [join(home, '.local', 'bin', exe), `/usr/local/bin/${exe}`, `/opt/homebrew/bin/${exe}`]),
    join(home, '.cargo', 'bin', exe),
  ]
}

export async function resolveSculta(): Promise<string | null> {
  const file = scultaFiles().find((f) => existsSync(f))
  if (file) return file
  return new Promise((resolve) => { execFile('sculta', ['--version'], { timeout: 15_000, windowsHide: true }, (e) => resolve(e ? null : 'sculta')) })
}

interface Gltf {
  scene?: number; scenes?: { nodes?: number[] }[]
  nodes?: { mesh?: number; skin?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[]
  meshes?: { primitives?: { attributes?: { POSITION?: number }; indices?: number }[] }[]
  accessors?: { count: number; bufferView?: number; byteOffset?: number }[]
  bufferViews?: { byteOffset?: number; byteStride?: number }[]
  materials?: unknown[]; skins?: unknown[]; animations?: unknown[]
}

function readGltf(glb: Buffer): { json: Gltf; bin: Buffer } {
  if (glb.length < 20 || glb.toString('latin1', 0, 4) !== 'glTF') throw new Error('GLB illisible')
  const n = glb.readUInt32LE(12)
  return { json: JSON.parse(glb.toString('utf8', 20, 20 + n)) as Gltf, bin: glb.subarray(28 + n) }
}

/** Le GLB a-t-il un squelette ou des animations ? (Sculta les perdrait) */
export function isRiggedGlb(glb: Buffer): boolean {
  try { const { json } = readGltf(glb); return !!(json.skins?.length || json.animations?.length) } catch { return false }
}

type Mat = number[] // 4x4, en colonnes (comme glTF)
const mul = (a: Mat, b: Mat): Mat => Array.from({ length: 16 }, (_, i) => { const c = i >> 2, r = i & 3; return a[r] * b[c * 4] + a[r + 4] * b[c * 4 + 1] + a[r + 8] * b[c * 4 + 2] + a[r + 12] * b[c * 4 + 3] })
function localMatrix(n: NonNullable<Gltf['nodes']>[number]): Mat {
  if (n.matrix?.length === 16) return n.matrix
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = n.scale ?? [1, 1, 1]
  const [tx, ty, tz] = n.translation ?? [0, 0, 0]
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ]
}

/** Statistiques du GLB exporte, instances comprises (le rapport de Sculta ne compte pas les triangles des `inst(...)`). Dimensions rendues avec Z vers le haut, comme Blender. */
export function glbStats(glb: Buffer): ModelStats {
  const { json, bin } = readGltf(glb)
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  let objects = 0, vertices = 0, triangles = 0
  const visit = (i: number, parent: Mat | null, depth: number) => {
    const node = json.nodes?.[i]
    if (!node || depth > 64) return
    const m = parent ? mul(parent, localMatrix(node)) : localMatrix(node)
    if (node.mesh !== undefined) {
      objects++
      for (const p of json.meshes?.[node.mesh]?.primitives ?? []) {
        const a = json.accessors?.[p.attributes?.POSITION ?? -1]
        if (!a) continue
        vertices += a.count
        triangles += Math.floor((p.indices !== undefined ? json.accessors?.[p.indices]?.count ?? 0 : a.count) / 3)
        const view = json.bufferViews?.[a.bufferView ?? -1]
        if (!view) continue
        for (let k = 0, o = (view.byteOffset ?? 0) + (a.byteOffset ?? 0); k < a.count; k++, o += view.byteStride ?? 12) {
          const x = bin.readFloatLE(o), y = bin.readFloatLE(o + 4), z = bin.readFloatLE(o + 8)
          for (let d = 0; d < 3; d++) { const v = m[d] * x + m[d + 4] * y + m[d + 8] * z + m[d + 12]; if (v < min[d]) min[d] = v; if (v > max[d]) max[d] = v }
        }
      }
    }
    for (const c of node.children ?? []) visit(c, m, depth + 1)
  }
  for (const r of json.scenes?.[json.scene ?? 0]?.nodes ?? []) visit(r, null, 0)
  const s = max.map((v, d) => (Number.isFinite(v - min[d]) ? Math.round((v - min[d]) * 1e4) / 1e4 : 0))
  return { objects, vertices, triangles, size: [s[0], s[2], s[1]], materials: json.materials?.length ?? 0 }
}

/** Nom, dans le script, du maillage de depart (seul fichier que le script peut lire). */
export const SCULTA_BASE = 'base.glb'
const VIEW_ARGS = { iso: 'iso', face: 'front', cote: 'right' } as const

interface Run { code: number | null; out: string; err: string; missing: boolean }
const run = (exe: string, args: string[], cwd: string, signal: AbortSignal): Promise<Run> => new Promise((resolve) => {
  const child = execFile(exe, args, { cwd, windowsHide: true, signal, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
    const code = (e as { code?: unknown } | null)?.code
    resolve({ code: e ? (typeof code === 'number' ? code : null) : 0, out: String(out), err: String(err), missing: code === 'ENOENT' })
  })
  child.stdin?.end()
})

/**
 * Execute un script Sculta-Pipe et exporte TOUTES les pieces nommees. Ne leve jamais pour une erreur du script : elle est dans `error`.
 * Fichiers : le script ne peut rien lire (--no-fs), sauf `base.glb` quand il y a un maillage de depart (seul fichier du dossier autorise). Le langage ne sait pas ecrire de fichier.
 * Une piece non etanche est refusee, sauf avec un maillage de depart (un maillage importe est souvent ouvert) : c'est alors un avertissement.
 */
export async function buildSculta(o: { sculta: string; script: string; dir: string; signal: AbortSignal; base?: string | null; maxTriangles?: number }): Promise<BuildResult> {
  const fail = (error: string): BuildResult => ({ ok: false, error, stats: null, files: {}, blender: null, dir: o.dir })
  if (o.signal.aborted) return fail('Annule.')
  const t0 = Date.now()
  mkdirSync(o.dir, { recursive: true })
  const script = join(o.dir, 'script.sculta')
  writeFileSync(script, o.script, 'utf8')
  let access = ['--no-fs']
  let cwd = o.dir // load("base.glb") se lit depuis le dossier courant
  if (o.base) {
    const input = join(o.dir, 'input')
    mkdirSync(input, { recursive: true })
    copyFileSync(o.base, join(input, SCULTA_BASE))
    access = ['--fs-root', input, '--no-strict']
    cwd = input
  }
  const glb = join(o.dir, 'model.glb')
  const r = await run(o.sculta, ['eval', ...access, '--scene', '--json', '--out', glb, script], cwd, o.signal)
  if (o.signal.aborted) return fail('Annule.')
  if (r.missing) return fail('Sculta est introuvable sur cette machine.')
  let report: { ok?: boolean; error?: unknown; warnings?: unknown } = {}
  try { report = JSON.parse(r.out) as typeof report } catch { /* pas de rapport : la sortie d'erreur suffit */ }
  if (r.code !== 0 || !existsSync(glb)) return fail(typeof report.error === 'string' ? `Erreur dans le script Sculta : ${report.error.slice(0, 2000)}` : `Sculta s'est arrete sans rapport : ${(r.err || r.out).trim().slice(-600) || '(aucune sortie)'}`)
  let stats: ModelStats
  try { stats = glbStats(readFileSync(glb)) } catch { return fail('Le GLB exporte par Sculta est illisible.') }
  if (!stats.triangles) return fail("Le script n'a cree aucune piece visible (une piece dont le nom commence par _ n'est pas exportee).")
  const max = o.maxTriangles ?? 200_000
  if (stats.triangles > max) return fail(`Modele trop lourd : ${stats.triangles} triangles (maximum ${max}). Simplifie la geometrie.`)
  const files: Record<string, string> = { glb: 'model.glb' }
  const views = await Promise.all(Object.entries(VIEW_ARGS).map(async ([name, view]) => {
    const file = `view_${name}.png`
    const v = await run(o.sculta, ['render', ...access, '--scene', '--view', view, '--size', '384', '--out', join(o.dir, file), script], cwd, o.signal)
    return [name, v.code === 0 && existsSync(join(o.dir, file)) ? file : null] as const
  }))
  if (o.signal.aborted) return fail('Annule.')
  for (const [name, file] of views) if (file) files[name] = file
  const version = /\d+(?:\.\d+)+/.exec((await run(o.sculta, ['--version'], o.dir, o.signal)).out)?.[0] ?? null
  const warnings = (Array.isArray(report.warnings) ? report.warnings : []).filter((w): w is string => typeof w === 'string').slice(0, 6).map((w) => w.slice(0, 300))
  if (views.some(([, f]) => !f)) warnings.push('un des rendus a echoue')
  return { ok: true, error: null, stats, files, blender: version, seconds: Math.round((Date.now() - t0) / 10) / 100, animations: [], rig: null, warnings, dir: o.dir }
}
