// Formules du tableur de balancing : analyse, calcul et recalcul d'un modele. Module partage par le navigateur (public/balancing.js) et le serveur
// (src/balancing.ts) : les deux obtiennent exactement les memes nombres. Aucun eval : la formule est lue par un petit analyseur, puis calculee.
//
// Syntaxe : + - * / % ^ ( ), comparaisons (= <> < > <= >=), fonctions (FUNCTIONS), et des references :
//   price                     une colonne de la meme ligne (ou une valeur du meme groupe de variables)
//   PREV(price)               la meme colonne, ligne precedente (PREV(price, 100) : 100 sur la premiere ligne)
//   GROWTH, SHOP_DATA.growth  une variable, une valeur d'un groupe
//   RARITIES.COMMON.weight    une case d'un autre tableau ; RARITIES[rarity].weight : la ligne est donnee par une colonne enum
//   SUM(price), AVG(price)    toute la colonne ; ROW() : numero de la ligne, a partir de 1
//   DEFAULT(bonus, 0)         une valeur qui peut etre absente, et son remplacement
//   upgradePrice(base, 3)     une formule de jeu (fichier .formulas.ts) ; ERarity.COMMON : une valeur d'enum

export class FormulaError extends Error {}
const fail = (m) => { throw new FormulaError(m) }

const num = (v) => (typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : fail(v === undefined || v === null ? 'case vide' : `« ${String(v).slice(0, 40)} » n'est pas un nombre`))
const round = (x, n = 0) => { const k = 10 ** Math.trunc(n); return Math.round(x * k + (x >= 0 ? 1e-9 : -1e-9)) / k }
/** Fonctions sur des nombres : [nombre minimum d'arguments, maximum, calcul]. */
const MATH = {
  ROUND: [1, 2, round], // dans une formule de jeu : math.round, sans la tolerance de round()
  FLOOR: [1, 1, Math.floor],
  CEIL: [1, 1, Math.ceil],
  ABS: [1, 1, Math.abs],
  SQRT: [1, 1, Math.sqrt],
  POW: [2, 2, (a, b) => a ** b],
  EXP: [1, 1, Math.exp],
  LOG: [1, 2, (x, b) => (b === undefined ? Math.log(x) : Math.log(x) / Math.log(b))],
  MIN: [1, 50, (...a) => Math.min(...a)],
  MAX: [1, 50, (...a) => Math.max(...a)],
  CLAMP: [3, 3, (x, lo, hi) => Math.min(Math.max(x, lo), hi)],
}
const SPECIAL = { IF: [3, 3], DEFAULT: [2, 2], AND: [1, 50], OR: [1, 50], NOT: [1, 1], PREV: [1, 2], ROW: [0, 0], SUM: [1, 1], AVG: [1, 1] }
export const FUNCTIONS = [...Object.keys(MATH), ...Object.keys(SPECIAL)].sort()

// --- analyse -------------------------------------------------------------------------------------------------------------------------------------------

const TOKEN = /\s*(?:(\d[\d_]*\.?\d*(?:e[+-]?\d+)?|\.\d+)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|([A-Za-z_$][\w$]*)|(<=|>=|<>|!=|==|\*\*|[-+*/%^()[\].,;=<>]))/iy
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined)
const OPS = { '=': 1, '==': 1, '<>': 1, '!=': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '+': 2, '-': 2, '*': 3, '/': 3, '%': 3 }
const MAX_LENGTH = 1000

function tokenize(src) {
  const out = []
  TOKEN.lastIndex = 0
  const end = src.trimEnd().length
  while (TOKEN.lastIndex < end) {
    const at = TOKEN.lastIndex
    const m = TOKEN.exec(src)
    if (!m) fail(`caractere inattendu : « ${src.slice(at).trim()[0]} »`)
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1].replace(/_/g, '')) })
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].slice(1, -1).replace(/\\(.)/g, '$1') })
    else if (m[3] !== undefined) out.push({ t: 'id', v: m[3] })
    else out.push({ t: m[4] })
  }
  return out
}

