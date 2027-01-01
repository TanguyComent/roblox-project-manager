// Listes du tableur de balancing : un champ T[] se lit et se modifie comme un sous-tableur, une ligne par element.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recalc } from '../public/balancing-core.js'
import { applyEdits, BalancingError, readEdits, readSheet, type ListRow } from '../src/balancing-edit.ts'
import { publicSheet } from '../src/balancing.ts'

const D = 'src/Loot.data.ts', V = 'src/Loot.variables.ts', T = `${D}#LOOT`
const DATA = `import { EChest } from "./EChest";
import { ILoot } from "./types";

export const LOOT: Record<EChest, ILoot> = {
	[EChest.WOOD]: {
		displayName: "Bois",
		as: [
			// le plus courant
			{ weight: 10, item: EItems.SWORD }, // une epee
			{
				weight: 5,
				/// LOCK
				item: EItems.AXE,
				tags: ["a", "b"],
			},
			makeLoot(3),
		],
		levels: [1, 2],
		names: [],
	},
	[EChest.GOLD]: { displayName: "Or", as: [{ weight: 1, item: EItems.AXE }, { weight: 2, item: EItems.SWORD }], levels: [], names: ["x"] },
	[EChest.EMPTY]: { displayName: "Vide", as: [], levels: [3], names: [] },
};
`.replace('import { ILoot', 'import { EItems } from "./EItems";\nimport { ILoot')
const VARS = `import { A } from "./types";
export const POOL: A[] = [];
export const FREE = [{ n: 1, on: true }, { n: 2, on: false }];
export const SHOP = { rows: [{ price: 1 }], grid: [[1, 2], [3]] };
export const SPREAD = [...FREE];
`
const FILES: Record<string, string> = {
  'src/EChest.ts': 'export enum EChest { WOOD = "w", GOLD = "g", EMPTY = "e" }\n',
  'src/EItems.ts': 'export enum EItems { SWORD = "s", AXE = "a" }\n',
  'src/types.ts': `import { EItems } from "./EItems";
export interface A {
	/// UTILITY Poids du **tirage**.
	weight: number;
	item: EItems;
	chances?: { low: number };
	tags?: string[];
}
export interface ILoot { displayName: string; as: A[]; levels: readonly number[]; names: Array<string>; bonus?: A[]; }
export interface Tree { n: number; children: Tree[] }
`,
  [D]: DATA, [V]: VARS,
}
const repo = (files: Record<string, string>) => ({ texts: new Map(Object.entries(files).filter(([p]) => /\.(data|variables)\.ts$/.test(p))), paths: new Set(Object.keys(files)), load: async (paths: string[]) => new Map(paths.map((p) => [p, files[p]])) })
const read = async (files = FILES) => { const r = repo(files); return readSheet(r.texts, r.paths, r.load) }
const cellOf = async (table: string, row: string, col: string, files = FILES) => (await read(files)).files.flatMap((f) => f.tables).find((t) => t.id === table)!.rows.find((r) => r.key === row)!.cells[col]
async function set(table: string, row: string, col: string, value: unknown, files = FILES, more: object = {}) {
  const r = repo(files), { text } = await cellOf(table, row, col, files)
  const out = await applyEdits(r.texts, r.paths, readEdits([{ op: 'set', table, row, col, value, old: text, ...more }]), r.load)
  assert.deepEqual(out.sheet.files.flatMap((f) => f.problems), [])
  return out.changed.get(table.split('#')[0]) ?? files[table.split('#')[0]]
}
const keep = (...from: number[]): ListRow[] => from.map((n) => ({ from: n, cells: {} }))
const fails = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => { assert.ok(e instanceof BalancingError, String(e)); assert.match(e.message, re); return true })
const wood = (text: string) => text.slice(text.indexOf('as: ['), text.indexOf('levels:'))

