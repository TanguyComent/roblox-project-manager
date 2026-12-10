// Emplacements du jeu : les places du depot (lobby, game, tutorial...), un dossier places/<nom> cree par le script du template.
//   - Ajouter : la ligne est enregistree (« creating »), puis une tache git sur un Worker lance « npm run createPlace -- <nom> <port> » sur la branche
//     principale, commite « feat(<nom>): Added place <nom> to the project » et pousse. Le resultat de la tache fait passer l'emplacement en « ready »
//     (ou « failed », avec l'erreur).
//   - Retirer : « removing », puis la tache supprime places/<nom>, commite « feat(<nom>): Removed place <nom> from the project » et pousse ; la ligne
//     disparait quand c'est fait (en cas d'echec, l'emplacement redevient « ready » avec l'erreur).
// Pour chaque experience (Release, Dev, Bench), on dit quelle place de son univers correspond a quel emplacement (experience_places).
import type { Db } from './db.ts'

export type SlotStatus = 'creating' | 'ready' | 'removing' | 'failed'
export interface Slot { id: number; project_id: number; name: string; rojo_port: number; status: SlotStatus; error: string | null; job_id: number | null; created_at: number }

export const MAX_SLOTS = 30
/** Premier port Rojo attribue (comme le README du template : Game = 8100). */
export const FIRST_ROJO_PORT = 8100
const RESERVED = new Set(['common', 'place_name'])

export class SlotError extends Error {
  readonly status: 400 | 404 | 409
  constructor(message: string, status: 400 | 404 | 409 = 400) { super(message); this.status = status }
}

/** Nom d'emplacement : celui du dossier places/<nom> (et des scripts du template). */
export function slotNameProblem(name: string): string | null {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name)) return 'Nom invalide : une lettre, puis lettres, chiffres, - ou _ (32 caracteres maximum).'
  if (RESERVED.has(name.toLowerCase())) return `« ${name} » est reserve par le template.`
  return null
}

export const listSlots = (db: Db, projectId: number) =>
  db.prepare('SELECT * FROM project_slots WHERE project_id = ? ORDER BY name COLLATE NOCASE').all(projectId) as unknown as Slot[]

export const getSlot = (db: Db, projectId: number, id: number) =>
  db.prepare('SELECT * FROM project_slots WHERE id = ? AND project_id = ?').get(id, projectId) as unknown as Slot | undefined

export const slotByName = (db: Db, projectId: number, name: string) =>
  db.prepare('SELECT * FROM project_slots WHERE project_id = ? AND name = ? COLLATE NOCASE').get(projectId, name) as unknown as Slot | undefined

/** Enregistre un nouvel emplacement (« creating ») avec le premier port libre du projet. */
export function addSlot(db: Db, projectId: number, name: string): Slot {
  const bad = slotNameProblem(name)
  if (bad) throw new SlotError(bad)
  const all = listSlots(db, projectId)
  if (all.length >= MAX_SLOTS) throw new SlotError(`Trop d'emplacements (${MAX_SLOTS} maximum).`, 409)
  if (all.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new SlotError('Cet emplacement existe deja.', 409)
  const used = new Set(all.map((s) => s.rojo_port))
  let port = FIRST_ROJO_PORT
  while (used.has(port)) port++
  const r = db.prepare("INSERT INTO project_slots (project_id, name, rojo_port, status, created_at) VALUES (?, ?, ?, 'creating', ?)").run(projectId, name, port, Date.now())
  return getSlot(db, projectId, Number(r.lastInsertRowid))!
}

export function setSlotJob(db: Db, slotId: number, status: SlotStatus, jobId: number | null, error: string | null = null) {
  db.prepare('UPDATE project_slots SET status = ?, job_id = ?, error = ? WHERE id = ?').run(status, jobId, error, slotId)
}

/** Reporte le resultat des taches git terminees sur les emplacements du projet (appele a l'affichage). */
export function syncSlots(db: Db, projectId: number) {
  for (const s of listSlots(db, projectId)) {
    if ((s.status !== 'creating' && s.status !== 'removing') || s.job_id === null) continue
    const job = db.prepare('SELECT status, error FROM jobs WHERE id = ?').get(s.job_id) as { status: string; error: string | null } | undefined
    if (!job || job.status === 'queued' || job.status === 'running') continue
    const error = job.status === 'succeeded' ? null : (job.error ?? (job.status === 'cancelled' ? 'tache annulee' : 'echec')).slice(0, 400)
    if (s.status === 'creating') setSlotJob(db, s.id, error ? 'failed' : 'ready', s.job_id, error)
    else if (error) setSlotJob(db, s.id, 'ready', s.job_id, `Suppression impossible : ${error}`)
    else db.prepare('DELETE FROM project_slots WHERE id = ?').run(s.id)
  }
}

/** Supprime directement un emplacement dont la creation a echoue (rien n'a ete pousse). */
export function forgetSlot(db: Db, projectId: number, id: number): boolean {
  return Number(db.prepare("DELETE FROM project_slots WHERE id = ? AND project_id = ? AND status = 'failed'").run(id, projectId).changes) > 0
}

// --- places des experiences -------------------------------------------------------------------------------------------------------------
export interface PlaceSlot { place_id: number; slot_id: number; slot: string }

/** Place -> emplacement, pour une experience. */
export const placeSlots = (db: Db, experienceId: number) =>
  db.prepare('SELECT ep.place_id, ep.slot_id, s.name AS slot FROM experience_places ep JOIN project_slots s ON s.id = ep.slot_id WHERE ep.experience_id = ?').all(experienceId) as unknown as PlaceSlot[]

/** Associe une place de l'experience a un emplacement (slotId null : retire l'association). Un emplacement n'a qu'une place par experience. */
export function setPlaceSlot(db: Db, projectId: number, experienceId: number, placeId: number, slotId: number | null) {
  if (slotId !== null && !getSlot(db, projectId, slotId)) throw new SlotError('Emplacement inconnu.', 404)
  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM experience_places WHERE experience_id = ? AND place_id = ?').run(experienceId, placeId)
    if (slotId !== null) {
      db.prepare('DELETE FROM experience_places WHERE experience_id = ? AND slot_id = ?').run(experienceId, slotId) // l'ancienne place de cet emplacement
      db.prepare('INSERT INTO experience_places (experience_id, place_id, slot_id) VALUES (?, ?, ?)').run(experienceId, placeId, slotId)
    }
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

/** La place d'une experience pour un emplacement (null : aucune associee). */
export function placeForSlot(db: Db, experienceId: number, slot: string): number | null {
  const r = db.prepare('SELECT ep.place_id FROM experience_places ep JOIN project_slots s ON s.id = ep.slot_id WHERE ep.experience_id = ? AND s.name = ? COLLATE NOCASE').get(experienceId, slot) as { place_id: number } | undefined
  return r ? r.place_id : null
}