/** Lit une formule (avec ou sans « = » au debut) ; leve FormulaError. Le resultat est un arbre donne a evaluate(). */
export function parseFormula(raw) {
  const src = String(raw).trim().replace(/^=\s*/, '')
  if (!src) fail('formule vide')
  if (src.length > MAX_LENGTH) fail(`formule trop longue (${MAX_LENGTH} caracteres au plus)`)
  const toks = tokenize(src)
  let i = 0, depth = 0
  const peek = () => toks[i]?.t
  const eat = (t) => (peek() === t ? toks[i++] : fail(toks[i] ? `« ${t} » attendu` : `il manque « ${t} » a la fin`))

  function expr(min = 1) {
    if (++depth > 100) fail('trop de parentheses imbriquees')
    let left = unary()
    while (OPS[peek()] >= min) {
      const op = toks[i++].t
      left = { k: 'bin', op, a: left, b: expr(OPS[op] + 1) }
    }
    depth--
    return left
  }
  function unary() {
    if (peek() === '-') { i++; return { k: 'neg', a: unary() } }
    if (peek() === '+') { i++; return unary() }
    const base = primary()
    if (peek() === '^' || peek() === '**') { i++; return { k: 'bin', op: '^', a: base, b: unary() } } // associatif a droite, plus fort que le signe
    return base
  }
  function primary() {
    const t = toks[i++]
    if (!t) return fail('formule incomplete')
    if (t.t === 'num' || t.t === 'str') return { k: 'lit', v: t.v }
    if (t.t === '(') { const e = expr(); eat(')'); return e }
    if (t.t !== 'id') return fail(`« ${t.t} » inattendu`)
    if (peek() === '(') {
      const name = t.v.toUpperCase()
      const arity = own(MATH, name) ?? own(SPECIAL, name)
      i++
      const args = []
      if (peek() !== ')') do { args.push(expr()) } while ((peek() === ',' || peek() === ';') && ++i)
      eat(')')
      if (!arity) return { k: 'fn', name: t.v, args } // une formule de jeu : verifiee au calcul
      if (args.length < arity[0] || args.length > arity[1]) fail(`${name} attend ${arity[0] === arity[1] ? arity[0] : `${arity[0]} a ${arity[1]}`} valeur(s)`)
      if ((name === 'PREV' || name === 'SUM' || name === 'AVG') && args[0].k !== 'ref') fail(`${name} attend un nom de colonne`)
      return { k: 'call', name, args }
    }
    if (/^(true|false)$/i.test(t.v)) return { k: 'lit', v: t.v.toLowerCase() === 'true' }
    const path = [t.v] // noms (texte) et cles calculees (arbre)
    for (;;) {
      if (peek() === '.') { i++; const p = toks[i++]; path.push(p?.t === 'id' ? p.v : p?.t === 'num' ? String(p.v) : fail('nom attendu apres « . »')) }
      else if (peek() === '[') { i++; path.push(expr()); eat(']') }
      else return { k: 'ref', path }
    }
  }
  const tree = expr()
  if (i < toks.length) fail(`« ${toks[i].v ?? toks[i].t} » inattendu${peek() === ',' ? ' (les decimales s\'ecrivent avec un point)' : ''}`)
  return tree
}

/** Un simple calcul sur des nombres (« 10 * 60 ») : il peut rester tel quel dans le code, sans commentaire FORMULA. */
export const isPlainArithmetic = (n) => (n.k === 'lit' ? typeof n.v === 'number' : n.k === 'neg' ? isPlainArithmetic(n.a) : n.k === 'bin' && /^[-+*/%^]$/.test(n.op) && isPlainArithmetic(n.a) && isPlainArithmetic(n.b))

// --- calcul --------------------------------------------------------------------------------------------------------------------------------------------

