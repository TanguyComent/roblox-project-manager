// Textures d'un modele 3D : le modele garde sa texture d'ORIGINE (dans son GLB) et peut avoir des VARIANTES (meme maillage, memes UV, autre image : « bleu »,
// « rouille »...). L'utilisateur les compare dans la visionneuse (liste deroulante), importe celles qu'il veut sur Roblox (asset Image, a mettre dans
// TextureID / SurfaceAppearance.ColorMap) et supprime les autres. L'IA en ajoute sans creer un nouveau modele dans la bibliotheque.
//
// Une variante remplace l'image de couleur de base : seul un modele a UNE image de couleur (cas de Meshy et de la plupart des modeles textures) en accepte.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sniff } from './attachments.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { imageSize } from './library.ts'
import { ModelError, getModel, isModelId, modelBytesUsed, readModel } from './models.ts'

export interface TextureRow {
  id: string; model_id: string; user_id: number; name: string; mime: string; width: number; height: number; size: number; sha256: string; created_at: number
  roblox_status: string; roblox_asset_id: string | null; roblox_op: string | null; roblox_error: string | null; roblox_owner: string | null; roblox_account_id: number | null; published_by: string | null; published_at: number | null
}

export const MAX_TEXTURES = 20
export const MAX_TEXTURE_BYTES = 8 * 1048576
const ID = /^[0-9a-f]{32}$/
export const isTextureId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)

const dir = () => join(resolve(config.dataDir), 'models', 'textures')
const fileOf = (id: string) => join(dir(), id)

// --- image de couleur de base d'un GLB -----------------------------------------------------------------------------------------------------

interface GltfJson {
  materials?: { pbrMetallicRoughness?: { baseColorTexture?: { index?: number } } }[]
  textures?: { source?: number }[]
  images?: { bufferView?: number; mimeType?: string; uri?: string }[]
  bufferViews?: { buffer?: number; byteOffset?: number; byteLength?: number }[]
}

function readGlb(glb: Buffer): { json: GltfJson; bin: Buffer | null } | null {
  if (glb.length < 20 || glb.toString('latin1', 0, 4) !== 'glTF') return null
  let off = 12
  let json: GltfJson | null = null
  let bin: Buffer | null = null
  while (off + 8 <= glb.length) {
    const len = glb.readUInt32LE(off)
    const type = glb.readUInt32LE(off + 4)
    const body = glb.subarray(off + 8, off + 8 + len)
    if (type === 0x4e4f534a) { try { json = JSON.parse(body.toString('utf8')) as GltfJson } catch { return null } } else if (type === 0x004e4942) bin = body
    off += 8 + len
  }
  return json ? { json, bin } : null
}

/** Images utilisees comme couleur de base par les materiaux ; `image` : la seule, si elle est unique et embarquee. */
export function baseColorImage(glb: Buffer): { count: number; image: { mime: string; data: Buffer } | null } {
  const g = readGlb(glb)
  if (!g) return { count: 0, image: null }
  const sources = new Set<number>()
  for (const m of g.json.materials ?? []) {
    const t = m.pbrMetallicRoughness?.baseColorTexture?.index
    const src = typeof t === 'number' ? g.json.textures?.[t]?.source : undefined
    if (typeof src === 'number') sources.add(src)
  }
  if (sources.size !== 1) return { count: sources.size, image: null }
  const img = g.json.images?.[[...sources][0]]
  const view = img && typeof img.bufferView === 'number' ? g.json.bufferViews?.[img.bufferView] : undefined
  if (!img || !view || !g.bin || (view.buffer ?? 0) !== 0) return { count: 1, image: null }
  const start = view.byteOffset ?? 0
  const data = g.bin.subarray(start, start + (view.byteLength ?? 0))
  const s = sniff(Buffer.from(data), 'texture')
  return { count: 1, image: s.ok && (s.mime === 'image/png' || s.mime === 'image/jpeg') ? { mime: s.mime, data: Buffer.from(data) } : null }
}

/** Texture d'origine du modele (extraite de son GLB), ou null. */
export function originalTexture(modelId: string): { mime: string; data: Buffer } | null {
  const glb = readModel(modelId)
  return glb ? baseColorImage(glb).image : null
}

// --- variantes ---------------------------------------------------------------------------------------------------------------------------

const COLS = 'id, model_id, user_id, name, mime, width, height, size, sha256, created_at, roblox_status, roblox_asset_id, roblox_op, roblox_error, roblox_owner, roblox_account_id, published_by, published_at'

export const listTextures = (db: Db, modelId: string) =>
  db.prepare(`SELECT ${COLS} FROM model_textures WHERE model_id = ? ORDER BY created_at, id`).all(modelId) as unknown as TextureRow[]

export const getTexture = (db: Db, userId: number, modelId: string, id: string) =>
  isTextureId(id) ? (db.prepare(`SELECT ${COLS} FROM model_textures WHERE id = ? AND model_id = ? AND user_id = ?`).get(id, modelId, userId) as unknown as TextureRow | undefined) : undefined

