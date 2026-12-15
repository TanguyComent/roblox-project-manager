// Contexte du projet (« vault ») : la memoire des notes d'un projet, partagee par tous ses chats IA. Le HOST en est la source de verite (table project_notes).
//
// Quatre sortes de notes : MECANIQUES (ce que fait le jeu, les decisions), ARTISTIQUE, TECHNIQUE, SUIVI. L'AVANCEMENT du projet est une note a part (« Avancement », tenue
// par l'IA avec l'outil progress_update) : une simple liste fait / en cours / a faire, un nom court par element, sans aucun detail d'implementation. Pas d'index du code : chaque note de mecanique
// garde une liste « Fichiers clés » alimentee toute seule (fichiers modifies par l'IA pendant les tours ou la note a servi).
//
// L'IA voit d'abord les TITRES (une ligne de resume chacun) et ne lit une note que si elle sert a sa decision. Une note perimee est pire que pas de note : les notes sont COURTES
// (plafond de taille), les notes de fond (art, technique) et celles que l'utilisateur a modifiees a la main ne recoivent de l'IA que des AJOUTS DATES.
import type { Db } from './db.ts'

export const NOTE_KINDS = ['mechanic', 'art', 'tech', 'tracking'] as const
export type NoteKind = (typeof NOTE_KINDS)[number]
export const KIND_LABEL: Record<NoteKind, string> = { mechanic: 'Mecaniques', art: 'Artistique', tech: 'Technique', tracking: 'Suivi' }
export const KIND_SINGULAR: Record<NoteKind, string> = { mechanic: 'Mecanique', art: 'Artistique', tech: 'Technique', tracking: 'Suivi' }
export const isKind = (v: unknown): v is NoteKind => typeof v === 'string' && (NOTE_KINDS as readonly string[]).includes(v)

export const LIMITS = { notes: 200, title: 60, aliases: 200, summary: 160, body: 2000, keyFiles: 12, line: 300, pinnedBody: 1500, pinnedTotal: 3000, progressItems: 60, progressName: 80 }
/** Les notes de fond ne sont jamais reecrites par l'IA : elle y ajoute des lignes datees. */
const APPEND_ONLY_KINDS: NoteKind[] = ['art', 'tech']
/** La note d'avancement (note « systeme ») : une liste, jamais un historique. */
export const PROGRESS_TITLE = 'Avancement'

export interface KeyFile { path: string; stale?: boolean }
export interface NoteRow {
  id: number; project_id: number; kind: NoteKind; title: string; aliases: string; summary: string; body: string
  key_files: string; locked: number; system: number; created_at: number; updated_at: number; updated_by: string
  /** 1 : epinglee par l'utilisateur : son texte entier est toujours dans le contexte des chats. */
  pinned: number
}
export class VaultError extends Error {
  status: 400 | 404 | 409 | 413
  constructor(message: string, status: 400 | 404 | 409 | 413 = 400) { super(message); this.status = status }
}

const COLS = 'n.id, n.project_id, n.kind, n.title, n.aliases, n.summary, n.body, n.key_files, n.locked, n.system, n.created_at, n.updated_at, n.updated_by, n.pinned'
const clean = (s: unknown, n: number) => (typeof s === 'string' ? s : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, n)
const oneLine = (s: unknown, n: number) => clean(s, n * 2).replace(/\s*\n+\s*/g, ' ').slice(0, n)
const cleanBody = (s: unknown) => (typeof s === 'string' ? s : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
const day = (now = Date.now()) => new Date(now).toISOString().slice(0, 10)
const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
/** Mots-cles : 12 au plus, sans doublon, separes par des virgules. */
export function cleanAliases(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;\n]/) : []
  const out: string[] = []
  for (const t of list) { const s = oneLine(t, 40); if (s && !out.some((x) => norm(x) === norm(s))) out.push(s); if (out.length >= 12) break }
  return out.join(', ').slice(0, LIMITS.aliases)
}

// --- projet de l'utilisateur ------------------------------------------------------------------------------------------------------------------------

const owns = (db: Db, userId: number, projectId: number) => !!db.prepare('SELECT 1 FROM projects WHERE id = ? AND owner_id = ?').get(projectId, userId)

// --- lecture ------------------------------------------------------------------------------------------------------------------------------------------

