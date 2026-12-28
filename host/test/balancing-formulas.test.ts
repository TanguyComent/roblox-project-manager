import assert from 'node:assert/strict'
import { test } from 'node:test'
import { previewPlan, previewRun, previewSpecs, recalc } from '../public/balancing-core.js'
import { applyEdits, BalancingError, readEdits, readSheet } from '../src/balancing-edit.ts'
import type { Formula, Sheet } from '../src/balancing-parse.ts'

const F = 'src/shared/formulas/Chest.formulas.ts'
const FORMULAS = `import { ERarity } from "../data/ERarity";
import { RARITIES } from "shared/data/Rarities.data";
import { GROWTH as growth } from "../Global.variables";

/// UTILITY Prix d'**amelioration**.
/// PREVIEW baseValue=100, level=1..10
export const upgradePrice = (baseValue: number, level: number) =>
	math.floor(baseValue * 3 ** level + 0.5); // arrondi

/// LOCK
export const luck = (rarity: ERarity, bonus = 2): number => RARITIES[rarity].weight * bonus / growth;

export function reward(chest: IChest, vip: boolean): number {
	const base = chest.price * (vip ? 2 : 1);
	const capped = math.clamp(base, 0, 1_000);
	return math.round(capped * 100) / 100 - upgradePrice(1, 1);
}
interface IChest { price: number; model: Model; owner: string }

export const gate = (level: number, rarity: ERarity) => (level >= 5 && rarity !== ERarity.COMMON) || !(level < 50);
`
const FILES: Record<string, string> = {
  'src/shared/data/ERarity.ts': 'export enum ERarity { COMMON = "Common", RARE = "Rare" }\n',
  'src/shared/data/Rarities.data.ts': 'import { ERarity } from "./ERarity";\nexport interface IR { weight: number; label?: string; bonus?: number }\nexport const RARITIES: Record<ERarity, IR> = {\n\t[ERarity.COMMON]: { weight: 10 },\n\t[ERarity.RARE]: { weight: 30, bonus: 4 },\n};\nexport const PART: Partial<Record<ERarity, number>> = { [ERarity.RARE]: 7 };\n',
  'src/shared/Global.variables.ts': 'export const GROWTH = 1.5;\nexport const TAX = 0.1;\nexport const SHOP = { fee: 5 };\nconst HIDDEN = 1;\n',
  'src/server/Secret.variables.ts': 'export const SECRET = 3;\n',
  [F]: FORMULAS,
}
function repo(files: Record<string, string>) {
  const texts = new Map(Object.entries(files).filter(([p]) => /\.(data|variables|formulas)\.ts$/.test(p)))
  return { texts, paths: new Set(Object.keys(files)), load: async (paths: string[]) => new Map(paths.map((p) => [p, files[p]])) }
}
const read = async (files = FILES) => { const r = repo(files); return readSheet(r.texts, r.paths, r.load) }
const apply = async (edits: unknown[], files = FILES) => { const r = repo(files); return applyEdits(r.texts, r.paths, readEdits(edits), r.load) }
const fileOf = (s: Sheet) => s.files.find((f) => f.path === F)!
const get = (s: Sheet, name: string): Formula => fileOf(s).formulas.find((f) => f.name === name)!
/** Modifie une formule du depot d'essai ; renvoie le nouveau code du fichier. */
async function edit(name: string, formula: string, part = '', more = {}, files = FILES) {
  const old = get(await read(files), name).parts.find((p) => p.name === part)!.text
  return apply([{ op: 'gameFormula', id: `${F}#${name}`, part, formula, old, ...more }], files)
}
const fails = (p: Promise<unknown>, re: RegExp, status = 400) => assert.rejects(p, (e: unknown) => { assert.ok(e instanceof BalancingError, String(e)); assert.match(e.message, re); assert.equal(e.status, status); return true })

