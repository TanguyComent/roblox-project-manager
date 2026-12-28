import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FormulaError, isPlainArithmetic, parseFormula, recalc } from '../public/balancing-core.js'
import { applyEdits, BalancingError, readEdits, readSheet } from '../src/balancing-edit.ts'
import { saveConnection } from '../src/github-connection.ts'
import { createProject } from '../src/projects.ts'
import { fakeGithub } from './fake-github.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

const ENUM = 'export enum EPart {\n\tFLOOR = "Floor",\n\tWALL = "Wall",\n\tROOF = "Roof",\n}\n'
const RARITY = 'export enum ERarity { COMMON = "Common", RARE = "Rare" }\n'
const PARTS = `import { EPart } from "./EPart";
import { ERarity } from "shared/data/ERarity";

export interface IPart {
	/// UTILITY Prix en **cash**.
	/// Voir \`income\`.
	price: number;
	income: number;
	rarity: ERarity;
	kind: "wood" | "stone";
	chances: { low: number; high: number };
	visible?: boolean;
	model?: Model;
}

// notes de dev
const ono = (value: number) => ({ mantissa: value, exponent: 0 });

/// UTILITY Les pieces.
export const PARTS_DATA: Record<EPart, IPart> = {
	[EPart.FLOOR]: {
		price: 100, /// prix de base
		income: 2,
		rarity: ERarity.COMMON,
		kind: "wood",
		chances: { low: 0.5, high: 1 },
	},
	/// LOCK
	[EPart.WALL]: {
		price: 1_000,
		income: 4,
		rarity: ERarity.RARE,
		kind: "stone",
		chances: { low: 0.1, high: 2 },
		visible: false,
	},
	[EPart.ROOF]: {
		price: 60 * 10,
		income: ono(8),
		rarity: ERarity.RARE,
		kind: "stone",
		chances: { low: 0.1, high: 3 },
		model: getModel("Roof"),
	}
};
`
const VARS = `import { RunService } from "@rbxts/services";

/// LOCK
/// UTILITY Place de production.
export const RELEASE_PLACE_ID = 123;
export const GROWTH = 1.5;
export const COOLDOWN = 10 * 60; /// secondes
export const IS_STUDIO = RunService.IsStudio();
export const WEIGHTS = [1, 2.5, 3];
export const SHOP = {
	/// Croissance du prix.
	growth: 1.2,
	nested: { a: 1, label: "Bois" },
};
export const helper = (x: number) => x * 2;
`
const FILES: Record<string, string> = {
  'src/shared/data/EPart.ts': ENUM, 'src/shared/data/ERarity.ts': RARITY, 'src/shared/data/Parts.data.ts': PARTS, 'src/shared/Global.variables.ts': VARS, 'README.md': '# jeu',
}
const D = 'src/shared/data/Parts.data.ts', V = 'src/shared/Global.variables.ts', T = `${D}#PARTS_DATA`

function repo(files = FILES) {
  const texts = new Map(Object.entries(files).filter(([p]) => /\.(data|variables)\.ts$/.test(p)))
  const load = async (paths: string[]) => new Map(paths.map((p) => [p, files[p]]))
  return { texts, paths: new Set(Object.keys(files)), load }
}
const read = async (files = FILES) => { const r = repo(files); return readSheet(r.texts, r.paths, r.load) }
const apply = async (edits: unknown[], files = FILES) => { const r = repo(files); return applyEdits(r.texts, r.paths, readEdits(edits), r.load) }
const fails = (p: Promise<unknown>, re: RegExp, status?: number) => assert.rejects(p, (e: unknown) => { assert.ok(e instanceof BalancingError, String(e)); assert.match(e.message, re); if (status) assert.equal(e.status, status); return true })
/** Lignes qui different entre deux textes (retirees « - », ajoutees « + »). */
const diff = (a: string, b: string) => { const x = a.split('\n'), y = b.split('\n'); return [...x.filter((l) => !y.includes(l)).map((l) => `-${l.trim()}`), ...y.filter((l) => !x.includes(l)).map((l) => `+${l.trim()}`)] }

