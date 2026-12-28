// Formules de jeu (xxx.formulas.ts) : passage du TypeScript a la syntaxe du tableur (readTree, toText) et retour (check, toCode, patch).
// Une modification ne reecrit que le morceau d'expression qui change ; ce qui n'a pas d'equivalent dans le tableur n'est pas lu (CodeError).
import type { FormulaTree } from '../public/balancing-core.js'

type Node = { type: string; start: number; end: number } & Record<string, any>
/** Arbre lu dans le code : `s`, `e` sa place ; `paren` deja entre parentheses ; `whole` a remplacer d'un bloc (ROUND a decimales). `code` : son TypeScript, pour une reference verifiee. */
export type Tree = Omit<FormulaTree, 'a' | 'b' | 'args' | 'path'> & { a?: Tree; b?: Tree; args?: Tree[]; path?: (string | Tree)[]; s?: number; e?: number; paren?: boolean; whole?: boolean; code?: string }
export class CodeError extends Error {}

const FROM_MATH: Record<string, string> = { floor: 'FLOOR', ceil: 'CEIL', abs: 'ABS', sqrt: 'SQRT', exp: 'EXP', log: 'LOG', min: 'MIN', max: 'MAX', clamp: 'CLAMP', round: 'ROUND', pow: 'POW' }
const TO_MATH = Object.fromEntries(Object.entries(FROM_MATH).map(([js, f]) => [f, js]))
const FROM_OP: Record<string, string> = { '+': '+', '-': '-', '*': '*', '/': '/', '%': '%', '**': '^', '<': '<', '>': '>', '<=': '<=', '>=': '>=', '===': '=', '==': '=', '!==': '<>', '!=': '<>' }
const ARITY: Record<string, [number, number]> = { FLOOR: [1, 1], CEIL: [1, 1], ABS: [1, 1], SQRT: [1, 1], EXP: [1, 1], LOG: [1, 2], MIN: [1, 50], MAX: [1, 50], CLAMP: [3, 3], ROUND: [1, 1], POW: [2, 2] }

/** Ce que designe un nom dans un fichier : son nom d'origine (sans alias d'import). */
export type Named = { kind: 'const' | 'fn' | 'enum'; name: string } | null
export interface ReadCtx { src: string; local(name: string): boolean; global(name: string): Named }

const lit = (v: number | string | boolean): Tree => ({ k: 'lit', v })
const power10 = (t: Tree): number | null => { const d = t.k === 'lit' && typeof t.v === 'number' && t.v > 1 ? Math.round(Math.log10(t.v)) : 0; return d > 0 && d < 16 && 10 ** d === t.v ? d : null }