test('formules de jeu : lecture dans la syntaxe du tableur', async () => {
  const s = await read()
  assert.deepEqual(fileOf(s).problems, [])
  const show = (n: string) => get(s, n).parts.map((p) => `${p.name}=${p.formula}`)
  assert.deepEqual(show('upgradePrice'), ['=FLOOR(baseValue * 3 ^ level + 0.5)'])
  assert.deepEqual(show('luck'), ['=RARITIES[rarity].weight * bonus / GROWTH'])
  assert.deepEqual(show('reward'), ['base=chest.price * IF(vip, 2, 1)', 'capped=CLAMP(base, 0, 1000)', '=ROUND(capped, 2) - upgradePrice(1, 1)'])
  assert.deepEqual(show('gate'), ['=OR(AND(level >= 5, rarity <> ERarity.COMMON), NOT(level < 50))'])
  const u = get(s, 'upgradePrice')
  assert.deepEqual([u.help, u.preview, u.locked, get(s, 'luck').locked], ["Prix d'**amelioration**.", 'baseValue=100, level=1..10', false, true])
  assert.deepEqual(get(s, 'luck').inputs.map((i) => [i.key, i.type.kind, i.value]), [['rarity', 'enum', undefined], ['bonus', 'number', 2]])
  assert.deepEqual(get(s, 'reward').inputs.map((i) => i.key), ['chest.price', 'chest.owner', 'vip'])

  const calc = recalc(s), run = (n: string, args: object) => calc.run(`${F}#${n}`, args as Record<string, unknown>).value
  assert.equal(run('upgradePrice', { baseValue: 100, level: 2 }), 900)
  assert.equal(run('luck', { rarity: 'RARE', bonus: 2 }), 40)
  assert.equal(run('reward', { 'chest.price': 12.345, vip: true }), 21.69)
  assert.equal(run('reward', { 'chest.price': 900, vip: true }), 997)
  assert.deepEqual([run('gate', { level: 5, rarity: 'COMMON' }), run('gate', { level: 5, rarity: 'RARE' })], [false, true])
})

