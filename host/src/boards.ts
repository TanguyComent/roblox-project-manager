// Contexte v2 d'un projet : des tableaux blancs (comme Milanote). Un tableau contient des ELEMENTS poses librement : notes en Markdown, sous-tableaux, colonnes, images,
// liens, references vers un board range ailleurs, et fleches entre deux elements. Un sous-tableau est un element (kind = 'board') qui pointe vers un autre tableau : l'arborescence n'est ecrite nulle part ailleurs.
//
// Independant du contexte v1 (project_notes, vault.ts). Les IA des chats lisent les deux ; dans celui-ci elles lisent, posent des elements (jamais de dessin) et en
// suppriment (recuperable), sans rien modifier (voir createItems, searchBoards et worker/src/board-tools.ts).
//
// Suppression : un element supprime est seulement marque (deleted_at), pour que « Annuler » fonctionne meme sur un sous-tableau entier ; il est efface apres PURGE_MS.
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isInline, sniff } from './attachments.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { renderMarkdown } from './markdown.ts'

export const ITEM_KINDS = ['note', 'board', 'ref', 'column', 'image', 'drawing', 'link', 'arrow'] as const
export type ItemKind = (typeof ITEM_KINDS)[number]
export const COLORS = ['', 'violet', 'blue', 'green', 'yellow', 'orange', 'red'] as const
export const BOARD_LIMITS = { boards: 300, items: 1000, points: 16, note: 20_000, title: 80, caption: 300, url: 1000, batch: 500, drawing: 1_500_000 }
const PURGE_MS = 30 * 24 * 3600_000
const WIDTH: Record<ItemKind, number> = { note: 280, board: 200, ref: 240, column: 300, image: 320, drawing: 420, link: 280, arrow: 0 }

export class BoardError extends Error {
  status: 400 | 404 | 409 | 413
  constructor(message: string, status: 400 | 404 | 409 | 413 = 400) { super(message); this.status = status }
}

export interface Board { id: number; project_id: number; title: string; root: number; icon: string }
interface ItemRow {
  id: number; board_id: number; kind: ItemKind; x: number; y: number; w: number; z: number
  column_id: number | null; pos: number; text: string; color: string; url: string
  /** image : 'upload' (board_files), 'library' ou 'model' */
  source: string | null; ref: string | null
  /** board : le sous-board que cet element contient ; ref : le board, range ailleurs, vers lequel il pointe */
  child_id: number | null; target_id: number | null; from_id: number | null; to_id: number | null
  /** fleche : points d'inflexion, JSON (voir la migration 44 dans db.ts) */
  points: string
  deleted_at: number | null
}
export interface ItemView {
  id: number; kind: ItemKind; x: number; y: number; w: number; z: number; column: number | null; pos: number; text: string; color: string
  html?: string; url?: string; src?: string; source?: string; ref?: string; board?: number; icon?: string; count?: number; path?: string; missing?: boolean; rev?: number; ratio?: number; from?: number; to?: number; points?: [number, number][]
}
export type Fields = Record<string, unknown>

// --- nettoyage ----------------------------------------------------------------------------------------------------------------------------------------

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g
const oneLine = (v: unknown, max: number) => (typeof v === 'string' ? v : '').replace(CONTROL, '').replace(/\s+/g, ' ').trim().slice(0, max)
const num = (v: unknown, min: number, max: number, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.max(min, Math.min(max, v))) : fallback)
const coord = (v: unknown, fallback: number) => num(v, -100_000, 100_000, fallback)
const idOf = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null)