/** Une formule calculee dans un petit modele : un tableau A (n = 1, 2, 3), une variable, un groupe. */
function evalFormula(formula: string, row = 'r1') {
  const cell = (value: unknown, kind = 'number') => ({ kind, value })
  const m = recalc({ files: [{ path: 'a', tables: [
    { id: 'A', name: 'A', kind: 'data', columns: [{ key: 'n' }, { key: 'rar' }, { key: 'x', formula }], analysis: [], rows: ['r1', 'r2', 'r3'].map((key, i) => ({ key, cells: { n: cell(i + 1), rar: cell(i ? 'RARE' : 'COMMON', 'enum'), x: cell(0) } })) },
    { id: 'R', name: 'RAR', kind: 'data', columns: [{ key: 'w' }], analysis: [], rows: [{ key: 'COMMON', cells: { w: cell(10) } }, { key: 'RARE', cells: { w: cell(20) } }] },
    { id: 'v', name: 'v', kind: 'vars', columns: [{ key: 'value' }], analysis: [], rows: [{ key: 'G', cells: { value: cell(1.5) } }, { key: 'CODE', cells: { value: cell(undefined, 'code') } }] },
    { id: 'S', name: 'SHOP', kind: 'group', columns: [{ key: 'value' }], analysis: [], rows: [{ key: 'a.b', cells: { value: cell(7) } }] },
  ] }] }).result('A', row, 'x')!
  return m.error ?? m.value
}

test('formules : priorites, fonctions, references et erreurs', () => {
  const ok: [string, number, string?][] = [
    ['= 1 + 2 * 3', 7], ['(1 + 2) * 3', 9], ['2 ^ 3 ^ 2', 512], ['-2 ^ 2', -4], ['10 - 3 - 2', 5], ['2 ** 3', 8], ['7 % 4', 3], ['0.1 * 3', 0.3], ['1_000 / 8', 125],
    ['ROUND(2.345, 2)', 2.35], ['ROUND(-1250, -2)', -1300], ['floor(2.9) + CEIL(2.1)', 5], ['CLAMP(50, 0, 10)', 10], ['MIN(3, 1, 2) + MAX(3; 1; 2)', 4], ['IF(n > 1, 100, 5)', 5], ['IF(rar = "RARE", 1, 0)', 1, 'r2'], ['IF(AND(n >= 2, NOT(n = 3)), 1, 0)', 1, 'r2'],
    ['n * G', 4.5, 'r3'], ['SHOP.a.b + 1', 8], ['RAR.RARE.w', 20], ['RAR[rar].w', 10], ['RAR[rar].w', 20, 'r2'], ['PREV(n, 50) + 1', 51], ['PREV(x, 100) * 2', 800, 'r3'], ['n / SUM(n)', 0.5, 'r3'], ['AVG(n)', 2], ['ROW()', 3, 'r3'],
  ]
  for (const [f, v, r] of ok) assert.equal(evalFormula(f, r), v, f)
  const ko: [string, RegExp][] = [
    ['1 +', /incomplete/], ['(1', /« \) »/], ['1 1', /inattendu/], ['1,5', /point/], ['FOO(1)', /fonction inconnue/], ['ROUND()', /attend 1 a 2/], ['zzz', /nom inconnu : zzz/], ['1 / 0', /division par zero/], ['x + 1', /elle-meme/], ['CODE', /calcule par le code/],
    ['RAR.NOPE.w', /ligne « NOPE »/], ['RAR.RARE.zz', /colonne « zz »/], ['RAR', /precise la ligne/], ['PREV(n)', /pas de ligne precedente/], ['SQRT(-1)', /nombre fini/], ['rar + 1', /n'est pas un nombre/], ['a # b', /caractere inattendu/], ['constructor', /nom inconnu/],
  ]
  for (const [f, re] of ko) { const r = evalFormula(f); assert.equal(typeof r, 'string', f); assert.match(r as string, re, f) }
  assert.deepEqual(['10 * 60', '-(2 ^ 3)', 'n * 2', 'ROUND(2)', '1 < 2'].map((f) => isPlainArithmetic(parseFormula(f))), [true, true, false, false, false])
  assert.throws(() => parseFormula('('.repeat(300) + '1' + ')'.repeat(300)), FormulaError)
})

