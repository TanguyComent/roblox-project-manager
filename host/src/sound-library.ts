// Bibliotheque de sons de l'utilisateur, sur le modele de celle des images (library.ts) : les lignes `sounds` marquees `in_library`.
//
// Y entrent : les fichiers deposes (MP3, WAV, OGG, FLAC, ou un pack ZIP), les sons crees dans un chat que l'utilisateur garde, et tout son publie sur Roblox.
// Un fichier depose est « en attente » : il s'ecoute, se cherche et se publie deja. Le tri le decrit : type, categorie (sa situation d'usage), sujet, description, mots-cles.
// L'agent qui trie N'ENTEND PAS les sons : il se fie au nom du fichier, a son dossier, au pack et a la duree ; ce qui ne dit rien part en « a-identifier », a ecouter.
//
// SECURITE : un fichier n'est accepte que si son contenu est un son lisible (audio.ts) ; tout ce que renvoie l'agent est revalide ici avant d'etre enregistre.
import { createHash } from 'node:crypto'
import { cleanName } from './attachments.ts'
import { AUDIO_EXT, audioInfo } from './audio.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { LibraryError, accountPart, claudeRequires, cleanDescription, cleanHint, cleanOrigin, cleanScope, cleanSubject, cleanTags, importZip, type ZipReport } from './library.ts'
import { cleanText, getSound, isSoundId, removeSoundFiles, writeSound, type SoundRow } from './sounds.ts'
import type { WorkerHub } from './worker-hub.ts'
import { getJob } from './workers.ts'

export const SORT_BATCH = 80
export const FIND_LIMIT = 12
/** Points de depart du vocabulaire : l'agent les reutilise et n'en ajoute un que s'il manque vraiment. */
export const SEED_CATEGORIES = ['interface', 'combat', 'pas', 'impact', 'objet', 'ambiance', 'nature', 'creature', 'voix', 'vehicule', 'machine', 'magie', 'recompense', 'alerte', 'musique']
export const UNKNOWN = 'a-identifier'

export type Facet = 'category' | 'subject'
export interface SoundCounts { pending: number; sorting: number; sorted: number }

const title50 = (raw: unknown) => cleanText(raw).slice(0, 50)
/** « UI_Click-01.wav » devient « UI Click 01 ». */
const titleOfFile = (name: string) => title50(name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_\-.]+/g, ' ')) || 'son'

// --- lecture ----------------------------------------------------------------------------------------------------------------------------------------

export const listLibrarySounds = (db: Db, userId: number) =>
  db.prepare('SELECT * FROM sounds WHERE user_id = ? AND in_library = 1 ORDER BY created_at DESC, rowid DESC').all(userId) as unknown as SoundRow[]

export function soundCounts(db: Db, userId: number): SoundCounts {
  const c: SoundCounts = { pending: 0, sorting: 0, sorted: 0 }
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM sounds WHERE user_id = ? AND in_library = 1 GROUP BY status').all(userId) as unknown as { status: SoundRow['status']; n: number }[]) c[r.status] = r.n
  return c
}

/** Un son de la bibliotheque (les sons d'un chat qui n'y sont pas ne se modifient pas d'ici). */
const inLibrary = (db: Db, userId: number, id: unknown): SoundRow | undefined => {
  const s = typeof id === 'string' ? getSound(db, userId, id) : undefined
  return s?.in_library ? s : undefined
}

// --- ajout, modification, suppression -----------------------------------------------------------------------------------------------------------------

