// Nouveaux membres d'enum depuis le tableur : le membre, sa ligne dans les tableaux, et les autres Record<EnumX, …> qui l'exigent.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEdits, BalancingError, readEdits, readSheet } from '../src/balancing-edit.ts'
import { publicSheet } from '../src/balancing.ts'

const E = 'src/EPet.ts', D = 'src/Pets.data.ts', V = 'src/Pets.variables.ts', O = 'src/Shop.data.ts'
const FILES: Record<string, string> = {
  [E]: 'export enum EPet {\n\tCAT = "Cat",\n\tBIG_DOG = "BigDog", // grand\n}\n',
  'src/ETier.ts': 'export enum ETier { LOW, HIGH }\n',
  [D]: `import { EPet } from "./EPet";
import { ETier } from "./ETier";

interface IPet {
	name: string;
	/// FORMULA PREV(price, 50) * 2
	price: number;
	tier: ETier;
	friend?: EPet;
	model: Model;
	tags: string[];
	bonus?: number;
}

export const PETS: Record<EPet, IPet> = {
	[EPet.CAT]: { name: "Chat", price: 100, tier: ETier.LOW, model: getModel("Cat"), tags: ["a"] },
	/// LOCK
	[EPet.BIG_DOG]: {
		name: "Chien",
		/// MANUAL
		price: 300,
		tier: ETier.HIGH,
		model: getModel("Dog"), // le modele
		tags: ["b", "c"],
		bonus: 2,
	},
};

export const TIERS: Record<ETier, { cost: number; on: boolean; drops: Array<{ n: number }> }> = {
	[ETier.LOW]: {
		cost: 1,
		on: true,
		drops: [],
	},
	[ETier.HIGH]: {
		cost: 2,
		on: false,
		drops: [{ n: 1 }],
	},
};
`,
  [O]: `import { EPet } from "./EPet";
export const PRICES: Record<EPet, number> = { [EPet.CAT]: 5, [EPet.BIG_DOG]: 9 };
export const RARE: Partial<Record<EPet, number>> = {};
`,
  [V]: `import { EPet } from "./EPet";
interface IShop { odds: Record<EPet, number>; list: { w: Record<EPet, { a: number; b?: string }> }[]; some: Partial<Record<EPet, number>> }
export const SHOP: IShop = {
	odds: { [EPet.CAT]: 1, [EPet.BIG_DOG]: 2 },
	list: [
		{ w: { [EPet.CAT]: { a: 1 }, [EPet.BIG_DOG]: { a: 2 } } },
	],
	some: { [EPet.CAT]: 1 },
};
`,
}
const repo = (files: Record<string, string>) => ({ texts: new Map(Object.entries(files).filter(([p]) => /\.(data|variables)\.ts$/.test(p))), paths: new Set(Object.keys(files)), load: async (paths: string[]) => new Map(paths.map((p) => [p, files[p]])) })
const apply = async (edits: unknown[], files = FILES) => { const r = repo(files); return applyEdits(r.texts, r.paths, readEdits(edits), r.load) }
const fails = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => { assert.ok(e instanceof BalancingError, String(e)); assert.match(e.message, re); return true })
const member = (name: string, rows: object[], value?: string) => ({ op: 'member', name, value, rows: rows.map((r) => ({ cells: {}, manual: [], ...r })) })
const PETS = `${D}#PETS`, TIERS = `${D}#TIERS`, PRICES = `${O}#PRICES`, RARE = `${O}#RARE`

test('membre d enum : cree, copie dans son tableau, ajoute partout ou il est exige', async () => {
  const r = await apply([
    { op: 'set', table: PETS, row: 'CAT', col: 'friend', value: 'RED_FOX', old: '' }, // utilise le nouveau membre, meme cite avant lui
    member('RED_FOX', [{ table: PETS, from: 'BIG_DOG', cells: { name: 'Renard', price: 700, tags: [{ from: 1, cells: {} }, { cells: { value: 'd' } }], bonus: null }, manual: ['price'] }, { table: PRICES, from: 'CAT', cells: { value: 12 } }], 'RedFox'),
  ])
  assert.equal(r.changed.get(E), FILES[E].replace('// grand\n', '// grand\n\tRED_FOX = "RedFox",\n'))
  assert.equal(r.changed.get(D), FILES[D].replace('tags: ["a"] }', 'tags: ["a"], friend: EPet.RED_FOX }').replace('\t\tbonus: 2,\n\t},\n', `\t\tbonus: 2,
	},
	[EPet.RED_FOX]: {
		name: "Renard",
		/// MANUAL
		price: 700,
		tier: ETier.HIGH,
		model: getModel("Dog"), // le modele
		tags: ["c", "d"],
	},
`))
  assert.equal(r.changed.get(O), FILES[O].replace('[EPet.BIG_DOG]: 9 }', '[EPet.BIG_DOG]: 9, [EPet.RED_FOX]: 12 }'))
  assert.equal(r.changed.get(V), FILES[V].replace('[EPet.BIG_DOG]: 2 }', '[EPet.BIG_DOG]: 2, [EPet.RED_FOX]: 0 }').replace('{ a: 2 } }', '{ a: 2 }, [EPet.RED_FOX]: { a: 0 } }'))
  assert.deepEqual(r.filled.sort(), ['SHOP.list[0].w.RED_FOX', 'SHOP.odds.RED_FOX'])
  assert.deepEqual(r.sheet.files.flatMap((f) => f.problems), [])
})

