// Reperer une capture d'ecran de Studio vide (rendu 3D noir : fenetre cachee, contexte graphique perdu...), pour le signaler a l'IA au lieu de lui
// donner une image noire sans explication. PNG : decode (zlib + filtres) ; JPEG : estimation (une image uniforme se compresse a presque rien).
import { inflateSync } from 'node:zlib'

/** Seuil : un pixel dont toutes les composantes sont sous ce niveau est « noir ». */
const DARK = 12
/** Part de pixels noirs a partir de laquelle l'image est jugee noire. */
const RATIO = 0.995

/** 'black' : image noire (PNG decode) ; 'uniform' : sans doute vide (JPEG presque sans contenu) ; null : rien a signaler ou format inconnu. */
export function blankImage(data: Buffer): 'black' | 'uniform' | null {
  try {
    if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) return pngBlack(data) ? 'black' : null
    if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) return jpegUniform(data) ? 'uniform' : null
  } catch { /* image illisible : on ne signale rien */ }
  return null
}

function pngBlack(png: Buffer): boolean {
  let off = 8
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0
  const idat: Buffer[] = []
  while (off + 8 <= png.length) {
    const len = png.readUInt32BE(off)
    const type = png.toString('latin1', off + 4, off + 8)
    const body = png.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; color = body[9]; interlace = body[12] }
    else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    off += 12 + len
  }
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[color]
  if (!width || !height || depth !== 8 || !channels || interlace) return false // palette, 16 bits, entrelace : pas pour une capture de Studio
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < height * (stride + 1)) return false
  const colorChannels = color === 0 || color === 4 ? 1 : 3
  let prev = Buffer.alloc(stride)
  let dark = 0
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1)
    const filter = raw[start]
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride))
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      let p = 0
      if (filter === 1) p = a
      else if (filter === 2) p = b
      else if (filter === 3) p = (a + b) >> 1
      else if (filter === 4) { const q = a + b - c; const pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      line[i] = (line[i] + p) & 0xff
    }
    for (let x = 0; x < width; x++) {
      let max = 0
      for (let k = 0; k < colorChannels; k++) max = Math.max(max, line[x * channels + k])
      if (max < DARK) dark++
    }
    prev = line
  }
  return dark / (width * height) >= RATIO
}

/** JPEG : taille du fichier par pixel (une scene 3D en a bien plus qu'une image uniforme). */
function jpegUniform(jpg: Buffer): boolean {
  let off = 2
  while (off + 9 < jpg.length) {
    if (jpg[off] !== 0xff) return false
    const marker = jpg[off + 1]
    const len = jpg.readUInt16BE(off + 2)
    if (marker >= 0xc0 && marker <= 0xc3) {
      const height = jpg.readUInt16BE(off + 5), width = jpg.readUInt16BE(off + 7)
      return width * height > 10_000 && jpg.length / (width * height) < 0.015
    }
    off += 2 + len
  }
  return false
}