export function listNotes(db: Db, userId: number, projectId: number): NoteRow[] {
  if (!owns(db, userId, projectId)) return []
  return db.prepare(`SELECT ${COLS} FROM project_notes n WHERE n.project_id = ? ORDER BY n.kind, n.system, lower(n.title)`).all(projectId) as unknown as NoteRow[]
}
export function getNote(db: Db, userId: number, projectId: number, id: number): NoteRow | undefined {
  if (!owns(db, userId, projectId) || !Number.isInteger(id)) return undefined
  return db.prepare(`SELECT ${COLS} FROM project_notes n WHERE n.project_id = ? AND n.id = ?`).get(projectId, id) as unknown as NoteRow | undefined
}
export function findByTitle(db: Db, userId: number, projectId: number, title: string): NoteRow | undefined {
  if (!owns(db, userId, projectId)) return undefined
  return db.prepare(`SELECT ${COLS} FROM project_notes n WHERE n.project_id = ? AND lower(n.title) = lower(?)`).get(projectId, clean(title, LIMITS.title)) as unknown as NoteRow | undefined
}
export function keyFilesOf(n: Pick<NoteRow, 'key_files'>): KeyFile[] {
  try {
    const l = JSON.parse(n.key_files) as unknown
    return Array.isArray(l) ? l.flatMap((f) => (f && typeof f === 'object' && typeof (f as KeyFile).path === 'string' ? [{ path: (f as KeyFile).path.slice(0, 200), ...((f as KeyFile).stale ? { stale: true } : {}) }] : [])).slice(0, LIMITS.keyFiles) : []
  } catch { return [] }
}

// --- ecriture par l'utilisateur ------------------------------------------------------------------------------------------------------------------

export interface NoteInput { kind?: unknown; title?: unknown; aliases?: unknown; summary?: unknown; body?: unknown; /** l'IA peut-elle la reecrire ? (modification a la main : non, sauf case cochee) */ aiMayRewrite?: unknown; /** epinglee : texte entier toujours dans le contexte (1 500 caracteres au plus, 3 000 pour l'ensemble) */ pinned?: unknown }

function fields(m: NoteInput, old?: NoteRow, max = LIMITS.body) {
  const kind = isKind(m.kind) ? m.kind : old?.kind
  if (!kind) throw new VaultError('Choisis le type de la note.')
  const title = clean(m.title, LIMITS.title)
  if (!title) throw new VaultError('Titre obligatoire.')
  const body = cleanBody(m.body ?? old?.body ?? '')
  if (body.length > max) throw new VaultError(`Note trop longue (${max} caracteres au plus${max < LIMITS.body ? ', car elle est epinglee' : ''}, ${body.length} ici) : garde l'essentiel, une note courte reste utile.`, 413)
  return { kind, title, aliases: cleanAliases(m.aliases ?? old?.aliases ?? ''), summary: oneLine(m.summary ?? old?.summary ?? '', LIMITS.summary), body }
}

/** Creation ou modification d'une note par l'utilisateur. Une note modifiee a la main est verrouillee contre les reecritures de l'IA (elle y ajoute seulement des lignes datees). */
export function saveNoteByUser(db: Db, userId: number, projectId: number, id: number | null, m: NoteInput): NoteRow {
  if (!owns(db, userId, projectId)) throw new VaultError('Projet introuvable.', 404)
  const old = id === null ? undefined : getNote(db, userId, projectId, id)
  if (id !== null && !old) throw new VaultError('Note introuvable.', 404)
  if (old?.system) {
    // l'avancement se modifie a la main, mais reste une liste : chaque ligne devient un element (titre, type et resume fixes)
    const items = parseProgress(cleanBody(m.body))
    db.prepare("UPDATE project_notes SET body = ?, updated_at = ?, updated_by = 'toi' WHERE id = ?").run(progressBody(items), Date.now(), old.id)
    return getNote(db, userId, projectId, old.id)!
  }
  const pinned = m.pinned === true
  const f = fields(m, old, pinned ? LIMITS.pinnedBody : LIMITS.body)
  const clash = findByTitle(db, userId, projectId, f.title)
  if (clash && clash.id !== old?.id) throw new VaultError(`Une note s'appelle deja « ${clash.title} ».`, 409)
  if (pinned) {
    const others = (db.prepare('SELECT title, body FROM project_notes WHERE project_id = ? AND pinned = 1 AND id != ?').all(projectId, old?.id ?? -1) as unknown as { title: string; body: string }[]).reduce((n, o) => n + pinnedSize(o), 0)
    if (others + pinnedSize(f) > LIMITS.pinnedTotal) throw new VaultError(`Trop de texte epingle (${LIMITS.pinnedTotal} caracteres au plus pour toutes les notes epinglees : elles sont envoyees a l'IA a chaque conversation). Desepingle une note ou raccourcis-la.`, 413)
  }
  const now = Date.now()
  if (old) {
    db.prepare("UPDATE project_notes SET kind = ?, title = ?, aliases = ?, summary = ?, body = ?, locked = ?, pinned = ?, updated_at = ?, updated_by = 'toi' WHERE id = ?").run(f.kind, f.title, f.aliases, f.summary, f.body, m.aiMayRewrite === true ? 0 : 1, pinned ? 1 : 0, now, old.id)
    return getNote(db, userId, projectId, old.id)!
  }
  const count = (db.prepare('SELECT COUNT(*) AS n FROM project_notes WHERE project_id = ?').get(projectId) as { n: number }).n
  if (count >= LIMITS.notes) throw new VaultError(`Trop de notes (${LIMITS.notes} au plus) : supprime ou fusionne des notes.`, 413)
  const r = db.prepare("INSERT INTO project_notes (project_id, kind, title, aliases, summary, body, locked, pinned, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'toi')").run(projectId, f.kind, f.title, f.aliases, f.summary, f.body, m.aiMayRewrite === true ? 0 : 1, pinned ? 1 : 0, now, now)
  return getNote(db, userId, projectId, Number(r.lastInsertRowid))!
}

