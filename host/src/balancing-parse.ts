// Lecture des fichiers de balancing d'un jeu (roblox-ts). Rien n'est stocke ailleurs : le code EST le tableur.
//   xxx.data.ts        des tableaux : const X: Record<EnumX, TypeX> (ou Partial<Record<...>>). Lignes = membres de l'enum, colonnes = champs du type.
//   xxx.variables.ts   des valeurs seules (const MAX = 10) et des groupes de reglages (const SHOP = { growth: 1.5 }), affiches en liste.
//   xxx.formulas.ts    des formules de jeu : const f = (level: number) => <expression>, avec au besoin des const intermediaires puis un return.
// Commentaires (/// juste au-dessus d'un champ, d'une ligne, d'une valeur ou d'une constante) :
//   /// LOCK                       grise dans le tableur (a deverrouiller pour modifier)
//   /// UTILITY <markdown>         aide ; continue sur les lignes /// suivantes. A defaut, un commentaire /// ordinaire sert d'aide
//   /// FORMULA <formule>          valeur calculee par le tableur, qui ecrit le resultat dans le code (voir public/balancing-core.js)
//   /// MANUAL                     cette case n'est pas recalculee, malgre la formule de sa colonne
//   /// ANALYSIS <nom> = <formule> colonne d'analyse : affichee dans le tableur, absente du code
//   /// PREVIEW base=100, level=1..10   valeurs d'essai d'une formule de jeu (tableau et courbe)
// Un fichier mal configure n'est jamais repare : il porte un message (problems) que le tableur affiche.
import { parse } from '@babel/parser'
import { CodeError, readTree, toText, type Named, type Tree } from './balancing-code.ts'

type Node = { type: string; start: number; end: number; loc?: { start: { line: number } } } & Record<string, any>

export type CellKind = 'number' | 'string' | 'boolean' | 'enum' | 'union' | 'numbers' | 'code' | 'empty'
export interface ColumnType { kind: 'number' | 'string' | 'boolean' | 'enum' | 'union' | 'numbers' | 'other'; options?: string[]; enumName?: string }
export interface Doc { preview?: string; lock: boolean; manual: boolean; formula?: string; help: string; analysis: { name: string; formula: string }[] }
export interface Cell {
  kind: CellKind; value?: unknown; help: string; locked: boolean; manual: boolean; formula?: string
  /** Texte exact dans le code (a l'endroit modifiable) : sert aussi a voir si la valeur a change entre-temps. */
  text: string
  /** Un calcul ecrit dans le code, comme 10 * 60 ; fonction qui entoure le nombre, comme ono(5). */
  expr?: boolean; wrap?: string
  options?: string[]; enumName?: string
  /** Endroit a remplacer, et propriete (ou instruction) qui porte les commentaires. Absents d'une case vide. */
  at?: { start: number; end: number }; prop?: { start: number; end: number }
}
export interface Column { key: string; type: ColumnType; optional: boolean; /** Dans un objet lui-meme facultatif. */ nested?: boolean; help: string; locked: boolean; formula?: string; decl?: { path: string; start: number } }
export interface Row { key: string; help: string; locked: boolean; cells: Record<string, Cell>; code?: string; object?: { start: number; end: number; props: { start: number; end: number }[] } }
export interface Table { id: string; name: string; kind: 'data' | 'group' | 'vars'; help: string; locked: boolean; columns: Column[]; rows: Row[]; analysis: { name: string; formula: string }[]; start: number; /** Tableau : l'enum de ses lignes. */ keyEnum?: { enumName: string; options: string[] }; partial?: boolean }
/** Une etape (const) d'une formule de jeu, ou son resultat (nom vide). `text` : son code ; `formula` : dans la syntaxe du tableur. */
export interface Part { name: string; formula: string; text: string; tree: Tree }
export interface Input { key: string; type: ColumnType; value?: unknown; help: string; /** Peut etre absent ; `nested` : son objet aussi. */ optional?: boolean; nested?: boolean }
export interface Formula {
  id: string; name: string; help: string; locked: boolean; start: number; line?: number
  params: string[]; /** Entrees utilisables : un parametre simple, ou chaque champ d'un parametre objet (chest.price), deja utilise ou non. */ inputs: Input[]
  parts: Part[]; preview?: string; result?: ColumnType
  /** Fichier de chaque nom utilise. */ uses: Record<string, string>
}
export interface Problem { level: 'error' | 'warning'; message: string; line?: number }
export interface SheetFile { path: string; kind: 'data' | 'variables' | 'formulas'; tables: Table[]; formulas: Formula[]; problems: Problem[] }
export interface Sheet { files: SheetFile[]; /** Fichiers importes a charger pour finir la lecture (enums, types). */ missing: string[]; /** Enums rencontres, avec leur fichier. */ enums: Map<string, { path: string; options: string[] }> }

export const isSheetFile = (path: string) => /\.(data|variables|formulas)\.ts$/.test(path)
/** Un fichier de variables ou de formules qui n'a pas le bon nom : signale, jamais lu. */
export const isMisnamed = (path: string) => /(variables|formulas)\.ts$/i.test(path) && !isSheetFile(path)

// --- commentaires ----------------------------------------------------------------------------------------------------------------------------------------