test('formules de jeu : ce qui n est pas lisible affiche un message', async () => {
  const messages = async (code: string) => fileOf(await read({ ...FILES, [F]: `import { ERarity } from "../data/ERarity";\n${code}` })).problems.map((p) => `${p.line} ${p.message}`).join('\n')
  assert.match(await messages('export const a = (n: number) => { let x = 0; for (;;) {} };'), /^2 a : une formule est une seule expression/)
  assert.match(await messages('export const a = (n: number) => n * math.random();'), /math\.random\(\) » n'est pas lisible/)
  assert.match(await messages('const B = 2;\nexport const a = (n: number) => n * B;'), /B \(ni un parametre[\s\S]*B : un fichier \.formulas\.ts ne contient que des formules/)
  assert.match(await messages('export const a = (n?: number) => 1;'), /valeur par defaut/)
  assert.match(await messages('export const a = (p: Player) => p.level * 2;'), /p\.level n'est ni un nombre/)
  assert.match(await messages('export const a = (v: OnoeNum) => v.mul(2);'), /v\.mul\(2\) » n'est pas lisible/)
  assert.match(await messages(''), /Aucune formule lisible/)
  const s = await read({ 'src/chest-formulas.ts': 'export const a = 1' })
  assert.match(s.files[0].problems[0].message, /Chest\.formulas\.ts/)
})

test('formules de jeu : seul le morceau change est reecrit', async () => {
  const line = async (name: string, formula: string, part = '', more = {}) => {
    const next = (await edit(name, formula, part, more)).changed.get(F)!
    const a = FORMULAS.split('\n')
    return next.split('\n').filter((l) => !a.includes(l)).map((l) => l.trim())
  }
  assert.deepEqual(await line('upgradePrice', 'FLOOR(baseValue * 2.5 ^ level + 0.5)'), ['math.floor(baseValue * 2.5 ** level + 0.5); // arrondi'])
  assert.deepEqual(await line('upgradePrice', '= baseValue * (level + 1) ^ 2'), ['baseValue * (level + 1) ** 2; // arrondi'])
  assert.deepEqual(await line('upgradePrice', 'ROUND(-(baseValue ^ 2) / level, -2)'), ['math.round(-(baseValue ** 2) / level / 100) * 100; // arrondi'])
  assert.deepEqual(await line('upgradePrice', 'IF(AND(level > 5, baseValue <> 0), MIN(baseValue, 10), 1) * 2'), ['(level > 5 && baseValue !== 0 ? math.min(baseValue, 10) : 1) * 2; // arrondi'])
  assert.deepEqual(await line('reward', 'CLAMP(base, 0, 5000)', 'capped'), ['const capped = math.clamp(base, 0, 5000);'])
  assert.deepEqual(await line('reward', 'chest.price * IF(vip, 3, 1)', 'base'), ['const base = chest.price * (vip ? 3 : 1);'])
  assert.deepEqual(await line('gate', 'OR(AND(level >= 8, rarity = "RARE"), NOT(level < 50))'), ['export const gate = (level: number, rarity: ERarity) => (level >= 8 && rarity === ERarity.RARE) || !(level < 50);'])
  assert.deepEqual(await line('luck', 'RARITIES[rarity].weight * bonus / GROWTH + 1', '', { unlock: true }), ['export const luck = (rarity: ERarity, bonus = 2): number => RARITIES[rarity].weight * bonus / growth + 1;'])
})

test('formules de jeu : imports ajoutes au besoin', async () => {
  const next = async (formula: string, files = FILES) => (await edit('upgradePrice', formula, '', {}, files)).changed.get(F)!
  assert.match(await next('baseValue * GROWTH ^ level * (1 + TAX) + SHOP.fee'), /import \{ GROWTH as growth, TAX, SHOP \} from "\.\.\/Global\.variables";[\s\S]*baseValue \* growth \*\* level \* \(1 \+ TAX\) \+ SHOP\.fee;/)
  assert.match(await next('baseValue * RARITIES.RARE.weight'), /baseValue \* RARITIES\[ERarity\.RARE\]\.weight;/)
  assert.match(await next('baseValue * RARITIES.RARE.bonus + PART.RARE'), /import \{ RARITIES, PART \}[\s\S]*RARITIES\[ERarity\.RARE\]\.bonus! \+ PART\[ERarity\.RARE\]!;/)
  assert.match(await next('luck("RARE") + level').catch((e) => String(e)), /rarity n'est pas du bon type/)
  assert.match(await next('luck(ERarity.RARE) + level'), /luck\(ERarity\.RARE\) \+ level;/)
  const bare = { ...FILES, [F]: 'export const upgradePrice = (baseValue: number, level: number) => baseValue;\r\n' }
  assert.match(await next('baseValue * TAX + GROWTH * TAX + RARITIES.RARE.weight', bare), /^import \{ TAX, GROWTH \} from "\.\.\/Global\.variables";\r\nimport \{ ERarity \} from "\.\.\/data\/ERarity";\r\nimport \{ RARITIES \} from "\.\.\/data\/Rarities\.data";\r\nexport/)
  assert.equal(await next('baseValue * TAX', bare), 'import { TAX } from "../Global.variables";\r\nexport const upgradePrice = (baseValue: number, level: number) => baseValue * TAX;\r\n')
})

test('formules de jeu : tous les champs d un parametre objet, facultatifs compris', async () => {
  const code = (body: string) => `import { ERarity } from "../data/ERarity";
interface IChest { price: number; level: number; rarity: ERarity; bonus?: number; stats?: { luck: number }; model: Model }
export const value = (chest: IChest, extra: number) => ${body};
`
  const files = (body: string) => ({ ...FILES, [F]: code(body) })
  const to = async (formula: string, body = 'chest.price') => (await edit('value', formula, '', {}, files(body))).changed.get(F)!
  const g = get(await read(files('chest.price')), 'value')
  assert.deepEqual(g.inputs.map((i) => i.key), ['chest.price', 'chest.level', 'chest.rarity', 'chest.bonus', 'chest.stats.luck', 'extra'])
  assert.equal(await to('chest.price * chest.level + extra'), code('chest.price * chest.level + extra'))
  assert.equal(await to('IF(chest.rarity = "RARE", chest.level, 1)'), code('chest.rarity === ERarity.RARE ? chest.level : 1'))
  assert.equal(await to('chest.price * DEFAULT(chest.bonus, 1)'), code('chest.price * (chest.bonus ?? 1)'))
  assert.equal(await to('chest.price + chest.bonus * 2', 'chest.price * chest.bonus!'), code('chest.price + chest.bonus! * 2'))
  assert.equal(await to('chest.price * DEFAULT(chest.bonus, 3)', 'chest.price * (chest.bonus ?? 1)'), code('chest.price * (chest.bonus ?? 3)'))
  await fails(to('chest.price * chest.bonus'), /peut etre absent : ecris DEFAULT\(chest\.bonus, valeur\)/)
  await fails(to('chest.price * chest.bonus', 'chest.price * (chest.bonus ?? 1)'), /peut etre absent/)
  await fails(to('chest.stats.luck'), /objet qui peut etre absent/)
  await fails(to('chest.model'), /pas utilisable/)
  assert.match(await to('DEFAULT(PART[chest.rarity], 0) + DEFAULT(RARITIES[chest.rarity].bonus, 2)'), /=> \(PART\[chest\.rarity\] \?\? 0\) \+ \(RARITIES\[chest\.rarity\]\.bonus \?\? 2\);/)

  // seules les entrees lues ont un essai ; l'ancienne version reste calculable
  const s = await read(files('chest.level * (chest.bonus ?? 5)')), f = get(s, 'value'), specs = previewSpecs(f)
  assert.deepEqual([specs['chest.level'], specs['chest.price']], ['1..10', '1'])
  const plan = previewPlan(f, { ...specs, 'chest.bonus': 'vide' })
  assert.deepEqual([plan.x!.key, plan.series.length, previewRun(recalc(s), f, plan)[1][0].value], ['chest.level', 1, 10])
  assert.equal(plan.series[0].args.extra, 1)
})

test('formules de jeu : refus, verrou, conflit, essais', async () => {
  await fails(edit('upgradePrice', 'baseValue * niveau'), /nom inconnu : niveau/)
  await fails(edit('upgradePrice', 'baseValue * SECRET'), /cote server/)
  await fails(edit('upgradePrice', 'baseValue * HIDDEN'), /pas exporte/)
  await fails(edit('upgradePrice', 'level > 3'), /meme type/)
  await fails(edit('upgradePrice', 'IF(level, 1, 2)'), /il faut une condition/)
  await fails(edit('upgradePrice', 'SUM(level)'), /que dans un tableau/)
  await fails(edit('upgradePrice', 'upgradePrice(1, 2)'), /elle-meme/)
  await fails(edit('upgradePrice', 'baseValue / 0'), /division par zero/)
  await fails(edit('reward', 'capped * 2', 'base'), /calcule plus bas/)
  await fails(edit('gate', 'level = rarity'), /on ne compare pas/)
  await fails(edit('luck', 'bonus'), /verrouille/)
  await fails(apply([{ op: 'gameFormula', id: `${F}#upgradePrice`, part: '', formula: '1', old: 'autre' }]), /a change/, 409)
  const p = await apply([{ op: 'preview', id: `${F}#gate`, text: 'level=1..60/5,\n rarity=*' }])
  assert.match(p.changed.get(F)!, /\/\/\/ PREVIEW level=1\.\.60\/5, rarity=\*\nexport const gate/)
  assert.equal((await apply([{ op: 'preview', id: `${F}#upgradePrice`, text: '' }])).changed.get(F), FORMULAS.replace(/\/\/\/ PREVIEW.*\n/, ''))

  const s = p.sheet, calc = recalc(s), g = get(s, 'gate')
  const plan = previewPlan(g, previewSpecs(g))
  assert.deepEqual([plan.x!.key, plan.x!.values.length, plan.series.map((x) => x.label)], ['level', 12, ['rarity = COMMON', 'rarity = RARE']])
  assert.deepEqual(previewRun(calc, g, plan)[1].map((x) => x.value), [false, true])
  const luck = get(s, 'luck')
  assert.deepEqual(previewSpecs(luck), { rarity: 'COMMON', bonus: '2' })
  assert.throws(() => previewPlan(luck, { rarity: 'NOPE', bonus: '1' }), /valeur possible/)
  assert.throws(() => previewPlan(luck, { rarity: '*', bonus: '1..5000/1' }), /200 points/)
  assert.deepEqual(previewPlan(luck, { rarity: 'RARE', bonus: '0..1' }).x!.values.length, 21)
})

test('une formule de tableau peut appeler une formule de jeu, et suit ses changements', async () => {
  const id = 'src/shared/data/Rarities.data.ts#RARITIES'
  const a = await apply([{ op: 'columnFormula', table: id, col: 'bonus', formula: 'upgradePrice(weight, 2)' }])
  const text = a.changed.get('src/shared/data/Rarities.data.ts')!
  assert.match(text, /weight: 10, bonus: 90 \}[\s\S]*weight: 30, bonus: 270 \}/)
  const b = await edit('upgradePrice', 'baseValue * level', '', {}, { ...FILES, 'src/shared/data/Rarities.data.ts': text })
  assert.match(b.changed.get('src/shared/data/Rarities.data.ts')!, /bonus: 20 \}[\s\S]*bonus: 60 \}/)
  await fails(apply([{ op: 'columnFormula', table: id, col: 'bonus', formula: 'FOO(weight)' }]), /fonction inconnue : FOO/)
})
