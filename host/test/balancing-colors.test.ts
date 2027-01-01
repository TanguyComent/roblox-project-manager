// Couleurs du tableur de balancing : un Color3 ecrit en clair se lit « #rrggbb » et se modifie sans toucher au reste.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recalc } from '../public/balancing-core.js'
import { applyEdits, BalancingError, readEdits, readSheet } from '../src/balancing-edit.ts'

const E = 'src/ERarity.ts', D = 'src/Rarity.data.ts', V = 'src/Ui.variables.ts'
const FILES: Record<string, string> = {
  [E]: 'export enum ERarity { COMMON = "Common", RARE = "Rare", EPIC = "Epic", MYTHIC = "Mythic" }\n',
  [D]: `import { ERarity } from "./ERarity";
interface IRarity { weight: number; color: Color3; glow?: Color3; steps: Color3[] }
export const RARITIES: Record<ERarity, IRarity> = {
	[ERarity.COMMON]: { weight: 10, color: Color3.fromRGB(200, 200, 200), steps: [] },
	[ERarity.RARE]: { weight: 5, color: Color3.fromHex("#0AF"), glow: new Color3(1, 0.5, 0), steps: [Color3.fromRGB(1, 2, 3), new Color3()] },
	[ERarity.EPIC]: { weight: 1, color: Color3.fromHSV(0.5, 1, 1), glow: Color3.fromRGB(300, -5, 25 * 2), steps: [] },
	[ERarity.MYTHIC]: { weight: 1, color: PALETTE.gold, glow: Color3.fromRGB(level, 0, 0), steps: [] },
};
`,
  [V]: 'export const MAIN = Color3.fromRGB(16, 32, 48);\nexport const UI = { back: new Color3(0, 0, 0), size: 4 };\n',
}
const repo = (files: Record<string, string>) => ({ texts: new Map(Object.entries(files).filter(([p]) => /\.(data|variables)\.ts$/.test(p))), paths: new Set(Object.keys(files)), load: async (paths: string[]) => new Map(paths.map((p) => [p, files[p]])) })
const read = async () => { const r = repo(FILES); return (await readSheet(r.texts, r.paths, r.load)) }
const apply = async (edits: unknown[]) => { const r = repo(FILES); return applyEdits(r.texts, r.paths, readEdits(edits), r.load) }
const fails = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => { assert.ok(e instanceof BalancingError, String(e)); assert.match(e.message, re); return true })
const T = `${D}#RARITIES`

test('couleurs : lecture de toutes les ecritures', async () => {
  const s = await read(), [t] = s.files[0].tables
  assert.deepEqual(s.files.flatMap((f) => f.problems), [])
  assert.deepEqual(t.columns.map((c) => [c.key, c.type.kind]), [['weight', 'number'], ['color', 'color'], ['glow', 'color'], ['steps', 'list']])
  assert.deepEqual(t.rows.map((r) => [r.cells.color.kind, r.cells.color.value, r.cells.glow.kind, r.cells.glow.value]), [
    ['color', '#c8c8c8', 'empty', undefined], ['color', '#00aaff', 'color', '#ff8000'], ['color', '#00ffff', 'color', '#ff0032'], ['code', undefined, 'code', undefined],
  ])
  assert.deepEqual(t.rows[1].cells.steps.items!.map((r) => r.cells.value.value), ['#010203', '#000000'])
  assert.deepEqual(s.files[1].tables.flatMap((x) => x.rows.map((r) => [r.key, r.cells.value.kind, r.cells.value.value])), [['MAIN', 'color', '#102030'], ['back', 'color', '#000000'], ['size', 'number', 4]])
  assert.doesNotThrow(() => recalc(s))
})

test('couleurs : ecriture', async () => {
  const cell = async (row: string, col: string, table = T) => (await read()).files.flatMap((f) => f.tables).find((t) => t.id === table)!.rows.find((r) => r.key === row)!.cells[col].text
  const set = async (row: string, col: string, value: unknown, table = T) => (await apply([{ op: 'set', table, row, col, value, old: await cell(row, col, table) }])).changed.get(table.split('#')[0])
  assert.equal(await set('COMMON', 'color', '#ff8800'), FILES[D].replace('fromRGB(200, 200, 200)', 'fromRGB(255, 136, 0)'))
  assert.equal(await set('RARE', 'color', '#FF8800'), FILES[D].replace('"#0AF"', '"#ff8800"'))
  assert.equal(await set('RARE', 'glow', '#010203'), FILES[D].replace('new Color3(1, 0.5, 0)', 'Color3.fromRGB(1, 2, 3)'))
  assert.equal(await set('COMMON', 'glow', '#000000'), FILES[D].replace('200), steps: []', '200), steps: [], glow: Color3.fromRGB(0, 0, 0)'))
  assert.equal(await set('RARE', 'glow', null), FILES[D].replace('glow: new Color3(1, 0.5, 0), ', ''))
  assert.equal(await set('RARE', 'steps', [{ from: 0, cells: {} }, { cells: { value: '#ffffff' } }]), FILES[D].replace('new Color3()]', 'Color3.fromRGB(255, 255, 255)]'))
  assert.equal(await set('MAIN', 'value', '#ffffff', `${V}#`), FILES[V].replace('16, 32, 48', '255, 255, 255'))
  for (const bad of ['red', '#12', '#12345g', 'x"); evil("', 5]) await fails(set('RARE', 'color', bad), /une couleur #rrggbb est attendue/)
  await fails(set('MYTHIC', 'color', '#ffffff'), /calculee par le code/)
  const added = await apply([{ op: 'member', name: 'GOD', value: 'God', rows: [{ table: T, from: 'RARE', cells: { color: '#ffd700' }, manual: [] }] }])
  assert.match(added.changed.get(D)!, /\[ERarity\.GOD\]: \{ weight: 5, color: Color3\.fromHex\("#ffd700"\), glow: new Color3\(1, 0\.5, 0\)/)
})