export function readTree(n: Node, ctx: ReadCtx): Tree {
  const no = (what = ctx.src.slice(n.start, n.end).replace(/\s+/g, ' ').slice(0, 60)): never => { throw new CodeError(`« ${what} » n'est pas lisible dans une formule`) }
  const read = (x: Node) => readTree(x, ctx)
  const at = (t: Tree): Tree => ({ ...t, s: n.start, e: n.end, ...(n.extra?.parenthesized ? { paren: true } : {}) })
  switch (n.type) {
    case 'TSAsExpression': case 'TSSatisfiesExpression': case 'TSNonNullExpression': { const t = read(n.expression); return { ...t, s: n.start, e: n.end, paren: !!n.extra?.parenthesized, whole: true } }
    case 'NumericLiteral': case 'StringLiteral': case 'BooleanLiteral': return at(lit(n.value))
    case 'UnaryExpression':
      if (n.operator === '-') return at({ k: 'neg', a: read(n.argument) })
      if (n.operator === '!') return at({ k: 'call', name: 'NOT', args: [read(n.argument)] })
      return no()
    case 'BinaryExpression': {
      const op = FROM_OP[n.operator]
      if (!op) return no()
      const a = read(n.left), b = read(n.right), d = power10(b)
      // math.round(x * 100) / 100 : ROUND(x, 2) ; math.round(x / 100) * 100 : ROUND(x, -2)
      if (d && (op === '/' || op === '*') && a.k === 'call' && a.name === 'ROUND' && a.args!.length === 1) {
        const inner = a.args![0]
        if (inner.k === 'bin' && inner.op === (op === '/' ? '*' : '/') && power10(inner.b!) === d) return at({ k: 'call', name: 'ROUND', args: [inner.a!, op === '/' ? lit(d) : { k: 'neg', a: lit(d) }], whole: true })
      }
      return at({ k: 'bin', op, a, b })
    }
    case 'LogicalExpression': {
      if (n.operator === '??') return at({ k: 'call', name: 'DEFAULT', args: [read(n.left), read(n.right)] })
      const name = n.operator === '&&' ? 'AND' : n.operator === '||' ? 'OR' : no()
      const flat = (x: Node): Tree[] => (x.type === 'LogicalExpression' && x.operator === n.operator ? [...flat(x.left), ...flat(x.right)] : [read(x)])
      return at({ k: 'call', name, args: flat(n) })
    }
    case 'ConditionalExpression': return at({ k: 'call', name: 'IF', args: [read(n.test), read(n.consequent), read(n.alternate)] })
    case 'CallExpression': {
      const args = () => (n.arguments as Node[]).map(read)
      if (n.callee.type === 'MemberExpression' && !n.callee.computed && n.callee.object.name === 'math') {
        const name = FROM_MATH[n.callee.property.name]
        if (!name || n.arguments.length < ARITY[name][0] || n.arguments.length > ARITY[name][1]) return no()
        const list = args()
        return at(name === 'POW' ? { k: 'bin', op: '^', a: list[0], b: list[1], whole: true } : { k: 'call', name, args: list })
      }
      const f = n.callee.type === 'Identifier' && !ctx.local(n.callee.name) ? ctx.global(n.callee.name) : null
      return f?.kind === 'fn' ? at({ k: 'fn', name: f.name, args: args() }) : no()
    }
    case 'Identifier': {
      if (ctx.local(n.name)) return at({ k: 'ref', path: [n.name] })
      const g = ctx.global(n.name)
      return g?.kind === 'const' ? at({ k: 'ref', path: [g.name] }) : no(`${n.name}${g ? '' : ' (ni un parametre, ni une valeur d\'un fichier .variables.ts ou .data.ts)'}`)
    }
    case 'MemberExpression': {
      const bare = (x: Node): Node => (x.type === 'TSNonNullExpression' ? bare(x.expression) : x)
      const path: (string | Tree)[] = []
      let x: Node = n
      while (x.type === 'MemberExpression') {
        if (!x.computed) path.unshift(x.property.name)
        else {
          const key = read(x.property)
          path.unshift(key.k === 'lit' && typeof key.v === 'string' ? key.v : key.k === 'ref' && key.path!.length === 2 && x.property.type === 'MemberExpression' && ctx.global(x.property.object.name)?.kind === 'enum' ? key.path![1] : key.k === 'ref' ? key : no())
        }
        x = bare(x.object)
      }
      if (x.type !== 'Identifier') return no()
      if (ctx.local(x.name)) return at({ k: 'ref', path: [x.name, ...path] })
      const g = ctx.global(x.name)
      return g && g.kind !== 'fn' ? at({ k: 'ref', path: [g.name, ...path] }) : no()
    }
    default: return no()
  }
}

// --- vers la syntaxe du tableur ---------------------------------------------------------------------------------------------------------------------------

const TEXT_PREC: Record<string, number> = { '+': 2, '-': 2, '*': 3, '/': 3, '%': 3, '^': 5 }
export function toText(n: Tree, need = 0): string {
  const wrap = (prec: number, s: string) => (prec < need ? `(${s})` : s)
  switch (n.k) {
    case 'lit': return typeof n.v === 'string' ? JSON.stringify(n.v) : String(n.v)
    case 'neg': return wrap(4, `-${toText(n.a!, 4)}`)
    case 'bin': { const p = TEXT_PREC[n.op!] ?? 1; return wrap(p, n.op === '^' ? `${toText(n.a!, 6)} ^ ${toText(n.b!, 4)}` : `${toText(n.a!, p === 1 ? 2 : p)} ${n.op} ${toText(n.b!, p + 1)}`) }
    case 'ref': return n.path!.map((p, i) => (typeof p !== 'string' ? `[${toText(p)}]` : i ? `.${p}` : p)).join('')
    default: return `${n.name}(${n.args!.map((a) => toText(a)).join(', ')})`
  }
}

// --- verification -------------------------------------------------------------------------------------------------------------------------------------------

export type Type = { t: 'number' | 'boolean' | 'string' | 'any' } | { t: 'enum'; name: string }
export interface Checked { tree: Tree; type: Type }
export interface CheckCtx {
  /** Une reference : son code, son type, et son chemin (cles d'enum ecrites en clair). `fallback` : elle a une valeur de remplacement (DEFAULT), elle peut donc etre absente. */
  ref(path: (string | Checked)[], fallback: boolean): { type: Type; code: string; path?: (string | Tree)[] }
  fn(name: string, args: Checked[]): { type: Type; code: string }
}
const LABEL = (t: Type) => (t.t === 'number' ? 'un nombre' : t.t === 'boolean' ? 'une condition' : t.t === 'enum' ? `une valeur de ${t.name}` : 'un texte')
export const sameType = (a: Type, b: Type) => a.t === 'any' || b.t === 'any' || (a.t === b.t && (a.t !== 'enum' || a.name === (b as { name: string }).name))
const NUMBER: Type = { t: 'number' }, BOOLEAN: Type = { t: 'boolean' }