/** Ajoute un fichier (« en attente »). Toutes les limites sont verifiees ici. */
export function addSound(db: Db, userId: number, rawName: unknown, data: Buffer, origin = '', hint = ''): SoundRow {
  const l = config.sounds
  if (data.length > l.maxFile) throw new LibraryError(`Son trop gros (${Math.round(l.maxFile / 1048576)} Mo maximum).`, 413)
  const name = cleanName(rawName)
  const info = audioInfo(data)
  if (!info) throw new LibraryError('Seuls les sons MP3, WAV, OGG et FLAC lisibles sont acceptes.')
  const sha256 = createHash('sha256').update(data).digest('hex')
  const twin = db.prepare('SELECT title FROM sounds WHERE user_id = ? AND in_library = 1 AND sha256 = ?').get(userId, sha256) as { title: string } | undefined
  if (twin) throw new LibraryError(`Deja dans ta bibliotheque (« ${twin.title} »).`, 409)
  const t = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM sounds WHERE user_id = ? AND in_library = 1').get(userId) as { n: number; b: number }
  if (t.n >= l.maxSounds) throw new LibraryError(`Bibliotheque pleine (${l.maxSounds} sons maximum).`, 413)
  if (t.b + data.length > l.userQuota) throw new LibraryError('Espace de la bibliotheque plein : supprime des sons.', 413)
  const id = writeSound(data)
  // un premier avis sur le type, que le tri ou l'utilisateur corrige : un son long est le plus souvent une musique
  db.prepare("INSERT INTO sounds (id, user_id, source, in_library, status, kind, title, file_name, origin, hint, mime, duration_ms, sample_rate, size, sha256, created_at) VALUES (?, ?, 'upload', 1, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, userId, info.ms >= 45_000 ? 'music' : 'effect', titleOfFile(name), name, cleanOrigin(origin), cleanHint(hint), info.mime, info.ms, info.hz, data.length, sha256, Date.now())
  return getSound(db, userId, id)!
}

/** Importe les sons d'un pack ZIP (voir importZip : le reste de l'archive est ignore). */
export const addSoundZip = (db: Db, userId: number, zipPath: string, zipName: string): Promise<ZipReport> => importZip(userId, zipPath, zipName, {
  ext: AUDIO_EXT, maxFile: config.sounds.maxFile, known: listLibrarySounds(db, userId).map((s) => s.sha256),
  add: (name, data, origin, hint) => { addSound(db, userId, name, data, origin, hint) },
})

/** Garde un son cree dans un chat : il survit desormais a ce chat. */
export function keepSound(db: Db, userId: number, id: string): SoundRow {
  if (!getSound(db, userId, id)) throw new LibraryError('Son introuvable.', 404)
  db.prepare('UPDATE sounds SET in_library = 1 WHERE id = ?').run(id)
  return getSound(db, userId, id)!
}

export interface SoundEdit { title?: unknown; kind?: unknown; category?: unknown; subject?: unknown; description?: unknown; tags?: unknown; origin?: unknown; loop?: boolean }

/** Modification a la main. Donner une categorie a un son en attente le range : pas besoin d'une IA pour un son qu'on vient d'ecouter. */
export function editSound(db: Db, userId: number, id: string, f: SoundEdit): SoundRow {
  const s = inLibrary(db, userId, id)
  if (!s) throw new LibraryError('Son introuvable.', 404)
  if (s.status === 'sorting') throw new LibraryError('Ce son est en cours de tri.', 409)
  const category = cleanText(f.category) ? cleanScope(f.category) : s.category
  db.prepare('UPDATE sounds SET title = ?, kind = ?, category = ?, subject = ?, description = ?, tags = ?, origin = ?, looped = ?, status = ? WHERE id = ?')
    .run(title50(f.title) || s.title, f.kind === 'effect' || f.kind === 'music' ? f.kind : s.kind, category, f.subject !== undefined ? cleanSubject(f.subject) : s.subject,
      f.description !== undefined ? cleanDescription(f.description) : s.description, f.tags !== undefined ? cleanTags(f.tags) : s.tags, f.origin !== undefined ? cleanOrigin(f.origin) : s.origin,
      f.loop === undefined ? s.looped : f.loop ? 1 : 0, category ? 'sorted' : 'pending', id)
  return getSound(db, userId, id)!
}

/** Renomme une categorie ou un sujet sur tous les sons : fusionne aussi deux valeurs en une. */
export function renameSoundFacet(db: Db, userId: number, facet: Facet, from: unknown, to: unknown): number {
  const a = cleanSubject(from)
  const b = cleanSubject(to)
  if (!a || !b) throw new LibraryError('Nom invalide.')
  return Number(db.prepare(`UPDATE sounds SET ${facet} = ? WHERE user_id = ? AND in_library = 1 AND ${facet} = ? AND status != 'sorting'`).run(b, userId, a).changes)
}

export function deleteSound(db: Db, userId: number, id: string): boolean {
  const s = inLibrary(db, userId, id)
  if (!s) return false
  if (s.status === 'sorting') throw new LibraryError('Ce son est en cours de tri.', 409)
  db.prepare('DELETE FROM sounds WHERE id = ?').run(id)
  removeSoundFiles([{ id }])
  return true
}

// --- tri par un agent (tache sound.sort, voir worker/src/sound-library.ts) ------------------------------------------------------------------------------

export const soundCategories = (db: Db, userId: number) =>
  (db.prepare("SELECT category AS v FROM sounds WHERE user_id = ? AND in_library = 1 AND category != '' GROUP BY category ORDER BY COUNT(*) DESC, category LIMIT 60").all(userId) as unknown as { v: string }[]).map((r) => r.v)
const subjects = (db: Db, userId: number) =>
  (db.prepare("SELECT subject AS v FROM sounds WHERE user_id = ? AND in_library = 1 AND subject != '' GROUP BY subject ORDER BY COUNT(*) DESC, subject LIMIT 150").all(userId) as unknown as { v: string }[]).map((r) => r.v)

/** Envoie des sons en attente a un agent, par lots. `want` : nombre TOTAL de sons a trier dans cette serie (absent : tous). */
export function startSoundSort(db: Db, hub: WorkerHub, userId: number, want?: number): { jobId: number; count: number } {
  if (want !== undefined && (!Number.isInteger(want) || want < 1)) throw new LibraryError('Indique un nombre de sons a trier (1 au moins).')
  if (soundCounts(db, userId).sorting) throw new LibraryError('Un tri est deja en cours.', 409)
  const rows = db.prepare("SELECT * FROM sounds WHERE user_id = ? AND in_library = 1 AND status = 'pending' ORDER BY created_at, rowid LIMIT ?").all(userId, Math.min(SORT_BATCH, want ?? SORT_BATCH)) as unknown as SoundRow[]
  if (!rows.length) throw new LibraryError('Aucun son en attente.', 409)
  // la charge d'une tache est bornee (voir insertJob) : des noms et des dossiers longs reduisent le lot
  let room = 20_000
  const batch = rows.map((s) => ({ id: s.id, name: s.file_name, duration: s.duration_ms / 1000, origin: s.origin, hint: s.hint })).filter((s) => (room -= JSON.stringify(s).length + 1) > 0)
  const jobId = hub.enqueue(userId, 'sound.sort', {
    sounds: batch,
    categories: [...new Set([...SEED_CATEGORIES, ...soundCategories(db, userId)])].filter((x) => x !== UNKNOWN), subjects: subjects(db, userId),
    ...(want !== undefined ? { want } : {}), ...accountPart(db, userId),
  }, { requires: claudeRequires(db, userId) })
  for (const s of batch) db.prepare("UPDATE sounds SET status = 'sorting', sort_job_id = ? WHERE id = ?").run(jobId, s.id)
  return { jobId, count: batch.length }
}

const sortJobs = (db: Db, userId: number) =>
  (db.prepare("SELECT DISTINCT sort_job_id AS j FROM sounds WHERE user_id = ? AND status = 'sorting'").all(userId) as unknown as { j: number }[]).map((r) => r.j)
const release = (db: Db, userId: number, jobId: number) => { db.prepare("UPDATE sounds SET status = 'pending', sort_job_id = NULL WHERE user_id = ? AND status = 'sorting' AND sort_job_id = ?").run(userId, jobId) }

/** Arrete le tri en cours : les sons reviennent « en attente ». */
export function cancelSoundSort(db: Db, hub: WorkerHub, userId: number) {
  for (const j of sortJobs(db, userId)) { hub.cancel(userId, j); release(db, userId, j) }
}

/** Reporte le resultat des tris termines et lance le lot suivant (appelee a l'ouverture de la page et pendant son suivi en direct). */
export function syncSoundSort(db: Db, hub: WorkerHub, userId: number): { error: string | null } {
  let error: string | null = null
  for (const jobId of sortJobs(db, userId)) {
    const job = getJob(db, userId, jobId)
    if (job?.status === 'queued' || job?.status === 'running') continue
    const n = job?.status === 'succeeded' ? applySoundSort(db, userId, jobId, job.result) : 0
    release(db, userId, jobId) // les sons sans proposition valable retournent en attente
    if (job && job.status !== 'succeeded') error = job.status === 'cancelled' ? 'Tri annule.' : `Le tri a echoue : ${String(job.error ?? 'erreur inconnue').slice(0, 300)}`
    const want = (job?.payload as { want?: unknown } | null | undefined)?.want
    const left = typeof want === 'number' ? want - n : undefined
    // un lot sans aucun progres arrete la serie
    if (n > 0 && (left === undefined || left > 0) && soundCounts(db, userId).pending) startSoundSort(db, hub, userId, left)
  }
  return { error }
}

const entries = (result: unknown, key: string): Record<string, unknown>[] => {
  const list = result && typeof result === 'object' ? (result as Record<string, unknown>)[key] : null
  return Array.isArray(list) ? list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object') : []
}

/** Applique ce que l'agent a decide ; tout est revalide. */
export function applySoundSort(db: Db, userId: number, jobId: number, result: unknown): number {
  let n = 0
  for (const e of entries(result, 'sorted')) {
    const s = inLibrary(db, userId, e.id)
    const description = cleanDescription(e.description)
    if (!s || s.status !== 'sorting' || s.sort_job_id !== jobId || !description) continue
    db.prepare("UPDATE sounds SET status = 'sorted', sort_job_id = NULL, kind = ?, category = ?, title = ?, subject = ?, description = ?, tags = ? WHERE id = ?")
      .run(e.kind === 'music' || e.kind === 'effect' ? e.kind : s.kind, cleanText(e.category) ? cleanScope(e.category) : UNKNOWN, title50(e.title) || s.title, cleanSubject(e.subject), description, cleanTags(e.tags), s.id)
    n++
  }
  return n
}

// --- recherche ----------------------------------------------------------------------------------------------------------------------------------------

const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
export const wordsOf = (s: string) => norm(s).split(/[^a-z0-9]+/).filter(Boolean)
const describe = (s: SoundRow) => wordsOf([s.description, s.prompt, s.file_name, s.origin, s.hint].join(' '))

/** Filtre de la page : TOUS les mots doivent apparaitre quelque part. */
export function matchesSound(s: SoundRow, q: string): boolean {
  const hay = norm([s.title, s.category, s.subject, s.tags, s.kind === 'music' ? 'musique' : 'effet', s.description, s.prompt, s.file_name, s.origin, s.hint].join(' '))
  return wordsOf(q).every((w) => hay.includes(w))
}

export interface SoundSearch { query?: string; kind?: string; category?: string; limit?: number; /** ajoute les sons de ce projet qui ne sont pas (encore) dans la bibliotheque */ projectId?: number | null }

/** Recherche des agents : la bibliotheque, plus les sons du projet. Les meilleurs d'abord ; sans mots, les plus recents. Un identifiant complet retrouve ce son. */
export function searchSounds(db: Db, userId: number, o: SoundSearch): SoundRow[] {
  const query = cleanText(o.query)
  let rows = db.prepare('SELECT * FROM sounds WHERE user_id = ? AND (in_library = 1 OR project_id = ?) ORDER BY created_at DESC, rowid DESC').all(userId, o.projectId ?? null) as unknown as SoundRow[]
  if (isSoundId(query)) return rows.filter((r) => r.id === query)
  if (o.kind === 'effect' || o.kind === 'music') rows = rows.filter((r) => r.kind === o.kind)
  if (cleanText(o.category)) { const c = cleanScope(o.category); rows = rows.filter((r) => r.category === c) }
  const q = wordsOf(query)
  if (q.length) {
    rows = rows.map((r) => {
      const main = wordsOf([r.title, r.subject, r.tags].join(' '))
      const rest = [...wordsOf(r.category), ...describe(r)]
      let score = 0
      for (const w of q) score += main.includes(w) ? 4 : main.some((x) => x.startsWith(w)) ? 2 : rest.includes(w) ? 2 : rest.some((x) => x.startsWith(w)) ? 1 : 0
      return { r, score }
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).map((x) => x.r)
  }
  return rows.slice(0, Math.max(1, Math.min(o.limit ?? 30, 50)))
}

// --- recherche par description (tache sound.find) ---------------------------------------------------------------------------------------------------------

export type SoundFindState = { state: 'running' } | { state: 'failed'; error: string } | { state: 'done'; matches: { sound: SoundRow; why: string }[] }

export function startSoundFind(db: Db, hub: WorkerHub, userId: number, rawQuery: unknown): number {
  const query = cleanText(rawQuery).slice(0, 300)
  if (query.length < 3) throw new LibraryError('Decris le son que tu cherches (3 caracteres au moins).')
  if (!listLibrarySounds(db, userId).length) throw new LibraryError('Ta bibliotheque de sons est vide.', 409)
  if (db.prepare("SELECT 1 FROM jobs WHERE user_id = ? AND kind = 'sound.find' AND status IN ('queued', 'running') LIMIT 1").get(userId)) throw new LibraryError('Une recherche est deja en cours : attends son resultat.', 409)
  return hub.enqueue(userId, 'sound.find', { query, limit: FIND_LIMIT, ...accountPart(db, userId) }, { requires: claudeRequires(db, userId) })
}

/** Etat d'une recherche. Les resultats sont REVALIDES : seuls des sons de la bibliotheque de cet utilisateur sont montres, sans doublon. */
export function soundFindResult(db: Db, userId: number, jobId: number): SoundFindState | null {
  const job = getJob(db, userId, jobId)
  if (!job || job.kind !== 'sound.find') return null
  if (job.status === 'queued' || job.status === 'running') return { state: 'running' }
  if (job.status !== 'succeeded') return { state: 'failed', error: job.status === 'cancelled' ? 'Recherche annulee.' : `La recherche a echoue : ${String(job.error ?? 'erreur inconnue').slice(0, 300)}` }
  const matches = new Map<string, { sound: SoundRow; why: string }>()
  for (const m of entries(job.result, 'matches')) {
    const sound = inLibrary(db, userId, m.id)
    if (sound && !matches.has(sound.id) && matches.size < FIND_LIMIT) matches.set(sound.id, { sound, why: cleanDescription(m.why) })
  }
  return { state: 'done', matches: [...matches.values()] }
}