function cleanText(kind: ItemKind, v: unknown): string {
  if (kind === 'note') {
    const s = (typeof v === 'string' ? v : '').replace(/\r\n?/g, '\n').replace(CONTROL, '')
    if (s.length > BOARD_LIMITS.note) throw new BoardError(`Note trop longue (${BOARD_LIMITS.note} caracteres au plus) : decoupe-la en plusieurs notes.`, 413)
    return s
  }
  return oneLine(v, kind === 'image' ? BOARD_LIMITS.caption : BOARD_LIMITS.title)
}
/** Icone d'un board : un seul emoji, ou rien (icone par defaut). */
function cleanIcon(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) return ''
  const one = s.length <= 32 && [...new Intl.Segmenter('fr', { granularity: 'grapheme' }).segment(s)].length === 1
  if (!one || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(s)) throw new BoardError('Choisis un seul emoji.')
  return s
}
/** Adresse http(s) normalisee ; sinon refusee (jamais de javascript:, data:...). */
function cleanUrl(v: unknown): string {
  let s = oneLine(v, BOARD_LIMITS.url)
  if (s && !/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`
  try { const u = new URL(s); if (u.protocol === 'http:' || u.protocol === 'https:') return u.href } catch { /* ci-dessous */ }
  throw new BoardError('Adresse invalide : indique un lien http(s).')
}

/** Points d'inflexion d'une fleche : [[u, v], ...] (voir la migration 44 dans db.ts), arrondis ; '' quand il n'y en a aucun. */
function cleanPoints(v: unknown): string {
  if (!Array.isArray(v) || v.length > BOARD_LIMITS.points) throw new BoardError(`Points de la fleche invalides (${BOARD_LIMITS.points} au plus).`)
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 100
  const pts = v.map((p) => {
    if (!Array.isArray(p) || p.length !== 2 || !ok(p[0]) || !ok(p[1])) throw new BoardError('Points de la fleche invalides.')
    return [Math.round(p[0] * 1e4) / 1e4, Math.round(p[1] * 1e4) / 1e4]
  })
  return pts.length ? JSON.stringify(pts) : ''
}

// Point de sauvegarde plutot que BEGIN : une operation peut en englober d'autres (createItems appelle createItem), tout ou rien quand meme.
let depth = 0
function transaction<T>(db: Db, run: () => T): T {
  const sp = `board_${++depth}`
  db.exec(`SAVEPOINT ${sp}`)
  try { const r = run(); db.exec(`RELEASE ${sp}`); return r } catch (e) { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); throw e } finally { depth-- }
}

// --- tableaux ---------------------------------------------------------------------------------------------------------------------------------------------
// Les fonctions recoivent un projet dont l'appelant a deja verifie le proprietaire (voir board-routes.ts).

/** Tableau d'accueil du projet, cree a la premiere ouverture. */
export function rootBoard(db: Db, projectId: number, title: string): Board {
  db.prepare('INSERT INTO boards (project_id, title, root, created_at) SELECT ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM boards WHERE project_id = ? AND root = 1)').run(projectId, oneLine(title, BOARD_LIMITS.title) || 'Accueil', Date.now(), projectId)
  return db.prepare('SELECT id, project_id, title, root, icon FROM boards WHERE project_id = ? AND root = 1').get(projectId) as unknown as Board
}

/** Chemin de l'accueil jusqu'au tableau. undefined : tableau inconnu, d'un autre projet, ou place dans un element supprime. */
export function boardPath(db: Db, projectId: number, boardId: number): Board[] | undefined {
  const path: Board[] = []
  let id: number | null = boardId
  while (id !== null && path.length <= BOARD_LIMITS.boards) {
    const b = db.prepare('SELECT id, project_id, title, root, icon FROM boards WHERE id = ? AND project_id = ?').get(id, projectId) as unknown as Board | undefined
    if (!b) return undefined
    path.unshift(b)
    if (b.root) return path
    const holder = db.prepare('SELECT board_id FROM board_items WHERE child_id = ? AND deleted_at IS NULL').get(b.id) as { board_id: number } | undefined
    id = holder?.board_id ?? null
  }
  return undefined
}

const boardName = (b: Board) => (b.root ? 'Accueil' : b.title)
/** Ou se trouve un board : les noms de ses parents (« Mecaniques / Combat »), sans l'accueil sauf s'il est le seul. */
const placeOf = (path: Board[]) => (path.length > 2 ? path.slice(1, -1) : path.slice(0, -1)).map(boardName).join(' / ')

/** Tous les boards du projet que l'on peut ouvrir, avec leur emplacement (choix d'une reference). */
export function listBoards(db: Db, projectId: number): { id: number; title: string; icon: string; path: string }[] {
  return (db.prepare('SELECT id FROM boards WHERE project_id = ?').all(projectId) as unknown as { id: number }[]).flatMap(({ id }) => {
    const path = boardPath(db, projectId, id)
    return path ? [{ sort: path.map(boardName).join('\u0001'), id, title: boardName(path.at(-1)!), icon: path.at(-1)!.icon, path: placeOf(path) }] : []
  }).sort((a, b) => a.sort.localeCompare(b.sort, 'fr', { numeric: true })).map(({ sort: _, ...b }) => b)
}

// --- elements ---------------------------------------------------------------------------------------------------------------------------------------------

const rowOf = (db: Db, boardId: number, id: unknown, deleted = false) => {
  const n = idOf(id)
  return n === null ? undefined : db.prepare(`SELECT * FROM board_items WHERE id = ? AND board_id = ? AND deleted_at IS ${deleted ? 'NOT ' : ''}NULL`).get(n, boardId) as unknown as ItemRow | undefined
}

function view(db: Db, projectId: number, r: ItemRow): ItemView {
  const v: ItemView = { id: r.id, kind: r.kind, x: r.x, y: r.y, w: r.w, z: r.z, column: r.column_id, pos: r.pos, text: r.text, color: r.color }
  if (r.kind === 'note') v.html = renderMarkdown(r.text, { tasks: true })
  if (r.kind === 'link') v.url = r.url
  if (r.kind === 'arrow') { v.from = r.from_id ?? 0; v.to = r.to_id ?? 0; v.points = r.points ? JSON.parse(r.points) as [number, number][] : [] }
  if (r.kind === 'image') {
    v.source = r.source!; v.ref = r.ref!
    v.src = r.source === 'library' ? `/library/${r.ref}/file` : r.source === 'model' ? `/models/${r.ref}/thumb` : `/projects/${projectId}/boards/files/${r.ref}`
  }
  if (r.kind === 'drawing') {
    const d = db.prepare('SELECT rev, ratio FROM board_drawings WHERE item_id = ?').get(r.id) as { rev: number; ratio: number } | undefined
    v.rev = d?.rev ?? 0; v.ratio = d?.ratio ?? 0.6
  }
  if (r.kind === 'ref') {
    // titre, icone et emplacement sont ceux du board vise, toujours a jour ; missing : il a ete supprime
    const path = boardPath(db, projectId, r.target_id!)
    const b = db.prepare('SELECT id, project_id, title, root, icon FROM boards WHERE id = ?').get(r.target_id) as unknown as Board
    v.board = b.id; v.text = boardName(b); v.icon = b.icon; v.path = path ? placeOf(path) : ''; v.missing = !path
  }
  if (r.kind === 'board') {
    v.board = r.child_id!
    const b = db.prepare('SELECT title, icon FROM boards WHERE id = ?').get(r.child_id) as { title: string; icon: string }
    v.text = b.title; v.icon = b.icon
    v.count = (db.prepare("SELECT COUNT(*) AS n FROM board_items WHERE board_id = ? AND deleted_at IS NULL AND kind != 'arrow'").get(r.child_id) as { n: number }).n
  }
  return v
}

export const listItems = (db: Db, projectId: number, boardId: number): ItemView[] =>
  (db.prepare('SELECT * FROM board_items WHERE board_id = ? AND deleted_at IS NULL ORDER BY z, id').all(boardId) as unknown as ItemRow[]).map((r) => view(db, projectId, r))

const columnOf = (db: Db, boardId: number, kind: ItemKind, v: unknown): number | null => {
  if (v === null || v === undefined || kind === 'column' || kind === 'arrow') return null
  const c = rowOf(db, boardId, v)
  if (!c || c.kind !== 'column') throw new BoardError('Colonne introuvable.', 404)
  return c.id
}
const colorOf = (v: unknown, fallback: string) => ((COLORS as readonly unknown[]).includes(v) ? v as string : fallback)
const topZ = (db: Db, boardId: number) => (db.prepare('SELECT COALESCE(MAX(z), 0) AS z FROM board_items WHERE board_id = ?').get(boardId) as { z: number }).z

/** Une image posee sur un tableau : televersee (dans ce projet), triee de la bibliotheque, ou rendu d'un modele de l'utilisateur. */
function imageRef(db: Db, userId: number, projectId: number, source: unknown, ref: unknown): { source: string; ref: string } {
  if (typeof ref === 'string' && /^[0-9a-f]{32}$/.test(ref)) {
    const ok = source === 'upload' ? db.prepare('SELECT 1 FROM board_files WHERE id = ? AND project_id = ?').get(ref, projectId)
      : source === 'library' ? db.prepare("SELECT 1 FROM library_images WHERE id = ? AND user_id = ? AND status = 'sorted'").get(ref, userId)
        : source === 'model' ? db.prepare('SELECT 1 FROM models WHERE id = ? AND user_id = ? AND has_thumb = 1').get(ref, userId) : undefined
    if (ok) return { source: source as string, ref }
  }
  throw new BoardError('Image introuvable.', 404)
}

export function createItem(db: Db, userId: number, projectId: number, boardId: number, f: Fields): ItemView {
  const kind = f.kind as ItemKind
  if (!ITEM_KINDS.includes(kind)) throw new BoardError("Type d'element inconnu.")
  const count = (db.prepare('SELECT COUNT(*) AS n FROM board_items WHERE board_id = ? AND deleted_at IS NULL').get(boardId) as { n: number }).n
  if (count >= BOARD_LIMITS.items) throw new BoardError(`Board plein (${BOARD_LIMITS.items} elements au plus) : range une partie dans un sous-board.`, 413)
  const now = Date.now()
  let text = cleanText(kind, f.text)
  const url = kind === 'link' ? cleanUrl(f.url) : ''
  const img = kind === 'image' ? imageRef(db, userId, projectId, f.source, f.ref) : null
  const from = kind === 'arrow' ? rowOf(db, boardId, f.from) : undefined
  const to = kind === 'arrow' ? rowOf(db, boardId, f.to) : undefined
  if (kind === 'arrow') {
    if (!from || !to || from.kind === 'arrow' || to.kind === 'arrow' || from.id === to.id) throw new BoardError('Une fleche relie deux elements differents de ce board.')
    if (db.prepare('SELECT 1 FROM board_items WHERE board_id = ? AND from_id = ? AND to_id = ? AND deleted_at IS NULL').get(boardId, from.id, to.id)) throw new BoardError('Ces deux elements sont deja relies.', 409)
  }
  const points = kind === 'arrow' && f.points !== undefined ? cleanPoints(f.points) : ''
  const target = kind === 'ref' ? idOf(f.target) : null
  if (kind === 'ref') {
    if (target === null || !boardPath(db, projectId, target)) throw new BoardError('Board a referencer introuvable.', 404)
    if (target === boardId) throw new BoardError('Ce board est deja ouvert : choisis-en un autre.')
    text = ''
  }
  const column = columnOf(db, boardId, kind, f.column)
  return transaction(db, () => {
    let child: number | null = null
    if (kind === 'board') {
      const n = (db.prepare('SELECT COUNT(*) AS n FROM boards WHERE project_id = ?').get(projectId) as { n: number }).n
      if (n >= BOARD_LIMITS.boards) throw new BoardError(`Trop de boards dans ce projet (${BOARD_LIMITS.boards} au plus).`, 413)
      child = Number(db.prepare('INSERT INTO boards (project_id, title, root, created_at) VALUES (?, ?, 0, ?)').run(projectId, text || 'Nouveau board', now).lastInsertRowid)
      text = ''
    }
    const r = db.prepare(`INSERT INTO board_items (board_id, kind, x, y, w, z, column_id, pos, text, color, url, source, ref, child_id, target_id, from_id, to_id, points, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(boardId, kind, coord(f.x, 0), coord(f.y, 0), num(f.w, 120, 1600, WIDTH[kind]), topZ(db, boardId) + 1, column, num(f.pos, 0, 1e6, 1e6),
      text, colorOf(f.color, ''), url, img?.source ?? null, img?.ref ?? null, child, target, from?.id ?? null, to?.id ?? null, points, now, now)
    return view(db, projectId, rowOf(db, boardId, Number(r.lastInsertRowid))!)
  })
}

