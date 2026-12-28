// Places de test des chats. La reserve d'un projet = ses experiences « Bench » ; DEVELOP (l'experience « Dev ») est la reference 3D.
// Trois etats :
//   available  aucune ligne : n'importe quel chat peut la reserver ;
//   working    une IA y travaille (pendant un tour de son chat) : jamais reservable ;
//   testing    l'IA a fini et l'utilisateur teste : seul le chat qui l'y a mise peut la reprendre (il a recu un retour), l'utilisateur peut la liberer
//              (page du projet), et un « Merger dans main » reussi de son chat la libere aussi.
// Reserver la passe en working ; a la liberation, l'IA choisit testing ou available ; un tour qui se termine sans liberation la rend available.
// Filet de securite : une place working dont le chat n'a plus aucune tache en cours (Worker plante...) est consideree comme disponible.
import type { Db } from './db.ts'
import type { Experience } from './projects.ts'

/** Ce qui a ete publie sur la place a la reservation : la branche RoGit du chat ('rogit') ; 'develop' et 'template' : baux d'avant RoGit. */
export type LeaseSource = 'rogit' | 'develop' | 'template'
export type LeaseState = 'working' | 'testing'
export type BenchState = 'available' | LeaseState
export interface Lease { experience_id: number; chat_id: number; state: LeaseState; source: LeaseSource; leased_at: number; updated_at: number; slot: string | null; target_place_id: number | null; /** 1 : le commit RoGit de sa liberation a echoue, sa 3D n'est que sur la place. */ uncommitted: number }
export interface BenchEntry { experience: Experience; lease: (Lease & { chat_title: string }) | null; state: BenchState }

/** Condition SQL : le chat du bail `l` a une reponse en cours (sinon un bail « working » est perime). */
const CHAT_BUSY = `EXISTS (SELECT 1 FROM chat_messages m JOIN jobs j ON j.id = m.job_id WHERE m.chat_id = l.chat_id AND j.status IN ('queued', 'running'))`

/** Condition SQL : le tableur de balancing est en train de publier sur l'experience `e` (balancing-publish.ts) : aucun agent ne la prend entre-temps. */
const PUBLISHING = `EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'place.build' AND j.status IN ('queued', 'running') AND json_extract(j.payload_json, '$.target.experienceId') = e.id)`

/** Supprime les baux « working » perimes du projet (le tour de leur chat s'est termine sans liberer la place). */
function dropStale(db: Db, projectId: number) {
  db.prepare(`DELETE FROM place_leases AS l WHERE l.state = 'working' AND NOT ${CHAT_BUSY} AND l.experience_id IN (SELECT id FROM experiences WHERE project_id = ?)`).run(projectId)
}

/** Les bancs d'essai du projet et leur etat. */
export function listBenches(db: Db, projectId: number): BenchEntry[] {
  dropStale(db, projectId)
  const rows = db.prepare(`SELECT e.*, l.chat_id, l.state AS lease_state, l.source, l.leased_at, l.updated_at, l.slot, l.target_place_id, l.uncommitted, c.title AS chat_title
    FROM experiences e LEFT JOIN place_leases l ON l.experience_id = e.id LEFT JOIN chats c ON c.id = l.chat_id
    WHERE e.project_id = ? AND e.kind = 'bench' ORDER BY e.id`).all(projectId) as unknown as (Experience & { chat_id: number | null; lease_state: LeaseState; source: LeaseSource; leased_at: number; updated_at: number; slot: string | null; target_place_id: number | null; uncommitted: number; chat_title: string })[]
  return rows.map(({ chat_id, lease_state, source, leased_at, updated_at, slot, target_place_id, uncommitted, chat_title, ...experience }) => {
    const lease = chat_id === null ? null : { experience_id: experience.id, chat_id, state: lease_state, source, leased_at, updated_at, slot, target_place_id, uncommitted, chat_title }
    return { experience, lease, state: lease ? lease.state : 'available' }
  })
}

/** Le bail d'un chat (working ou testing) et sa place. */
export function leaseOfChat(db: Db, chatId: number): (Lease & { experience: Experience }) | undefined {
  const r = db.prepare('SELECT * FROM place_leases WHERE chat_id = ?').get(chatId) as unknown as Lease | undefined
  if (!r) return undefined
  return { ...r, experience: db.prepare('SELECT * FROM experiences WHERE id = ?').get(r.experience_id) as unknown as Experience }
}

/**
 * Reserve une place disponible pour le chat et la passe en working (avant la publication : deux chats ne peuvent pas prendre la meme).
 * null : aucune place disponible. skip : places a eviter (deja essayees : Roblox les refuse, un Studio y est encore ouvert).
 */