export const readTexture = (id: string): Buffer | null => (isTextureId(id) && existsSync(fileOf(id)) ? readFileSync(fileOf(id)) : null)

/** Nom d'une variante : lisible, court, unique pour le modele. « originale » est reserve. */
export function cleanTextureName(raw: unknown): string {
  const n = (typeof raw === 'string' ? raw : '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
  if (!n) throw new ModelError('Donne un nom a la texture (ex. « bleu », « rouille »).')
  if (/^origin(e|al|ale)?$/i.test(n)) throw new ModelError('« Originale » est la texture du modele lui-meme : choisis un autre nom.')
  return n
}

/**
 * Ajoute (ou remplace, a nom egal) une variante de texture. Une variante remplacee repart « non importee » sur Roblox : c'est une autre image.
 * Renvoie la ligne et un avertissement si la taille differe de l'originale (les UV restent valables, mais c'est souvent le signe d'une erreur).
 */
export function addTexture(db: Db, userId: number, modelId: string, o: { name: unknown; data: Buffer }): { row: TextureRow; replaced: boolean; warning: string | null } {
  const m = isModelId(modelId) ? getModel(db, userId, modelId) : undefined
  if (!m) throw new ModelError('Modele introuvable.', 404)
  const name = cleanTextureName(o.name)
  const glb = readModel(m.id)
  const base = glb ? baseColorImage(glb) : { count: 0, image: null }
  if (base.count === 0) throw new ModelError("Ce modele n'a pas de texture (couleurs de materiaux seulement) : une variante de texture ne s'appliquerait a rien. Change ses couleurs avec model_build.", 409)
  if (base.count > 1) throw new ModelError(`Ce modele utilise ${base.count} images de couleur differentes : les variantes de texture ne gerent que les modeles a une seule texture.`, 409)
  if (o.data.length > MAX_TEXTURE_BYTES) throw new ModelError(`Texture trop grosse (${MAX_TEXTURE_BYTES / 1048576} Mo maximum).`, 413)
  const s = sniff(o.data, 'texture.png')
  if (!s.ok || (s.mime !== 'image/png' && s.mime !== 'image/jpeg')) throw new ModelError('La texture doit etre une image PNG ou JPEG.')
  const dims = imageSize(o.data)
  if (!dims) throw new ModelError('Image illisible (dimensions introuvables).')
  if (dims.width > 4096 || dims.height > 4096) throw new ModelError('Texture trop grande (4096 x 4096 pixels maximum ; Roblox reduit de toute facon a 1024).')
  const old = db.prepare('SELECT id, size FROM model_textures WHERE model_id = ? AND name = ? COLLATE NOCASE').get(m.id, name) as { id: string; size: number } | undefined
  if (!old && (db.prepare('SELECT COUNT(*) AS n FROM model_textures WHERE model_id = ?').get(m.id) as { n: number }).n >= MAX_TEXTURES) throw new ModelError(`Trop de textures pour ce modele (${MAX_TEXTURES} maximum) : supprimes-en.`, 413)
  if (modelBytesUsed(db, userId) - (old?.size ?? 0) + o.data.length > config.models.userQuota) throw new ModelError('Espace des modeles plein : supprime des modeles ou des textures.', 413)
  const origDims = base.image ? imageSize(base.image.data) : null
  const warning = origDims && (origDims.width !== dims.width || origDims.height !== dims.height)
    ? `La texture fait ${dims.width}x${dims.height} pixels, l'originale ${origDims.width}x${origDims.height} : verifie qu'elle suit bien les memes UV.` : null
  const id = old?.id ?? randomBytes(16).toString('hex')
  mkdirSync(dir(), { recursive: true })
  writeFileSync(fileOf(id), o.data)
  const sha = createHash('sha256').update(o.data).digest('hex')
  if (old) {
    db.prepare("UPDATE model_textures SET name = ?, mime = ?, width = ?, height = ?, size = ?, sha256 = ?, roblox_status = 'unpublished', roblox_asset_id = NULL, roblox_op = NULL, roblox_error = NULL, roblox_owner = NULL, roblox_account_id = NULL, published_by = NULL, published_at = NULL WHERE id = ?")
      .run(name, s.mime, dims.width, dims.height, o.data.length, sha, id)
  } else {
    db.prepare('INSERT INTO model_textures (id, model_id, user_id, name, mime, width, height, size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, m.id, userId, name, s.mime, dims.width, dims.height, o.data.length, sha, Date.now())
  }
  return { row: getTexture(db, userId, m.id, id)!, replaced: !!old, warning }
}

export function deleteTexture(db: Db, userId: number, modelId: string, id: string): boolean {
  const t = getTexture(db, userId, modelId, id)
  if (!t) return false
  rmSync(fileOf(t.id), { force: true })
  db.prepare('DELETE FROM model_textures WHERE id = ?').run(t.id)
  return true
}

