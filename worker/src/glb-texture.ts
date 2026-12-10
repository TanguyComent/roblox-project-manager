// Image de couleur de base d'un GLB (texture d'un modele) : extraite pour que l'IA la voie, ou pour l'envoyer au Host comme VARIANTE de texture d'un modele.
// Seuls les modeles a UNE image de couleur sont geres (cas de Meshy et de la plupart des modeles textures).

interface GltfJson {
  materials?: { pbrMetallicRoughness?: { baseColorTexture?: { index?: number } } }[]
  textures?: { source?: number }[]
  images?: { bufferView?: number; mimeType?: string }[]
  bufferViews?: { buffer?: number; byteOffset?: number; byteLength?: number }[]
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
export const imageMime = (b: Buffer): 'image/png' | 'image/jpeg' | null =>
  b.length > 8 && PNG.every((v, i) => b[i] === v) ? 'image/png' : b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? 'image/jpeg' : null

/** Nombre d'images de couleur de base, et la seule s'il n'y en a qu'une (embarquee, PNG ou JPEG). */
export function baseColorImage(glb: Buffer): { count: number; image: { mime: 'image/png' | 'image/jpeg'; data: Buffer } | null } {
  if (glb.length < 20 || glb.toString('latin1', 0, 4) !== 'glTF') return { count: 0, image: null }
  let off = 12
  let json: GltfJson | null = null
  let bin: Buffer | null = null
  while (off + 8 <= glb.length) {
    const len = glb.readUInt32LE(off)
    const type = glb.readUInt32LE(off + 4)
    const body = glb.subarray(off + 8, off + 8 + len)
    if (type === 0x4e4f534a) { try { json = JSON.parse(body.toString('utf8')) as GltfJson } catch { return { count: 0, image: null } } } else if (type === 0x004e4942) bin = body
    off += 8 + len
  }
  if (!json) return { count: 0, image: null }
  const sources = new Set<number>()
  for (const m of json.materials ?? []) {
    const t = m.pbrMetallicRoughness?.baseColorTexture?.index
    const src = typeof t === 'number' ? json.textures?.[t]?.source : undefined
    if (typeof src === 'number') sources.add(src)
  }
  if (sources.size !== 1) return { count: sources.size, image: null }
  const img = json.images?.[[...sources][0]]
  const view = img && typeof img.bufferView === 'number' ? json.bufferViews?.[img.bufferView] : undefined
  if (!view || !bin || (view.buffer ?? 0) !== 0) return { count: 1, image: null }
  const start = view.byteOffset ?? 0
  const data = Buffer.from(bin.subarray(start, start + (view.byteLength ?? 0)))
  const mime = imageMime(data)
  return { count: 1, image: mime ? { mime, data } : null }
}