/** Retire le bruit des calculs en virgule flottante : 0.1 * 3 donne 0.3. */
export const tidy = (n) => Number(n.toPrecision(12))

/** Calcule un arbre. `env` : ref(path, row) lit une reference ; prev(path) la meme sur la ligne precedente ; column(path) toute la colonne ; row() le numero de ligne. */
function evaluate(n, env) {
  switch (n.k) {
    case 'lit': return n.v
    case 'neg': return -num(evaluate(n.a, env))
    case 'ref': return env.ref(resolvePath(n.path, env))
    case 'bin': {
      const a = evaluate(n.a, env), b = evaluate(n.b, env)
      switch (n.op) {
        case '=': case '==': return a === b
        case '<>': case '!=': return a !== b
        case '<': return num(a) < num(b)
        case '>': return num(a) > num(b)
        case '<=': return num(a) <= num(b)
        case '>=': return num(a) >= num(b)
        case '+': return num(a) + num(b)
        case '-': return num(a) - num(b)
        case '*': return num(a) * num(b)
        case '/': return num(b) === 0 ? fail('division par zero') : num(a) / num(b)
        case '%': return num(b) === 0 ? fail('division par zero') : num(a) - Math.floor(num(a) / num(b)) * num(b) // comme Luau et Excel : du signe du diviseur
        default: return num(a) ** num(b)
      }
    }
    case 'fn': return env.call(n.name, n.args.map((x) => evaluate(x, env)))
    default: {
      const [first] = n.args
      switch (n.name) {
        case 'DEFAULT': {
          let v
          try { v = evaluate(first, env) } catch (e) { if (!e.absent) throw e }
          return v === undefined || v === null ? evaluate(n.args[1], env) : v
        }
        case 'IF': return evaluate(n.args[evaluate(first, env) ? 1 : 2], env)
        case 'AND': return n.args.every((x) => evaluate(x, env))
        case 'OR': return n.args.some((x) => evaluate(x, env))
        case 'NOT': return !evaluate(first, env)
        case 'ROW': return env.row()
        case 'PREV': return env.isFirst() ? (n.args[1] ? evaluate(n.args[1], env) : fail('PREV : pas de ligne precedente, donne une valeur de depart, par exemple PREV(price, 100)')) : env.prev(resolvePath(first.path, env))
        case 'SUM': case 'AVG': {
          const all = env.column(resolvePath(first.path, env))
          const sum = all.reduce((s, v) => s + num(v), 0)
          return n.name === 'SUM' ? sum : all.length ? sum / all.length : fail('AVG : colonne vide')
        }
        case 'ROUND': if (env.exact) { const x = num(evaluate(first, env)), k = 10 ** (n.args[1] ? num(evaluate(n.args[1], env)) : 0); return Math.sign(x) * Math.round(Math.abs(x) * k) / k }
        // fallthrough
        default: return MATH[n.name][2](...n.args.map((x) => num(evaluate(x, env))))
      }
    }
  }
}
const resolvePath = (path, env) => path.map((p) => (typeof p === 'string' ? p : String(evaluate(p, env))))

// --- recalcul d'un modele --------------------------------------------------------------------------------------------------------------------------------
// Modele (voir SheetFile dans src/balancing-parse.ts) : { files: [{ path, tables: [{ id, name, kind: 'data' | 'group' | 'vars', columns, rows, analysis }], formulas? }] }.
// Une formule de jeu : { id, name, params: ['base', 'level'], inputs: [{ key, type, value? }], parts: [{ name, formula }], uses? }. Ses etapes (const) puis son resultat
// (nom vide) sont dans parts ; inputs detaille les parametres (un objet donne « chest.price »).

const key = (t, r, c) => `${t}\n${r}\n${c}`

/** La formule d'une case : la sienne, sinon celle de sa colonne ; aucune si la case est MANUAL (ou sans nombre a remplacer). */
export function formulaOf(col, cell) {
  if (cell.manual) return null
  return cell.kind === 'number' || cell.kind === 'empty' ? cell.formula ?? col.formula ?? null : null
}

