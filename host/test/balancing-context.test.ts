import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BALANCING_GUIDE } from '../../worker/src/balancing-context.ts'
import { FUNCTIONS, previewPlan, previewRun, previewSpecs, recalc } from '../public/balancing-core.js'
import { readSheet } from '../src/balancing-edit.ts'

test('conventions donnees aux agents : l\'exemple est lu sans erreur par le tableur, et ses resultats sont justes', async () => {
  const files = new Map([...BALANCING_GUIDE.matchAll(/```ts (\S+)\n([\s\S]*?)```/g)].map((m) => [`src/shared/${m[1]}`, m[2]]))
  assert.equal(files.size, 3)
  const sheet = await readSheet(files, new Set(files.keys()), async () => new Map())
  assert.deepEqual(sheet.files.flatMap((f) => f.problems), [])
  const calc = recalc(sheet)
  const weapons = sheet.files.flatMap((f) => f.tables).find((t) => t.name === 'WEAPONS')!
  assert.deepEqual(weapons.rows.map((r) => r.cells.price.value), [75, 113, 500])
  for (const r of ['SWORD', 'AXE']) assert.equal(calc.result(weapons.id, r, 'price')?.value, weapons.rows.find((x) => x.key === r)!.cells.price.value)
  assert.equal(calc.result(weapons.id, 'HAMMER', 'price'), undefined, 'MANUAL')
  assert.equal(calc.analysis(weapons.id, 0, 'SWORD').value, 20)
  assert.deepEqual(weapons.columns.map((c) => [c.key, c.locked, !!c.help]), [['damage', false, true], ['cooldown', false, true], ['price', false, true], ['swingTime', true, true]])
  const f = sheet.files.flatMap((x) => x.formulas)[0], plan = previewPlan(f, previewSpecs(f))
  assert.deepEqual([plan.x?.key, plan.series.length], ['strength', 2])
  assert.ok(previewRun(calc, f, plan).flat().every((r) => typeof r.value === 'number'))
  assert.equal(calc.run(f.id, { weapon: 'SWORD', strength: 50, critical: true }).value, 30)
  for (const name of [...FUNCTIONS, 'LOCK', 'MANUAL', 'UTILITY', 'FORMULA', 'ANALYSIS', 'PREVIEW']) assert.match(BALANCING_GUIDE, new RegExp(`\\b${name}\\b`))
})