test('listes : lecture des elements, des colonnes et de leurs types', async () => {
  const s = await read(), t = s.files[0].tables[0]
  assert.deepEqual(s.files.map((f) => f.problems), [[], []])
  assert.deepEqual(t.columns.map((c) => [c.key, c.type.kind]), [['displayName', 'string'], ['as', 'list'], ['levels', 'numbers'], ['names', 'list'], ['bonus', 'list']])
  const shape = t.columns[1].type.list!
  assert.deepEqual(shape.columns.map((c) => [c.key, c.type.kind, c.optional]), [['weight', 'number', false], ['item', 'enum', false], ['chances.low', 'number', false], ['tags', 'list', true]])
  assert.deepEqual(shape.columns[1].type.options, ['SWORD', 'AXE'])
  assert.deepEqual([t.columns[3].type.list!.plain, t.columns[3].type.list!.columns[0].type.kind], [true, 'string'])
  const as = t.rows[0].cells.as
  assert.deepEqual(as.items!.map((r) => [r.key, r.code ?? r.cells.weight.value, r.cells.item?.value, r.cells.item?.locked]), [['0', 10, 'SWORD', false], ['1', 5, 'AXE', true], ['2', 'makeLoot(3)', undefined, undefined]])
  assert.deepEqual(as.items![1].cells.tags.items!.map((r) => r.cells.value.value), ['a', 'b'])
  assert.deepEqual([t.rows[1].cells.levels.value, t.rows[1].cells.bonus.kind, t.rows[2].cells.as.items], [[], 'empty', []])

  const [vars, shop] = s.files[1].tables
  assert.deepEqual(vars.rows.map((r) => [r.key, r.cells.value.kind, r.cells.value.list?.columns.map((c) => c.key), !!r.cells.value.list?.inferred]), [
    ['POOL', 'list', ['weight', 'item', 'chances.low', 'tags'], false], ['FREE', 'list', ['n', 'on'], true], ['SPREAD', 'code', undefined, false],
  ])
  assert.deepEqual(shop.rows.map((r) => [r.key, r.cells.value.items!.map((x) => Object.values(x.cells).map((c) => c.value))]), [['rows', [[1]]], ['grid', [[[1, 2]], [[3]]]]])

  const sent = JSON.stringify(publicSheet(s))
  assert.ok(!/"(at|prop|object|decl|start)":/.test(sent), 'les positions dans le code restent sur le serveur')
  assert.match(sent, /<strong>tirage<\/strong>/)
  assert.doesNotThrow(() => recalc(s))
})

test('listes : une case changee ne reecrit qu elle', async () => {
  const one = await set(T, 'WOOD', 'as', [{ from: 0, cells: { weight: 12.5 } }, { from: 1, cells: { tags: [{ from: 1, cells: {} }, { cells: { value: 'c' } }] } }, { from: 2, cells: {} }])
  assert.equal(one, DATA.replace('weight: 10', 'weight: 12.5').replace('["a", "b"]', '["b", "c"]'))
  assert.equal(await set(T, 'WOOD', 'as', [{ from: 0, cells: { tags: [{ cells: { value: 'z' } }] } }, ...keep(1, 2)]), DATA.replace('item: EItems.SWORD }, // une', 'item: EItems.SWORD, tags: ["z"] }, // une'))
  assert.equal(await set(T, 'WOOD', 'as', [...keep(0), { from: 1, cells: { tags: null } }, ...keep(2)]), DATA.replace('\t\t\t\ttags: ["a", "b"],\n', ''))
  assert.equal(await set(T, 'WOOD', 'as', keep(0, 1, 2)), DATA)
  assert.equal(await set(T, 'WOOD', 'levels', []), DATA.replace('levels: [1, 2]', 'levels: []'))
})

