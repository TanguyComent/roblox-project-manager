import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { blankImage } from '../src/blank-image.ts'

/** PNG RGBA minimal ; `pixel(x, y)` donne la couleur ; chaque ligne alterne les filtres (None, Sub, Up, Average, Paeth) comme un vrai encodeur. */
function png(w: number, h: number, pixel: (x: number, y: number) => [number, number, number]) {
  const stride = w * 4
  const rows: Buffer[] = []
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const line = Buffer.alloc(stride)
    for (let x = 0; x < w; x++) { const [r, g, b] = pixel(x, y); line.set([r, g, b, 255], x * 4) }
    const f = y % 5
    const out = Buffer.alloc(stride + 1)
    out[0] = f
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? line[i - 4] : 0, b = prev[i], c = i >= 4 ? prev[i - 4] : 0
      const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c)
      const p = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      out[i + 1] = (line[i] - p) & 0xff
    }
    rows.push(out)
    prev = line
  }
  const chunk = (type: string, body: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); return Buffer.concat([len, Buffer.from(type, 'latin1'), body, Buffer.alloc(4)]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

/** En-tete JPEG (SOI + SOF0) de la taille donnee, complete jusqu'a `bytes` octets. */
function jpeg(w: number, h: number, bytes: number) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(Math.max(0, bytes - sof.length - 2))])
}

test('capture noire reperee (PNG decode, tous filtres) ; une scene, meme sombre, ne l\'est pas', () => {
  assert.equal(blankImage(png(64, 40, () => [0, 0, 0])), 'black')
  assert.equal(blankImage(png(64, 40, () => [3, 5, 2])), 'black', 'quasi noir')
  // l'interface de Roblox (quelques boutons) sur une 3D noire : toujours noire
  assert.equal(blankImage(png(200, 200, (x, y) => (x < 10 && y < 10 ? [255, 255, 255] : [0, 0, 0]))), 'black')
  assert.equal(blankImage(png(64, 40, (x, y) => [x * 3, y * 5, 90])), null)
  assert.equal(blankImage(png(64, 40, (x) => (x < 32 ? [0, 0, 0] : [40, 60, 30]))), null, 'moitie sombre')
})

test('JPEG : presque sans contenu pour sa taille = sans doute vide ; formats inconnus ignores', () => {
  assert.equal(blankImage(jpeg(1280, 720, 9_000)), 'uniform')
  assert.equal(blankImage(jpeg(1280, 720, 180_000)), null)
  assert.equal(blankImage(Buffer.from('pas une image')), null)
  assert.equal(blankImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5])), null, 'PNG tronque')
})