export function reserveBench(db: Db, projectId: number, chatId: number, source: LeaseSource, now = Date.now(), skip: number[] = []): Experience | null {
  db.exec('BEGIN IMMEDIATE')
  try {
    dropStale(db, projectId)
    const ids = skip.filter(Number.isInteger)
    const free = db.prepare(`SELECT e.* FROM experiences e WHERE e.project_id = ? AND e.kind = 'bench' AND NOT EXISTS (SELECT 1 FROM place_leases l WHERE l.experience_id = e.id) AND NOT ${PUBLISHING}${ids.length ? ` AND e.id NOT IN (${ids.join(',')})` : ''} ORDER BY e.id LIMIT 1`).get(projectId) as unknown as Experience | undefined
    if (free) db.prepare("INSERT INTO place_leases (experience_id, chat_id, state, source, leased_at, updated_at) VALUES (?, ?, 'working', ?, ?, ?)").run(free.id, chatId, source, now, now)
    db.exec('COMMIT')
    return free ?? null
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

/** Emplacement du bail et place reellement utilisee dans le banc d'essai (celle de l'emplacement, sinon sa place de depart). */
export function setLeaseTarget(db: Db, chatId: number, slot: string | null, placeId: number) {
  db.prepare('UPDATE place_leases SET slot = ?, target_place_id = ? WHERE chat_id = ?').run(slot, placeId, chatId)
}

/** La place de test d'un bail (celle de son emplacement, ou la place de depart du banc d'essai). */
export const leasePlaceId = (l: { target_place_id: number | null; experience: Experience }) => l.target_place_id ?? l.experience.place_id

/** Change l'etat du bail du chat (testing -> working quand il reprend sa place ; working -> testing a la liberation). uncommitted : le commit RoGit a echoue. */
export function setLeaseState(db: Db, chatId: number, state: LeaseState, o: { uncommitted?: boolean; now?: number } = {}): boolean {
  return Number(db.prepare('UPDATE place_leases SET state = ?, uncommitted = ?, updated_at = ? WHERE chat_id = ?').run(state, o.uncommitted ? 1 : 0, o.now ?? Date.now(), chatId).changes) > 0
}

/** Rend la place du chat disponible ; renvoie la place liberee. */
export function releaseChatLease(db: Db, chatId: number): Experience | null {
  const l = leaseOfChat(db, chatId)
  if (!l) return null
  db.prepare('DELETE FROM place_leases WHERE chat_id = ?').run(chatId)
  return l.experience
}

/** L'utilisateur libere une place en test (une place working appartient a l'IA qui y travaille : on n'y touche pas). */
export function releaseTestingBench(db: Db, projectId: number, experienceId: number): boolean {
  return Number(db.prepare("DELETE FROM place_leases WHERE state = 'testing' AND experience_id = ? AND experience_id IN (SELECT id FROM experiences WHERE project_id = ?)").run(experienceId, projectId).changes) > 0
}

/** Libere la place en test d'un chat (apres un « Merger dans main » reussi) ; sans effet si l'IA l'a reprise entre-temps, ou si sa 3D n'a pas pu etre commitee. */
export function releaseTestingOfChat(db: Db, chatId: number): boolean {
  return Number(db.prepare("DELETE FROM place_leases WHERE state = 'testing' AND uncommitted = 0 AND chat_id = ?").run(chatId).changes) > 0
}

/** Place mise en test par une reponse de l'IA (une tache) : affichee sous cette reponse. */
export interface PlaceTest { job_id: number; place_id: number; label: string; slot: string | null; published: boolean }

export function recordPlaceTest(db: Db, jobId: number, chatId: number, t: { placeId: number; label: string; slot: string | null; published: boolean }, now = Date.now()) {
  db.prepare('INSERT OR REPLACE INTO place_tests (job_id, chat_id, place_id, label, slot, published, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(jobId, chatId, t.placeId, t.label, t.slot, t.published ? 1 : 0, now)
}

export function placeTestsForJobs(db: Db, jobIds: number[]): Map<number, PlaceTest> {
  const out = new Map<number, PlaceTest>()
  if (!jobIds.length) return out
  const rows = db.prepare(`SELECT job_id, place_id, label, slot, published FROM place_tests WHERE job_id IN (${jobIds.map(() => '?').join(',')})`).all(...jobIds) as unknown as (Omit<PlaceTest, 'published'> & { published: number })[]
  for (const r of rows) out.set(r.job_id, { ...r, published: r.published === 1 })
  return out
}