/** Verifie une formule (noms, types) et la met sous la forme que relira readTree. */
export function check(n: Tree, ctx: CheckCtx, fallback = false): Checked {
  const of = (x: Tree, want?: Type): Checked => {
    const c = check(x, ctx)
    if (want && !sameType(c.type, want)) throw new CodeError(`« ${toText(x).slice(0, 60)} » est ${LABEL(c.type)}, il faut ${LABEL(want)}${want.t === 'boolean' ? ', comme level > 3' : ''}`)
    return c
  }
  switch (n.k) {
    case 'lit': return { tree: lit(n.v!), type: { t: typeof n.v as 'number' | 'string' | 'boolean' } }
    case 'neg': return { tree: { k: 'neg', a: of(n.a!, NUMBER).tree }, type: NUMBER }
    case 'bin': {
      const op = n.op === '==' ? '=' : n.op === '!=' ? '<>' : n.op!
      if (op !== '=' && op !== '<>') return { tree: { k: 'bin', op, a: of(n.a!, NUMBER).tree, b: of(n.b!, NUMBER).tree }, type: /^[<>]/.test(op) ? BOOLEAN : NUMBER }
      let a = of(n.a!), b = of(n.b!)
      const member = (e: Checked, s: Checked): Checked => (e.type.t === 'enum' && s.tree.k === 'lit' && typeof s.tree.v === 'string' ? check({ k: 'ref', path: [e.type.name, s.tree.v] }, ctx) : s) // rarity = "COMMON"
      b = member(a, b); a = member(b, a)
      if (!sameType(a.type, b.type)) throw new CodeError(`on ne compare pas ${LABEL(a.type)} et ${LABEL(b.type)}`)
      return { tree: { k: 'bin', op, a: a.tree, b: b.tree }, type: BOOLEAN }
    }
    case 'ref': {
      const r = ctx.ref(n.path!.map((p) => (typeof p === 'string' ? p : check(p, ctx))), fallback)
      return { tree: { k: 'ref', path: r.path ?? n.path!, code: r.code }, type: r.type }
    }
    case 'fn': { const args = n.args!.map((x) => of(x)), r = ctx.fn(n.name!, args); return { tree: { k: 'fn', name: n.name, args: args.map((a) => a.tree), code: r.code }, type: r.type } }
  }
  const args = n.args!, name = n.name!
  if (name === 'IF') {
    const [c, a, b] = [of(args[0], BOOLEAN), of(args[1]), of(args[2])]
    if (!sameType(a.type, b.type)) throw new CodeError(`les deux resultats de IF doivent etre du meme type (${LABEL(a.type)} et ${LABEL(b.type)})`)
    return { tree: { k: 'call', name, args: [c.tree, a.tree, b.tree] }, type: a.type.t === 'any' ? b.type : a.type }
  }
  if (name === 'DEFAULT') {
    const a = check(args[0], ctx, true), b = of(args[1])
    if (!sameType(a.type, b.type)) throw new CodeError(`les deux valeurs de DEFAULT doivent etre du meme type (${LABEL(a.type)} et ${LABEL(b.type)})`)
    return { tree: { k: 'call', name, args: [a.tree, b.tree] }, type: a.type.t === 'any' ? b.type : a.type }
  }
  if (name === 'NOT') return { tree: { k: 'call', name, args: [of(args[0], BOOLEAN).tree] }, type: BOOLEAN }
  if (name === 'AND' || name === 'OR') {
    const flat = args.flatMap((x) => { const t = of(x, BOOLEAN).tree; return t.k === 'call' && t.name === name ? t.args! : [t] })
    return { tree: flat.length === 1 ? flat[0] : { k: 'call', name, args: flat }, type: BOOLEAN }
  }
  if (!TO_MATH[name]) throw new CodeError(`${name} ne marche que dans un tableau, pas dans une formule de jeu`)
  const list = args.map((x) => of(x, NUMBER).tree)
  if (name === 'POW') return { tree: { k: 'bin', op: '^', a: list[0], b: list[1] }, type: NUMBER }
  if (name === 'ROUND' && list[1]) {
    const d = list[1].k === 'neg' ? -(list[1].a!.v as number) : list[1].v
    if (typeof d !== 'number' || !Number.isInteger(d) || Math.abs(d) > 9) throw new CodeError('ROUND : ecris le nombre de decimales en chiffres, comme ROUND(x, 2)')
    if (!d) list.pop()
  }
  return { tree: { k: 'call', name, args: list }, type: NUMBER }
}