test('listes : ajouter, retirer, dupliquer, deplacer', async () => {
  const row = { cells: { weight: 3, item: 'AXE' } }
  assert.equal(await set(T, 'WOOD', 'as', [...keep(0, 1, 2), row]), DATA.replace('makeLoot(3),\n', 'makeLoot(3),\n\t\t\t{ weight: 3, item: EItems.AXE },\n'))
  assert.equal(wood(await set(T, 'WOOD', 'as', keep(2, 0))), 'as: [\n\t\t\tmakeLoot(3),\n\t\t\t// le plus courant\n\t\t\t{ weight: 10, item: EItems.SWORD }, // une epee\n\t\t],\n\t\t', 'les commentaires suivent leur ligne')
  assert.equal(wood(await set(T, 'WOOD', 'as', [...keep(0), { from: 0, cells: { weight: 11 } }])), 'as: [\n\t\t\t// le plus courant\n\t\t\t{ weight: 10, item: EItems.SWORD }, // une epee\n\t\t\t{ weight: 11, item: EItems.SWORD },\n\t\t],\n\t\t')
  assert.match(await set(T, 'GOLD', 'as', [...keep(1, 0), row]), /as: \[\{ weight: 2, item: EItems\.SWORD \}, \{ weight: 1, item: EItems\.AXE \}, \{ weight: 3, item: EItems\.AXE \}\], levels/)
  assert.match(await set(T, 'GOLD', 'as', []), /as: \[\], levels/)
  assert.match(await set(T, 'EMPTY', 'names', [{ cells: { value: 'a' } }, { cells: { value: 'b' } }]), /names: \["a", "b"\] \}/)
  assert.match(await set(T, 'EMPTY', 'as', [row]), /as: \[\{ weight: 3, item: EItems\.AXE \}\], levels/)
  assert.match(await set(T, 'WOOD', 'bonus', [{ cells: { ...row.cells, tags: [{ cells: { value: 't' } }] } }]), /names: \[\],\n\t\tbonus: \[\n\t\t\t\{ weight: 3, item: EItems\.AXE, tags: \["t"\] \},\n\t\t\],\n/)
  // un enum pas encore importe l'est ; une variable d'une seule ligne
  assert.equal(await set(`${V}#`, 'POOL', 'value', [row, row]), VARS.replace('"./types";', '"./types";\nimport { EItems } from "./EItems";').replace('A[] = []', 'A[] = [\n\t{ weight: 3, item: EItems.AXE },\n\t{ weight: 3, item: EItems.AXE },\n]'))
  assert.match(await set(`${V}#SHOP`, 'grid', 'value', [{ from: 1, cells: { value: [3, 4] } }, { cells: { value: [5] } }]), /grid: \[\[3, 4\], \[5\]\]/)
})

test('listes : commentaires sans virgule, fins de ligne, ecritures refusees', async () => {
  const odd = (body: string) => ({ ...FILES, [V]: `export const L = [${body}];\n` })
  const run = (body: string, value: unknown) => set(`${V}#`, 'L', 'value', value, odd(body))
  assert.equal(await run('"a", "b", // deux\n\t"c"', keep(1, 0, 2)), 'export const L = [ "b", // deux\n\t"a",\n\t"c"];\n'.replace('[ "b"', '[\n\t"b"'))
  assert.equal(await run('\r\n\t"a", // un\r\n\t"b" // deux\r\n', keep(1, 0)), 'export const L = [\r\n\t"b", // deux\r\n\t"a" // un\r\n];\n')
  await fails(run('"a" /* x */, "b"', keep(1, 0)), /ne sait pas reorganiser/)
  await fails(run('"a", "b"', []), /garde au moins une ligne/)

  await fails(set(T, 'WOOD', 'as', [...keep(0), { from: 1, cells: { item: 'SWORD' } }, ...keep(2)]), /as\[1\]\.item est verrouille/)
  assert.match(await set(T, 'WOOD', 'as', [...keep(0), { from: 1, cells: { item: 'SWORD' } }, ...keep(2)], FILES, { unlock: true }), /\/\/\/ LOCK\n\t\t\t\titem: EItems\.SWORD/)
  await fails(set(T, 'WOOD', 'as', [{ cells: { weight: 1 } }]), /as\[0\]\.item : une valeur est obligatoire/)
  await fails(set(T, 'WOOD', 'as', [{ from: 0, cells: { weight: '1; evil()' } }]), /un nombre est attendu/)
  await fails(set(T, 'WOOD', 'as', [{ from: 0, cells: { item: 'NOPE' } }]), /n'existe pas dans EItems/)
  await fails(set(T, 'WOOD', 'as', [{ from: 9, cells: {} }]), /ligne invalide/)
  await fails(set(T, 'WOOD', 'as', [{ from: 0, cells: { constructor: 1 } }]), /n'existe plus/)
  await fails(set(T, 'WOOD', 'as', 'x'), /une liste est attendue/)
  await fails(set(T, 'WOOD', 'as', null), /obligatoire/)
})

test('listes : un type qui se contient lui-meme ne boucle pas', async () => {
  const files = { ...FILES, [V]: 'import { Tree } from "./types";\nexport const T: Tree[] = [{ n: 1, children: [{ n: 2, children: [] }] }];\n' }
  assert.equal(await set(`${V}#`, 'T', 'value', [{ from: 0, cells: { children: [{ from: 0, cells: { n: 5 } }] } }], files), files[V].replace('n: 2', 'n: 5'))
})
