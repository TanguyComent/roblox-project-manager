// Modifications du tableur de balancing, ecrites dans le code : seuls les caracteres d'une valeur (ou une ligne de commentaire ///) changent, le reste du
// fichier est garde tel quel. Apres les modifications, toutes les formules du projet sont recalculees et leurs resultats ecrits dans les cases.
import { formulaOf, isPlainArithmetic, parseFormula, previewPlan, previewRun, previewSpecs, recalc, tidy } from '../public/balancing-core.js'
import { check as checkTree, CodeError, patch, sameTree, sameType, toCode, type CheckCtx, type Checked, type Tree, type Type } from './balancing-code.ts'
import { docLines, enumCode, linkTo, parseAnalysis, parseSheet, shapeOf, type Braces, type Cell, type Column, type Formula, type ListShape, type Row, type Sheet, type Table } from './balancing-parse.ts'

export class BalancingError extends Error {
  status: 400 | 404 | 409 | 502
  constructor(message: string, status: 400 | 404 | 409 | 502 = 400) { super(message); this.status = status }
}

/** Valeur d'une liste : une ligne par element. `from` : l'element du code dont elle part (absent : nouvelle ligne) ; `cells` : seulement les cases changees, ou toutes pour une nouvelle ligne. */
export interface ListRow { from?: number; cells: Record<string, unknown> }
/** Ligne d'un nouveau membre : copiee sur `from` (telle qu'elle est dans le code) puis `cells` y change des cases ; sans `from`, `cells` les donne toutes. `manual` : colonnes a formule ou la valeur tapee reste. */
export interface MemberRow { table: string; from?: string; cells: Record<string, unknown>; manual: string[] }
/** `old` : le texte de la case vu par le navigateur ; s'il a change dans le depot entre-temps, la modification est refusee. */
export type Edit =
  | { op: 'set'; table: string; row: string; col: string; value: unknown; old: string; unlock?: boolean }
  | { op: 'auto'; table: string; row: string; col: string }                             // retire MANUAL : la case suit de nouveau la formule
  | { op: 'cellFormula'; table: string; row: string; col: string; formula: string; old: string; unlock?: boolean }
  | { op: 'columnFormula'; table: string; col: string; formula: string | null; unlock?: boolean }
  | { op: 'analysis'; table: string; list: { name: string; formula: string }[] }
  | { op: 'gameFormula'; id: string; part: string; formula: string; old: string; unlock?: boolean } // une etape d'une formule de jeu (nom vide : son resultat)
  | { op: 'preview'; id: string; text: string }                                                    // valeurs d'essai (ligne PREVIEW)
  | { op: 'member'; name: string; value?: string; rows: MemberRow[] }                             // membre d'enum (cree s'il n'existe pas) et ses lignes

/** Lit des fichiers du depot ; un fichier introuvable est absent du resultat. */
export type Load = (paths: string[]) => Promise<Map<string, string>>
export const MAX_EDITS = 3000

const str = (v: unknown) => (typeof v === 'string' ? v : '')
/** Lit les modifications envoyees par le navigateur. */
export function readEdits(raw: unknown): Edit[] {
  if (!Array.isArray(raw) || !raw.length) throw new BalancingError('Aucune modification a enregistrer.')
  if (raw.length > MAX_EDITS) throw new BalancingError(`Trop de modifications d'un coup (${MAX_EDITS} au plus) : enregistre en plusieurs fois.`)
  return raw.map((e): Edit => {
    const base = { table: str(e?.table), row: str(e?.row), col: str(e?.col), unlock: e?.unlock === true, old: str(e?.old) }
    switch (e?.op) {
      case 'set': return { op: 'set', ...base, value: e.value }
      case 'auto': return { op: 'auto', ...base }
      case 'cellFormula': return { op: 'cellFormula', ...base, formula: cleanFormula(e.formula) }
      case 'columnFormula': return { op: 'columnFormula', ...base, formula: e.formula === null ? null : cleanFormula(e.formula) }
      case 'analysis': return {
        op: 'analysis', table: base.table, list: (Array.isArray(e.list) ? e.list.slice(0, 20) : []).map((a: { name?: unknown; formula?: unknown }) => {
          const name = str(a?.name).replace(/[\s=]+/g, ' ').trim().slice(0, 60)
          if (!name) throw new BalancingError("Donne un nom a la colonne d'analyse.")
          return { name, formula: cleanFormula(a?.formula) }
        }),
      }
      case 'gameFormula': return { op: 'gameFormula', id: str(e.id), part: str(e.part), formula: cleanFormula(e.formula), old: base.old, unlock: base.unlock }
      case 'preview': return { op: 'preview', id: str(e.id), text: str(e.text).replace(/\s+/g, ' ').trim().slice(0, 500) }
      case 'member': {
        const name = str(e.name)
        if (!/^[A-Za-z_]\w{0,59}$/.test(name)) throw new BalancingError(`« ${name.slice(0, 60)} » n'est pas un nom possible : lettres, chiffres et _ seulement, sans commencer par un chiffre.`)
        if (!Array.isArray(e.rows) || !e.rows.length || e.rows.length > 200) throw new BalancingError(`${name} : aucune ligne a ajouter.`)
        return {
          op: 'member', name, ...(typeof e.value === 'string' ? { value: e.value.slice(0, 200) } : {}), rows: e.rows.map((r: Record<string, unknown> | null): MemberRow => {
            if (!r?.cells || typeof r.cells !== 'object' || Array.isArray(r.cells)) throw new BalancingError(`${name} : ligne invalide, recharge la page.`)
            return { table: str(r.table), ...(typeof r.from === 'string' ? { from: r.from } : {}), cells: r.cells as Record<string, unknown>, manual: Array.isArray(r.manual) ? r.manual.map(str) : [] }
          }),
        }
      }
      default: throw new BalancingError('Modification inconnue.')
    }
  })
}
/** Une formule sur une seule ligne (elle est ecrite dans un commentaire), verifiee. */
function cleanFormula(raw: unknown): string {
  const f = str(raw).replace(/\s+/g, ' ').trim().replace(/^=\s*/, '')
  try { parseFormula(f) } catch (e) { throw new BalancingError(`Formule « ${f.slice(0, 80)} » : ${(e as Error).message}.`) }
  return f
}

// --- texte ----------------------------------------------------------------------------------------------------------------------------------------------------