// --- vers le TypeScript ------------------------------------------------------------------------------------------------------------------------------------

// priorites JavaScript : 1 a ? b : c, 2 ||, 3 &&, 4 ===, 5 <, 6 +, 7 *, 8 signe, 9 **, 10 valeur ou appel
const CODE_OP: Record<string, [string, number, number, number]> = { // texte, priorite, exigee a gauche, a droite
  '=': ['===', 4, 5, 5], '<>': ['!==', 4, 5, 5], '<': ['<', 5, 6, 6], '>': ['>', 5, 6, 6], '<=': ['<=', 5, 6, 6], '>=': ['>=', 5, 6, 6],
  '+': ['+', 6, 6, 7], '-': ['-', 6, 6, 7], '*': ['*', 7, 7, 8], '/': ['/', 7, 7, 8], '%': ['%', 7, 7, 8], '^': ['**', 9, 10, 8],
}
/** Priorite exigee de chaque morceau d'un arbre, dans l'ordre de parts(). */
const needs = (n: Tree): number[] => (n.k === 'neg' ? [10] : n.k === 'bin' ? CODE_OP[n.op!].slice(2) as number[] : n.name === 'IF' ? [2, 1, 1] : n.name === 'NOT' ? [10] : (n.args ?? []).map(() => (n.name === 'AND' || n.name === 'DEFAULT' ? 4 : n.name === 'OR' ? 3 : 0)))
const parts = (n: Tree): Tree[] => (n.k === 'neg' ? [n.a!] : n.k === 'bin' ? [n.a!, n.b!] : n.args ?? [])

/** TypeScript d'un arbre verifie. */
export function toCode(n: Tree, need = 0): string {
  const wrap = (prec: number, s: string) => (prec < need ? `(${s})` : s)
  if (n.k === 'lit') return typeof n.v === 'string' ? JSON.stringify(n.v) : String(n.v)
  if (n.k === 'ref') return n.code!
  const list = parts(n).map((p, i) => toCode(p, needs(n)[i]))
  if (n.k === 'neg') return wrap(8, `-${list[0]}`)
  if (n.k === 'bin') return wrap(CODE_OP[n.op!][1], `${list[0]} ${CODE_OP[n.op!][0]} ${list[1]}`)
  if (n.k === 'fn') return `${n.code}(${list.join(', ')})`
  switch (n.name) {
    case 'IF': return wrap(1, `${list[0]} ? ${list[1]} : ${list[2]}`)
    case 'AND': return wrap(3, list.join(' && '))
    case 'DEFAULT': return wrap(2, list.join(' ?? '))
    case 'OR': return wrap(2, list.join(' || '))
    case 'NOT': return wrap(8, `!${list[0]}`)
  }
  if (n.name === 'ROUND' && n.args![1]) {
    const neg = n.args![1].k === 'neg', k = 10 ** ((neg ? n.args![1].a!.v : n.args![1].v) as number), x = toCode(n.args![0], 7)
    return wrap(7, neg ? `math.round(${x} / ${k}) * ${k}` : `math.round(${x} * ${k}) / ${k}`)
  }
  return `math.${TO_MATH[n.name!]}(${list.join(', ')})`
}

export function sameTree(a: Tree, b: Tree): boolean {
  if (a.k !== b.k || a.v !== b.v || a.op !== b.op || a.name !== b.name) return false
  const x = parts(a), y = parts(b)
  if (x.length !== y.length || !x.every((p, i) => sameTree(p, y[i]))) return false
  const p = a.path ?? [], q = b.path ?? []
  return p.length === q.length && p.every((v, i) => (typeof v === 'string' || typeof q[i] === 'string' ? v === q[i] : sameTree(v, q[i] as Tree)))
}

/** Remplacements qui changent `old` (lu dans le code) en `next` (verifie) : le plus petit morceau possible. */
export function patch(old: Tree, next: Tree, need = 0): { start: number; end: number; text: string }[] {
  if (sameTree(old, next)) return []
  const x = parts(old), y = parts(next)
  if (!old.whole && old.k === next.k && old.op === next.op && old.name === next.name && old.k !== 'ref' && old.k !== 'lit' && x.length === y.length && x.every((p) => p.s !== undefined)) {
    return x.flatMap((p, i) => patch(p, y[i], needs(old)[i]))
  }
  return [{ start: old.s!, end: old.e!, text: toCode(next, old.paren ? 0 : need) }]
}