/** Taille d'une note epinglee dans le contexte (titre, texte, quelques caracteres de mise en forme). */
const pinnedSize = (n: { title: string; body: string }) => n.title.length + n.body.length + 8

export function deleteNote(db: Db, userId: number, projectId: number, id: number): boolean {
  const n = getNote(db, userId, projectId, id)
  if (!n) return false
  db.prepare('DELETE FROM project_notes WHERE id = ?').run(id)
  return true
}

// --- ecriture par l'IA --------------------------------------------------------------------------------------------------------------------------

/** Garde les `max` caracteres les plus recents : les lignes datees les plus anciennes partent d'abord (la premiere ligne, hors lignes datees, reste). */
function trimDated(body: string, max: number): string {
  const lines = body.split('\n')
  while (lines.join('\n').length > max) {
    const i = lines.findIndex((l) => /^- \d{4}-\d{2}-\d{2} :/.test(l))
    if (i < 0) break
    lines.splice(i, 1)
  }
  const out = lines.join('\n')
  return out.length > max ? out.slice(out.length - max) : out
}

export interface AiWrite {
  id?: number | null; title?: unknown; kind?: unknown; aliases?: unknown; summary?: unknown; body?: unknown
  /** 'replace' : remplace le texte (si la note le permet) ; 'append' : ajoute une ligne datee. */
  mode?: unknown
  by: string
}
export interface AiWriteResult { note: NoteRow; status: 'created' | 'updated' | 'appended'; message: string }

/**
 * Ecriture d'une note par l'IA d'un chat. Regles : une note neuve est creee telle quelle ; une note de MECANIQUE ou de SUIVI non verrouillee peut etre remplacee ou completee ;
 * une note de fond (art, technique) ou une note verrouillee (modifiee a la main) ne recoit que des LIGNES DATEES (jamais de reecriture) ; l'avancement passe par updateProgress.
 */