/** Modifie plusieurs elements d'un coup (deplacement d'une selection, reordonnancement d'une colonne, texte, couleur...). Seuls les champs presents changent. Tout ou rien. */
export function updateItems(db: Db, projectId: number, boardId: number, patches: unknown): ItemView[] {
  if (!Array.isArray(patches) || !patches.length || patches.length > BOARD_LIMITS.batch) throw new BoardError('Modification invalide.')
  const now = Date.now()
  return transaction(db, () => patches.map((raw) => {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Fields
    const r = rowOf(db, boardId, p.id)
    if (!r) throw new BoardError('Element introuvable : il a ete deplace ou supprime ailleurs.', 404)
    const text = 'text' in p ? cleanText(r.kind, p.text) : r.text
    if (r.kind === 'board' && 'text' in p && text) db.prepare('UPDATE boards SET title = ? WHERE id = ?').run(text, r.child_id)
    if (r.kind === 'board' && 'icon' in p) db.prepare('UPDATE boards SET icon = ? WHERE id = ?').run(cleanIcon(p.icon), r.child_id)
    db.prepare('UPDATE board_items SET x = ?, y = ?, w = ?, z = ?, column_id = ?, pos = ?, text = ?, color = ?, url = ?, points = ?, updated_at = ? WHERE id = ?').run(
      coord(p.x, r.x), coord(p.y, r.y), num(p.w, 120, 1600, r.w), num(p.z, 0, 1e9, r.z), 'column' in p ? columnOf(db, boardId, r.kind, p.column) : r.column_id, num(p.pos, 0, 1e6, r.pos),
      r.kind === 'board' || r.kind === 'ref' ? '' : text, colorOf(p.color, r.color), r.kind === 'link' && 'url' in p ? cleanUrl(p.url) : r.url,
      r.kind === 'arrow' && 'points' in p ? cleanPoints(p.points) : r.points, now, r.id)
    return view(db, projectId, rowOf(db, boardId, r.id)!)
  }))
}