test('membre d enum : formule de la colonne suivie ou non dans la nouvelle ligne', async () => {
  const price = async (manual: string[]) => (await apply([member('FOX', [{ table: PETS, from: 'BIG_DOG', cells: {}, manual }, { table: PRICES, from: 'CAT' }], 'Fox')])).sheet.files.flatMap((f) => f.tables).find((t) => t.id === PETS)!.rows.at(-1)!.cells.price
  assert.deepEqual([(await price([])).value, (await price([])).manual], [600, false])
  assert.deepEqual([(await price(['price'])).value, (await price(['price'])).manual], [300, true])
  const from = (await apply([member('FOX', [{ table: PETS, from: 'CAT', cells: { price: 7 }, manual: ['price'] }, { table: PRICES, from: 'CAT' }], 'Fox')])).changed.get(D)!
  assert.match(from, /\/\/\/ MANUAL\n\t+price: 7,/)
})

test('membre d enum : ligne neuve, enum de nombres, tableau vide', async () => {
  const r = await apply([member('TOP', [{ table: TIERS, cells: { cost: 3, on: true, drops: [{ cells: { n: 4 } }] } }])])
  assert.equal(r.changed.get('src/ETier.ts'), 'export enum ETier { LOW, HIGH, TOP }\n')
  assert.ok(r.changed.get(D)!.endsWith('\t[ETier.TOP]: {\n\t\tcost: 3,\n\t\ton: true,\n\t\tdrops: [\n\t\t\t{ n: 4 },\n\t\t],\n\t},\n};\n'))
  const num = async (code: string) => (await apply([member('TOP', [{ table: TIERS, from: 'LOW' }])], { ...FILES, 'src/ETier.ts': code })).changed.get('src/ETier.ts')
  assert.equal(await num('export enum ETier {\r\n\tLOW = 10,\r\n\tHIGH = 5\r\n}\r\n'), 'export enum ETier {\r\n\tLOW = 10,\r\n\tHIGH = 5,\r\n\tTOP = 11\r\n}\r\n')
  assert.equal(await num("export enum ETier { LOW = 'l', HIGH = 'h' }\n"), "export enum ETier { LOW = 'l', HIGH = 'h', TOP = 'TOP' }\n")
  await fails(num('export enum ETier { LOW = 1 << 0, HIGH = 1 << 1 }\n'), /calculees par le code/)

  // un membre qui existe deja : seulement sa ligne ; puis deux nouveaux membres d'un coup
  const some = await apply([member('CAT', [{ table: RARE, cells: { value: 3 } }])])
  assert.deepEqual([...some.changed.keys()], [O])
  assert.match(some.changed.get(O)!, /RARE: .* = \{\n\t\[EPet\.CAT\]: 3,\n\};/)
  const two = await apply([member('A', [{ table: PRICES, cells: { value: 1 } }, { table: PETS, from: 'CAT' }], 'A'), member('B', [{ table: PRICES, cells: { value: 2 } }, { table: PETS, from: 'CAT' }], 'B')])
  assert.match(two.changed.get(E)!, /\tA = "A",\n\tB = "B",\n\}/)
  assert.match(two.changed.get(O)!, /9, \[EPet\.A\]: 1, \[EPet\.B\]: 2 \}/)
})

test('membre d enum : demandes refusees, sans rien ecrire', async () => {
  const row = { table: PRICES, cells: { value: 1 } }
  for (const bad of ['1A', 'A B', 'x = 1, y', '', 'É']) assert.throws(() => readEdits([member(bad, [row])]), /pas un nom possible/)
  assert.throws(() => readEdits([member('A', [])]), /aucune ligne/)
  await fails(apply([member('CAT', [row])]), /a deja une ligne CAT/)
  await fails(apply([member('NEW', [row], 'Cat')]), /deja la valeur de CAT/)
  await fails(apply([member('NEW', [row], ' ')]), /donne-lui une valeur/)
  await fails(apply([member('NEW', [row, { table: TIERS }], 'New')]), /n'est pas un tableau de cet enum/)
  await fails(apply([member('NEW', [{ table: PRICES, cells: { value: '1; x()' } }], 'New')]), /un nombre est attendu/)
  await fails(apply([member('NEW', [{ table: PRICES, from: 'NOPE' }], 'New')]), /n'existe plus/)
  await fails(apply([member('NEW', [row], 'New')]), /PETS\.NEW devient obligatoire.*agent/) // PETS a un champ ecrit par le code, et n'a pas ete rempli
  const quoted = await apply([member('NEW', [row, { table: PETS, from: 'CAT' }], 'a"b\n')])
  assert.match(quoted.changed.get(E)!, /NEW = "a\\"b\\n",/)
})

test('membre d enum : ce que recoit le navigateur', async () => {
  const r = repo(FILES), sheet = publicSheet(await readSheet(r.texts, r.paths, r.load))
  const t = sheet.files.flatMap((f) => f.tables)
  assert.deepEqual(t.find((x) => x.id === PETS)!.keyEnum, { enumName: 'EPet', path: E, options: ['CAT', 'BIG_DOG'], values: ['Cat', 'BigDog'] })
  assert.deepEqual([t.find((x) => x.id === TIERS)!.keyEnum!.values, t.find((x) => x.id === PRICES)!.plain], [[0, 1], true])
  assert.ok(!/"(at|prop|object|start)":/.test(JSON.stringify(sheet)))
})
