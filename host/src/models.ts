// Bibliotheque de modeles 3D de l'utilisateur (par COMPTE, pas par projet) : fichiers GLB dans DATA_DIR/models/<id>.glb (+ <id>.png : vignette), metadonnees en base.
// Un modele arrive de deux facons : construit par une IA dans un chat (Blender sur un Worker, bloc `rpm-model`) ou depose par l'utilisateur (.glb).
//
// SECURITE : un GLB est une donnee non fiable. Il est verifie (en-tete, longueur, bloc JSON) et refuse s'il reference des ressources EXTERNES (adresses http, fichiers) :
// la visionneuse ne charge que ce qui est contenu dans le fichier. Il n'est jamais servi comme page (type model/gltf-binary, nosniff, CSP sandbox) ; la visionneuse
// est une page du site a part (/models/<id>/embed) dont la politique de securite n'autorise que le script du site.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanName, sniff } from './attachments.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'

export interface ModelRow {
  id: string; user_id: number; title: string; description: string; tags: string
  triangles: number; vertices: number; objects: number; materials: number; dims: string
  size: number; sha256: string; source: 'ai' | 'upload'; blender: string | null; job_id: number | null; block_n: number | null; has_thumb: number; created_at: number
  /** 0 : montre dans un chat mais pas (encore) valide par l'utilisateur ; 1 : dans sa bibliotheque. */
  in_library: number
  /** JSON : [{ name, duration }] */
  animations: string
}

export interface ModelAnimation { name: string; duration: number }
export function animationsOf(m: Pick<ModelRow, 'animations'>): ModelAnimation[] {
  try {
    const list = JSON.parse(m.animations) as unknown
    return Array.isArray(list) ? list.flatMap((a) => (a && typeof a === 'object' && typeof (a as ModelAnimation).name === 'string' && typeof (a as ModelAnimation).duration === 'number' ? [{ name: (a as ModelAnimation).name.slice(0, 40), duration: (a as ModelAnimation).duration }] : [])).slice(0, 12) : []
  } catch { return [] }
}

export class ModelError extends Error {
  status: 400 | 404 | 409 | 413
  constructor(message: string, status: 400 | 404 | 409 | 413 = 400) { super(message); this.status = status }
}

const ID = /^[0-9a-f]{32}$/
export const isModelId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const dir = () => join(resolve(config.dataDir), 'models')
const glbOf = (id: string) => join(dir(), `${id}.glb`)
const thumbOf = (id: string) => join(dir(), `${id}.png`)

// --- valeurs saisies ---------------------------------------------------------------------------------------------------------------------------

const clean = (s: unknown, n: number) => (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
export const cleanTitle = (s: unknown, fallback = 'Modele') => clean(s, 60) || fallback
export const cleanDescription = (s: unknown) => clean(s, 300)
const slug = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '')
/** Mots-cles : 8 au plus, minuscules, sans doublon, separes par des virgules. */
export function cleanTags(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;\n]/) : []
  const out: string[] = []
  for (const t of list) { const s = typeof t === 'string' ? slug(t) : ''; if (s && !out.includes(s)) out.push(s); if (out.length >= 8) break }
  return out.join(',')
}

// --- lecture d'un GLB -------------------------------------------------------------------------------------------------------------------------------

export interface GlbStats { vertices: number; triangles: number; objects: number; materials: number; size: number[] | null; animations: ModelAnimation[] }
export type GlbCheck = { ok: true; stats: GlbStats } | { ok: false; error: string }