/** Les elements demandes qui existent, plus (elements non supprimes) le contenu des colonnes. */
function selection(db: Db, boardId: number, ids: unknown, deleted: boolean): ItemRow[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > BOARD_LIMITS.items) throw new BoardError('Selection invalide.')
  const out = new Map<number, ItemRow>()
  for (const id of ids) {
    const r = rowOf(db, boardId, id, deleted)
    if (!r) continue
    out.set(r.id, r)
    if (r.kind === 'column' && !deleted) for (const c of db.prepare('SELECT * FROM board_items WHERE column_id = ? AND deleted_at IS NULL').all(r.id) as unknown as ItemRow[]) out.set(c.id, c)
  }
  if (!out.size) throw new BoardError('Element introuvable.', 404)
  return [...out.values()]
}

/** Supprime (recuperable par restoreItems) ; renvoie tous les identifiants touches, contenu des colonnes compris. */
export function deleteItems(db: Db, boardId: number, ids: unknown): number[] {
  const rows = selection(db, boardId, ids, false)
  const now = Date.now()
  transaction(db, () => { for (const r of rows) db.prepare('UPDATE board_items SET deleted_at = ? WHERE id = ?').run(now, r.id) })
  return rows.map((r) => r.id)
}

export function restoreItems(db: Db, projectId: number, boardId: number, ids: unknown): ItemView[] {
  const rows = selection(db, boardId, ids, true)
  transaction(db, () => { for (const r of rows) db.prepare('UPDATE board_items SET deleted_at = NULL WHERE id = ?').run(r.id) })
  return rows.map((r) => view(db, projectId, rowOf(db, boardId, r.id)!))
}

/** Range des elements dans un autre tableau du projet (a droite de ce qui s'y trouve deja). Les fleches suivent quand leurs deux extremites partent. */
export function transferItems(db: Db, projectId: number, boardId: number, ids: unknown, target: unknown): number[] {
  const to = idOf(target)
  const path = to === null ? undefined : boardPath(db, projectId, to)
  if (to === null || !path || to === boardId) throw new BoardError('Board de destination introuvable.', 404)
  const rows = selection(db, boardId, ids, false).filter((r) => r.kind !== 'arrow')
  if (!rows.length) throw new BoardError('Selection invalide.')
  if (rows.some((r) => r.child_id !== null && path.some((b) => b.id === r.child_id))) throw new BoardError('Un board ne peut pas etre range dans lui-meme.', 409)
  const there = db.prepare(`SELECT COUNT(*) AS n, MAX(CASE WHEN column_id IS NULL THEN x + w END) AS edge, MIN(CASE WHEN column_id IS NULL THEN y END) AS top
    FROM board_items WHERE board_id = ? AND deleted_at IS NULL AND kind != 'arrow'`).get(to) as { n: number; edge: number | null; top: number | null }
  if (there.n + rows.length > BOARD_LIMITS.items) throw new BoardError('Le board de destination est plein.', 413)
  const moved = new Set(rows.map((r) => r.id))
  // une carte qui part sans sa colonne redevient un element libre
  const isFree = (r: ItemRow) => r.column_id === null || !moved.has(r.column_id)
  const free = rows.filter(isFree)
  const dx = (there.edge === null ? 0 : there.edge + 40) - Math.min(...free.map((r) => r.x))
  const dy = (there.top ?? 0) - Math.min(...free.map((r) => r.y))
  let z = topZ(db, to)
  transaction(db, () => {
    for (const r of rows) db.prepare('UPDATE board_items SET board_id = ?, column_id = ?, x = ?, y = ?, z = ? WHERE id = ?').run(to, isFree(r) ? null : r.column_id, coord(r.x + dx, 0), coord(r.y + dy, 0), ++z, r.id)
    for (const a of db.prepare("SELECT id, from_id, to_id FROM board_items WHERE board_id = ? AND kind = 'arrow'").all(boardId) as unknown as { id: number; from_id: number; to_id: number }[]) {
      if (moved.has(a.from_id) && moved.has(a.to_id)) db.prepare('UPDATE board_items SET board_id = ? WHERE id = ?').run(to, a.id)
    }
  })
  return rows.map((r) => r.id)
}