export function writeNoteByAi(db: Db, userId: number, projectId: number, w: AiWrite): AiWriteResult {
  if (!owns(db, userId, projectId)) throw new VaultError('Projet introuvable.', 404)
  const old = w.id ? getNote(db, userId, projectId, Number(w.id)) : typeof w.title === 'string' && w.title.trim() ? findByTitle(db, userId, projectId, w.title) : undefined
  if (w.id && !old) throw new VaultError('Note introuvable : cherche-la avec vault_search.', 404)
  if (old?.system) throw new VaultError("L'avancement se tient avec l'outil progress_update (fait / en cours / a faire), pas avec vault_write.", 409)
  const now = Date.now()
  if (!old) {
    const f = fields(w)
    const count = (db.prepare('SELECT COUNT(*) AS n FROM project_notes WHERE project_id = ?').get(projectId) as { n: number }).n
    if (count >= LIMITS.notes) throw new VaultError(`Trop de notes (${LIMITS.notes} au plus) : fusionne des notes existantes.`, 413)
    if (!f.summary) throw new VaultError('Une ligne de resume est obligatoire (160 caracteres : elle sert a retrouver la note dans la liste des titres).')
    const r = db.prepare('INSERT INTO project_notes (project_id, kind, title, aliases, summary, body, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(projectId, f.kind, f.title, f.aliases, f.summary, f.body, now, now, w.by.slice(0, 40))
    return { note: getNote(db, userId, projectId, Number(r.lastInsertRowid))!, status: 'created', message: 'Note creee.' }
  }
  const appendOnly = old.locked === 1 || APPEND_ONLY_KINDS.includes(old.kind)
  const mode = w.mode === 'append' || appendOnly ? 'append' : 'replace'
  const text = oneLine(w.body, LIMITS.line)
  if (mode === 'append') {
    if (!text) throw new VaultError('Rien a ajouter : donne le texte de la ligne dans `body`.')
    const body = trimDated(`${old.body}${old.body ? '\n' : ''}- ${day(now)} : ${text}`, old.pinned ? LIMITS.pinnedBody : LIMITS.body)
    db.prepare('UPDATE project_notes SET body = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(body, now, w.by.slice(0, 40), old.id)
    const why = old.locked === 1 ? 'note modifiee a la main : ligne datee ajoutee, texte inchange' : APPEND_ONLY_KINDS.includes(old.kind) ? 'note de fond : ligne datee ajoutee, texte inchange' : ''
    return { note: getNote(db, userId, projectId, old.id)!, status: 'appended', message: `Ligne ajoutee${why ? ` (${why})` : ''}.` }
  }
  const f = fields({ ...w, kind: old.kind, title: old.title }, old, old.pinned ? LIMITS.pinnedBody : LIMITS.body)
  const rename = typeof w.title === 'string' && w.id ? clean(w.title, LIMITS.title) : old.title
  const clash = rename.toLowerCase() !== old.title.toLowerCase() ? findByTitle(db, userId, projectId, rename) : undefined
  if (clash) throw new VaultError(`Une note s'appelle deja « ${clash.title} ».`, 409)
  db.prepare('UPDATE project_notes SET title = ?, aliases = ?, summary = ?, body = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(rename || old.title, f.aliases, f.summary || old.summary, f.body, now, w.by.slice(0, 40), old.id)
  return { note: getNote(db, userId, projectId, old.id)!, status: 'updated', message: 'Note mise a jour.' }
}

// --- avancement : fait / en cours / a faire (tenu par l'IA avec progress_update, modifiable a la main) ----------------------------------------

export const PROGRESS_STATUSES = ['done', 'doing', 'todo'] as const
export type ProgressStatus = (typeof PROGRESS_STATUSES)[number]
export interface ProgressItem { name: string; status: ProgressStatus }
const MARK: Record<ProgressStatus, string> = { doing: '~', todo: ' ', done: 'x' }
const ORDER: ProgressStatus[] = ['doing', 'todo', 'done']
export const PROGRESS_LABEL: Record<ProgressStatus, string> = { doing: 'En cours', todo: 'A faire', done: 'Fait' }
const itemKey = (name: string) => norm(name).replace(/[^a-z0-9]+/g, ' ').trim()

/** Lit la liste : une ligne `- [x] nom` (fait), `- [~] nom` (en cours), `- [ ] nom` ou `- nom` (a faire) ; sans doublon, 60 elements au plus. */
export function parseProgress(body: string): ProgressItem[] {
  const out: ProgressItem[] = []
  for (const raw of body.split('\n')) {
    const m = /^\s*(?:[-*+]\s*)?(?:\[([ xX~])\]\s*)?(.*)$/.exec(raw)
    const name = oneLine(m?.[2] ?? '', LIMITS.progressName)
    if (!name || /^#|^(en cours|a faire|à faire|fait)\s*:?$/i.test(name)) continue
    const mark = (m?.[1] ?? ' ').toLowerCase()
    const status: ProgressStatus = mark === 'x' ? 'done' : mark === '~' ? 'doing' : 'todo'
    const k = itemKey(name)
    if (!k || out.some((i) => itemKey(i.name) === k)) continue
    out.push({ name, status })
    if (out.length >= LIMITS.progressItems) break
  }
  return out
}
export function progressBody(items: ProgressItem[]): string {
  return ORDER.flatMap((st) => items.filter((i) => i.status === st).map((i) => `- [${MARK[st]}] ${i.name}`)).join('\n')
}

function progressNote(db: Db, projectId: number): NoteRow | undefined {
  return db.prepare(`SELECT ${COLS} FROM project_notes n WHERE n.project_id = ? AND n.system = 1 AND lower(n.title) = lower(?)`).get(projectId, PROGRESS_TITLE) as unknown as NoteRow | undefined
}
/** Cree la note d'avancement (vide) si elle n'existe pas, pour que l'utilisateur puisse la remplir lui-meme. */
export function ensureProgressNote(db: Db, userId: number, projectId: number, now = Date.now()): void {
  if (!owns(db, userId, projectId) || progressNote(db, projectId)) return
  db.prepare("INSERT INTO project_notes (project_id, kind, title, summary, body, system, locked, created_at, updated_at, updated_by) VALUES (?, 'tracking', ?, 'Ce qui est fait, en cours et a faire', '', 1, 1, ?, ?, 'auto')").run(projectId, PROGRESS_TITLE, now, now)
}
export function getProgress(db: Db, userId: number, projectId: number): ProgressItem[] {
  if (!owns(db, userId, projectId)) return []
  const n = progressNote(db, projectId)
  return n ? parseProgress(n.body) : []
}

export interface ProgressChange { name?: unknown; status?: unknown }
/**
 * Change le statut d'elements de l'avancement (ajoute ceux qui n'y sont pas ; status « remove » retire). Le nom est retrouve sans tenir compte
 * des majuscules, accents et ponctuation. Renvoie la liste a jour.
 */
export function updateProgress(db: Db, userId: number, projectId: number, changes: ProgressChange[], by: string, now = Date.now()): ProgressItem[] {
  if (!owns(db, userId, projectId)) throw new VaultError('Projet introuvable.', 404)
  if (!changes.length) throw new VaultError('Rien a changer : donne au moins un element (name, status).')
  const old = progressNote(db, projectId)
  const items = old ? parseProgress(old.body) : []
  for (const c of changes.slice(0, 30)) {
    const name = oneLine(c.name, LIMITS.progressName + 40)
    if (!name) throw new VaultError('Chaque element a besoin d\'un nom (`name`).')
    if (name.length > LIMITS.progressName) throw new VaultError(`Nom trop long (« ${name.slice(0, 40)}… ») : ${LIMITS.progressName} caracteres au plus. Un element est une FONCTIONNALITE (« Combat : combos »), pas un detail d'implementation.`)
    const status = c.status === 'remove' ? 'remove' : (PROGRESS_STATUSES as readonly unknown[]).includes(c.status) ? (c.status as ProgressStatus) : null
    if (!status) throw new VaultError(`Statut inconnu pour « ${name} » : done, doing, todo ou remove.`)
    const i = items.findIndex((x) => itemKey(x.name) === itemKey(name))
    if (status === 'remove') { if (i >= 0) items.splice(i, 1); continue }
    if (i >= 0) items[i] = { name, status }
    else if (items.length >= LIMITS.progressItems) throw new VaultError(`L'avancement a deja ${LIMITS.progressItems} elements : regroupe ou retire des elements faits depuis longtemps.`, 413)
    else items.push({ name, status })
  }
  const body = progressBody(items)
  if (old) db.prepare('UPDATE project_notes SET body = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(body, now, by.slice(0, 40), old.id)
  else db.prepare("INSERT INTO project_notes (project_id, kind, title, summary, body, system, locked, created_at, updated_at, updated_by) VALUES (?, 'tracking', ?, 'Ce qui est fait, en cours et a faire', ?, 1, 1, ?, ?, ?)").run(projectId, PROGRESS_TITLE, body, now, now, by.slice(0, 40))
  return items
}

// --- fichiers cles (alimentes par le Worker, sans travail pour l'IA) ---------------------------------------------------------------------------

const cleanPath = (p: unknown) => (typeof p === 'string' ? p.replace(/\\/g, '/').replace(/^\.?\//, '').trim() : '')
const SAFE_PATH = /^[\w@.+ /()[\]-]{1,200}$/
/** Rattache des fichiers modifies aux notes qui ont servi pendant un tour (les plus recents d'abord, 12 au plus) ; un fichier de nouveau cite n'est plus « a verifier ». */
export function attachFiles(db: Db, userId: number, projectId: number, noteIds: number[], files: unknown[]): number {
  const paths = [...new Set(files.map(cleanPath).filter((p) => p && SAFE_PATH.test(p) && !p.includes('..')))].slice(0, 40)
  if (!paths.length) return 0
  let touched = 0
  for (const id of [...new Set(noteIds)].slice(0, 20)) {
    const n = getNote(db, userId, projectId, id)
    if (!n || n.system) continue
    const keep = keyFilesOf(n).filter((f) => !paths.includes(f.path))
    const next: KeyFile[] = [...paths.map((path) => ({ path })), ...keep].slice(0, LIMITS.keyFiles)
    db.prepare('UPDATE project_notes SET key_files = ? WHERE id = ?').run(JSON.stringify(next), n.id)
    touched++
  }
  return touched
}

/** Marque « a verifier » des fichiers cles qui n'existent plus dans le projet (constate par le Worker, qui a le depot). */
export function markStale(db: Db, userId: number, projectId: number, id: number, missing: unknown[]): void {
  const n = getNote(db, userId, projectId, id)
  if (!n) return
  const gone = new Set(missing.map(cleanPath))
  db.prepare('UPDATE project_notes SET key_files = ? WHERE id = ?').run(JSON.stringify(keyFilesOf(n).map((f) => (gone.has(f.path) ? { path: f.path, stale: true } : f))), n.id)
}
export const isStale = (n: Pick<NoteRow, 'key_files'>) => keyFilesOf(n).some((f) => f.stale)

// --- recherche et textes donnes a l'IA --------------------------------------------------------------------------------------------------------

const STOP = new Set(['des', 'les', 'une', 'pour', 'avec', 'dans', 'que', 'qui', 'quoi', 'sur', 'par', 'aux', 'est', 'sont', 'plus', 'pas', 'ses', 'mes', 'nos', 'vos', 'the', 'and', 'for', 'comme', 'mais', 'aussi'])

/** Notes qui correspondent a des mots (titre, mots-cles, resume, texte) ; les mieux classees d'abord. */
export function searchNotes(db: Db, userId: number, projectId: number, q: string, limit = 8): NoteRow[] {
  const words = [...new Set(norm(q).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)))].slice(0, 12)
  const all = listNotes(db, userId, projectId)
  if (!words.length) return all.slice(0, limit)
  const scored = all.map((n) => {
    const t = norm(n.title); const a = norm(n.aliases); const s = norm(n.summary); const b = norm(n.body)
    let score = 0
    for (const w of words) score += (t.includes(w) ? 5 : 0) + (a.includes(w) ? 4 : 0) + (s.includes(w) ? 3 : 0) + (b.includes(w) ? 1 : 0)
    return { n, score }
  }).filter((x) => x.score > 0)
  return scored.sort((x, y) => y.score - x.score || y.n.updated_at - x.n.updated_at).slice(0, limit).map((x) => x.n)
}

export const INDEX_MAX_CHARS = 9000 // ~3 000 tokens : le bloc de contexte reste petit

/** Les titres du projet, par type, une ligne de resume chacun : ce que l'IA voit toujours (le detail se lit a la demande). Reste stable tant que les titres ne changent pas. */
export function indexText(notes: NoteRow[], counts?: Map<number, number>): { text: string; count: number } {
  const lineOf = (n: NoteRow) => { const k = counts?.get(n.id) ?? 0; return `- #${n.id} ${n.title} — ${n.summary || '(sans resume)'}${k ? ` [${k} image${k > 1 ? 's' : ''}]` : ''}`.slice(0, 270) }
  const lines: string[] = []
  let used = 0
  let hidden = 0
  const order = [...notes].filter((n) => !n.system && !n.pinned).sort((a, b) => b.updated_at - a.updated_at)
  const keep = new Set<number>()
  for (const n of order) {
    const l = lineOf(n)
    if (used + l.length > INDEX_MAX_CHARS) { hidden++; continue }
    used += l.length + 1
    keep.add(n.id)
  }
  for (const kind of NOTE_KINDS) {
    const these = notes.filter((n) => n.kind === kind && keep.has(n.id)).sort((a, b) => a.title.localeCompare(b.title))
    if (!these.length) continue
    lines.push(`${KIND_LABEL[kind]} :`)
    for (const n of these) lines.push(lineOf(n))
  }
  if (hidden) lines.push(`(+ ${hidden} autre(s) note(s) : utilise vault_search)`)
  return { text: lines.join('\n'), count: notes.filter((n) => !n.system).length }
}

/** Les notes epinglees, en entier : toujours dans le contexte (3 000 caracteres au plus, garantis a l'epinglage). */
export function pinnedText(notes: NoteRow[]): { text: string; count: number } {
  const pinned = notes.filter((n) => n.pinned === 1 && !n.system).sort((a, b) => a.title.localeCompare(b.title))
  return { text: pinned.map((n) => `### ${n.title}\n${n.body}`).join('\n\n').slice(0, LIMITS.pinnedTotal + 200), count: pinned.length }
}

/** L'avancement, donne une fois au debut d'un chat : trois listes de noms, rien d'autre. */
export function stateText(notes: NoteRow[], maxChars = 2400): string {
  const n = notes.find((x) => x.system === 1 && x.title.toLowerCase() === PROGRESS_TITLE.toLowerCase())
  const items = n ? parseProgress(n.body) : []
  if (!items.length) return ''
  const out = ORDER.flatMap((st) => { const l = items.filter((i) => i.status === st); return l.length ? [`${PROGRESS_LABEL[st]} : ${l.map((i) => i.name).join(' ; ')}`] : [] }).join('\n')
  return out.length > maxChars ? out.slice(0, maxChars - 1) + '…' : out
}

// --- graphe : les liens entre les notes ---------------------------------------------------------------------------------------------------------

export interface GraphNode {
  id: number; title: string; kind: NoteKind; summary: string; aliases: string; body: string; locked: boolean; stale: boolean
  files: KeyFile[]; degree: number; updated_at: number; images: ImageView[]
}
/** link : une note en cite une autre par [[Titre]] (ou un mot-cle) ; file : deux notes ont un meme fichier cle. */
export interface GraphEdge { source: number; target: number; type: 'link' | 'file'; label?: string }

const WIKILINK = /\[\[([^[\]\n|]{1,80})(?:\|[^[\]\n]{0,80})?\]\]/g
export const MAX_EDGES = 800

/** Les liens entre les notes : [[Titre]] ou [[mot-cle]] dans le resume ou le texte (comme dans Obsidian), et fichiers cles partages (au plus 6 notes par fichier). L'avancement n'en fait pas partie. */
export function noteGraph(all: NoteRow[], images?: Map<number, ImageView[]>): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const notes = all.filter((n) => !n.system)
  const byName = new Map<string, number>()
  for (const n of notes) byName.set(norm(n.title), n.id)
  for (const n of notes) for (const a of n.aliases.split(',')) { const k = norm(a.trim()); if (k && !byName.has(k)) byName.set(k, n.id) }
  const edges: GraphEdge[] = []
  const seen = new Set<string>()
  const add = (a: number, b: number, type: GraphEdge['type'], label?: string) => {
    if (a === b || edges.length >= MAX_EDGES) return
    const key = a < b ? `${a}-${b}` : `${b}-${a}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push({ source: a, target: b, type, ...(label ? { label } : {}) })
  }
  for (const n of notes) {
    for (const m of `${n.summary}\n${n.body}`.matchAll(WIKILINK)) {
      const target = byName.get(norm(m[1].trim()))
      if (target !== undefined) add(n.id, target, 'link')
    }
  }
  const byFile = new Map<string, number[]>()
  for (const n of notes) for (const f of keyFilesOf(n)) { const l = byFile.get(f.path) ?? []; if (!l.includes(n.id)) l.push(n.id); byFile.set(f.path, l) }
  for (const [path, ids] of byFile) {
    if (ids.length < 2 || ids.length > 6) continue
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) add(ids[i], ids[j], 'file', path)
  }
  const degree = new Map<number, number>()
  for (const e of edges) { degree.set(e.source, (degree.get(e.source) ?? 0) + 1); degree.set(e.target, (degree.get(e.target) ?? 0) + 1) }
  return {
    nodes: notes.map((n) => ({ id: n.id, title: n.title, kind: n.kind, summary: n.summary, aliases: n.aliases, body: n.body, locked: n.locked === 1, stale: isStale(n), files: keyFilesOf(n), degree: degree.get(n.id) ?? 0, updated_at: n.updated_at, images: images?.get(n.id) ?? [] })),
    edges,
  }
}

// --- images des notes : images triees de la bibliotheque, ou rendus de modeles valides ---------------------------------------------------------

export const IMAGE_SOURCES = ['library', 'model'] as const
export type ImageSource = (typeof IMAGE_SOURCES)[number]
export const MAX_NOTE_IMAGES = 12
export const MAX_CAPTION = 120

export interface NoteImage { id: number; note_id: number; source: ImageSource; ref_id: string; caption: string; position: number; added_by: string; created_at: number }
/** Une image de note prete a afficher : titre de l'element, adresse du fichier (proprietaire seulement). */
export interface ImageView extends NoteImage { title: string; url: string; mime: string }

const IMG_COLS = 'id, note_id, source, ref_id, caption, position, added_by, created_at'
const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',')

/** Les images de ces notes, dans l'ordre ; une image dont l'element n'existe plus (supprime de la bibliotheque) n'est pas renvoyee. */
export function noteImages(db: Db, userId: number, noteIds: number[]): Map<number, ImageView[]> {
  const out = new Map<number, ImageView[]>()
  if (!noteIds.length) return out
  const rows = db.prepare(`SELECT ${IMG_COLS} FROM note_images WHERE note_id IN (${placeholders(noteIds.length)}) ORDER BY note_id, position, id`).all(...noteIds) as unknown as NoteImage[]
  const idsOf = (src: ImageSource) => rows.filter((r) => r.source === src).map((r) => r.ref_id)
  const libIds = idsOf('library')
  const modIds = idsOf('model')
  const lib = new Map<string, { title: string; mime: string }>(libIds.length ? (db.prepare(`SELECT id, title, mime FROM library_images WHERE user_id = ? AND id IN (${placeholders(libIds.length)})`).all(userId, ...libIds) as unknown as { id: string; title: string; mime: string }[]).map((r) => [r.id, r]) : [])
  const mod = new Map<string, { title: string }>(modIds.length ? (db.prepare(`SELECT id, title FROM models WHERE user_id = ? AND has_thumb = 1 AND id IN (${placeholders(modIds.length)})`).all(userId, ...modIds) as unknown as { id: string; title: string }[]).map((r) => [r.id, r]) : [])
  for (const r of rows) {
    const found = r.source === 'library' ? lib.get(r.ref_id) : mod.get(r.ref_id)
    if (!found) continue
    const view: ImageView = { ...r, title: found.title, mime: r.source === 'library' ? (lib.get(r.ref_id)?.mime ?? 'image/png') : 'image/png', url: r.source === 'library' ? `/library/${r.ref_id}/file` : `/models/${r.ref_id}/thumb` }
    const l = out.get(r.note_id) ?? []
    l.push(view)
    out.set(r.note_id, l)
  }
  return out
}

/** Nombre d'images par note d'un projet (pour la liste des titres : « 3 images »). */
export function imageCounts(db: Db, projectId: number): Map<number, number> {
  const rows = db.prepare('SELECT ni.note_id AS id, COUNT(*) AS n FROM note_images ni JOIN project_notes n ON n.id = ni.note_id WHERE n.project_id = ? GROUP BY ni.note_id').all(projectId) as unknown as { id: number; n: number }[]
  return new Map(rows.map((r) => [r.id, r.n]))
}

export interface AttachInput { source?: unknown; ref?: unknown; caption?: unknown }

/**
 * Attache une image a une note : une image TRIEE de la bibliotheque de l'utilisateur, ou le rendu d'un modele de SA bibliotheque (valide). Une image deja attachee voit sa legende mise a jour.
 * Rien d'autre ne peut etre attache : ni une image en attente de tri, ni un brouillon de modele, ni l'element d'un autre utilisateur.
 */
export function attachImage(db: Db, userId: number, projectId: number, noteId: number, a: AttachInput, by: string): { image: NoteImage; created: boolean } {
  const note = getNote(db, userId, projectId, noteId)
  if (!note) throw new VaultError('Note introuvable.', 404)
  const source = a.source as ImageSource
  const ref = typeof a.ref === 'string' ? a.ref.trim().toLowerCase() : ''
  if (!(IMAGE_SOURCES as readonly string[]).includes(source as string)) throw new VaultError("Source d'image invalide (library ou model).")
  if (!/^[0-9a-f]{32}$/.test(ref)) throw new VaultError("Identifiant d'image invalide.")
  if (source === 'library') {
    const r = db.prepare('SELECT status FROM library_images WHERE id = ? AND user_id = ?').get(ref, userId) as { status: string } | undefined
    if (!r) throw new VaultError("Image introuvable dans ta bibliotheque d'images.", 404)
    if (r.status !== 'sorted') throw new VaultError("Cette image n'est pas encore triee : seules les images triees de la bibliotheque peuvent servir de reference.", 409)
  } else {
    const r = db.prepare('SELECT in_library, has_thumb FROM models WHERE id = ? AND user_id = ?').get(ref, userId) as { in_library: number; has_thumb: number } | undefined
    if (!r) throw new VaultError('Modele introuvable dans ta bibliotheque de modeles.', 404)
    if (r.in_library !== 1) throw new VaultError("Ce modele n'est pas encore valide (ajoute-le d'abord a la bibliotheque de modeles).", 409)
    if (r.has_thumb !== 1) throw new VaultError("Ce modele n'a pas d'image (vignette) a attacher.", 409)
  }
  const caption = oneLine(a.caption, MAX_CAPTION)
  const old = db.prepare(`SELECT ${IMG_COLS} FROM note_images WHERE note_id = ? AND source = ? AND ref_id = ?`).get(noteId, source, ref) as unknown as NoteImage | undefined
  if (old) {
    if (caption) db.prepare('UPDATE note_images SET caption = ? WHERE id = ?').run(caption, old.id)
    return { image: { ...old, caption: caption || old.caption }, created: false }
  }
  const count = (db.prepare('SELECT COUNT(*) AS n FROM note_images WHERE note_id = ?').get(noteId) as { n: number }).n
  if (count >= MAX_NOTE_IMAGES) throw new VaultError(`Trop d'images sur cette note (${MAX_NOTE_IMAGES} au plus) : retire-en une, ou cree une autre note.`, 413)
  const pos = (db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM note_images WHERE note_id = ?').get(noteId) as { p: number }).p
  const r = db.prepare('INSERT INTO note_images (note_id, source, ref_id, caption, position, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(noteId, source, ref, caption, pos, by.slice(0, 40), Date.now())
  db.prepare('UPDATE project_notes SET updated_at = ? WHERE id = ?').run(Date.now(), noteId)
  return { image: db.prepare(`SELECT ${IMG_COLS} FROM note_images WHERE id = ?`).get(Number(r.lastInsertRowid)) as unknown as NoteImage, created: true }
}

/** Retire une image d'une note (utilisateur seulement : l'IA ne retire rien). */
export function detachImage(db: Db, userId: number, projectId: number, noteId: number, imageId: number): boolean {
  if (!getNote(db, userId, projectId, noteId)) return false
  return Number(db.prepare('DELETE FROM note_images WHERE id = ? AND note_id = ?').run(imageId, noteId).changes) === 1
}

export function setImageCaption(db: Db, userId: number, projectId: number, noteId: number, imageId: number, caption: unknown): boolean {
  if (!getNote(db, userId, projectId, noteId)) return false
  return Number(db.prepare('UPDATE note_images SET caption = ? WHERE id = ? AND note_id = ?').run(oneLine(caption, MAX_CAPTION), imageId, noteId).changes) === 1
}

/** Une image attachee a une note du projet : de quoi la servir a un Worker (l'accord vient de l'attachement). */
export function attachedImage(db: Db, userId: number, projectId: number, noteId: number, imageId: number): ImageView | undefined {
  if (!getNote(db, userId, projectId, noteId)) return undefined
  return noteImages(db, userId, [noteId]).get(noteId)?.find((i) => i.id === imageId)
}