export interface DocLine { start: number; end: number; tag: string | null; text: string }
/** Lignes de commentaire juste au-dessus de `pos` (rien si `pos` n'est pas le debut de sa ligne). `end` comprend le saut de ligne. */
export function docLines(src: string, pos: number): DocLine[] {
  let lineStart = src.lastIndexOf('\n', pos - 1) + 1
  if (src.slice(lineStart, pos).trim()) return []
  const out: DocLine[] = []
  while (lineStart > 0) {
    const start = src.lastIndexOf('\n', lineStart - 2) + 1
    const m = /^\s*\/\/(\/?)(.*?)\r?\n?$/.exec(src.slice(start, lineStart))
    if (!m) break
    const text = m[1] ? m[2].trim() : ''
    const tag = m[1] ? /^(LOCK|MANUAL|UTILITY|FORMULA|ANALYSIS|PREVIEW)(?=\s|$)/.exec(text)?.[1] ?? null : ''
    out.unshift({ start, end: lineStart, tag, text: tag ? text.slice(tag.length).trim() : text })
    lineStart = start
  }
  return out
}
/** Ligne « ANALYSIS nom = formule ». */
export function parseAnalysis(text: string): { name: string; formula: string } | null {
  const i = text.indexOf('=')
  return i > 0 && text.slice(0, i).trim() && text.slice(i + 1).trim() ? { name: text.slice(0, i).trim(), formula: text.slice(i + 1).trim() } : null
}
function readDoc(src: string, node: { start: number; end: number }): Doc {
  const doc: Doc = { lock: false, manual: false, help: '', analysis: [] }
  const plain: string[] = [], utility: string[] = []
  let into = plain
  for (const l of docLines(src, node.start)) {
    if (l.tag === '') continue // commentaire « // » : pour les developpeurs
    if (l.tag !== null) into = plain
    if (l.tag === 'LOCK') doc.lock = true
    else if (l.tag === 'MANUAL') doc.manual = true
    else if (l.tag === 'FORMULA') doc.formula = l.text || undefined
    else if (l.tag === 'PREVIEW') doc.preview = l.text || undefined
    else if (l.tag === 'ANALYSIS') { const a = parseAnalysis(l.text); if (a) doc.analysis.push(a) }
    else if (l.tag === 'UTILITY') { into = utility; utility.push(l.text) }
    else if (l.tag === null) into.push(l.text)
  }
  doc.help = (utility.length ? utility : plain).join('\n').trim()
  if (!doc.help) { // commentaire en fin de ligne : « const X = 10; /// secondes »
    const eol = src.indexOf('\n', node.end)
    doc.help = /^\s*[,;]?\s*\/\/\/\s*(.*?)\s*$/.exec(src.slice(node.end, eol < 0 ? undefined : eol))?.[1] ?? ''
  }
  return doc
}

// --- declarations d'un fichier ------------------------------------------------------------------------------------------------------------------------------

interface Decls { body: Node[]; enums: Map<string, string[]>; types: Map<string, Node>; imports: Map<string, { from: string; name: string }>; consts: Map<string, Node>; functions: Map<string, Node>; exported: Set<string>; error?: Problem }
const cache = new Map<string, Decls>() // par contenu : relire un tableur apres une modification n'analyse que le fichier change

const nameOf = (k: Node): string | null => (k.type === 'Identifier' ? k.name : k.type === 'StringLiteral' || k.type === 'NumericLiteral' ? String(k.value) : null)
const isFunction = (n: Node | null | undefined) => n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression'
function declsOf(src: string): Decls {
  const hit = cache.get(src)
  if (hit) return hit
  const d: Decls = { body: [], enums: new Map(), types: new Map(), imports: new Map(), consts: new Map(), functions: new Map(), exported: new Set() }
  try { d.body = parse(src, { sourceType: 'module', plugins: ['typescript', 'decorators'] }).program.body as unknown as Node[] } catch (e) {
    const line = (e as { loc?: { line: number } }).loc?.line
    d.error = { level: 'error', message: `Erreur de syntaxe TypeScript : ${(e instanceof Error ? e.message : 'fichier illisible').replace(/\s*\(\d+:\d+\)$/, '')}`, line }
  }
  for (const s of d.body) {
    if (s.type === 'ImportDeclaration') {
      for (const i of s.specifiers as Node[]) d.imports.set(i.local.name, { from: s.source.value, name: i.type === 'ImportSpecifier' ? nameOf(i.imported) ?? i.local.name : i.local.name })
      continue
    }
    const x: Node | null = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? s.declaration : s
    if (s.type === 'ExportNamedDeclaration' && s.source) for (const i of s.specifiers as Node[]) if (i.type === 'ExportSpecifier') d.imports.set(nameOf(i.exported)!, { from: s.source.value, name: nameOf(i.local)! })
    if (s.type === 'ExportNamedDeclaration' && !s.source) for (const i of (s.specifiers ?? []) as Node[]) d.exported.add(nameOf(i.local)!)
    const declared: string[] = []
    if (x?.type === 'VariableDeclaration') for (const v of x.declarations as Node[]) if (v.id.type === 'Identifier') { declared.push(v.id.name); (isFunction(v.init) ? d.functions : d.consts).set(v.id.name, v) }
    if (x?.type === 'FunctionDeclaration' && x.id) { declared.push(x.id.name); d.functions.set(x.id.name, x) }
    if (x?.type === 'TSEnumDeclaration') declared.push(x.id.name)
    if (s.type === 'ExportNamedDeclaration') for (const n of declared) d.exported.add(n)
    if (x?.type === 'TSEnumDeclaration') d.enums.set(x.id.name, ((x.members ?? x.body?.members) as Node[]).map((m) => nameOf(m.id)!))
    if (x?.type === 'TSInterfaceDeclaration' || x?.type === 'TSTypeAliasDeclaration') d.types.set(x.id.name, x)
  }
  if (cache.size > 3000) cache.clear()
  cache.set(src, d)
  return d
}