/** Verifie un fichier GLB (glTF binaire 2.0) et en tire des statistiques. Refuse les ressources externes. */
export function parseGlb(buf: Buffer): GlbCheck {
  if (buf.length < 28 || buf.toString('latin1', 0, 4) !== 'glTF') return { ok: false, error: "Ce fichier n'est pas un modele GLB (glTF binaire)." }
  if (buf.readUInt32LE(4) !== 2) return { ok: false, error: 'Seul le format glTF 2.0 est pris en charge.' }
  const total = buf.readUInt32LE(8)
  if (total > buf.length || total < 28) return { ok: false, error: 'Fichier GLB tronque ou corrompu.' }
  const jsonLen = buf.readUInt32LE(12)
  if (buf.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLen > total || jsonLen > 8 * 1024 * 1024) return { ok: false, error: 'Fichier GLB corrompu (bloc JSON illisible).' }
  let j: { buffers?: { uri?: string }[]; images?: { uri?: string }[]; accessors?: { count?: number; min?: number[]; max?: number[] }[]; meshes?: { primitives?: { attributes?: Record<string, number>; indices?: number; mode?: number }[] }[]; materials?: unknown[]; animations?: { name?: string; samplers?: { input?: number }[] }[] }
  try { j = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen)) } catch { return { ok: false, error: 'Fichier GLB corrompu (JSON invalide).' } }
  if (!j || typeof j !== 'object') return { ok: false, error: 'Fichier GLB corrompu.' }
  for (const r of [...(j.buffers ?? []), ...(j.images ?? [])]) {
    if (typeof r?.uri === 'string' && !r.uri.startsWith('data:')) return { ok: false, error: 'Ce modele reference des fichiers ou adresses externes : exporte-le en GLB autonome (tout dans un seul fichier).' }
  }
  const acc = j.accessors ?? []
  const acc_ = (i: number) => acc[i]
  let vertices = 0
  let tris = 0
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (const mesh of j.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      if (p.mode !== undefined && p.mode !== 4) continue
      const pos = typeof p.attributes?.POSITION === 'number' ? acc[p.attributes.POSITION] : undefined
      if (!pos || typeof pos.count !== 'number') continue
      vertices += pos.count
      const idx = typeof p.indices === 'number' ? acc[p.indices] : undefined
      tris += Math.floor((idx && typeof idx.count === 'number' ? idx.count : pos.count) / 3)
      if (Array.isArray(pos.min) && Array.isArray(pos.max)) for (let i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], Number(pos.min[i])); mx[i] = Math.max(mx[i], Number(pos.max[i])) }
    }
  }
  const animations: ModelAnimation[] = []
  for (const a of (j.animations ?? []).slice(0, 12)) {
    let duration = 0
    for (const sm of a.samplers ?? []) { const acc = typeof sm.input === 'number' ? acc_(sm.input) : undefined; if (acc && Array.isArray(acc.max) && typeof acc.max[0] === 'number') duration = Math.max(duration, acc.max[0]) }
    animations.push({ name: clean(a.name, 40) || `Animation ${animations.length + 1}`, duration: Math.round(duration * 1000) / 1000 })
  }
  const finite = mn.every(Number.isFinite) && mx.every(Number.isFinite)
  return { ok: true, stats: { vertices, triangles: tris, objects: (j.meshes ?? []).length, materials: (j.materials ?? []).length, size: finite ? mx.map((v, i) => Math.round((v - mn[i]) * 1e4) / 1e4) : null, animations } }
}

// --- ajout, lecture, modification, suppression ------------------------------------------------------------------------------------------------

const COLS = 'id, user_id, title, description, tags, triangles, vertices, objects, materials, dims, size, sha256, source, blender, job_id, block_n, has_thumb, created_at, in_library, animations'
const num = (v: unknown, max = 1e9) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), max) : 0)

export interface NewModel {
  title: unknown; description?: unknown; tags?: unknown; glb: Buffer; thumb?: Buffer | null; source: 'ai' | 'upload'
  /** Par defaut : un depot de l'utilisateur entre dans sa bibliotheque ; un modele construit par une IA attend sa validation. */
  inLibrary?: boolean
  blender?: unknown; jobId?: number | null; n?: number | null; stats?: { objects?: unknown; vertices?: unknown; triangles?: unknown; materials?: unknown; size?: unknown } | null
}