// --- copie -------------------------------------------------------------------------------------------------------------------------------------------------

/** Photographie d'elements d'un board, sous-boards compris : prise AVANT d'ecrire, pour pouvoir coller un board jusque dans lui-meme. */
interface Snapshot { rows: ItemRow[]; arrows: ItemRow[]; boards: Map<number, { title: string; icon: string; content: Snapshot }> }
function snapshot(db: Db, boardId: number, all: ItemRow[], keep: (r: ItemRow) => boolean = () => true): Snapshot {
  const rows = all.filter(keep)
  const ids = new Set(rows.map((r) => r.id))
  const arrows = (db.prepare("SELECT * FROM board_items WHERE board_id = ? AND kind = 'arrow'").all(boardId) as unknown as ItemRow[]).filter((a) => ids.has(a.from_id!) && ids.has(a.to_id!) && a.deleted_at === null)
  const boards: Snapshot['boards'] = new Map()
  for (const r of rows) if (r.child_id !== null) {
    const b = db.prepare('SELECT title, icon FROM boards WHERE id = ?').get(r.child_id) as { title: string; icon: string }
    const inside = db.prepare("SELECT * FROM board_items WHERE board_id = ? AND deleted_at IS NULL AND kind != 'arrow' ORDER BY z, id").all(r.child_id) as unknown as ItemRow[]
    boards.set(r.child_id, { ...b, content: snapshot(db, r.child_id, inside, keep) })
  }
  return { rows, arrows, boards }
}
const boardsIn = (s: Snapshot): number => [...s.boards.values()].reduce((n, b) => n + 1 + boardsIn(b.content), 0)

/**
 * Colle dans un board des elements copies depuis un board du meme projet, ou d'un autre projet du meme utilisateur (`sourceProject`, verifie par l'appelant) : contenu
 * des colonnes et des sous-boards, et fleches entre les elements copies. `places` : pour chaque element, sa place ({ id, x, y, column }). La source peut avoir ete
 * supprimee entre-temps (couper, puis coller). D'un projet a l'autre, les images televersees sont recopiees dans le projet de destination et les renvois vers des
 * boards de l'autre projet sont laisses de cote (ils n'y meneraient nulle part).
 */