const NOT_PROJECT = /^@(rbxts|flamework)\//
/** Fichier du depot vise par un import : relatif, ou depuis une racine (« shared/... », « @common/shared/... ») : le chemin qui se termine pareil, le plus proche. */
export function resolveImport(from: string, spec: string, paths: Iterable<string>, set: ReadonlySet<string>): string | null {
  const tries = (p: string) => [`${p}.ts`, `${p}.d.ts`, `${p}.tsx`, `${p}/index.ts`]
  if (spec.startsWith('.')) {
    const parts = from.split('/').slice(0, -1)
    for (const s of spec.split('/')) { if (s === '..') parts.pop(); else if (s !== '.') parts.push(s) }
    return tries(parts.join('/')).find((p) => set.has(p)) ?? null
  }
  if (NOT_PROJECT.test(spec)) return null
  const tails = tries(`/${spec.replace(/^@/, '')}`)
  let best: string | null = null, score = -1
  for (const p of paths) {
    const short = `/${p.replace(/(^|\/)src\//g, '$1')}`
    if (!tails.some((t) => short.endsWith(t) || `/${p}`.endsWith(t))) continue
    let n = 0
    while (n < p.length && p[n] === from[n]) n++
    if (n > score) { best = p; score = n }
  }
  return best
}

// --- lecture ------------------------------------------------------------------------------------------------------------------------------------------------