/** Ajoute un modele a la bibliotheque de l'utilisateur. Toutes les limites sont verifiees ici. */
export function addModel(db: Db, userId: number, m: NewModel): ModelRow {
  const l = config.models
  if (m.glb.length > l.maxFile) throw new ModelError(`Modele trop gros (${Math.round(l.maxFile / 1048576)} Mo maximum).`, 413)
  const check = parseGlb(m.glb)
  if (!check.ok) throw new ModelError(check.error)
  let thumb: Buffer | null = null
  if (m.thumb && m.thumb.length) {
    const s = sniff(m.thumb, 'vignette.png')
    if (m.thumb.length > 2 * 1024 * 1024 || !s.ok || s.mime !== 'image/png') throw new ModelError('Vignette invalide (PNG de 2 Mo au plus).')
    thumb = m.thumb
  }
  const t = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM models WHERE user_id = ?').get(userId) as { n: number; b: number }
  if (t.n >= l.maxModels) throw new ModelError(`Bibliotheque de modeles pleine (${l.maxModels} modeles maximum).`, 413)
  if (t.b + m.glb.length > l.userQuota) throw new ModelError('Espace des modeles plein : supprime des modeles.', 413)
  const id = randomBytes(16).toString('hex')
  mkdirSync(dir(), { recursive: true })
  writeFileSync(glbOf(id), m.glb)
  if (thumb) writeFileSync(thumbOf(id), thumb)
  const st = check.stats
  // les statistiques de Blender (si fournies) priment sur celles lues dans le fichier ; elles sont bornees et converties en nombres
  const given = m.stats ?? {}
  const size = Array.isArray(given.size) && given.size.length === 3 && given.size.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (given.size as number[]) : st.size
  db.prepare(`INSERT INTO models (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, userId, cleanTitle(m.title), cleanDescription(m.description), cleanTags(m.tags),
    num(given.triangles) || st.triangles, num(given.vertices) || st.vertices, num(given.objects) || st.objects, num(given.materials) || st.materials,
    size ? size.map((x) => Math.round(Math.abs(x) * 1e4) / 1e4).join(',') : '', m.glb.length, createHash('sha256').update(m.glb).digest('hex'),
    m.source, typeof m.blender === 'string' ? m.blender.slice(0, 20) : null, m.jobId ?? null, m.n ?? null, thumb ? 1 : 0, Date.now(),
    (m.inLibrary ?? m.source === 'upload') ? 1 : 0, JSON.stringify(st.animations),
  )
  return getModel(db, userId, id)!
}

export const getModel = (db: Db, userId: number, id: string) =>
  isModelId(id) ? (db.prepare(`SELECT ${COLS} FROM models WHERE id = ? AND user_id = ?`).get(id, userId) as unknown as ModelRow | undefined) : undefined
/** La bibliotheque : les modeles valides par l'utilisateur (pas les brouillons montres dans un chat). */
export const listModels = (db: Db, userId: number) => db.prepare(`SELECT ${COLS} FROM models WHERE user_id = ? AND in_library = 1 ORDER BY created_at DESC, id`).all(userId) as unknown as ModelRow[]
export const countModels = (db: Db, userId: number) => (db.prepare('SELECT COUNT(*) AS n FROM models WHERE user_id = ? AND in_library = 1').get(userId) as { n: number }).n

/** Modeles montres dans les reponses de ces taches (un bloc `rpm-model` de rang n = le modele de rang n). */
export function modelsForJobs(db: Db, jobIds: number[]): Map<number, ModelRow[]> {
  const out = new Map<number, ModelRow[]>()
  if (!jobIds.length) return out
  for (const r of db.prepare(`SELECT ${COLS} FROM models WHERE job_id IN (${jobIds.map(() => '?').join(',')}) ORDER BY block_n, created_at`).all(...jobIds) as unknown as ModelRow[]) {
    if (!out.has(r.job_id!)) out.set(r.job_id!, [])
    out.get(r.job_id!)!.push(r)
  }
  return out
}

export function editModel(db: Db, userId: number, id: string, f: { title?: unknown; description?: unknown; tags?: unknown }): ModelRow {
  const m = getModel(db, userId, id)
  if (!m) throw new ModelError('Modele introuvable.', 404)
  db.prepare('UPDATE models SET title = ?, description = ?, tags = ? WHERE id = ?').run(cleanTitle(f.title, m.title), cleanDescription(f.description ?? m.description), f.tags !== undefined ? cleanTags(f.tags) : m.tags, id)
  return getModel(db, userId, id)!
}

export function deleteModel(db: Db, userId: number, id: string): boolean {
  if (!getModel(db, userId, id)) return false
  rmSync(glbOf(id), { force: true })
  rmSync(thumbOf(id), { force: true })
  db.prepare('DELETE FROM models WHERE id = ?').run(id)
  return true
}

export const readModel = (id: string): Buffer | null => (isModelId(id) && existsSync(glbOf(id)) ? readFileSync(glbOf(id)) : null)
export const readThumb = (id: string): Buffer | null => (isModelId(id) && existsSync(thumbOf(id)) ? readFileSync(thumbOf(id)) : null)

/** Depot d'un .glb par l'utilisateur : le titre vient du nom du fichier. */
export function addUpload(db: Db, userId: number, rawName: unknown, data: Buffer): ModelRow {
  const name = cleanName(rawName).replace(/\.glb$/i, '')
  return addModel(db, userId, { title: name.replace(/[-_]+/g, ' '), glb: data, source: 'upload' })
}

export function deleteUserModels(db: Db, userId: number) {
  for (const r of db.prepare('SELECT id FROM models WHERE user_id = ?').all(userId) as unknown as { id: string }[]) { rmSync(glbOf(r.id), { force: true }); rmSync(thumbOf(r.id), { force: true }) }
  db.prepare('DELETE FROM models WHERE user_id = ?').run(userId)
}

/** L'utilisateur valide un modele montre dans un chat : il entre dans sa bibliotheque. */
export function addToLibrary(db: Db, userId: number, id: string): ModelRow {
  const m = getModel(db, userId, id)
  if (!m) throw new ModelError('Modele introuvable.', 404)
  db.prepare('UPDATE models SET in_library = 1 WHERE id = ?').run(id)
  return getModel(db, userId, id)!
}

const removeFiles = (ids: string[]) => { for (const id of ids) { rmSync(glbOf(id), { force: true }); rmSync(thumbOf(id), { force: true }) } }

/** Les brouillons (modeles jamais valides) de ces taches : supprimes avec le chat. Les modeles de la bibliotheque restent. */
export function deleteDraftsOfJobs(db: Db, jobIds: number[]): number {
  if (!jobIds.length) return 0
  const rows = db.prepare(`SELECT id FROM models WHERE in_library = 0 AND job_id IN (${jobIds.map(() => '?').join(',')})`).all(...jobIds) as unknown as { id: string }[]
  removeFiles(rows.map((r) => r.id))
  if (rows.length) db.prepare(`DELETE FROM models WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map((r) => r.id))
  return rows.length
}

export const DRAFT_TTL_MS = 30 * 24 * 3600_000
/** Brouillons jamais valides depuis 30 jours : supprimes. */
export function sweepDrafts(db: Db, now = Date.now()): number {
  const rows = db.prepare('SELECT id FROM models WHERE in_library = 0 AND created_at < ?').all(now - DRAFT_TTL_MS) as unknown as { id: string }[]
  removeFiles(rows.map((r) => r.id))
  if (rows.length) db.prepare(`DELETE FROM models WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map((r) => r.id))
  return rows.length
}
