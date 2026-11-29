// Images generees par une IA (Codex, sur un Worker) pendant un chat : l'agent les cree avec l'outil `image_generate`, le Worker les envoie ici, et elles s'affichent
// sous la reponse du chat. L'utilisateur peut les agrandir, les AJOUTER a sa bibliotheque d'images, ou les VALIDER comme image de reference (l'agent s'en sert
// ensuite, par exemple pour construire un modele 3D). Fichiers dans DATA_DIR/generated/<id>, metadonnees en base.
//
// SECURITE : seuls PNG / JPEG / WebP verifies par leurs octets sont acceptes (jamais de SVG) ; le fichier est servi en ligne avec une politique `sandbox` et nosniff ;
// le texte de la demande (prompt) est affiche echappe et borne.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sniff } from './attachments.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { addImage, cleanHint, imageSize, type LibraryImage } from './library.ts'

export const MAX_GENERATED_BYTES = 16 * 1024 * 1024
export const MAX_PER_CALL = 4
/** Images generees pas encore ajoutees a la bibliotheque : au-dela, il faut en supprimer (ou les ajouter). */
export const MAX_DRAFTS = 300
export const DRAFT_TTL_MS = 30 * 24 * 3600_000
const ID = /^[0-9a-f]{32}$/
export const isGeneratedId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)

export interface GeneratedRow {
  id: string; user_id: number; job_id: number | null; chat_id: number | null; prompt: string; mime: string; size: number; width: number; height: number
  sha256: string; approved: number; library_id: string | null; created_at: number
}
export class GeneratedError extends Error {
  status: 400 | 404 | 409 | 413
  constructor(message: string, status: 400 | 404 | 409 | 413 = 400) { super(message); this.status = status }
}

const dir = () => join(resolve(config.dataDir), 'generated')
const fileOf = (id: string) => join(dir(), id)
const COLS = 'id, user_id, job_id, chat_id, prompt, mime, size, width, height, sha256, approved, library_id, created_at'
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

export const cleanPrompt = (raw: unknown): string => (typeof raw === 'string' ? raw : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, ' ').trim().slice(0, 1500)

/** Enregistre une image envoyee par un Worker pendant une tache de chat. */
export function addGenerated(db: Db, userId: number, o: { jobId: number; chatId: number | null; prompt: unknown; data: Buffer }): GeneratedRow {
  if (o.data.length > MAX_GENERATED_BYTES) throw new GeneratedError(`Image trop grosse (${MAX_GENERATED_BYTES / 1048576} Mo maximum).`, 413)
  const s = sniff(o.data, 'image.png')
  if (!s.ok || s.kind !== 'image' || !EXT[s.mime]) throw new GeneratedError('Seules les images PNG, JPEG et WebP sont acceptees.')
  const drafts = (db.prepare('SELECT COUNT(*) AS n FROM generated_images WHERE user_id = ? AND library_id IS NULL').get(userId) as { n: number }).n
  if (drafts >= MAX_DRAFTS) throw new GeneratedError(`Trop d'images generees non gardees (${MAX_DRAFTS}) : ajoute-en a ta bibliotheque ou supprime des chats.`, 413)
  const id = randomBytes(16).toString('hex')
  mkdirSync(dir(), { recursive: true })
  writeFileSync(fileOf(id), o.data)
  const dims = imageSize(o.data) ?? { width: 0, height: 0 }
  db.prepare('INSERT INTO generated_images (id, user_id, job_id, chat_id, prompt, mime, size, width, height, sha256, approved, library_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)')
    .run(id, userId, o.jobId, o.chatId, cleanPrompt(o.prompt), s.mime, o.data.length, dims.width, dims.height, createHash('sha256').update(o.data).digest('hex'), Date.now())
  return getGenerated(db, userId, id)!
}

export const getGenerated = (db: Db, userId: number, id: string) =>
  isGeneratedId(id) ? (db.prepare(`SELECT ${COLS} FROM generated_images WHERE id = ? AND user_id = ?`).get(id, userId) as unknown as GeneratedRow | undefined) : undefined

export function readGenerated(id: string): Buffer | null {
  return isGeneratedId(id) && existsSync(fileOf(id)) ? readFileSync(fileOf(id)) : null
}