/**
 * Calcule toutes les formules du modele. Renvoie :
 *   value(tableId, rowKey, colKey)      la valeur a jour d'une case (undefined : vide)
 *   results: Map cle -> { value } | { error }   seulement les cases a formule
 *   analysis(table, index, rowKey)      la valeur d'une colonne d'analyse : { value } | { error }
 *   run(formulaId, args)                une formule de jeu, avec ses entrees { cle: valeur } : { value } | { error }
 */
export function recalc(model) {
  const tables = model.files.flatMap((f) => f.tables.map((t) => ({ t, path: f.path, rows: new Map(t.rows.map((r, i) => [r.key, i])), cols: new Map(t.columns.map((c) => [c.key, c])) })))
  const byId = new Map(tables.map((x) => [x.t.id, x]))
  const byName = new Map()
  const addName = (n, x) => byName.set(n, [...(byName.get(n) ?? []), x])
  for (const x of tables) {
    if (x.t.kind === 'vars') for (const r of x.t.rows) addName(r.key, { ...x, variable: r.key })
    else addName(x.t.name, x)
  }
  const functions = model.files.flatMap((f) => (f.formulas ?? []).map((g) => ({ g, path: f.path })))
  const enums = new Map()
  const addEnum = (t) => { if (t?.enumName && t.options) enums.set(t.enumName, new Set(t.options)) }
  for (const x of tables) { addEnum(x.t.keyEnum); for (const c of x.t.columns) addEnum(c.type) }
  for (const { g } of functions) for (const i of g.inputs) addEnum(i.type)
  const trees = new Map()
  const treeOf = (f) => {
    if (!trees.has(f)) { try { trees.set(f, { tree: parseFormula(f) }) } catch (e) { trees.set(f, { error: e.message }) } }
    const r = trees.get(f)
    return r.tree ?? fail(r.error)
  }
  const results = new Map()
  const running = new Set()

  /** Valeur d'une case ; calcule sa formule au besoin (une seule fois). */
  function read(x, r, c) {
    const row = x.t.rows[x.rows.get(r) ?? -1]
    const cell = row?.cells[c]
    if (!cell) return undefined
    const f = formulaOf(x.cols.get(c) ?? {}, cell)
    if (f === null && cell.kind === 'list') return fail(`« ${x.t.kind === 'data' ? `${r}.${c}` : r} » est une liste, inutilisable dans une formule`)
    if (f === null) return cell.kind === 'code' ? fail(`« ${x.t.kind === 'vars' ? r : `${r}.${c}`} » est calcule par le code : sa valeur n'est pas connue ici`) : cell.value
    const k = key(x.t.id, r, c)
    let res = results.get(k)
    if (!res) {
      if (running.has(k)) fail('la formule depend d\'elle-meme')
      running.add(k)
      try { res = { value: compute(x, x.rows.get(r), treeOf(f)) } } catch (e) {
        if (!(e instanceof FormulaError) && !(e instanceof RangeError)) throw e
        res = { error: e instanceof RangeError ? 'calcul trop profond' : e.message }
      }
      running.delete(k)
      results.set(k, res)
    }
    return res.error ? fail(res.error) : res.value
  }

  const oneOf = (name, from) => {
    const found = byName.get(name)
    if (!found) return null
    if (found.length === 1) return found[0]
    const near = found.filter((x) => x.path === from.path)
    return near.length === 1 ? near[0] : fail(`« ${name} » existe dans plusieurs fichiers`)
  }
  function lookup(x, index, path) {
    const row = x.t.rows[index]
    const joined = path.join('.')
    if (x.t.kind === 'data') { if (x.cols.has(joined)) return read(x, row.key, joined) }
    else if (x.rows.has(joined)) return read(x, joined, 'value')
    return shared(path, x)
  }
  /** Une variable, un groupe, un tableau ou un enum. `from.path` departage deux fichiers qui declarent le meme nom. */
  function shared(path, from) {
    const joined = path.join('.')
    if (path.length === 2 && enums.get(path[0])?.has(path[1])) return path[1]
    const target = oneOf(path[0], from) ?? fail(`nom inconnu : ${joined}`)
    if (target.variable !== undefined) return path.length === 1 ? read(target, target.variable, 'value') : fail(`nom inconnu : ${joined}`)
    const rest = path.slice(1)
    if (target.t.kind === 'group') return target.rows.has(rest.join('.')) ? read(target, rest.join('.'), 'value') : fail(`« ${rest.join('.')} » n'existe pas dans ${path[0]}`)
    if (!rest.length) return fail(`${path[0]} est un tableau : precise la ligne et la colonne`)
    if (!target.rows.has(rest[0])) throw Object.assign(new FormulaError(`la ligne « ${rest[0]} » n'existe pas dans ${path[0]}`), { absent: rest.length === 1 }) // DEFAULT(TABLEAU[cle], 0)
    const col = rest.slice(1).join('.') || (target.cols.has('value') ? 'value' : fail(`precise la colonne : ${path[0]}.${rest[0]}.…`))
    return target.cols.has(col) ? read(target, rest[0], col) : fail(`la colonne « ${col} » n'existe pas dans ${path[0]}`)
  }
  let calls = 0
  /** Calcule une formule de jeu. args : ses entrees par cle. */
  function runFormula({ g, path }, args) {
    if (++calls > 50) { calls = 0; fail('la formule s\'appelle elle-meme') }
    const locals = new Map()
    const from = (name) => ({ path: g.uses?.[name] ?? path })
    const onlyTable = (n) => () => fail(`${n} ne marche que dans un tableau`)
    const env = {
      exact: true,
      ref: (p) => { const k = p.join('.'); return Object.hasOwn(args, k) ? args[k] : locals.has(k) ? locals.get(k) : shared(p, from(p[0])) },
      call: (name, values) => call(name, values, from(name)),
      row: onlyTable('ROW'), isFirst: onlyTable('PREV'), column: onlyTable('SUM et AVG'),
    }
    let v
    for (const p of g.parts) { v = evaluate(treeOf(p.formula), env); if (p.name) locals.set(p.name, v) }
    calls--
    if (typeof v !== 'number') return v
    return Number.isFinite(v) ? v : fail('le resultat n\'est pas un nombre fini')
  }
  function call(name, values, from) {
    const found = functions.filter((x) => x.g.name === name)
    const f = found.length > 1 ? found.find((x) => x.path === from.path) ?? fail(`« ${name} » existe dans plusieurs fichiers`) : found[0] ?? fail(`fonction inconnue : ${name}`)
    const { params, inputs } = f.g
    if (values.length > params.length) fail(`${name} attend ${params.length} valeur(s)`)
    return runFormula(f, Object.fromEntries(params.map((p, i) => {
      const input = inputs.find((x) => x.key === p) ?? fail(`${name} : le parametre ${p} est un objet, l'appel n'est pas calculable ici`)
      return [p, values[i] ?? input.value ?? fail(`${name} : il manque ${p}`)]
    })))
  }
  function compute(x, index, tree) {
    const v = evaluate(tree, {
      ref: (p) => lookup(x, index, p),
      prev: (p) => lookup(x, index - 1, p),
      isFirst: () => index === 0,
      row: () => index + 1,
      call: (name, values) => call(name, values, x),
      column: (p) => (x.t.kind === 'data' && x.cols.has(p.join('.')) ? x.t.rows.map((r) => read(x, r.key, p.join('.'))).filter((y) => y !== undefined) : fail(`« ${p.join('.')} » n'est pas une colonne de ce tableau`)),
    })
    const n = num(v)
    return Number.isFinite(n) ? tidy(n) : fail('le resultat n\'est pas un nombre fini')
  }

  for (const x of tables) for (const r of x.t.rows) for (const c of Object.keys(r.cells)) {
    if (formulaOf(x.cols.get(c) ?? {}, r.cells[c]) !== null) { try { read(x, r.key, c) } catch (e) { if (!(e instanceof FormulaError)) throw e } }
  }
  return {
    results,
    result: (t, r, c) => results.get(key(t, r, c)),
    run(id, args) {
      calls = 0
      const f = functions.find((x) => x.g.id === id)
      try { const v = f ? runFormula(f, args) : fail('formule absente'); return { value: typeof v === 'number' ? tidy(v) : v } } catch (e) {
        if (e instanceof FormulaError || e instanceof RangeError) return { error: e.message }
        throw e
      }
    },
    value(t, r, c) { try { return read(byId.get(t), r, c) } catch (e) { if (e instanceof FormulaError) return undefined; throw e } },
    analysis(t, index, r) {
      const x = byId.get(t)
      try { return { value: compute(x, x.rows.get(r), treeOf(x.t.analysis[index].formula)) } } catch (e) {
        if (e instanceof FormulaError || e instanceof RangeError) return { error: e.message }
        throw e
      }
    },
  }
}