interface Field { key: string; optional: boolean; type: Node; path: string; decl?: { path: string; start: number }; doc: Doc }
const NO_DOC: Doc = { lock: false, manual: false, help: '', analysis: [] }
const unwrap = (n: Node): Node => (['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'ParenthesizedExpression', 'TSTypeAssertion'].includes(n.type) ? unwrap(n.expression) : n)

/** Lit tous les fichiers de balancing. `texts` : contenus deja charges ; `paths` : tous les fichiers du depot (pour retrouver les imports). */
export function parseSheet(texts: ReadonlyMap<string, string>, paths: ReadonlySet<string>): Sheet {
  const missing = new Set<string>()
  const decls = (path: string) => declsOf(texts.get(path)!)

  /** Fichier (charge) qui declare un nom vu dans `path`, en suivant les imports. */
  function find<T>(path: string, name: string, get: (d: Decls) => Map<string, T>, depth = 0): { path: string; name: string; value: T } | null {
    const d = decls(path)
    const own = get(d).get(name)
    if (own) return { path, name, value: own }
    const imp = d.imports.get(name)
    if (!imp || depth > 6) return null
    const target = resolveImport(path, imp.from, paths, paths)
    if (!target) return null
    if (!texts.has(target)) { missing.add(target); return null }
    return find(target, imp.name, get, depth + 1)
  }
  const enums: Sheet['enums'] = new Map()
  const findEnum = (path: string, name: string) => {
    const e = find(path, name, (d) => d.enums)
    if (e) enums.set(e.name, { path: e.path, options: e.value })
    return e
  }
  const findType = (path: string, name: string) => find(path, name, (d) => d.types)
  const args = (t: Node): Node[] => t.typeParameters?.params ?? t.typeArguments?.params ?? []
  const refName = (t: Node): string | null => (t.type === 'TSTypeReference' && t.typeName.type === 'Identifier' ? t.typeName.name : null)

  /** Champs d'un type objet ; null si ce n'en est pas un (ou s'il est inconnu). */
  function fieldsOf(t: Node, path: string, depth = 0): Field[] | null {
    if (depth > 8) return null
    if (t.type === 'TSParenthesizedType') return fieldsOf(t.typeAnnotation, path, depth + 1)
    if (t.type === 'TSTypeLiteral') return members(t.members, path)
    if (t.type === 'TSUnionType') { // T | undefined
      const rest = (t.types as Node[]).filter((x) => x.type !== 'TSUndefinedKeyword')
      return rest.length === 1 ? fieldsOf(rest[0], path, depth + 1) : null
    }
    if (t.type === 'TSIntersectionType') {
      const parts = (t.types as Node[]).map((x) => fieldsOf(x, path, depth + 1))
      return parts.some(Boolean) ? parts.flatMap((p) => p ?? []) : null
    }
    const name = refName(t)
    if (!name) return null
    if (['Partial', 'Readonly', 'Required'].includes(name) && args(t)[0]) {
      return fieldsOf(args(t)[0], path, depth + 1)?.map((f) => (name === 'Partial' ? { ...f, optional: true } : name === 'Required' ? { ...f, optional: false } : f)) ?? null
    }
    if (name === 'Record') {
      const e = args(t)[0] && refName(args(t)[0]) ? findEnum(path, refName(args(t)[0])!) : null
      return e && args(t)[1] ? e.value.map((key) => ({ key, optional: false, type: args(t)[1], path, doc: NO_DOC })) : null
    }
    const d = findType(path, name)
    if (!d) return null
    if (d.value.type === 'TSTypeAliasDeclaration') return fieldsOf(d.value.typeAnnotation, d.path, depth + 1)
    const inherited = ((d.value.extends ?? []) as Node[]).flatMap((x) => {
      const id = x.expression ?? x
      return id.type === 'Identifier' ? fieldsOf({ type: 'TSTypeReference', typeName: id, start: x.start, end: x.end, typeParameters: x.typeParameters }, d.path, depth + 1) ?? [] : []
    })
    return [...inherited, ...members(d.value.body.body, d.path)]
  }
  const members = (list: Node[], path: string): Field[] => list.flatMap((m) => {
    const key = m.type === 'TSPropertySignature' && !m.computed ? nameOf(m.key) : null
    return key && m.typeAnnotation ? [{ key, optional: !!m.optional, type: m.typeAnnotation.typeAnnotation, path, decl: { path, start: m.start }, doc: readDoc(texts.get(path)!, m) }] : []
  })

  function leafType(t: Node, path: string, depth = 0): ColumnType {
    if (depth > 8) return { kind: 'other' }
    switch (t.type) {
      case 'TSNumberKeyword': return { kind: 'number' }
      case 'TSStringKeyword': return { kind: 'string' }
      case 'TSBooleanKeyword': return { kind: 'boolean' }
      case 'TSParenthesizedType': return leafType(t.typeAnnotation, path, depth + 1)
      case 'TSArrayType': return { kind: leafType(t.elementType, path, depth + 1).kind === 'number' ? 'numbers' : 'other' }
      case 'TSTypeOperator': return leafType(t.typeAnnotation, path, depth + 1) // readonly number[]
      case 'TSLiteralType': return t.literal.type === 'StringLiteral' ? { kind: 'union', options: [t.literal.value] } : { kind: t.literal.type === 'NumericLiteral' ? 'number' : 'other' }
      case 'TSUnionType': {
        const parts = (t.types as Node[]).filter((x) => x.type !== 'TSUndefinedKeyword').map((x) => leafType(x, path, depth + 1))
        if (parts.length === 1) return parts[0]
        return parts.every((p) => p.kind === 'union') ? { kind: 'union', options: parts.flatMap((p) => p.options ?? []) } : parts.every((p) => p.kind === 'number') ? { kind: 'number' } : { kind: 'other' }
      }
    }
    const name = refName(t)
    if (!name) return { kind: 'other' }
    const e = findEnum(path, name)
    if (e) return { kind: 'enum', options: e.value, enumName: e.name }
    const d = findType(path, name)
    return d?.value.type === 'TSTypeAliasDeclaration' ? leafType(d.value.typeAnnotation, d.path, depth + 1) : { kind: 'other' }
  }

  /** Colonnes d'un type, a plat : un objet imbrique donne « chances.rare ». */
  function flatten(fields: Field[], prefix = '', parent: Doc = NO_DOC, depth = 0, nested = false): Column[] {
    return fields.flatMap((f) => {
      const key = prefix + f.key
      const doc = { ...f.doc, lock: f.doc.lock || parent.lock, help: f.doc.help || parent.help }
      const sub = depth < 3 ? fieldsOf(f.type, f.path) : null
      if (sub?.length) return flatten(sub, `${key}.`, doc, depth + 1, nested || f.optional)
      return [{ key, type: leafType(f.type, f.path), optional: f.optional, ...(nested ? { nested } : {}), help: doc.help, locked: doc.lock, ...(doc.formula ? { formula: doc.formula } : {}), ...(f.decl ? { decl: f.decl } : {}) }]
    })
  }

  /** Nombre ecrit en clair, ou calcul sur des nombres. */
  function numberOf(n: Node): { value: number; expr: boolean } | null {
    n = unwrap(n)
    if (n.type === 'NumericLiteral') return { value: n.value, expr: false }
    if (n.type === 'UnaryExpression' && (n.operator === '-' || n.operator === '+')) { const a = numberOf(n.argument); return a && { value: n.operator === '-' ? -a.value : a.value, expr: a.expr } }
    if (n.type !== 'BinaryExpression') return null
    const a = numberOf(n.left), b = numberOf(n.right)
    if (!a || !b) return null
    const v = ({ '+': a.value + b.value, '-': a.value - b.value, '*': a.value * b.value, '/': a.value / b.value, '%': a.value % b.value, '**': a.value ** b.value } as Record<string, number>)[n.operator]
    return v === undefined || !Number.isFinite(v) ? null : { value: v, expr: true }
  }

  function cellOf(path: string, raw: Node, prop: Node): Cell {
    const src = texts.get(path)!
    const doc = readDoc(src, prop)
    const n = unwrap(raw)
    const cell = (kind: CellKind, value: unknown, at: Node = n, more: Partial<Cell> = {}): Cell => ({
      kind, value, help: doc.help, locked: doc.lock, manual: doc.manual, ...(doc.formula ? { formula: doc.formula } : {}),
      text: src.slice(at.start, at.end), at: { start: at.start, end: at.end }, prop: { start: prop.start, end: prop.end }, ...more,
    })
    const direct = numberOf(n)
    if (direct) return cell('number', direct.value, n, direct.expr ? { expr: true } : {})
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.arguments.length === 1) { // ono(5) : seul le nombre est modifiable
      const inner = numberOf(n.arguments[0])
      if (inner) return cell('number', inner.value, n.arguments[0], { wrap: n.callee.name, ...(inner.expr ? { expr: true } : {}) })
    }
    if (n.type === 'StringLiteral') return cell('string', n.value)
    if (n.type === 'TemplateLiteral' && !n.expressions.length) return cell('string', n.quasis[0].value.cooked)
    if (n.type === 'BooleanLiteral') return cell('boolean', n.value)
    if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' && n.property.type === 'Identifier') {
      const e = findEnum(path, n.object.name)
      if (e?.value.includes(n.property.name)) return cell('enum', n.property.name, n, { options: e.value, enumName: e.name })
    }
    if (n.type === 'ArrayExpression' && n.elements.length) {
      const all = (n.elements as (Node | null)[]).map((x) => (x && x.type !== 'SpreadElement' ? numberOf(x) : null))
      if (all.every((x) => x !== null)) return cell('numbers', all.map((x) => x!.value))
    }
    return cell('code', undefined)
  }

  /** Nom d'une propriete : simple, entre guillemets, ou [EnumX.MEMBRE]. */
  const propKey = (p: Node): string | null => (!p.computed ? nameOf(p.key) : p.key.type === 'MemberExpression' && !p.key.computed ? nameOf(p.key.property) : p.key.type === 'StringLiteral' ? p.key.value : null)
  /** Cases d'un objet, a plat. Un objet qu'on ne sait pas lire entierement (spread, methode...) devient une seule case « code ». */
  function cellsOf(path: string, obj: Node, prefix = ''): Record<string, Cell> | null {
    const out: Record<string, Cell> = {}
    for (const p of obj.properties as Node[]) {
      const key = p.type === 'ObjectProperty' ? propKey(p) : null
      if (key === null) return null
      const v = unwrap(p.value)
      const sub = v.type === 'ObjectExpression' && v.properties.length ? cellsOf(path, v, `${prefix}${key}.`) : null
      if (sub) {
        const doc = readDoc(texts.get(path)!, p)
        for (const c of Object.values(sub)) { c.locked ||= doc.lock; c.help ||= doc.help }
        Object.assign(out, sub)
      } else out[prefix + key] = cellOf(path, p.value, p)
    }
    return out
  }

  const lineOf = (n: Node) => n.loc?.start.line
  /** Record<Enum, Type>, eventuellement dans Partial<> ou Readonly<>. */
  function recordOf(t: Node | undefined): { key: Node; value: Node; partial: boolean } | null {
    const name = t && refName(t)
    if (!t || !name) return null
    if (name === 'Record' && args(t).length === 2) return { key: args(t)[0], value: args(t)[1], partial: false }
    if ((name === 'Partial' || name === 'Readonly') && args(t)[0]) { const r = recordOf(args(t)[0]); return r && { ...r, partial: r.partial || name === 'Partial' } }
    return null
  }
  const typeOf = (d: Node): Node | undefined => d.id.typeAnnotation?.typeAnnotation ?? (d.init?.type === 'TSSatisfiesExpression' ? d.init.typeAnnotation : undefined)

  function dataTable(path: string, stmt: Node, d: Node, rec: NonNullable<ReturnType<typeof recordOf>>, problems: Problem[]): Table | null {
    const name = d.id.name as string, line = lineOf(stmt)
    const bad = (message: string, at = line) => { problems.push({ level: 'error', message: `${name} : ${message}`, line: at }); return null }
    const keyName = refName(rec.key)
    const e = keyName ? findEnum(path, keyName) : null
    if (!keyName || (!e && !decls(path).imports.has(keyName))) return bad('la cle du Record doit etre un enum, comme Record<EnumX, TypeX>.')
    if (!e) return bad(`l'enum ${keyName} est introuvable dans le depot.`)
    const src = texts.get(path)!
    const doc = readDoc(src, stmt)
    const fields = fieldsOf(rec.value, path)
    const columns: Column[] = fields?.length ? flatten(fields) : [{ key: 'value', type: leafType(rec.value, path), optional: false, help: '', locked: false }]
    const rows: Row[] = []
    for (const p of unwrap(d.init).properties as Node[]) {
      if (p.type === 'SpreadElement') return bad('le tableau contient « ... » : ecris chaque ligne en entier.', lineOf(p))
      const key = p.type === 'ObjectProperty' ? propKey(p) : null
      if (key === null || !e.value.includes(key)) return bad(`une ligne n'est pas une valeur de ${keyName} : ecris [${keyName}.XXX].`, lineOf(p))
      if (rows.some((r) => r.key === key)) return bad(`la ligne ${key} existe deux fois.`, lineOf(p))
      const pd = readDoc(src, p)
      const v = unwrap(p.value)
      const row: Row = { key, help: pd.help, locked: pd.lock, cells: {} }
      if (v.type === 'ObjectExpression') {
        const cells = cellsOf(path, v)
        if (cells) { row.cells = cells; row.object = { start: v.start, end: v.end, props: (v.properties as Node[]).map((x) => ({ start: x.start, end: x.end })) } } else row.code = src.slice(v.start, v.end)
      } else if (!fields?.length) row.cells.value = { ...cellOf(path, p.value, p), help: '' }
      else row.code = src.slice(v.start, v.end)
      rows.push(row)
    }
    // colonnes vues seulement dans les donnees (type inconnu, sous-objet d'une bibliotheque) : a cote de leur parent
    const known = new Set(columns.map((c) => c.key))
    for (const r of rows) for (const [key, c] of Object.entries(r.cells)) if (!known.has(key)) {
      known.add(key)
      const parent = columns.findLastIndex((x) => key.startsWith(`${x.key}.`) || (key.includes('.') && x.key.startsWith(key.slice(0, key.lastIndexOf('.') + 1))))
      columns.splice(parent < 0 ? columns.length : parent + 1, 0, { key, type: { kind: c.kind === 'code' || c.kind === 'empty' ? 'other' : c.kind, options: c.options }, optional: true, help: '', locked: false })
    }
    const used = columns.filter((c) => c.type.kind !== 'other' || rows.some((r) => r.cells[c.key]))
    for (const r of rows) if (r.object) for (const c of used) {
      if (!r.cells[c.key] && !c.key.includes('.') && !Object.keys(r.cells).some((k) => k.startsWith(`${c.key}.`))) r.cells[c.key] = { kind: 'empty', help: '', locked: false, manual: false, text: '' }
    }
    if (!rec.partial) {
      const absent = e.value.filter((k) => !rows.some((r) => r.key === k))
      if (absent.length) problems.push({ level: 'warning', message: `${name} : ligne(s) absente(s) pour ${absent.slice(0, 5).join(', ')}${absent.length > 5 ? '…' : ''} (Record demande toutes les valeurs de ${keyName} ; sinon, Partial<Record<…>>).`, line })
    }
    return { id: `${path}#${name}`, name, kind: 'data', help: doc.help, locked: doc.lock, columns: used, rows, analysis: doc.analysis, start: stmt.start, keyEnum: { enumName: e.name, options: e.value }, partial: rec.partial }
  }

  const valueColumn = (): Column => ({ key: 'value', type: { kind: 'other' }, optional: false, help: '', locked: false })
  const listRow = (key: string, cell: Cell): Row => ({ key, help: cell.help, locked: cell.locked, cells: { value: cell } })

  // --- formules de jeu ---

  function readFormulas(file: SheetFile, d: Decls) {
    const stray: string[] = []
    let line: number | undefined
    for (const stmt of d.body) {
      const x: Node | null = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
      if (x?.type === 'FunctionDeclaration' && x.id) formula(file, stmt, x.id.name, x)
      if (x?.type === 'VariableDeclaration') for (const v of x.declarations as Node[]) {
        if (v.id.type === 'Identifier' && isFunction(v.init)) formula(file, stmt, v.id.name, v.init)
        else { stray.push(v.id.name ?? '…'); line ??= lineOf(stmt) }
      }
    }
    if (stray.length) file.problems.push({ level: 'error', message: `${stray.slice(0, 6).join(', ')}${stray.length > 6 ? '…' : ''} : un fichier .formulas.ts ne contient que des formules ; range ces valeurs dans un fichier .variables.ts.`, line })
    if (!file.formulas.length && !file.problems.length) file.problems.push({ level: 'error', message: 'Aucune formule lisible : le fichier doit contenir export const f = (level: number) => ….' })
  }

  function formula(file: SheetFile, stmt: Node, name: string, fn: Node) {
    const { path } = file, src = texts.get(path)!
    const bad = (message: string, n: Node) => { file.problems.push({ level: 'error', message: `${name} : ${message}.`, line: lineOf(n) }) }
    const params: string[] = [], all: Input[] = []
    if (fn.async || fn.generator) return bad('une formule ne peut pas etre async', stmt)
    for (const p of fn.params as Node[]) {
      const id: Node = p.type === 'AssignmentPattern' ? p.left : p
      if (id.type !== 'Identifier') return bad('chaque parametre doit etre un nom simple, comme level: number', p)
      if (id.optional) return bad(`${id.name} est facultatif : donne-lui une valeur par defaut, comme ${id.name} = 1`, p)
      params.push(id.name)
      const def = p.type === 'AssignmentPattern' ? cellOf(path, p.right, p) : null
      const t: Node | undefined = id.typeAnnotation?.typeAnnotation
      const fields = t && fieldsOf(t, path)
      if (fields?.length) all.push(...flatten(fields, `${id.name}.`).map((c) => ({ key: c.key, type: c.type, help: c.help, ...(c.optional ? { optional: true } : {}), ...(c.nested ? { nested: true } : {}) })))
      else all.push({ key: id.name, type: t ? leafType(t, path) : { kind: def?.kind === 'number' || def?.kind === 'boolean' ? def.kind : 'other' }, help: '', ...(def?.value !== undefined ? { value: def.value } : {}) })
    }
    // corps : une expression, ou des const puis un return
    const steps: { name: string; node: Node }[] = []
    if (fn.body.type !== 'BlockStatement') steps.push({ name: '', node: fn.body })
    else for (const [i, s] of (fn.body.body as Node[]).entries()) {
      if (s.type === 'VariableDeclaration' && s.kind === 'const' && (s.declarations as Node[]).every((v) => v.id.type === 'Identifier' && v.init)) for (const v of s.declarations as Node[]) steps.push({ name: v.id.name, node: v.init })
      else if (s.type === 'ReturnStatement' && s.argument && i === fn.body.body.length - 1) steps.push({ name: '', node: s.argument })
      else return bad('une formule est une seule expression (ou des const, puis un return) ; une condition s\'ecrit a ? b : c', s)
    }
    if (steps.at(-1)?.name !== '') return bad('il manque le return', stmt)
    const locals = new Set<string>(params), uses: Record<string, string> = {}, used = new Set<string>()
    const global = (n: string): Named => {
      const e = findEnum(path, n)
      if (e) return { kind: 'enum', name: e.name }
      for (const kind of ['const', 'fn'] as const) {
        const hit = find(path, n, (d) => (kind === 'const' ? d.consts : d.functions))
        if (!hit || !(kind === 'fn' ? hit.path.endsWith('.formulas.ts') : /\.(data|variables)\.ts$/.test(hit.path))) continue
        uses[hit.name] = hit.path
        return { kind, name: hit.name }
      }
      return null
    }
    const parts: Part[] = []
    for (const s of steps) {
      try {
        const tree = readTree(s.node, { src, local: (n) => locals.has(n), global })
        visit(tree, (t) => { if (t.k === 'ref' && params.includes(t.path![0] as string)) used.add(t.path!.map((p) => (typeof p === 'string' ? p : '[]')).join('.')) })
        parts.push({ name: s.name, formula: toText(tree), text: src.slice(s.node.start, s.node.end), tree })
      } catch (e) {
        if (e instanceof CodeError) return bad(e.message, s.node)
        throw e
      }
      if (s.name) locals.add(s.name)
    }
    const usable = (i: Input) => ['number', 'boolean', 'enum', 'union', 'string'].includes(i.type.kind)
    for (const key of used) if (!all.some((i) => i.key === key && usable(i))) return bad(`${key} n'est ni un nombre, ni vrai/faux, ni une valeur d'enum`, stmt)
    const doc = readDoc(src, stmt), ret: Node | undefined = fn.returnType?.typeAnnotation
    file.formulas.push({
      id: `${path}#${name}`, name, help: doc.help, locked: doc.lock, start: stmt.start, line: lineOf(stmt), params, parts, uses,
      inputs: all.filter(usable), ...(doc.preview ? { preview: doc.preview } : {}), ...(ret ? { result: leafType(ret, path) } : {}),
    })
  }

  function readFile(path: string): SheetFile {
    const file: SheetFile = { path, kind: path.endsWith('.data.ts') ? 'data' : path.endsWith('.formulas.ts') ? 'formulas' : 'variables', tables: [], formulas: [], problems: [] }
    const src = texts.get(path)!
    const d = decls(path)
    if (d.error) { file.problems.push(d.error); return file }
    if (file.kind === 'formulas') { readFormulas(file, d); return file }
    const vars: Table = { id: `${path}#`, name: path.split('/').pop()!.replace(/\.variables\.ts$/, ''), kind: 'vars', help: '', locked: false, columns: [valueColumn()], rows: [], analysis: [], start: 0 }
    const stray: string[] = []
    let strayLine: number | undefined
    let records = 0
    for (const stmt of d.body) {
      const x: Node | null = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
      if (x?.type !== 'VariableDeclaration' || x.kind !== 'const') continue
      for (const v of x.declarations as Node[]) {
        if (v.id.type !== 'Identifier' || !v.init) continue
        const init = unwrap(v.init), rec = recordOf(typeOf(v))
        if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') continue // du code, pas une donnee
        const literal = init.type === 'ObjectExpression'
        if (rec) records++
        if (file.kind === 'data') {
          if (rec && literal) { const t = dataTable(path, stmt, v, rec, file.problems); if (t) file.tables.push(t) }
          else if (!rec && (literal ? init.properties.length : numberOf(init) || ['StringLiteral', 'BooleanLiteral'].includes(init.type))) { stray.push(v.id.name); strayLine ??= lineOf(stmt) }
          continue
        }
        if (rec && literal) { file.problems.push({ level: 'error', message: `${v.id.name} : un Record<Enum, Type> se range dans un fichier .data.ts.`, line: lineOf(stmt) }); continue }
        const cells = literal && init.properties.length ? cellsOf(path, init) : null
        if (!cells) { vars.rows.push(listRow(v.id.name, cellOf(path, v.init, stmt))); continue }
        const doc = readDoc(src, stmt)
        const annotated = typeOf(v)
        const types = new Map((annotated ? flatten(fieldsOf(annotated, path) ?? []) : []).map((c) => [c.key, c]))
        const rows = Object.entries(cells).map(([k, c]) => {
          const t = types.get(k)
          return listRow(k, { ...c, help: c.help || t?.help || '', locked: c.locked || !!t?.locked, ...(c.kind === 'string' && t?.type.kind === 'union' ? { kind: 'union' as const, options: t.type.options } : {}) })
        })
        file.tables.push({ id: `${path}#${v.id.name}`, name: v.id.name, kind: 'group', help: doc.help, locked: doc.lock, columns: [valueColumn()], rows, analysis: [], start: stmt.start })
      }
    }
    if (vars.rows.length) file.tables.unshift(vars)
    if (stray.length) {
      file.problems.push({ level: 'error', message: `${stray.slice(0, 6).join(', ')}${stray.length > 6 ? '…' : ''} : pas de la forme Record<EnumX, TypeX>. Un fichier .data.ts ne contient que des tableaux ; range ces valeurs dans un fichier .variables.ts.`, line: strayLine })
    }
    if (!file.tables.length && !file.problems.length) {
      file.problems.push({ level: 'error', message: file.kind === 'data' ? `Aucun tableau lisible : le fichier doit contenir const X: Record<EnumX, TypeX> = { … }${records ? ', avec ses valeurs ecrites en clair' : ''}.` : 'Aucune variable lisible : le fichier doit contenir des const.' })
    }
    return file
  }

  const files = [...texts.keys()].filter(isSheetFile).sort().map(readFile)
  for (const path of [...paths].filter(isMisnamed).sort()) {
    const base = path.split('/').pop()!
    const kind = /formulas\.ts$/i.test(base) ? 'formulas' : 'variables'
    const good = `${base.replace(/[-_.]?(variables|formulas)\.ts$/i, '') || 'Global'}.${kind}.ts`
    files.push({ path, kind, tables: [], formulas: [], problems: [{ level: 'error', message: `Nom de fichier non reconnu : renomme-le en ${good[0].toUpperCase()}${good.slice(1)}.` }] })
  }
  return { files, missing: [...missing], enums }
}
function visit(t: Tree, run: (t: Tree) => void) {
  run(t)
  for (const c of [t.a, t.b, ...(t.args ?? []), ...(t.path ?? [])]) if (c && typeof c !== 'string') visit(c, run)
}