/** Images generees par ces taches, groupees par tache (ordre de creation). */
export function generatedForJobs(db: Db, jobIds: number[]): Map<number, GeneratedRow[]> {
  const out = new Map<number, GeneratedRow[]>()
  if (!jobIds.length) return out
  const rows = db.prepare(`SELECT ${COLS} FROM generated_images WHERE job_id IN (${jobIds.map(() => '?').join(',')}) ORDER BY created_at, rowid`).all(...jobIds) as unknown as GeneratedRow[]
  for (const r of rows) { const k = r.job_id as number; if (!out.has(k)) out.set(k, []); out.get(k)!.push(r) }
  return out
}

/** Images de ce chat que l'utilisateur a validees (ou ajoutees a sa bibliotheque) : l'agent peut s'en servir de reference. */
export const approvedOfChat = (db: Db, userId: number, chatId: number) =>
  db.prepare(`SELECT ${COLS} FROM generated_images WHERE user_id = ? AND chat_id = ? AND (approved = 1 OR library_id IS NOT NULL) ORDER BY created_at DESC, rowid DESC LIMIT 20`).all(userId, chatId) as unknown as GeneratedRow[]

/** L'utilisateur valide (ou retire la validation d') une image : elle devient une image de reference de ce chat. */
export function setApproved(db: Db, userId: number, id: string, approved: boolean): GeneratedRow {
  if (!getGenerated(db, userId, id)) throw new GeneratedError('Image introuvable.', 404)
  db.prepare('UPDATE generated_images SET approved = ? WHERE id = ?').run(approved ? 1 : 0, id)
  return getGenerated(db, userId, id)!
}

/** L'utilisateur ajoute l'image a sa bibliotheque (« en attente » de tri, source « generated ») ; une seule fois par image. Elle compte aussi comme validee. */
export function addToLibrary(db: Db, userId: number, id: string): { row: GeneratedRow; image: LibraryImage } {
  const g = getGenerated(db, userId, id)
  const data = g ? readGenerated(id) : null
  if (!g || !data) throw new GeneratedError('Image introuvable.', 404)
  if (g.library_id) throw new GeneratedError('Cette image est deja dans ta bibliotheque.', 409)
  const image = addImage(db, userId, `image-ia-${id.slice(0, 8)}.${EXT[g.mime] ?? 'png'}`, data, 'generated', 'Generee par IA (chat)', cleanHint(g.prompt))
  db.prepare('UPDATE generated_images SET library_id = ?, approved = 1 WHERE id = ?').run(image.id, id)
  return { row: getGenerated(db, userId, id)!, image }
}

const removeFiles = (ids: string[]) => { for (const id of ids) rmSync(fileOf(id), { force: true }) }

/** Supprime une image generee (la bibliotheque garde sa propre copie si elle y a ete ajoutee). */
export function deleteGenerated(db: Db, userId: number, id: string): boolean {
  if (!getGenerated(db, userId, id)) return false
  db.prepare('DELETE FROM generated_images WHERE id = ?').run(id)
  removeFiles([id])
  return true
}

/** Les images generees dans ce chat : supprimees avec lui (celles ajoutees a la bibliotheque y restent : elle a sa propre copie). */
export function deleteGeneratedOfChat(db: Db, chatId: number): number {
  const rows = db.prepare('SELECT id FROM generated_images WHERE chat_id = ?').all(chatId) as unknown as { id: string }[]
  removeFiles(rows.map((r) => r.id))
  db.prepare('DELETE FROM generated_images WHERE chat_id = ?').run(chatId)
  return rows.length
}

/** Images generees depuis plus de 30 jours : supprimees (la bibliotheque a sa propre copie de celles qui ont ete ajoutees). */
export function sweepGenerated(db: Db, now = Date.now()): number {
  const rows = db.prepare('SELECT id FROM generated_images WHERE created_at < ?').all(now - DRAFT_TTL_MS) as unknown as { id: string }[]
  removeFiles(rows.map((r) => r.id))
  if (rows.length) db.prepare(`DELETE FROM generated_images WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map((r) => r.id))
  return rows.length
}

export function deleteUserGenerated(db: Db, userId: number) {
  removeFiles((db.prepare('SELECT id FROM generated_images WHERE user_id = ?').all(userId) as unknown as { id: string }[]).map((r) => r.id))
  db.prepare('DELETE FROM generated_images WHERE user_id = ?').run(userId)
}