interface Splice { start: number; end: number; text: string }
function splice(src: string, list: Splice[]): string {
  let out = src
  for (const s of [...list].sort((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, s.start) + s.text + out.slice(s.end)
  return out
}
const indentAt = (src: string, pos: number) => /^[ \t]*/.exec(src.slice(src.lastIndexOf('\n', pos - 1) + 1))![0]
/** La ligne d'une valeur : son indentation, et si un objet y est deja ouvert. */
const lineAt = (src: string, pos: number) => ({ indent: indentAt(src, pos), inline: src.slice(src.lastIndexOf('\n', pos - 1) + 1, pos).includes('{') })
const eolOf = (src: string) => (src.includes('\r\n') ? '\r\n' : '\n')

/** Pose (ou retire, avec null) une ligne « /// TAG texte » au-dessus de l'element qui commence en `pos`. */
function setTag(src: string, pos: number, tag: string, text: string | null): string {
  const lines = docLines(src, pos).filter((l) => l.tag === tag)
  const nl = eolOf(src)
  const line = (indent: string) => `${indent}/// ${tag}${text ? ` ${text}` : ''}${nl}`
  if (text === null) return splice(src, lines.map((l) => ({ start: l.start, end: l.end, text: '' })))
  if (lines.length) return splice(src, lines.map((l, i) => ({ start: l.start, end: l.end, text: i ? '' : line(indentAt(src, l.start + 1)) })))
  const start = src.lastIndexOf('\n', pos - 1) + 1
  const indent = indentAt(src, pos)
  if (src.slice(start, pos).trim()) return splice(src, [{ start: pos, end: pos, text: `${nl}${line(`${indent}\t`)}${indent}\t` }]) // plusieurs champs sur une ligne : le champ passe a la ligne
  return splice(src, [{ start, end: start, text: line(indent) }])
}

const jsNumber = (n: number, old = '') => {
  const s = String(tidy(n))
  return old.includes('_') && /^-?\d{4,}$/.test(s) ? s.replace(/\B(?=(\d{3})+$)/g, '_') : s
}

/** Ce qu'il faut pour ecrire une valeur : le fichier, l'indentation de la ligne, si elle est deja dans un objet ecrit sur une seule ligne, et le nom d'un enum dans ce fichier (importe au besoin). */
interface Write { src: string; indent: string; inline: boolean; unlock: boolean; enumRef: (name: string) => string }

/** Le code d'une valeur, selon le type de la case (ou de la colonne, pour une case vide). Leve BalancingError si elle ne convient pas. */
function literal(value: unknown, cell: Cell, col: Column, where: string, w: Write): string {
  const no = (m: string): never => { throw new BalancingError(`${where} : ${m}.`) }
  const kind = cell.kind === 'empty' || (cell.kind === 'string' && col.type.kind === 'union') ? col.type.kind : cell.kind
  const options = cell.options ?? col.type.options ?? []
  switch (kind) {
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) return jsNumber(value, cell.text)
      if (typeof value === 'string') { // un calcul, garde tel quel : 10 * 60
        try { if (isPlainArithmetic(parseFormula(value))) return value.trim().replace(/^=\s*/, '').replace(/\^/g, '**') } catch { /* ci-dessous */ }
      }
      return no('un nombre est attendu')
    }
    case 'numbers':
      if (/\/[/*]/.test(cell.text)) return no('la liste contient des commentaires, modifie-la dans le code')
      if (Array.isArray(value) && !value.length && col.type.kind !== 'numbers') return no('garde au moins un nombre')
      return Array.isArray(value) && value.length <= 500 && value.every((v) => typeof v === 'number' && Number.isFinite(v)) ? `[${value.map((v) => jsNumber(v as number)).join(', ')}]` : no('une liste de nombres est attendue')
    case 'boolean': return typeof value === 'boolean' ? String(value) : no('vrai ou faux est attendu')
    case 'string': case 'union': {
      if (typeof value !== 'string' || value.length > 5000) return no('un texte est attendu')
      if (kind === 'union' && !options.includes(value)) return no(`« ${value.slice(0, 40)} » n'est pas une valeur possible (${options.join(', ').slice(0, 200)})`)
      const s = JSON.stringify(value)
      return cell.text.startsWith("'") ? `'${s.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'` : s
    }
    case 'enum': {
      if (typeof value !== 'string' || !options.includes(value)) return no(`« ${String(value).slice(0, 40)} » n'existe pas dans ${col.type.enumName ?? "l'enum"}`)
      return `${cell.kind === 'enum' ? cell.text.split('.')[0].trim() : w.enumRef(col.type.enumName!)}.${value}`
    }
    case 'color': { // ecrite comme avant si c'etait fromHex, sinon en fromRGB
      if (typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value)) return no('une couleur #rrggbb est attendue')
      return /^Color3\s*\.\s*fromHex/.test(cell.text) ? `Color3.fromHex("${value.toLowerCase()}")` : `Color3.fromRGB(${[1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)).join(', ')})`
    }
    case 'list': return listCode(value, cell, (cell.list ?? shapeOf(col.type))!, where, w)
    default: return no('cette valeur est calculee par le code, modifie-la dans le code (ou demande a un agent)')
  }
}

// --- listes -----------------------------------------------------------------------------------------------------------------------------------------------------

const EMPTY: Cell = { kind: 'empty', help: '', locked: false, manual: false, text: '' }
const MAX_ITEMS = 1000
/** Seulement des blancs et des commentaires. */
const BLANK = /^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[^]*?\*\/)*$/

function readRows(raw: unknown, old: Row[], where: string): ListRow[] {
  if (!Array.isArray(raw)) throw new BalancingError(`${where} : une liste est attendue.`)
  if (raw.length > MAX_ITEMS) throw new BalancingError(`${where} : ${MAX_ITEMS} lignes au plus.`)
  return raw.map((x, i) => {
    const from: unknown = x?.from, cells: unknown = x?.cells
    if (!cells || typeof cells !== 'object' || Array.isArray(cells) || (from !== undefined && !(typeof from === 'number' && old[from]))) throw new BalancingError(`${where}[${i}] : ligne invalide, recharge la page.`)
    return { ...(from === undefined ? {} : { from: from as number }), cells: cells as Record<string, unknown> }
  })
}

/** Le code d'une liste. Les elements gardes conservent leur texte, leurs commentaires et leur mise en page ; seules leurs cases changees sont reecrites. */
function listCode(raw: unknown, cell: Cell, shape: ListShape, where: string, w: Write): string {
  const old = cell.items ?? [], { src } = w
  const rows = readRows(raw, old, where)
  const no = (m: string): never => { throw new BalancingError(`${where} : ${m}.`) }
  if (!w.unlock) old.forEach((r, i) => { if (r.locked && !rows.some((x) => x.from === i)) no(`la ligne ${i} est verrouillee (LOCK), deverrouille-la d'abord`) })
  if (!rows.length) return shape.inferred ? no('garde au moins une ligne : cette liste n\'a pas de type declare, le tableur ne saurait plus la lire') : '[]'
  const at = cell.at
  if (at && rows.length === old.length && rows.every((r, i) => r.from === i)) return spliceIn(src, at, rows.flatMap((r, i) => itemEdits(r, old[i], shape, `${where}[${i}]`, w)))

  // ordre ou nombre de lignes change : la liste est decoupee, chaque element avec les commentaires qui le precedent et celui de sa fin de ligne
  let pos = at ? at.start + 1 : 0
  const pieces = old.map((r) => {
    const m = /^(\s*,)?([ \t]*\/\/[^\r\n]*)?/.exec(src.slice(r.at!.end, at!.end - 1))!
    const piece = { lead: src.slice(pos, r.at!.start), comma: !!m[1], tail: m[2] ?? '' }
    pos = r.at!.end + m[0].length
    return piece
  })
  const rest = at ? src.slice(pos, at.end - 1) : ''
  if (![...pieces.map((p) => p.lead), rest].every((t) => BLANK.test(t))) no('cette liste est ecrite d\'une facon que le tableur ne sait pas reorganiser, modifie-la dans le code')
  const nl = eolOf(src)
  const multi = old.length ? pieces.some((p) => p.lead.includes('\n')) : !shape.plain && !w.inline
  const base = at ? indentAt(src, at.start) : w.indent
  const indent = old.length && multi ? indentAt(src, old[pieces.findIndex((p) => p.lead.includes('\n'))].at!.start) : `${base}\t`
  const fresh = (first: boolean) => (multi ? `${nl}${indent}` : first ? '' : ' ')
  const used = new Set<number>()
  let out = '[', comment = false
  rows.forEach((r, i) => {
    const last = i === rows.length - 1, item = r.from === undefined ? null : old[r.from]
    const piece = item && !used.has(r.from!) ? pieces[r.from!] : null // une copie ne reprend pas les commentaires
    if (item) used.add(r.from!)
    const lead = piece && (piece.lead.trim() || piece.lead.includes('\n') || r.from === (i ? (rows[i - 1].from ?? -1) + 1 : 0)) ? piece.lead : fresh(!i)
    out += comment && !/^[ \t]*\r?\n/.test(lead) ? `${nl}${indent}${lead.trimStart()}` : lead
    out += item ? spliceIn(src, item.at!, itemEdits(r, item, shape, `${where}[${i}]`, w)) : newItem(r, shape, `${where}[${i}]`, { ...w, indent: multi ? indent : base, inline: true })
    if (!last || (old.length ? pieces.at(-1)!.comma : multi)) out += ','
    out += piece?.tail ?? ''
    comment = !!piece?.tail
  })
  const end = old.length ? rest : multi ? `${nl}${base}` : ''
  return `${out}${comment && !/^[ \t]*\r?\n/.test(end) ? `${nl}${base}` : ''}${end}]`
}

/** Remplacements dans un element garde. */
function itemEdits(r: ListRow, item: Row, shape: ListShape, where: string, w: Write): Splice[] {
  const out: Splice[] = [], added: [string, string][] = [], gone: Cell[] = []
  for (const [key, value] of Object.entries(r.cells)) {
    const col = shape.columns.find((c) => c.key === key), cell = Object.hasOwn(item.cells, key) ? item.cells[key] : undefined, name = shape.plain ? where : `${where}.${key}`
    if (!col || !cell) throw new BalancingError(`${name} n'existe plus dans le depot : recharge la page.`, 409)
    if (!w.unlock && (item.locked || col.locked || cell.locked)) throw new BalancingError(`${name} est verrouille (LOCK) : deverrouille-le d'abord.`)
    if (value === null) {
      if (!col.optional || key.includes('.') || !item.object) throw new BalancingError(`${name} : une valeur est obligatoire.`)
      if (cell.kind !== 'empty') gone.push(cell)
      continue
    }
    const text = literal(value, cell, col, name, { ...w, ...lineAt(w.src, cell.at?.start ?? item.object?.props.at(-1)?.start ?? item.at!.end) })
    if (cell.kind === 'empty') added.push([key, text]); else out.push({ ...cell.at!, text })
  }
  if (added.length) {
    const object = { ...item.object!, props: item.object!.props.filter((p) => !gone.some((g) => g.prop!.start === p.start)) }
    for (const [key, text] of added) out.push(insertion(w.src, { ...item, object }, key, text))
  }
  return [...out, ...gone.map((g) => removal(w.src, g))]
}

/** Le code d'un nouvel element ; `block` : un champ par ligne. */
function newItem(r: ListRow, shape: ListShape, where: string, w: Write, block = false): string {
  type Fields = Map<string, string | Fields>
  const root: Fields = new Map()
  for (const col of shape.columns) {
    const value = Object.hasOwn(r.cells, col.key) ? r.cells[col.key] : null, name = shape.plain ? where : `${where}.${col.key}`
    if (value === null || value === undefined) { if (col.optional || col.nested) continue; throw new BalancingError(`${name} : une valeur est obligatoire.`) }
    const text = literal(value, EMPTY, col, name, block ? { ...w, indent: `${w.indent}\t`, inline: false } : w)
    if (shape.plain) return text
    const path = col.key.split('.')
    let into = root
    for (const p of path.slice(0, -1)) { const next = into.get(p); if (next instanceof Map) into = next; else { const m: Fields = new Map(); into.set(p, m); into = m } }
    into.set(path.at(-1)!, text)
  }
  const print = (f: Fields): string => (f.size ? `{ ${[...f].map(([k, v]) => `${propName(k)}: ${typeof v === 'string' ? v : print(v)}`).join(', ')} }` : '{}')
  if (!block || !root.size) return print(root)
  const nl = eolOf(w.src)
  return `{${nl}${[...root].map(([k, v]) => `${w.indent}\t${propName(k)}: ${typeof v === 'string' ? v : print(v)},${nl}`).join('')}${w.indent}}`
}
/** La valeur la plus simple d'un type, pour une entree que le code rend obligatoire. */
function blankCells(shape: ListShape, where: string): Record<string, unknown> {
  return Object.fromEntries(shape.columns.filter((c) => !c.optional && !c.nested).map((c) => {
    const { kind, options } = c.type
    const value = kind === 'number' ? 0 : kind === 'string' ? '' : kind === 'boolean' ? false : kind === 'color' ? '#ffffff' : kind === 'numbers' || kind === 'list' ? [] : options?.[0]
    if (value === undefined) throw new BalancingError(`${where} devient obligatoire, et sa valeur est ecrite par le code : demande a un agent d'ajouter ce membre.`)
    return [c.key, value]
  }))
}
/** Un morceau du fichier, avec ses remplacements. */
const spliceIn = (src: string, at: { start: number; end: number }, list: Splice[]) => mergeInserts(src.slice(at.start, at.end), list.map((s) => ({ ...s, start: s.start - at.start, end: s.end - at.start })))
const propName = (key: string) => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key))

/** Ajoute « cle: valeur » a la fin de l'objet d'une ligne. */
const insertion = (src: string, row: Row, key: string, text: string): Splice => append(src, row.object!, `${propName(key)}: ${text}`)
/** Ajoute un element a la fin d'un bloc { … } ; `block` : s'il est vide, l'element va sur sa propre ligne. */
function append(src: string, object: Braces, prop: string, block = false): Splice {
  const last = object.props.at(-1)
  if (!last) {
    const at = object.start + 1, nl = eolOf(src), base = indentAt(src, object.start)
    return { start: at, end: at, text: block ? `${nl}${base}\t${prop},${src.slice(at, object.end - 1).includes('\n') ? '' : `${nl}${base}`}` : ` ${prop},` }
  }
  const eol = src.indexOf('\n', last.end)
  const rest = src.slice(last.end, eol < 0 ? last.end : eol)
  if (/^\s*,?\s*(\/\/.*)?$/.test(rest) && eol >= 0) { // un champ par ligne
    const nl = eolOf(src), indent = indentAt(src, last.start)
    const at = eol - (src[eol - 1] === '\r' ? 1 : 0)
    const comma = /^\s*,/.test(rest)
    if (comma) return { start: at, end: at, text: `${nl}${indent}${prop},` }
    return { start: last.end, end: at, text: `,${src.slice(last.end, at)}${nl}${indent}${prop}` }
  }
  return { start: last.end, end: last.end, text: `, ${prop}` }
}
/** Ajoute un membre a la fin d'un enum, avec une valeur ecrite comme les autres. */
function addMember(src: string, enumName: string, name: string, value: string | undefined): string {
  const e = enumCode(src, enumName)
  if (!e) throw new BalancingError(`L'enum ${enumName} n'existe plus dans le depot : recharge la page.`, 409)
  const texts = e.members.filter((m) => typeof m.value === 'string'), numbers = e.members.filter((m) => m.init !== undefined)
  let text = name
  if (texts.length || (!e.members.length && value !== undefined)) {
    const v = value ?? name, same = texts.find((m) => m.value === v)
    if (!v.trim()) throw new BalancingError(`${enumName}.${name} : donne-lui une valeur.`)
    if (same) throw new BalancingError(`${enumName}.${name} : « ${v} » est deja la valeur de ${same.name}.`)
    const s = JSON.stringify(v)
    text += ` = ${texts.at(-1)?.init?.startsWith("'") ? `'${s.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'` : s}`
  } else if (numbers.length) {
    if (e.members.some((m) => m.value === null)) throw new BalancingError(`Les valeurs de ${enumName} sont calculees par le code : demande a un agent d'ajouter ce membre.`)
    text += ` = ${Math.max(...e.members.map((m) => m.value as number)) + 1}`
  }
  return splice(src, [append(src, e.object, text, true)])
}
/** Retire un champ facultatif, avec ses commentaires. */
function removal(src: string, cell: Cell): Splice {
  const { start, end } = cell.prop!
  const lines = docLines(src, start)
  const from = lines[0]?.start ?? src.lastIndexOf('\n', start - 1) + 1
  const eol = src.indexOf('\n', end)
  if (eol >= 0 && !src.slice(src.lastIndexOf('\n', start - 1) + 1, start).trim() && /^\s*,?\s*(\/\/.*)?$/.test(src.slice(end, eol))) return { start: from, end: eol + 1, text: '' }
  return { start, end: end + (/^\s*,\s*/.exec(src.slice(end))?.[0].length ?? 0), text: '' }
}

// --- application ----------------------------------------------------------------------------------------------------------------------------------------------

/** Relit le tableur en chargeant au besoin les fichiers importes (enums, types). */
export async function readSheet(texts: Map<string, string>, paths: ReadonlySet<string>, load: Load): Promise<Sheet> {
  const absent = new Set<string>()
  for (let i = 0; ; i++) {
    const s = parseSheet(texts, paths)
    const todo = s.missing.filter((p) => !texts.has(p) && !absent.has(p))
    if (!todo.length || i > 8) return s
    for (const [p, text] of await load(todo)) texts.set(p, text)
    for (const p of todo) if (!texts.has(p)) absent.add(p)
  }
}

export interface Applied { sheet: Sheet; /** Chemin -> nouveau contenu, seulement les fichiers changes. */ changed: Map<string, string>; recalculated: number; /** Entrees ajoutees d'office pour un nouveau membre d'enum, avec une valeur vide. */ filled: string[] }

/** Applique les modifications (tout ou rien) a une copie des textes, puis recalcule les formules. */
export async function applyEdits(source: ReadonlyMap<string, string>, paths: ReadonlySet<string>, edits: Edit[], load: Load): Promise<Applied> {
  const texts = new Map(source)
  const put = (path: string, text: string) => { texts.set(path, text) }
  let sheet = await readSheet(texts, paths, load)
  const original = new Map(texts)
  const reread = async () => { sheet = await readSheet(texts, paths, load) }

  const tableOf = (id: string): { path: string; table: Table } => {
    for (const f of sheet.files) { const table = f.tables.find((t) => t.id === id); if (table) return { path: f.path, table } }
    throw new BalancingError(`Le tableau ${id.split('#').pop() || id} n'existe plus dans le depot : recharge la page.`, 409)
  }
  const cellAt = (e: { table: string; row: string; col: string }) => {
    const { path, table } = tableOf(e.table)
    const row = table.rows.find((r) => r.key === e.row), col = table.columns.find((c) => c.key === e.col)
    const cell = row?.cells[e.col]
    const where = table.kind === 'data' ? `${table.name}.${e.row}.${e.col}` : table.kind === 'group' ? `${table.name}.${e.row}` : e.row
    if (!row || !col || !cell) throw new BalancingError(`${where} n'existe plus dans le depot : recharge la page.`, 409)
    return { path, table, row, col, cell, where }
  }
  const check = (e: { old: string; unlock?: boolean }, c: ReturnType<typeof cellAt>) => {
    if (c.cell.text !== e.old) throw new BalancingError(`${c.where} a change dans le depot entre-temps (${c.cell.text.slice(0, 40) || 'vide'}, tu voyais ${e.old.slice(0, 40) || 'vide'}) : recharge la page.`, 409)
    if (!e.unlock && (c.cell.locked || c.row.locked || c.col.locked || c.table.locked)) throw new BalancingError(`${c.where} est verrouille (LOCK) : deverrouille-le d'abord.`)
  }

  /** Formule de la colonne une fois ces modifications faites. */
  const formulaAfter = (table: string, col: Column) => {
    const e = edits.find((x) => x.op === 'columnFormula' && x.table === table && x.col === col.key)
    return e?.op === 'columnFormula' ? e.formula : col.formula
  }

  /** Nom d'un enum dans `path` ; l'import qui manque est ajoute a `into`. */
  const refIn = (path: string, where: string, into: Splice[]) => (name: string, target = sheet.enums.get(name)?.path): string => {
    if (!target) return name
    const l = linkTo(texts, paths, path, target, name)
    if (typeof l === 'string') throw new BalancingError(`${where} : ${l}.`)
    if (l.add) addImport(into, l.add, name)
    return l.local
  }

  // 0. nouveaux membres d'enum, un par un : les autres modifications peuvent les utiliser
  const filled: string[] = []
  for (const e of edits) if (e.op === 'member') {
    const { keyEnum } = tableOf(e.rows[0].table).table
    for (const r of e.rows) {
      const { table } = tableOf(r.table)
      if (!keyEnum || table.keyEnum?.path !== keyEnum.path || table.keyEnum.enumName !== keyEnum.enumName) throw new BalancingError(`${table.name} n'est pas un tableau de cet enum : recharge la page.`, 409)
      if (table.rows.some((x) => x.key === e.name)) throw new BalancingError(`${table.name} a deja une ligne ${e.name} : recharge la page.`, 409)
    }
    const { enumName, path: enumPath, options } = keyEnum!, isNew = !options.includes(e.name)
    /** Ajoute l'entree [EnumX.MEMBRE] a la fin d'un objet. */
    const entry = (src: string, path: string, object: Braces, where: string, code: (w: Write, block: boolean) => string): Splice[] => {
      const add: Splice[] = [], ref = refIn(path, where, add), last = object.props.at(-1)
      const w: Write = { src, indent: last ? indentAt(src, last.start) : `${indentAt(src, object.start)}\t`, inline: true, unlock: true, enumRef: ref } // LOCK protege les valeurs existantes, pas une nouvelle ligne
      const text = code(w, !last || src.slice(last.start, last.end).includes('\n'))
      return [...add, append(src, object, `[${ref(enumName, enumPath)}.${e.name}]: ${text}`, true)]
    }
    if (isNew) { put(enumPath, addMember(texts.get(enumPath)!, enumName, e.name, e.value)); await reread() }
    for (const r of e.rows) {
      const { path, table } = tableOf(r.table), src = texts.get(path)!, where = `${table.name}.${e.name}`
      const from = r.from === undefined ? null : table.rows.find((x) => x.key === r.from)
      if (from === undefined) throw new BalancingError(`${table.name}.${r.from} n'existe plus dans le depot : recharge la page.`, 409)
      if (!from && table.inferred) throw new BalancingError(`${where} : le type de ce tableau n'est pas lisible, pars d'une ligne existante.`)
      const shape: ListShape = { columns: table.columns, plain: table.plain }
      put(path, mergeInserts(src, entry(src, path, table.object!, where, (w, block) => (from ? spliceIn(src, from.at!, itemEdits({ cells: r.cells }, from, shape, where, w)) : newItem({ cells: r.cells }, shape, where, w, block && !shape.plain)))))
      await reread()
      const made = () => tableOf(r.table).table.rows.find((x) => x.key === e.name)
      if (!made()) throw new BalancingError(`${where} : cette ligne n'a pas pu etre ecrite dans le code.`)
      for (const key of Object.keys(made()!.cells)) { // exceptions a la formule de la colonne
        const cell = made()!.cells[key]
        if (!cell.prop || cell.manual === r.manual.includes(key)) continue
        put(path, setTag(texts.get(path)!, cell.prop.start, 'MANUAL', cell.manual ? null : ''))
        await reread()
      }
    }
    // tout autre Record<EnumX, …> complet demande aussi ce membre, sinon le jeu ne compile plus
    for (let i = 0; isNew; i++) {
      const uses = sheet.records().filter((u) => u.enumPath === enumPath && u.enumName === enumName && !u.keys.includes(e.name))
      if (!uses.length) break
      if (i > 8) throw new BalancingError(`${uses[0].where} : ${e.name} n'a pas pu y etre ajoute.`)
      const byPath = new Map<string, Splice[]>()
      for (const u of uses) {
        const where = `${u.where}.${e.name}`, shape = u.shape(), src = texts.get(u.path)!
        byPath.set(u.path, [...(byPath.get(u.path) ?? []), ...entry(src, u.path, u.object, where, (w, block) => newItem({ cells: blankCells(shape, where) }, shape, where, w, block && !shape.plain))])
        filled.push(where)
      }
      for (const [path, list] of byPath) put(path, mergeInserts(texts.get(path)!, [...new Map(list.map((s) => [`${s.start} ${s.end} ${s.text}`, s])).values()]))
      await reread()
    }
  }

  // 1. valeurs : toutes ensemble, par fichier
  const splices = new Map<string, Splice[]>(), imports = new Map<string, Splice[]>()
  const enumRef = (path: string, where: string) => {
    if (!imports.has(path)) imports.set(path, [])
    return refIn(path, where, imports.get(path)!)
  }
  const tags: (() => void)[] = []
  const seen = new Set<string>()
  for (const e of edits) if (e.op === 'set' || e.op === 'cellFormula') {
    const c = cellAt(e)
    check(e, c)
    if (seen.has(`${e.table}|${e.row}|${e.col}`)) throw new BalancingError(`${c.where} est modifie deux fois.`)
    seen.add(`${e.table}|${e.row}|${e.col}`)
    const src = texts.get(c.path)!
    const add = (s: Splice) => splices.set(c.path, [...(splices.get(c.path) ?? []), s])
    if (e.op === 'cellFormula') {
      if (c.table.kind === 'data') throw new BalancingError(`${c.where} : dans un tableau, la formule se pose sur la colonne.`)
      if (c.cell.kind !== 'number') throw new BalancingError(`${c.where} : une formule remplace un nombre.`)
      tags.push(() => { const n = cellAt(e); put(n.path, setTag(texts.get(n.path)!, n.cell.prop!.start, 'FORMULA', e.formula)) })
      continue
    }
    if (e.value === null || e.value === '' && c.col.type.kind !== 'string' && c.cell.kind !== 'string') {
      if (!c.col.optional || c.table.kind !== 'data' || e.col.includes('.') || c.col.formula) throw new BalancingError(`${c.where} : une valeur est obligatoire.`)
      if (c.cell.kind !== 'empty') tags.push(() => { const n = cellAt(e); put(n.path, splice(texts.get(n.path)!, [removal(texts.get(n.path)!, n.cell)])) })
      continue
    }
    const line = lineAt(src, c.cell.at?.start ?? c.row.object?.props.at(-1)?.start ?? c.row.object?.end ?? 0)
    const text = literal(e.value, c.cell, c.col, c.where, { src, ...line, unlock: !!e.unlock, enumRef: enumRef(c.path, c.where) })
    if (c.cell.kind === 'empty') {
      if (!c.row.object) throw new BalancingError(`${c.where} : cette ligne n'est pas modifiable ici.`)
      add(insertion(src, c.row, e.col, text))
    } else add({ ...c.cell.at!, text })
    if (c.cell.formula) tags.push(() => { const n = cellAt(e); put(n.path, setTag(texts.get(n.path)!, n.cell.prop!.start, 'FORMULA', null)) }) // une valeur tapee remplace la formule de la case
    else if (formulaAfter(e.table, c.col) && !c.cell.manual) tags.push(() => { const n = cellAt(e); put(n.path, setTag(texts.get(n.path)!, n.cell.prop!.start, 'MANUAL', '')) })
  }
  for (const [path, list] of splices) put(path, mergeInserts(texts.get(path)!, [...list, ...(imports.get(path) ?? [])]))
  if (splices.size) await reread()
  for (const e of edits) if (e.op === 'set' && Array.isArray(e.value)) { // une liste reecrite est relue : elle doit avoir les lignes demandees
    const { cell, where } = cellAt(e)
    if ((cell.items ?? (cell.value as unknown[] | undefined))?.length !== e.value.length) throw new BalancingError(`${where} : cette liste n'a pas pu etre ecrite dans le code.`)
  }

  // 2. commentaires et retraits : un par un (chacun decale le fichier)
  for (const t of tags) { t(); await reread() }
  for (const e of edits) {
    if (e.op === 'auto') {
      const c = cellAt(e)
      if (c.cell.prop) put(c.path, setTag(texts.get(c.path)!, c.cell.prop.start, 'MANUAL', null))
    } else if (e.op === 'columnFormula') {
      const { table } = tableOf(e.table)
      const col = table.columns.find((c) => c.key === e.col)
      if (!col || table.kind !== 'data') throw new BalancingError(`La colonne ${e.col} n'existe plus : recharge la page.`, 409)
      if ((col.locked || table.locked) && !e.unlock) throw new BalancingError(`La colonne ${e.col} est verrouillee (LOCK) : deverrouille-la d'abord.`)
      if (!col.decl) throw new BalancingError(`La colonne ${e.col} n'est pas declaree dans une interface : la formule n'a pas d'endroit ou s'ecrire.`)
      if (e.formula !== null && col.type.kind !== 'number' && !table.rows.some((r) => r.cells[e.col]?.kind === 'number')) throw new BalancingError(`La colonne ${e.col} ne contient pas de nombres.`)
      put(col.decl.path, setTag(texts.get(col.decl.path)!, col.decl.start, 'FORMULA', e.formula))
      if (e.formula === null) for (const r of table.rows) if (r.cells[e.col]?.manual) { // plus de formule : plus d'exceptions
        await reread()
        const n = cellAt({ table: e.table, row: r.key, col: e.col })
        put(n.path, setTag(texts.get(n.path)!, n.cell.prop!.start, 'MANUAL', null))
      }
    } else if (e.op === 'analysis') {
      const { path, table } = tableOf(e.table)
      if (table.kind !== 'data') throw new BalancingError("Une colonne d'analyse s'ajoute a un tableau.")
      let src = texts.get(path)!
      src = splice(src, docLines(src, table.start).filter((l) => l.tag === 'ANALYSIS' && parseAnalysis(l.text)).map((l) => ({ start: l.start, end: l.end, text: '' })))
      put(path, src)
      await reread()
      const at = tableOf(e.table).table.start
      const start = src.lastIndexOf('\n', at - 1) + 1, nl = eolOf(src)
      put(path, splice(src, [{ start, end: start, text: e.list.map((a) => `/// ANALYSIS ${a.name} = ${a.formula}${nl}`).join('') }]))
    } else continue
    await reread()
  }

  // formules de jeu
  const formulaAt = (id: string): { path: string; formula: Formula } => {
    for (const f of sheet.files) { const formula = f.formulas.find((x) => x.id === id); if (formula) return { path: f.path, formula } }
    throw new BalancingError(`La formule ${id.split('#').pop() || id} n'existe plus dans le depot : recharge la page.`, 409)
  }
  for (const e of edits) {
    if (e.op === 'preview') {
      const { path, formula } = formulaAt(e.id)
      put(path, setTag(texts.get(path)!, formula.start, 'PREVIEW', e.text || null))
      await reread()
    } else if (e.op === 'gameFormula') {
      const { path, formula } = formulaAt(e.id)
      const index = formula.parts.findIndex((p) => p.name === e.part), part = formula.parts[index]
      const where = `${formula.name}${e.part ? `, ${e.part}` : ''}`
      if (!part || part.text !== e.old) throw new BalancingError(`${where} a change dans le depot entre-temps : recharge la page.`, 409)
      if (formula.locked && !e.unlock) throw new BalancingError(`${formula.name} est verrouille (LOCK) : deverrouille-le d'abord.`)
      const imports: Splice[] = []
      let next: Checked
      try {
        next = checkTree(parseFormula(e.formula), checker(sheet, texts, paths, path, formula, index, imports))
        let before: Type = formula.result && !e.part ? typeOf(formula.result) : { t: 'any' }
        if (before.t === 'any') try { before = checkTree(part.tree, checker(sheet, texts, paths, path, formula, index, [])).type } catch { /* type inconnu */ }
        if (!sameType(before, next.type)) throw new CodeError('le resultat n\'est plus du meme type qu\'avant')
      } catch (x) {
        if (x instanceof CodeError) throw new BalancingError(`${where} : ${x.message}.`)
        throw x
      }
      // le plus petit remplacement possible ; relu ensuite : s'il ne donne pas exactement la formule voulue, toute l'expression est reecrite
      const src = texts.get(path)!, whole = { start: part.tree.s!, end: part.tree.e!, text: toCode(next.tree) }
      let done = false
      for (const list of [patch(part.tree, next.tree), [whole]]) {
        put(path, mergeInserts(src, [...imports, ...list]))
        await reread()
        const now = sheet.files.find((f) => f.path === path)?.formulas.find((f) => f.id === e.id)?.parts[index]
        done = !!now && sameTree(now.tree, next.tree)
        if (done) break
      }
      if (!done) throw new BalancingError(`${where} : cette formule n'a pas pu etre ecrite dans le code.`)
    }
  }

  // 3. formules : les resultats sont ecrits dans les cases
  const calc = recalc(sheet)
  for (const e of edits) { // une formule qu'on vient d'ecrire doit marcher partout ; une ancienne formule cassee n'empeche pas d'enregistrer
    if (e.op !== 'cellFormula' && !(e.op === 'columnFormula' && e.formula !== null)) continue
    const { table } = tableOf(e.table)
    for (const r of table.rows) {
      const err = (e.op === 'columnFormula' || r.key === e.row) && calc.result(e.table, r.key, e.col)?.error
      if (err) throw new BalancingError(`Formule de ${e.col === 'value' ? r.key : `${e.col} (ligne ${r.key})`} : ${err}.`)
    }
  }
  for (const e of edits) if (e.op === 'gameFormula') { // une formule qui ne donne aucun resultat avec ses valeurs d'essai est refusee
    const { formula } = formulaAt(e.id)
    let points: ReturnType<typeof previewRun>
    try { points = previewRun(calc, formula, previewPlan(formula, previewSpecs(formula))) } catch { continue }
    if (points.flat().every((p) => p.error !== undefined)) throw new BalancingError(`${formula.name} : ${points[0][0].error}.`)
  }
  let recalculated = 0
  const writes = new Map<string, Splice[]>()
  for (const f of sheet.files) for (const t of f.tables) for (const r of t.rows) for (const col of t.columns) {
    const cell = r.cells[col.key]
    if (!cell || formulaOf(col, cell) === null) continue
    const v = calc.result(t.id, r.key, col.key)?.value
    if (v === undefined || v === cell.value) continue
    const s = cell.kind === 'empty' ? (r.object ? insertion(texts.get(f.path)!, r, col.key, jsNumber(v)) : null) : { ...cell.at!, text: jsNumber(v, cell.text) }
    if (!s) continue
    recalculated++
    writes.set(f.path, [...(writes.get(f.path) ?? []), s])
  }
  for (const [path, list] of writes) put(path, mergeInserts(texts.get(path)!, list))
  if (writes.size) await reread()

  const changed = new Map([...texts].filter(([p, t]) => original.has(p) && original.get(p) !== t))
  // filet de securite : rien de ce qui etait lisible ne doit avoir disparu (une modification qui casse la syntaxe est refusee)
  for (const path of changed.keys()) {
    const broken = sheet.files.find((f) => f.path === path)?.problems.find((p) => p.message.startsWith('Erreur de syntaxe'))
    if (broken) throw new BalancingError(`${path} : la modification rendrait le fichier invalide (${broken.message}).`)
  }
  return { sheet, changed, recalculated, filled }
}

const typeOf = (c: { kind: string; enumName?: string }): Type => (c.kind === 'number' || c.kind === 'boolean' ? { t: c.kind } : c.kind === 'string' || c.kind === 'union' ? { t: 'string' } : c.kind === 'enum' && c.enumName ? { t: 'enum', name: c.enumName } : { t: 'any' })

/** Note un import a ajouter ; deux noms du meme fichier : une seule ligne. */
function addImport(imports: Splice[], add: Splice, name: string) {
  const [head, tail] = add.text.split(` ${name} }`)
  const same = tail === undefined ? undefined : imports.find((i) => i.start === add.start && i.text.startsWith(head) && i.text.endsWith(` }${tail}`))
  if (!same) { if (!imports.some((i) => i.text === add.text)) imports.push(add) }
  else if (!same.text.slice(head.length, -tail.length).split(/[\s,{}]+/).includes(name)) same.text = `${same.text.slice(0, -(tail.length + 2))}, ${name} }${tail}`
}

/** Noms utilisables dans l'etape `index` d'une formule de jeu. Les imports qui manquent sont ajoutes a `imports`. */
function checker(sheet: Sheet, texts: ReadonlyMap<string, string>, paths: ReadonlySet<string>, path: string, formula: Formula, index: number, imports: Splice[]): CheckCtx {
  const no = (m: string): never => { throw new CodeError(m) }
  const link = (target: string, name: string): string => {
    if (formula.params.includes(name) || formula.parts.some((p) => p.name === name)) return no(`${name} est deja le nom d'un parametre ou d'une etape`)
    const l = linkTo(texts, paths, path, target, name)
    if (typeof l === 'string') return no(l)
    if (l.add) addImport(imports, l.add, name)
    return l.local
  }
  /** Celui que la formule utilise deja, sinon le seul de ce nom. */
  const pick = <T extends { path: string }>(name: string, list: T[]): T | null => {
    const near = list.filter((x) => x.path === (formula.uses[name] ?? path))
    return near[0] ?? (list.length > 1 ? no(`« ${name} » existe dans plusieurs fichiers`) : list[0] ?? null)
  }
  const plain = (cells: (Cell | undefined)[], name: string) => { const w = cells.find((c) => c?.wrap); if (w) no(`${name} est un grand nombre (${w.wrap}), inutilisable dans une formule de jeu`) }
  const cellType = (c: Cell, name: string): Type => { plain([c], name); return c.kind === 'numbers' || c.kind === 'color' || c.kind === 'list' || c.kind === 'empty' ? no(`${name} n'est pas un nombre`) : typeOf(c) }
  // champs facultatifs deja lus sans valeur de remplacement (chest.bonus!) : leur code est garde tel quel
  const bare = new Map<string, string>()
  const collect = (t: Tree, fallback = false) => {
    if (t.k === 'ref' && !fallback && t.path!.every((p) => typeof p === 'string')) bare.set(t.path!.join('.'), texts.get(path)!.slice(t.s!, t.e!))
    for (const [i, c] of [t.a, t.b, ...(t.args ?? [])].entries()) if (c) collect(c, t.name === 'DEFAULT' && i === 2)
  }
  if (formula.parts[index]) collect(formula.parts[index].tree)
  const ctx: CheckCtx = {
    ref(given, fallback) {
      const key = given.map((p) => (typeof p === 'string' ? p : '[]')).join('.'), first = given[0] as string
      const input = formula.inputs.find((i) => i.key === key)
      if (input) {
        if ((input.optional && !fallback) || input.nested) {
          const kept = bare.get(key)
          if (!kept) return no(input.nested ? `${key} est dans un objet qui peut etre absent : demande a un agent` : `${key} peut etre absent : ecris DEFAULT(${key}, valeur)`)
          return { type: typeOf(input.type), code: kept }
        }
        return { type: typeOf(input.type), code: key }
      }
      if (formula.params.includes(first)) return no(`${key} n'est pas utilisable ici`)
      const step = formula.parts.findIndex((p) => p.name && p.name === key)
      if (step >= 0) {
        if (step >= index) return no(`${key} est calcule plus bas`)
        let type: Type = { t: 'any' }
        try { type = checkTree(formula.parts[step].tree, checker(sheet, texts, paths, path, formula, step, [])).type } catch { /* type inconnu */ }
        return { type, code: key }
      }
      const e = sheet.enums.get(first)
      if (e && given.length === 2) return typeof given[1] === 'string' && e.options.includes(given[1]) ? { type: { t: 'enum', name: first }, code: `${link(e.path, first)}.${given[1]}` } : no(`${key} n'existe pas`)
      const found = pick(first, sheet.files.flatMap((f) => f.tables.flatMap((t) => (t.kind === 'vars' ? t.rows.filter((r) => r.key === first).map((row) => ({ path: f.path, t, row })) : t.name === first ? [{ path: f.path, t, row: null as Row | null }] : []))))
      if (!found) return no(`nom inconnu : ${key}`)
      const { t } = found, rest = given.slice(1)
      if (found.row) return rest.length ? no(`nom inconnu : ${key}`) : { type: cellType(found.row.cells.value, key), code: link(found.path, first) }
      if (t.kind === 'group') {
        const row = t.rows.find((r) => r.key === rest.join('.')) ?? no(rest.length ? `« ${rest.join('.')} » n'existe pas dans ${first}` : `${first} est un groupe : precise la valeur, comme ${first}.${t.rows[0]?.key}`)
        return { type: cellType(row.cells.value, key), code: [link(found.path, first), ...rest].join('.') }
      }
      // tableau : TABLEAU.LIGNE.colonne ou TABLEAU[rarity].colonne
      const { enumName, options } = t.keyEnum!
      let line = rest[0] ?? no(`${first} est un tableau : precise la ligne et la colonne`)
      if (typeof line !== 'string') { const l: Tree = line.tree; if (l.k === 'lit') line = String(l.v); else if (l.k === 'ref' && l.path!.length === 2 && l.path![0] === enumName) line = l.path![1] as string }
      if (typeof line === 'string' && (!options.includes(line) || !t.rows.some((r) => r.key === line))) return no(`la ligne « ${line} » n'existe pas dans ${first}`)
      if (typeof line !== 'string' && !(line.type.t === 'enum' && line.type.name === enumName)) return no(`la ligne de ${first} est une valeur de ${enumName}`)
      const colKey = rest.slice(1).map((p) => (typeof p === 'string' ? p : '[]')).join('.')
      const col = t.columns.find((c) => c.key === (colKey || 'value')) ?? no(colKey ? `la colonne « ${colKey} » n'existe pas dans ${first}` : `precise la colonne de ${first}`)
      plain(t.rows.map((r) => r.cells[col.key]), `${first}.${colKey}`)
      if (['numbers', 'color', 'list', 'other'].includes(col.type.kind)) return no(`la colonne « ${colKey} » n'est pas un nombre`)
      const at = typeof line === 'string' ? `${link(sheet.enums.get(enumName)!.path, enumName)}.${line}` : toCode(line.tree)
      return {
        type: typeOf(col.type), path: [first, typeof line === 'string' ? line : line.tree, ...(colKey ? colKey.split('.') : [])],
        code: `${link(found.path, first)}[${at}]${t.partial && !(fallback && !colKey) ? '!' : ''}${colKey ? `.${colKey}` : ''}${col.optional && colKey && !fallback ? '!' : ''}`,
      }
    },
    fn(name, args) {
      const f = pick(name, sheet.files.flatMap((x) => x.formulas.filter((g) => g.name === name).map((g) => ({ path: x.path, g }))))
      if (!f) return no(`fonction inconnue : ${name}`)
      if (f.g.id === formula.id) return no('une formule ne peut pas s\'appeler elle-meme')
      const inputs = f.g.params.map((p) => f.g.inputs.find((i) => i.key === p) ?? no(`${name} : le parametre ${p} est un objet, demande a un agent`))
      const min = inputs.findLastIndex((i) => i.value === undefined) + 1
      if (args.length < min || args.length > inputs.length) return no(`${name} attend ${min === inputs.length ? min : `${min} a ${inputs.length}`} valeur(s) : ${f.g.params.join(', ')}`)
      args.forEach((a, i) => { if (!sameType(a.type, typeOf(inputs[i].type))) no(`${name} : ${inputs[i].key} n'est pas du bon type`) })
      return { type: f.g.result ? typeOf(f.g.result) : { t: 'any' }, code: link(f.path, name) }
    },
  }
  return ctx
}

/** Applique des remplacements ; plusieurs ajouts a la fin du meme objet sont mis l'un apres l'autre. */
function mergeInserts(src: string, list: Splice[]): string {
  const out: Splice[] = []
  for (const s of list) {
    const same = out.find((x) => x.start === s.start && x.end === s.end)
    if (!same) out.push({ ...s })
    else if (s.start === s.end) same.text += s.text
    else same.text += `,${s.text.slice(s.text.search(/\r?\n/))}` // dernier champ sans virgule, suivi d'un commentaire : ce commentaire n'est repris qu'une fois
  }
  return splice(src, out)
}