// --- essais d'une formule de jeu ------------------------------------------------------------------------------------------------------------------------------
// Chaque entree recoit un essai : une valeur (100), une plage (1..10, 0..1/0.1) ou une liste (1|5|10, COMMON|RARE, * pour tout un enum).
// Ligne « /// PREVIEW base=100, level=1..10 » dans le code.

export const MAX_SERIES = 4
const MAX_POINTS = 200
const RANGE = /^(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?$/

export function parsePreview(text) {
  const out = {}
  for (const part of String(text ?? '').split(',')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(i + 1).trim()) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}
export const formatPreview = (inputs, specs) => inputs.filter((i) => specs[i.key]).map((i) => `${i.key}=${specs[i.key].replace(/\s+/g, ' ').replace(/,/g, '.').trim()}`).join(', ')

/** Entrees que la formule lit vraiment : les seules a essayer (un parametre objet peut avoir beaucoup de champs). */
export function usedInputs(formula) {
  const keys = new Set()
  const walk = (t) => {
    if (t.k === 'ref') { keys.add(t.path.map((p) => (typeof p === 'string' ? p : '[]')).join('.')); for (const p of t.path) if (typeof p !== 'string') walk(p) }
    for (const c of [t.a, t.b, ...(t.args ?? [])]) if (c) walk(c)
  }
  for (const p of formula.parts) try { walk(parseFormula(p.formula)) } catch { /* saisie en cours */ }
  return formula.inputs.filter((i) => keys.has(i.key))
}

/** Essais d'une formule : ceux de PREVIEW, completes par des valeurs ordinaires. */
export function previewSpecs(formula) {
  const given = parsePreview(formula.preview), out = {}
  const used = usedInputs(formula)
  let ranged = used.some((i) => /\.\.|\||\*/.test(given[i.key] ?? ''))
  for (const i of [...used, ...formula.inputs.filter((x) => !used.includes(x))]) {
    const plain = i.value === undefined ? '' : typeof i.value === 'boolean' ? (i.value ? 'oui' : 'non') : String(i.value)
    if (given[i.key]) out[i.key] = given[i.key]
    else if (i.type.kind === 'number') { out[i.key] = plain || (ranged ? '1' : '1..10'); if (!plain) ranged = true }
    else out[i.key] = plain || (i.type.kind === 'boolean' ? 'non' : i.type.options?.[0] ?? '')
  }
  return out
}
function expand(spec, input) {
  if (input.optional && /^(vide)?$/i.test(String(spec ?? '').trim())) return { values: [undefined] }
  const s = String(spec ?? '').trim(), bad = (m) => fail(`${input.key} : ${m}`)
  if (!s) return bad('donne une valeur d\'essai')
  const { kind, options = [] } = input.type
  if (kind === 'number') {
    const r = RANGE.exec(s)
    if (!r) return { values: s.split('|').map((x) => { const n = Number(x.trim().replace(',', '.')); return x.trim() && Number.isFinite(n) ? n : bad(`« ${x.trim().slice(0, 30)} » n'est pas un essai (100, 1..10 ou 1|5|10)`) }) }
    const a = Number(r[1]), b = Number(r[2])
    if (b <= a) return bad('la plage doit etre croissante, comme 1..10')
    const whole = Number.isInteger(a) && Number.isInteger(b)
    const step = Number(r[3]) || (whole && b - a > 1 ? Math.ceil((b - a) / 100) : tidy((b - a) / 20))
    const n = Math.floor((b - a) / step + 1e-9)
    return n >= MAX_POINTS ? bad(`${MAX_POINTS} points au plus : agrandis le pas, comme 1..1000/10`) : { range: true, values: Array.from({ length: n + 1 }, (_, i) => tidy(a + i * step)) }
  }
  if (kind === 'boolean') return { values: s.split('|').map((x) => (/^(oui|true|vrai)$/i.test(x.trim()) ? true : /^(non|false|faux)$/i.test(x.trim()) ? false : bad('oui ou non'))) }
  return { values: s === '*' && options.length ? options : s.split('|').map((x) => { const v = x.trim().replace(/^\w+\./, ''); return !options.length || options.includes(v) ? v : bad(`« ${v.slice(0, 30)} » n'est pas une valeur possible`) }) }
}
/** Points a calculer : { x: { key, values, numeric } | null, series: [{ label, args }] }. L'axe est la premiere plage, sinon la premiere liste ; une autre liste donne une courbe par valeur. */
export function previewPlan(formula, specs) {
  const all = usedInputs(formula).map((i) => ({ i, ...expand(specs[i.key], i) }))
  const many = all.filter((a) => a.values.length > 1)
  const x = many.find((a) => a.range) ?? many[0] ?? null
  const others = many.filter((a) => a !== x)
  if (others.length > 1) fail(`fais varier deux entrees au plus (ici ${many.map((a) => a.i.key).join(', ')})`)
  const by = others[0]
  if (by && by.values.length > MAX_SERIES) fail(`${by.i.key} : ${MAX_SERIES} courbes au plus, choisis des valeurs comme ${by.values.slice(0, 3).join('|')}`)
  const fixed = Object.fromEntries(all.map((a) => [a.i.key, a.values[0]]))
  for (const i of formula.inputs) if (!Object.hasOwn(fixed, i.key)) try { fixed[i.key] = expand(specs[i.key], i).values[0] } catch { /* pas utilisee : sans importance */ } // l'ancienne version de la formule peut s'en servir
  return {
    x: x && { key: x.i.key, values: x.values, numeric: x.i.type.kind === 'number' && x.values.every((v, n) => !n || v > x.values[n - 1]) },
    series: by ? by.values.map((v) => ({ label: `${by.i.key} = ${typeof v === 'boolean' ? (v ? 'oui' : 'non') : v}`, args: { ...fixed, [by.i.key]: v } })) : [{ label: '', args: fixed }],
  }
}
/** Resultats : une ligne par point, une case par serie. */
export function previewRun(calc, formula, plan) {
  return (plan.x ? plan.x.values : [null]).map((v) => plan.series.map((s) => calc.run(formula.id, plan.x ? { ...s.args, [plan.x.key]: v } : s.args)))
}
/** Noms lus par une formule (variables, tableaux, autres formules). */
export function namesIn(tree, out = new Set()) {
  if (tree.k === 'ref') { out.add(tree.path[0]); for (const p of tree.path) if (typeof p !== 'string') namesIn(p, out) }
  if (tree.k === 'fn') out.add(tree.name)
  for (const c of [tree.a, tree.b, ...(tree.args ?? [])]) if (c) namesIn(c, out)
  return out
}