test('lecture : tableau Record<Enum, Type>, types de colonnes, aides et verrous', async () => {
  const s = await read()
  assert.deepEqual(s.files.map((f) => [f.path, f.problems]), [[V, []], [D, []]])
  const t = s.files[1].tables[0]
  assert.deepEqual([t.kind, t.name, t.help], ['data', 'PARTS_DATA', 'Les pieces.'])
  assert.deepEqual(t.columns.map((c) => [c.key, c.type.kind]), [['price', 'number'], ['income', 'number'], ['rarity', 'enum'], ['kind', 'union'], ['chances.low', 'number'], ['chances.high', 'number'], ['visible', 'boolean'], ['model', 'other']])
  assert.equal(t.columns[0].help, 'Prix en **cash**.\nVoir `income`.')
  assert.deepEqual(t.rows.map((r) => [r.key, r.locked]), [['FLOOR', false], ['WALL', true], ['ROOF', false]])
  const roof = t.rows[2].cells
  assert.deepEqual([roof.price.value, roof.price.expr, roof.income.value, roof.income.wrap, roof.rarity.value, roof['chances.high'].value, roof.visible.kind, roof.model.kind], [600, true, 8, 'ono', 'RARE', 3, 'empty', 'code'])
  assert.equal(t.rows[0].cells.price.help, 'prix de base')

  const [vars, shop] = s.files[0].tables
  assert.deepEqual(vars.rows.map((r) => [r.key, r.cells.value.kind, r.cells.value.value, r.locked, r.help]), [
    ['RELEASE_PLACE_ID', 'number', 123, true, 'Place de production.'], ['GROWTH', 'number', 1.5, false, ''], ['COOLDOWN', 'number', 600, false, 'secondes'], ['IS_STUDIO', 'code', undefined, false, ''], ['WEIGHTS', 'numbers', [1, 2.5, 3], false, ''],
  ])
  assert.deepEqual([shop.kind, shop.rows.map((r) => [r.key, r.cells.value.value, r.help])], ['group', [['growth', 1.2, 'Croissance du prix.'], ['nested.a', 1, ''], ['nested.label', 'Bois', '']]])
})