// --- imports --------------------------------------------------------------------------------------------------------------------------------------------------

/** Nom sous lequel `from` peut utiliser `name`, declare dans `target` ; `add` : l'import a ajouter s'il manque. Renvoie un message si c'est impossible. */
export function linkTo(texts: ReadonlyMap<string, string>, paths: ReadonlySet<string>, from: string, target: string, name: string): { local: string; add?: { start: number; end: number; text: string } } | string {
  if (from === target) return { local: name }
  const src = texts.get(from)!, d = declsOf(src)
  /** Fichier d'origine d'un import, en suivant les reexports. */
  const origin = (path: string, local: string, depth = 0): { path: string; name: string } | null => {
    const imp = texts.has(path) ? declsOf(texts.get(path)!).imports.get(local) : undefined
    if (!imp) return depth ? { path, name: local } : null
    const to = resolveImport(path, imp.from, paths, paths)
    return to && depth < 7 ? origin(to, imp.name, depth + 1) : null
  }
  const valueImports = d.body.filter((s) => s.type === 'ImportDeclaration' && s.importKind !== 'type')
  for (const s of valueImports) for (const i of s.specifiers as Node[]) {
    if (i.type !== 'ImportSpecifier' || i.importKind === 'type') continue
    const o = origin(from, i.local.name)
    if (o?.path === target && o.name === name) return { local: i.local.name }
  }
  if (d.imports.has(name) || d.consts.has(name) || d.functions.has(name) || d.enums.has(name) || d.types.has(name)) return `le nom ${name} designe deja autre chose dans ce fichier`
  if (!declsOf(texts.get(target)!).exported.has(name)) return `${name} n'est pas exporte par ${target.split('/').pop()}`
  for (const side of ['server', 'client']) if (target.split('/').includes(side) && !from.split('/').includes(side)) return `${name} n'existe que cote ${side}, ce fichier ne peut pas l'utiliser`
  const same = valueImports.find((s) => resolveImport(from, s.source.value, paths, paths) === target && (s.specifiers as Node[]).some((i) => i.type === 'ImportSpecifier'))
  if (same) { const at = (same.specifiers as Node[]).at(-1)!.end; return { local: name, add: { start: at, end: at, text: `, ${name}` } } }
  // chemin : celui qu'un autre fichier du meme dossier src utilise deja, sinon relatif
  const root = (p: string) => /^(.*\/)?src\//.exec(p)?.[0] ?? ''
  let spec: string | null = null
  for (const [p, text] of texts) if (!spec && root(p) === root(from)) for (const i of declsOf(text).imports.values()) if (!i.from.startsWith('.') && resolveImport(p, i.from, paths, paths) === target) { spec = i.from; break }
  if (!spec) {
    if (root(from) !== root(target)) return `${name} est dans une autre partie du projet : demande a un agent d'ajouter l'import`
    const a = from.split('/').slice(0, -1), b = target.replace(/\.ts$/, '').split('/')
    while (a.length && a[0] === b[0]) { a.shift(); b.shift() }
    spec = `${a.length ? '../'.repeat(a.length) : './'}${b.join('/')}`
  }
  const last = d.body.findLast((s) => s.type === 'ImportDeclaration')
  const nl = src.includes('\r\n') ? '\r\n' : '\n', q = last && src[last.source.start] === "'" ? "'" : '"'
  const line = `import { ${name} } from ${q}${spec}${q};`
  return { local: name, add: last ? { start: last.end, end: last.end, text: `${nl}${line}` } : { start: 0, end: 0, text: `${line}${nl}` } }
}