export function pasteItems(db: Db, projectId: number, boardId: number, from: unknown, places: unknown, sourceProject = projectId): ItemView[] {
  const source = idOf(from)
  if (source === null || !db.prepare('SELECT 1 FROM boards WHERE id = ? AND project_id = ?').get(source, sourceProject)) throw new BoardError('Board copie introuvable.', 404)
  const across = sourceProject !== projectId
  if (!Array.isArray(places) || !places.length || places.length > BOARD_LIMITS.batch) throw new BoardError('Selection invalide.')
  const at = new Map<number, Fields>()
  const rows = new Map<number, ItemRow>()
  for (const raw of places) {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Fields
    const r = db.prepare("SELECT * FROM board_items WHERE id = ? AND board_id = ? AND kind != 'arrow'").get(idOf(p.id), source) as unknown as ItemRow | undefined
    if (!r) continue
    at.set(r.id, { x: p.x, y: p.y, column: columnOf(db, boardId, r.kind, p.column) })
    rows.set(r.id, r)
  }
  if (!rows.size) throw new BoardError("Les elements copies n'existent plus.", 404)
  for (const r of [...rows.values()]) if (r.kind === 'column') {
    for (const c of db.prepare('SELECT * FROM board_items WHERE column_id = ? AND board_id = ? AND deleted_at IS ? ORDER BY pos, id').all(r.id, source, r.deleted_at) as unknown as ItemRow[]) { rows.set(c.id, c); at.delete(c.id) }
  }
  const keep = (r: ItemRow) => !across || r.kind !== 'ref' || (r.target_id !== null && !!boardPath(db, projectId, r.target_id))
  const snap = snapshot(db, source, [...rows.values()], keep)
  if (!snap.rows.length) throw new BoardError("Ces renvois menent a des boards de l'autre projet : ils ne peuvent pas etre colles ici.", 409)
  // images televersees d'un autre projet : recopiees dans celui-ci (meme quota que les televersements)
  const uploads = new Map<string, string>()
  if (across) {
    const walk = (sn: Snapshot) => { for (const r of sn.rows) if (r.source === 'upload' && r.ref) uploads.set(r.ref, ''); for (const b of sn.boards.values()) walk(b.content) }
    walk(snap)
    const files = [...uploads.keys()].map((id) => db.prepare('SELECT id, mime, size FROM board_files WHERE id = ? AND project_id = ?').get(id, sourceProject) as { id: string; mime: string; size: number } | undefined).filter((f) => !!f)
    const owner = (db.prepare('SELECT owner_id FROM projects WHERE id = ?').get(projectId) as { owner_id: number }).owner_id
    const used = (db.prepare('SELECT COALESCE(SUM(f.size), 0) AS b FROM board_files f JOIN projects p ON p.id = f.project_id WHERE p.owner_id = ?').get(owner) as { b: number }).b
    if (used + files.reduce((n, f) => n + f.size, 0) > config.attach.userQuota) throw new BoardError("Espace d'images des boards plein.", 413)
    for (const f of files) if (existsSync(join(dir(), f.id))) uploads.set(f.id, randomBytes(16).toString('hex'))
  }
  const count = (sql: string, id: number) => (db.prepare(sql).get(id) as { n: number }).n
  if (count('SELECT COUNT(*) AS n FROM board_items WHERE board_id = ? AND deleted_at IS NULL', boardId) + snap.rows.length + snap.arrows.length > BOARD_LIMITS.items) throw new BoardError(`Board plein (${BOARD_LIMITS.items} elements au plus).`, 413)
  if (count('SELECT COUNT(*) AS n FROM boards WHERE project_id = ?', projectId) + boardsIn(snap) > BOARD_LIMITS.boards) throw new BoardError(`Trop de boards dans ce projet (${BOARD_LIMITS.boards} au plus).`, 413)

  const now = Date.now()
  const insert = (target: number, s: Snapshot, placed: Map<number, Fields>): number[] => {
    const copies = new Map<number, number>()
    let z = topZ(db, target)
    const add = (r: ItemRow, child: number | null, column: number | null, f: Fields) => {
      const id = Number(db.prepare(`INSERT INTO board_items (board_id, kind, x, y, w, z, column_id, pos, text, color, url, source, ref, child_id, target_id, from_id, to_id, points, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(target, r.kind, coord(f.x, r.x), coord(f.y, r.y), r.w, ++z, column, placed.has(r.id) ? 1_000_000 : r.pos, r.text, r.color, r.url, r.source, r.source === 'upload' && across ? uploads.get(r.ref ?? '') || r.ref : r.ref, child, r.target_id,
      copies.get(r.from_id ?? 0) ?? null, copies.get(r.to_id ?? 0) ?? null, r.points, now, now).lastInsertRowid)
      if (r.kind === 'drawing') db.prepare('INSERT INTO board_drawings (item_id, rev, ratio, data) SELECT ?, rev, ratio, data FROM board_drawings WHERE item_id = ?').run(id, r.id)
      copies.set(r.id, id)
    }
    for (const r of [...s.rows].sort((a, b) => Number(b.kind === 'column') - Number(a.kind === 'column'))) { // les colonnes d'abord : leur contenu s'y rattache
      let child: number | null = null
      const b = r.child_id === null ? undefined : s.boards.get(r.child_id)
      if (b) {
        child = Number(db.prepare('INSERT INTO boards (project_id, title, root, icon, created_at) VALUES (?, ?, 0, ?, ?)').run(projectId, b.title, b.icon, now).lastInsertRowid)
        insert(child, b.content, new Map())
      }
      const f = placed.get(r.id)
      add(r, child, f ? f.column as number | null : copies.get(r.column_id ?? 0) ?? null, f ?? {})
    }
    for (const a of s.arrows) add(a, null, null, {})
    return [...copies.values()]
  }
  const made = transaction(db, () => {
    for (const [old, id] of uploads) if (id) db.prepare('INSERT INTO board_files (id, project_id, mime, size, created_at) SELECT ?, ?, mime, size, ? FROM board_files WHERE id = ?').run(id, projectId, now, old)
    return insert(boardId, snap, at)
  })
  for (const [old, id] of uploads) if (id) { mkdirSync(dir(), { recursive: true }); copyFileSync(join(dir(), old), join(dir(), id)) }
  return made.map((id) => view(db, projectId, rowOf(db, boardId, id)!))
}

// --- IA des chats (voir les routes /api/worker/board* dans board-routes.ts et worker/src/board-tools.ts) -----------------------------------------------

/** Ce que l'IA peut poser : tout sauf les dessins (traits au stylet). */
export const AI_KINDS = ['note', 'board', 'ref', 'column', 'image', 'link', 'arrow'] as const
export const AI_BATCH = 50
const GRID = { cols: 4, dx: 360, dy: 420, gap: 60 }

/**
 * Pose plusieurs elements d'un coup, tout ou rien. Chaque element peut porter une cle (`key`) ; `column`, `from` et `to` designent un element existant (son id)
 * ou un element du meme lot (sa cle), defini plus haut. Sans x / y, un element libre est range dans une grille a droite de ce qui est deja sur le board.
 */
export function createItems(db: Db, userId: number, projectId: number, boardId: number, specs: unknown): ItemView[] {
  if (!Array.isArray(specs) || !specs.length || specs.length > AI_BATCH) throw new BoardError(`Donne de 1 a ${AI_BATCH} elements.`)
  const there = db.prepare(`SELECT MAX(CASE WHEN column_id IS NULL THEN x + w END) AS edge, MIN(CASE WHEN column_id IS NULL THEN y END) AS top
    FROM board_items WHERE board_id = ? AND deleted_at IS NULL AND kind != 'arrow'`).get(boardId) as { edge: number | null; top: number | null }
  const x0 = there.edge === null ? 0 : there.edge + GRID.gap
  const y0 = there.top ?? 0
  let slot = 0
  const keys = new Map<string, number>()
  const resolve = (v: unknown): unknown => {
    if (typeof v !== 'string') return v
    const id = keys.get(v.trim())
    if (id === undefined) throw new BoardError(`Cle inconnue « ${oneLine(v, 40)} » : definis l'element plus haut dans la liste, ou donne son id.`)
    return id
  }
  return transaction(db, () => specs.map((raw, i) => {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Fields
    if (!(AI_KINDS as readonly unknown[]).includes(s.kind)) throw new BoardError(`Element ${i + 1} : type inconnu (${AI_KINDS.join(', ')}).`)
    const f: Fields = { ...s, column: resolve(s.column), from: resolve(s.from), to: resolve(s.to) }
    const placed = typeof s.x === 'number' && typeof s.y === 'number'
    if (!placed && s.kind !== 'arrow' && (f.column === undefined || f.column === null)) {
      f.x = x0 + (slot % GRID.cols) * GRID.dx
      f.y = y0 + Math.floor(slot / GRID.cols) * GRID.dy
      slot++
    }
    let v: ItemView
    try {
      v = createItem(db, userId, projectId, boardId, f)
      if (s.kind === 'board' && typeof s.icon === 'string' && s.icon.trim()) v = updateItems(db, projectId, boardId, [{ id: v.id, icon: s.icon }])[0]
    } catch (e) {
      if (e instanceof BoardError) throw new BoardError(`Element ${i + 1} (${String(s.kind)}) : ${e.message}`, e.status)
      throw e
    }
    if (typeof s.key === 'string' && s.key.trim()) keys.set(s.key.trim(), v.id)
    return v
  }))
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** Recherche par mots dans les boards du projet (textes des notes, titres, liens, legendes, sous-boards) ; les elements supprimes ou hors d'atteinte sont ignores. */
export function searchBoards(db: Db, projectId: number, query: string, limit = 30): { board: number; boardTitle: string; path: string; id: number; kind: ItemKind; text: string }[] {
  const words = fold(query).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1).slice(0, 8)
  if (!words.length) return []
  const rows = db.prepare(`SELECT i.id, i.board_id, i.kind, i.text, i.url, c.title AS child FROM board_items i JOIN boards b ON b.id = i.board_id LEFT JOIN boards c ON c.id = i.child_id
    WHERE b.project_id = ? AND i.deleted_at IS NULL AND i.kind NOT IN ('arrow', 'ref') ORDER BY i.updated_at DESC`).all(projectId) as unknown as { id: number; board_id: number; kind: ItemKind; text: string; url: string; child: string | null }[]
  const paths = new Map<number, Board[] | undefined>()
  const out: ReturnType<typeof searchBoards> = []
  for (const r of rows) {
    const body = r.kind === 'board' ? r.child ?? '' : r.text
    const hay = fold(`${body} ${r.url}`)
    if (!words.every((w) => hay.includes(w))) continue
    if (!paths.has(r.board_id)) paths.set(r.board_id, boardPath(db, projectId, r.board_id))
    const path = paths.get(r.board_id)
    if (!path) continue
    // un extrait autour du premier mot trouve
    const at = Math.max(0, fold(body).indexOf(words[0]) - 60)
    const text = `${at > 0 ? '…' : ''}${body.slice(at, at + 200).replace(/\s+/g, ' ').trim()}${body.length > at + 200 ? '…' : ''}`
    out.push({ board: r.board_id, boardTitle: boardName(path.at(-1)!), path: path.map(boardName).join(' / '), id: r.id, kind: r.kind, text: text || r.url })
    if (out.length >= limit) break
  }
  return out
}

/** L'image d'un element image d'un board : d'ou elle vient (fichier du board, image de la bibliotheque, rendu d'un modele). */
export function imageOf(db: Db, boardId: number, id: unknown): { source: string; ref: string } | undefined {
  const r = rowOf(db, boardId, id)
  return r?.kind === 'image' ? { source: r.source!, ref: r.ref! } : undefined
}

// --- dessins -----------------------------------------------------------------------------------------------------------------------------------------------

interface Stroke { t: 'pen' | 'marker'; c: string; s: number; p: number[] }
export interface Drawing { bg: 'dark' | 'light'; strokes: Stroke[] }
const isInt = (v: unknown, max: number): v is number => Number.isInteger(v) && Math.abs(v as number) <= max

/** Verifie un dessin (format decrit dans public/board-draw.js) et ne garde que les champs connus ; renvoie aussi la proportion hauteur / largeur de sa carte. */
function cleanDrawing(v: unknown): { data: Drawing; ratio: number } {
  const d = (v && typeof v === 'object' ? v : {}) as Fields
  if (!Array.isArray(d.strokes)) throw new BoardError('Dessin invalide.')
  let numbers = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  const strokes = d.strokes.map((raw): Stroke => {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Fields
    const p = s.p
    if ((s.t !== 'pen' && s.t !== 'marker') || typeof s.c !== 'string' || !/^(ink|#[0-9a-f]{6})$/.test(s.c) || !isInt(s.s, 100) || s.s < 1 || !Array.isArray(p) || !p.length || p.length % 3 || !p.every((n) => isInt(n, 1e7))) throw new BoardError('Dessin invalide.')
    numbers += p.length
    let x = 0, y = 0
    for (let i = 0; i < p.length; i += 3) {
      x += p[i]; y += p[i + 1]
      x0 = Math.min(x0, x / 10 - s.s); x1 = Math.max(x1, x / 10 + s.s); y0 = Math.min(y0, y / 10 - s.s); y1 = Math.max(y1, y / 10 + s.s)
    }
    return { t: s.t, c: s.c, s: s.s, p: p as number[] }
  })
  if (numbers > BOARD_LIMITS.drawing) throw new BoardError('Dessin trop charge : continue dans un nouveau dessin.', 413)
  if (!strokes.length) x0 = y0 = x1 = y1 = 0
  // memes marges que frame() dans public/board-draw.js
  const ratio = Math.max(180, y1 - y0 + 28) / Math.max(300, x1 - x0 + 28)
  return { data: { bg: d.bg === 'light' ? 'light' : 'dark', strokes }, ratio: Math.round(Math.max(0.3, Math.min(1.6, ratio)) * 1000) / 1000 }
}

const drawingOf = (db: Db, boardId: number, id: unknown) => {
  const r = rowOf(db, boardId, id)
  if (r?.kind !== 'drawing') throw new BoardError('Dessin introuvable : il a ete deplace ou supprime ailleurs.', 404)
  return r
}
export function readDrawing(db: Db, boardId: number, id: unknown): { rev: number; data: Drawing } {
  const r = db.prepare('SELECT rev, data FROM board_drawings WHERE item_id = ?').get(drawingOf(db, boardId, id).id) as { rev: number; data: string } | undefined
  return r ? { rev: r.rev, data: JSON.parse(r.data) as Drawing } : { rev: 0, data: { bg: 'dark', strokes: [] } }
}
/** Enregistre un dessin. `rev` : la version dont il est parti ; si elle a change entre-temps (autre appareil), refus 409 : rien n'est ecrase. */
export function saveDrawing(db: Db, projectId: number, boardId: number, f: Fields): ItemView {
  const row = drawingOf(db, boardId, f.item)
  const { data, ratio } = cleanDrawing(f.data)
  const now = (db.prepare('SELECT rev FROM board_drawings WHERE item_id = ?').get(row.id) as { rev: number } | undefined)?.rev ?? 0
  if (f.rev !== now) throw new BoardError('Ce dessin a ete modifie sur un autre appareil.', 409)
  db.prepare('INSERT INTO board_drawings (item_id, rev, ratio, data) VALUES (?, ?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET rev = excluded.rev, ratio = excluded.ratio, data = excluded.data').run(row.id, now + 1, ratio, JSON.stringify(data))
  db.prepare('UPDATE board_items SET updated_at = ? WHERE id = ?').run(Date.now(), row.id)
  return view(db, projectId, row)
}

// --- images televersees -----------------------------------------------------------------------------------------------------------------------------

const dir = () => join(resolve(config.dataDir), 'boards')

export function saveBoardFile(db: Db, userId: number, projectId: number, name: string, data: Buffer): string {
  const s = sniff(data, name)
  if (!s.ok) throw new BoardError(s.error)
  if (!isInline(s)) throw new BoardError('Seules les images PNG, JPEG, WebP et GIF peuvent etre posees sur un board.')
  const used = (db.prepare('SELECT COALESCE(SUM(f.size), 0) AS b FROM board_files f JOIN projects p ON p.id = f.project_id WHERE p.owner_id = ?').get(userId) as { b: number }).b
  if (used + data.length > config.attach.userQuota) throw new BoardError("Espace d'images des boards plein.", 413)
  const id = randomBytes(16).toString('hex')
  mkdirSync(dir(), { recursive: true })
  writeFileSync(join(dir(), id), data)
  db.prepare('INSERT INTO board_files (id, project_id, mime, size, created_at) VALUES (?, ?, ?, ?, ?)').run(id, projectId, s.mime, data.length, Date.now())
  return id
}

export function readBoardFile(db: Db, projectId: number, id: string): { mime: string; data: Buffer } | undefined {
  const r = db.prepare('SELECT mime FROM board_files WHERE id = ? AND project_id = ?').get(id, projectId) as { mime: string } | undefined
  const f = join(dir(), id)
  return r && existsSync(f) ? { mime: r.mime, data: readFileSync(f) } : undefined
}

/** Efface pour de bon ce qui est supprime depuis plus de 30 jours (sous-tableaux compris), puis les images que plus rien n'utilise. Appele par server.ts. */
export function sweepBoards(db: Db, now = Date.now()) {
  const dropBoard = (id: number) => {
    for (const c of db.prepare('SELECT child_id AS id FROM board_items WHERE board_id = ? AND child_id IS NOT NULL').all(id) as unknown as { id: number }[]) dropBoard(c.id)
    db.prepare('DELETE FROM boards WHERE id = ?').run(id) // ses elements, et l'element qui pointe vers lui, partent avec (ON DELETE CASCADE)
  }
  transaction(db, () => {
    const old = now - PURGE_MS
    for (const r of db.prepare('SELECT child_id AS id FROM board_items WHERE deleted_at < ? AND child_id IS NOT NULL').all(old) as unknown as { id: number }[]) dropBoard(r.id)
    db.prepare('DELETE FROM board_items WHERE deleted_at < ?').run(old)
    db.prepare("DELETE FROM board_files WHERE created_at < ? AND id NOT IN (SELECT ref FROM board_items WHERE source = 'upload')").run(now - 24 * 3600_000)
  })
  if (!existsSync(dir())) return
  const known = new Set((db.prepare('SELECT id FROM board_files').all() as unknown as { id: string }[]).map((r) => r.id))
  for (const f of readdirSync(dir())) if (/^[0-9a-f]{32}$/.test(f) && !known.has(f)) rmSync(join(dir(), f), { force: true })
}