test('fichiers mal configures : un message, jamais de reparation', async () => {
  const messages = async (path: string, text: string, more: Record<string, string> = {}) => (await read({ 'src/EPart.ts': ENUM, ...more, [path]: text })).files[0].problems.map((p) => `${p.line ?? ''} ${p.message}`).join('\n')
  const imp = 'import { EPart } from "./EPart";\n'
  assert.match(await messages('src/a.data.ts', `${imp}export const CONF = { a: 1 };`), /^2 CONF : pas de la forme Record.*\.variables\.ts/)
  assert.match(await messages('src/a.data.ts', 'export interface A { a: number }'), /Aucun tableau lisible/)
  assert.match(await messages('src/a.data.ts', 'export const A: Record<string, number> = { a: 1 };'), /doit etre un enum/)
  assert.match(await messages('src/a.data.ts', 'import { ENope } from "./ENope";\nexport const A: Record<ENope, number> = {};'), /ENope est introuvable/)
  assert.match(await messages('src/a.data.ts', `${imp}export const A: Record<EPart, number> = {\n\t...B,\n};`), /^3 A : le tableau contient/)
  assert.match(await messages('src/a.data.ts', `${imp}export const A: Record<EPart, number> = { foo: 1 };`), /n'est pas une valeur de EPart/)
  assert.match(await messages('src/a.data.ts', `${imp}export const A: Record<EPart, number> = { [EPart.WALL]: 1 };`), /absente\(s\) pour FLOOR, ROOF/)
  assert.equal(await messages('src/a.data.ts', `${imp}export const A: Partial<Record<EPart, number>> = { [EPart.WALL]: 1 };`), '')
  assert.match(await messages('src/a.data.ts', 'export const A = {'), /Erreur de syntaxe/)
  assert.match(await messages('src/a.variables.ts', `${imp}export const A: Record<EPart, number> = { [EPart.WALL]: 1 };`), /se range dans un fichier \.data\.ts/)
  const misnamed = (await read({ 'src/global-variables.ts': 'export const A = 1' })).files[0]
  assert.match(misnamed.problems[0].message, /renomme-le en Global\.variables\.ts/)
})

test('modification : seuls les caracteres de la valeur changent', async () => {
  const set = (row: string, col: string, value: unknown, old: string, more = {}) => ({ op: 'set', table: T, row, col, value, old, ...more })
  const r = await apply([
    set('FLOOR', 'price', 125.5, '100'), set('FLOOR', 'rarity', 'RARE', 'ERarity.COMMON'), set('FLOOR', 'kind', 'stone', '"wood"'), set('FLOOR', 'chances.low', -1, '0.5'), set('FLOOR', 'visible', true, ''),
    set('WALL', 'price', 12500, '1_000', { unlock: true }), set('WALL', 'visible', null, 'false', { unlock: true }), set('ROOF', 'income', 9, '8'), set('ROOF', 'price', '60 * 2 ^ 3', '60 * 10'), set('ROOF', 'visible', false, ''),
    { op: 'set', table: `${V}#`, row: 'WEIGHTS', col: 'value', value: [4, 5], old: '[1, 2.5, 3]' }, { op: 'set', table: `${V}#SHOP`, row: 'nested.label', col: 'value', value: 'Pierre "dure"', old: '"Bois"' },
  ])
  assert.deepEqual([...r.changed.keys()].sort(), [V, D].sort())
  assert.deepEqual(diff(PARTS, r.changed.get(D)!), [
    '-price: 100, /// prix de base', '-rarity: ERarity.COMMON,', '-kind: "wood",', '-chances: { low: 0.5, high: 1 },', '-price: 1_000,', '-visible: false,', '-price: 60 * 10,', '-income: ono(8),',
    '+price: 125.5, /// prix de base', '+chances: { low: -1, high: 1 },', '+visible: true,', '+price: 12_500,', '+price: 60 * 2 ** 3,', '+income: ono(9),', '+visible: false,',
  ].filter((l) => l !== '-visible: false,' && l !== '+visible: false,'))
  assert.match(r.changed.get(D)!, /model: getModel\("Roof"\),\n\t\tvisible: false,\n\t}\n};/)
  assert.doesNotMatch(r.changed.get(D)!.split('EPart.WALL]')[1].split('EPart.ROOF')[0], /visible/)
  assert.deepEqual(diff(VARS, r.changed.get(V)!), ['-export const WEIGHTS = [1, 2.5, 3];', '-nested: { a: 1, label: "Bois" },', '+export const WEIGHTS = [4, 5];', '+nested: { a: 1, label: "Pierre \\"dure\\"" },'])

  await fails(apply([set('FLOOR', 'price', 1, '99')]), /a change dans le depot/, 409)
  await fails(apply([set('GONE', 'price', 1, '99')]), /n'existe plus/, 409)
  await fails(apply([set('WALL', 'income', 1, '4')]), /verrouille/)
  await fails(apply([set('FLOOR', 'price', '1; evil()', '100')]), /un nombre est attendu/)
  await fails(apply([set('FLOOR', 'price', null, '100')]), /obligatoire/)
  await fails(apply([set('FLOOR', 'rarity', 'NOPE', 'ERarity.COMMON')]), /n'existe pas dans ERarity/)
  await fails(apply([set('ROOF', 'model', 'x', 'getModel("Roof")')]), /calculee par le code/)
})

test('formule de colonne : ecrite dans l interface, resultats dans le code, exceptions MANUAL', async () => {
  const r = await apply([{ op: 'columnFormula', table: T, col: 'income', formula: '= price / 50 * GROWTH' }, { op: 'set', table: T, row: 'ROOF', col: 'income', value: 77, old: '8' }])
  const text = r.changed.get(D)!
  assert.match(text, /\t\/\/\/ FORMULA price \/ 50 \* GROWTH\n\tincome: number;/)
  assert.match(text, /income: 3,[\s\S]*income: 30,[\s\S]*\t\t\/\/\/ MANUAL\n\t\tincome: ono\(77\),/)
  assert.equal(r.recalculated, 2)

  const files = { ...FILES, [D]: text }
  const grow = await apply([{ op: 'set', table: `${V}#`, row: 'GROWTH', col: 'value', value: 2, old: '1.5' }], files)
  assert.match(grow.changed.get(D)!, /income: 4,[\s\S]*income: 40,[\s\S]*ono\(77\)/, 'une variable changee recalcule les tableaux qui en dependent')
  const auto = await apply([{ op: 'auto', table: T, row: 'ROOF', col: 'income' }], files)
  assert.match(auto.changed.get(D)!, /\n\t\tincome: ono\(18\),/)
  assert.doesNotMatch(auto.changed.get(D)!, /MANUAL/)
  const off = await apply([{ op: 'columnFormula', table: T, col: 'income', formula: null }], files)
  assert.doesNotMatch(off.changed.get(D)!, /FORMULA|MANUAL/)
  assert.match(off.changed.get(D)!, /income: 30,/, 'les valeurs restent')

  await fails(apply([{ op: 'columnFormula', table: T, col: 'income', formula: 'prix * 2' }]), /ligne FLOOR.*nom inconnu : prix/)
  await fails(apply([{ op: 'columnFormula', table: T, col: 'income', formula: 'PREV(income)' }]), /pas de ligne precedente/)
  await fails(apply([{ op: 'columnFormula', table: T, col: 'rarity', formula: '1' }]), /ne contient pas de nombres/)
  assert.throws(() => readEdits([{ op: 'columnFormula', table: T, col: 'income', formula: '1 +' }]), /incomplete/)
})

test('formule d une variable, colonnes d analyse, champs sur une seule ligne', async () => {
  const at = (row: string, more: object) => ({ table: `${V}#`, row, col: 'value', ...more })
  const r = await apply([at('GROWTH', { op: 'cellFormula', formula: 'SHOP.growth * 2', old: '1.5' })])
  assert.match(r.changed.get(V)!, /\/\/\/ FORMULA SHOP\.growth \* 2\nexport const GROWTH = 2\.4;/)
  const back = await apply([at('GROWTH', { op: 'set', value: 3, old: '2.4' })], { ...FILES, [V]: r.changed.get(V)! })
  assert.equal(back.changed.get(V), VARS.replace('GROWTH = 1.5', 'GROWTH = 3'), 'une valeur tapee remplace la formule')

  const a = await apply([{ op: 'analysis', table: T, list: [{ name: 'Rentabilite', formula: 'price / income' }] }])
  assert.match(a.changed.get(D)!, /\/\/\/ UTILITY Les pieces\.\n\/\/\/ ANALYSIS Rentabilite = price \/ income\nexport const PARTS_DATA/)
  const table = a.sheet.files[1].tables[0]
  assert.deepEqual([table.analysis, table.help], [[{ name: 'Rentabilite', formula: 'price / income' }], 'Les pieces.'])
  assert.deepEqual(table.rows.map((x) => recalc(a.sheet).analysis(T, 0, x.key).value), [50, 250, 75])
  const none = await apply([{ op: 'analysis', table: T, list: [] }], { ...FILES, [D]: a.changed.get(D)! })
  assert.equal(none.changed.get(D), PARTS)

  const inline = { 'src/EPart.ts': ENUM, 'src/a.data.ts': 'import { EPart } from "./EPart";\r\ninterface I { a: number; b?: number }\r\nexport const A: Partial<Record<EPart, I>> = {\r\n\t[EPart.WALL]: { a: 1 },\r\n\t[EPart.ROOF]: {},\r\n};\r\n' }
  const i = await apply([{ op: 'columnFormula', table: 'src/a.data.ts#A', col: 'b', formula: 'ROW() * 2' }, { op: 'set', table: 'src/a.data.ts#A', row: 'ROOF', col: 'a', value: 5, old: '' }], inline)
  assert.match(i.changed.get('src/a.data.ts')!, /\{ a: 1, b: 2 \},\r\n\t\[EPart\.ROOF\]: \{ a: 5, b: 4,? ?\}/)
  assert.deepEqual(i.sheet.files[0].problems, [])
  assert.doesNotMatch(i.changed.get('src/a.data.ts')!, /[^\r]\n/, 'fins de ligne gardees')
})

async function site(files = FILES) {
  const gh = fakeGithub({ repos: [{ full_name: 'acme/jeu', default_branch: 'develop', branches: ['develop'] }], git: { 'acme/jeu': files } })
  const c = client({ githubFor: gh.githubFor })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const mk = (githubRepo: string | null) => createProject(c.db, userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo, robloxAccountId: null })
  const project = mk('acme/jeu')
  const get = async (path: string) => { const r = await c.call('GET', path); return { status: r.res.status, body: JSON.parse(r.text) as Record<string, any> } }
  const post = async (path: string, body: unknown, token = csrf) => {
    const res = await c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), 'x-csrf': token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  return { c, gh, userId, mk, project, base: `/projects/${project.id}/balancing`, get, post }
}

