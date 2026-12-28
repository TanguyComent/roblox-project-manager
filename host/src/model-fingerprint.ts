// Empreintes d'un GLB : dire si une nouvelle version change le MAILLAGE (geometrie, squelette, materiaux, textures) ou seulement ses animations, et quelles animations.
// Le fichier entier ne suffit pas : ajouter une animation change le GLB sans toucher au maillage deja importe sur Roblox. Les FBX non plus : Blender y ecrit la date.
import { createHash, type Hash } from 'node:crypto'

type Json = Record<string, unknown>
interface Accessor { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }
interface View { byteOffset?: number; byteLength: number; byteStride?: number }
interface Node { name?: string; children?: number[]; mesh?: number; skin?: number; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }
interface Gltf {
  accessors?: Accessor[]; bufferViews?: View[]; nodes?: Node[]; images?: { bufferView?: number; uri?: string }[]; materials?: Json[]; textures?: Json[]
  meshes?: { primitives?: { attributes?: Record<string, number>; indices?: number; material?: number }[] }[]
  skins?: { joints: number[]; inverseBindMatrices?: number }[]
  animations?: { name?: string; channels?: { sampler: number; target: { node?: number; path: string } }[]; samplers?: { input: number; output: number; interpolation?: string }[] }[]
}
export interface Fingerprint { mesh: string; /** normales, a part : Blender les recalcule a chaque reimport, a quelques dix-milliemes pres */ normals: Buffer; /** nom -> empreinte du mouvement */ animations: Map<string, string> }

const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const PARTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }

/** null : fichier illisible (l'appelant considere alors que tout a change). */
export function fingerprint(buf: Buffer): Fingerprint | null {
  try {
    const jsonLen = buf.readUInt32LE(12)
    const g = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen)) as Gltf
    const bin = 28 + jsonLen <= buf.length ? buf.subarray(28 + jsonLen, 28 + jsonLen + buf.readUInt32LE(20 + jsonLen)) : Buffer.alloc(0)
    const nodes = g.nodes ?? []
    const accessor = (h: Pick<Hash, 'update'>, i: number | undefined) => {
      const a = i === undefined ? undefined : g.accessors?.[i]
      if (!a) return
      h.update(`${a.type}:${a.componentType}:${a.count};`)
      const v = a.bufferView === undefined ? undefined : g.bufferViews?.[a.bufferView]
      if (!v) return
      const item = (BYTES[a.componentType] ?? 4) * (PARTS[a.type] ?? 1)
      const start = (v.byteOffset ?? 0) + (a.byteOffset ?? 0)
      if (!v.byteStride || v.byteStride === item) h.update(bin.subarray(start, start + item * a.count))
      else for (let k = 0; k < a.count; k++) h.update(bin.subarray(start + k * v.byteStride, start + k * v.byteStride + item))
    }
    const parentOf = new Map<number, number>()
    nodes.forEach((n, i) => n.children?.forEach((c) => parentOf.set(c, i)))
    /** Place d'un objet : les transformations de ses parents puis la sienne (un maillage skinne n'en depend pas). */
    const placeOf = (i: number | undefined): string => {
      const out: string[] = []
      for (let k = i, guard = 0; k !== undefined && guard < 100; k = parentOf.get(k), guard++) out.push(JSON.stringify([nodes[k].matrix, nodes[k].translation, nodes[k].rotation, nodes[k].scale]))
      return out.join('<')
    }

    const m = createHash('sha256')
    const normals: Buffer[] = []
    const keepNormals = { update(v: string | Buffer) { if (typeof v !== 'string') normals.push(v); return this } } as unknown as Pick<Hash, 'update'>
    nodes.forEach((n, i) => {
      if (n.mesh === undefined) return
      m.update(n.skin === undefined ? `objet ${placeOf(i)};` : 'skinne;')
      for (const p of g.meshes?.[n.mesh]?.primitives ?? []) {
        for (const [k, a] of Object.entries(p.attributes ?? {}).sort(([x], [y]) => (x < y ? -1 : 1))) { if (k === 'TANGENT') continue; m.update(k); accessor(k === 'NORMAL' ? keepNormals : m, a) }
        accessor(m, p.indices)
        m.update(`mat ${p.material ?? -1};`)
      }
      const skin = n.skin === undefined ? undefined : g.skins?.[n.skin]
      if (skin) { m.update(skin.joints.map((j) => `${nodes[j]?.name}<${nodes[parentOf.get(j) ?? -1]?.name ?? ''}`).join()); accessor(m, skin.inverseBindMatrices) }
    })
    m.update(JSON.stringify([g.materials ?? [], g.textures ?? []]))
    for (const im of g.images ?? []) { const v = im.bufferView === undefined ? undefined : g.bufferViews?.[im.bufferView]; m.update(v ? bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength) : (im.uri ?? '')) }

    const animations = new Map<string, string>()
    for (const a of g.animations ?? []) {
      const h = createHash('sha256')
      const channels = (a.channels ?? []).map((c) => ({ key: `${nodes[c.target.node ?? -1]?.name ?? ''}.${c.target.path}`, s: a.samplers?.[c.sampler] })).sort((x, y) => (x.key < y.key ? -1 : 1))
      for (const c of channels) { h.update(`${c.key}:${c.s?.interpolation ?? ''};`); accessor(h, c.s?.input); accessor(h, c.s?.output) }
      if (channels.some((c) => c.s && g.accessors?.[c.s.output]?.bufferView !== undefined)) animations.set(a.name ?? '', h.digest('hex')) // sans donnees : mouvement inconnu
    }
    return { mesh: m.digest('hex'), normals: Buffer.concat(normals), animations }
  } catch { return null }
}

/** Meme maillage : tout est identique, normales comparees a 0,01 pres. */
export function sameMesh(a: Fingerprint | null, b: Fingerprint | null): boolean {
  if (!a || !b || a.mesh !== b.mesh || a.normals.length !== b.normals.length) return false
  for (let i = 0; i + 4 <= a.normals.length; i += 4) if (Math.abs(a.normals.readFloatLE(i) - b.normals.readFloatLE(i)) > 0.01) return false
  return true
}
