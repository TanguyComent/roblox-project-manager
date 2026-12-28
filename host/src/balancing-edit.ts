// Modifications du tableur de balancing, ecrites dans le code : seuls les caracteres d'une valeur (ou une ligne de commentaire ///) changent, le reste du
// fichier est garde tel quel. Apres les modifications, toutes les formules du projet sont recalculees et leurs resultats ecrits dans les cases.
import { formulaOf, isPlainArithmetic, parseFormula, previewPlan, previewRun, previewSpecs, recalc, tidy } from '../public/balancing-core.js'
import { check as checkTree, CodeError, patch, sameTree, sameType, toCode, type CheckCtx, type Checked, type Tree, type Type } from './balancing-code.ts'
import { docLines, linkTo, parseAnalysis, parseSheet, type Cell, type Column, type Formula, type Row, type Sheet, type Table } from './balancing-parse.ts'

export class BalancingError extends Error {
  status: 400 | 404 | 409 | 502
  constructor(message: string, status: 400 | 404 | 409 | 502 = 400) { super(message); this.status = status }
}

/** `old` : le texte de la case vu par le navigateur ; s'il a change dans le depot entre-temps, la modification est refusee. */
export type Edit =
  | { op: 'set'; table: string; row: string; col: string; value: unknown; old: string; unlock?: boolean }
  | { op: 'auto'; table: string; row: string; col: string }                             // retire MANUAL : la case suit de nouveau la formule
  | { op: 'cellFormula'; table: string; row: string; col: string; formula: string; old: string; unlock?: boolean }
  | { op: 'columnFormula'; table: string; col: string; formula: string | null; unlock?: boolean }
  | { op: 'analysis'; table: string; list: { name: string; formula: string }[] }
  | { op: 'gameFormula'; id: string; part: string; formula: string; old: string; unlock?: boolean } // une etape d'une formule de jeu (nom vide : son resultat)
  | { op: 'preview'; id: string; text: string }                                                    // valeurs d'essai (ligne PREVIEW)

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

/** Le code d'une valeur, selon le type de la case (ou de la colonne, pour une case vide). Leve BalancingError si elle ne convient pas. */
function literal(value: unknown, cell: Cell, col: Column, where: string): string {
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
      return Array.isArray(value) && value.length && value.length <= 500 && value.every((v) => typeof v === 'number' && Number.isFinite(v)) ? `[${value.map((v) => jsNumber(v as number)).join(', ')}]` : no('une liste de nombres est attendue')
    case 'boolean': return typeof value === 'boolean' ? String(value) : no('vrai ou faux est attendu')
    case 'string': case 'union': {
      if (typeof value !== 'string' || value.length > 5000) return no('un texte est attendu')
      if (kind === 'union' && !options.includes(value)) return no(`« ${value.slice(0, 40)} » n'est pas une valeur possible (${options.join(', ').slice(0, 200)})`)
      const s = JSON.stringify(value)
      return cell.text.startsWith("'") ? `'${s.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'` : s
    }
    case 'enum': {
      if (typeof value !== 'string' || !options.includes(value)) return no(`« ${String(value).slice(0, 40)} » n'existe pas dans ${col.type.enumName ?? "l'enum"}`)
      return `${cell.kind === 'enum' ? cell.text.split('.')[0].trim() : col.type.enumName}.${value}`
    }
    default: return no('cette valeur est calculee par le code, modifie-la dans le code (ou demande a un agent)')
  }
}

/** Ajoute « cle: valeur » a la fin de l'objet d'une ligne. */
function insertion(src: string, row: Row, key: string, text: string): Splice {
  const prop = `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${text}`
  const last = row.object!.props.at(-1)
  if (!last) return { start: row.object!.start + 1, end: row.object!.start + 1, text: ` ${prop},` }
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

export interface Applied { sheet: Sheet; /** Chemin -> nouveau contenu, seulement les fichiers changes. */ changed: Map<string, string>; recalculated: number }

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

  // 1. valeurs : toutes ensemble, par fichier
  const splices = new Map<string, Splice[]>()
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
    const text = literal(e.value, c.cell, c.col, c.where)
    if (c.cell.kind === 'empty') {
      if (!c.row.object) throw new BalancingError(`${c.where} : cette ligne n'est pas modifiable ici.`)
      add(insertion(src, c.row, e.col, text))
    } else add({ ...c.cell.at!, text })
    if (c.cell.formula) tags.push(() => { const n = cellAt(e); put(n.path, setTag(texts.get(n.path)!, n.cell.prop!.start, 'FORMULA', null)) }) // une valeur tapee remplace la formule de la case
    else if (formulaAfter(e.table, c.col) && !c.cell.manual) tags.push(() => { const n = cellAt(e); put(n.path, setTag(texts.get(n.path)!, n.cell.prop!.start, 'MANUAL', '')) })
  }
  for (const [path, list] of splices) put(path, mergeInserts(texts.get(path)!, list))
  if (splices.size) await reread()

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
  return { sheet, changed, recalculated }
}

const typeOf = (c: { kind: string; enumName?: string }): Type => (c.kind === 'number' || c.kind === 'boolean' ? { t: c.kind } : c.kind === 'string' || c.kind === 'union' ? { t: 'string' } : c.kind === 'enum' && c.enumName ? { t: 'enum', name: c.enumName } : { t: 'any' })

/** Noms utilisables dans l'etape `index` d'une formule de jeu. Les imports qui manquent sont ajoutes a `imports`. */
function checker(sheet: Sheet, texts: ReadonlyMap<string, string>, paths: ReadonlySet<string>, path: string, formula: Formula, index: number, imports: Splice[]): CheckCtx {
  const no = (m: string): never => { throw new CodeError(m) }
  const link = (target: string, name: string): string => {
    if (formula.params.includes(name) || formula.parts.some((p) => p.name === name)) return no(`${name} est deja le nom d'un parametre ou d'une etape`)
    const l = linkTo(texts, paths, path, target, name)
    if (typeof l === 'string') return no(l)
    if (l.add) { // deux noms du meme fichier : une seule ligne d'import
      const [head, tail] = l.add.text.split(` ${name} }`)
      const same = tail === undefined ? undefined : imports.find((i) => i.start === l.add!.start && i.text.startsWith(head) && i.text.endsWith(` }${tail}`))
      if (!same) { if (!imports.some((i) => i.text === l.add!.text)) imports.push(l.add) }
      else if (!same.text.slice(head.length, -tail.length).split(/[\s,{}]+/).includes(name)) same.text = `${same.text.slice(0, -(tail.length + 2))}, ${name} }${tail}`
    }
    return l.local
  }
  /** Celui que la formule utilise deja, sinon le seul de ce nom. */
  const pick = <T extends { path: string }>(name: string, list: T[]): T | null => {
    const near = list.filter((x) => x.path === (formula.uses[name] ?? path))
    return near[0] ?? (list.length > 1 ? no(`« ${name} » existe dans plusieurs fichiers`) : list[0] ?? null)
  }
  const plain = (cells: (Cell | undefined)[], name: string) => { const w = cells.find((c) => c?.wrap); if (w) no(`${name} est un grand nombre (${w.wrap}), inutilisable dans une formule de jeu`) }
  const cellType = (c: Cell, name: string): Type => { plain([c], name); return c.kind === 'numbers' || c.kind === 'empty' ? no(`${name} n'est pas un nombre`) : typeOf(c) }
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
      if (col.type.kind === 'numbers' || col.type.kind === 'other') return no(`la colonne « ${colKey} » n'est pas un nombre`)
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