test('site : creation de la branche, lecture, enregistrement en un commit, conflit', async () => {
  const t = await site()
  assert.equal((await t.get(`${t.base}/sheet`)).status, 400, 'sans compte GitHub')
  saveConnection(t.c.db, t.userId, 'acme', 'ghp_x')
  const page = await t.c.call('GET', t.base)
  assert.match(page.text, /aria-current="page">Balancing</)
  assert.deepEqual((await t.get(`${t.base}/sheet`)).body, { state: 'nobranch', branch: 'balancing', base: 'develop' })
  assert.equal((await t.post(`${t.base}/branch`, {}, 'faux')).status, 403)
  assert.equal(t.gh.branch('acme/jeu', 'balancing'), null)
  const made = await t.post(`${t.base}/branch`, {})
  assert.deepEqual([made.status, made.body.state], [200, 'ready'])
  const table = made.body.sheet.files[1].tables[0]
  assert.match(table.columns[0].help, /<strong>cash<\/strong>/)
  assert.ok(!JSON.stringify(made.body).includes('"at"'), 'les positions dans le code restent sur le serveur')

  const edit = { op: 'set', table: T, row: 'FLOOR', col: 'price', value: 150, old: '100' }
  const saved = await t.post(`${t.base}/save`, { edits: [edit] })
  assert.deepEqual([saved.status, saved.body.files], [200, [D]])
  assert.equal(t.gh.branch('acme/jeu', 'balancing')![D], PARTS.replace('price: 100', 'price: 150'))
  assert.equal(t.gh.branch('acme/jeu', 'develop')![D], PARTS, 'la branche principale ne bouge pas')
  assert.equal(t.gh.commits.at(-1)!.message, 'Balancing : Parts.data')

  // un agent pousse sur la branche : une case qu'il n'a pas touchee s'enregistre, celle qu'il a changee est refusee
  t.gh.push('acme/jeu', 'balancing', { [D]: PARTS.replace('price: 100', 'price: 175').replace('income: 2,', 'income: 2.5,') })
  const clash = await t.post(`${t.base}/save`, { edits: [{ ...edit, old: '150', value: 200 }] })
  assert.equal(clash.status, 409)
  assert.match(clash.body.error, /175, tu voyais 150/)
  assert.equal((await t.post(`${t.base}/save`, { edits: [{ ...edit, col: 'kind', value: 'stone', old: '"wood"' }] })).status, 200)
  assert.match(t.gh.branch('acme/jeu', 'balancing')![D], /price: 175[\s\S]*income: 2\.5[\s\S]*kind: "stone"/)

  const n = t.gh.commits.length
  assert.deepEqual((await t.post(`${t.base}/save`, { edits: [], recalc: true })).body.files, [])
  assert.equal(t.gh.commits.length, n, 'rien a recalculer : pas de commit')
  assert.equal((await t.post(`${t.base}/save`, { edits: [] })).status, 400)
  assert.equal((await t.get('/projects/9999/balancing/sheet').catch(() => ({ status: 404 }))).status, 404)
  const bare = t.mk(null)
  assert.match((await t.get(`/projects/${bare.id}/balancing/sheet`)).body.error, /pas de depot GitHub/)
})
