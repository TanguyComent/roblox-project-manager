import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acquire, setLimitSource, usage } from '../src/limits.ts'

test('limites : les instances en trop attendent, une annulation libere la file', async () => {
  setLimitSource((r) => (r === 'blender' ? 2 : 1))
  const sig = new AbortController().signal
  const a = await acquire('blender', sig)
  const b = await acquire('blender', sig)
  let waited = false
  let third = false
  const c = acquire('blender', sig, () => { waited = true }).then((r) => { third = true; return r })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(waited && !third && usage('blender').waiting === 1)
  assert.equal(usage('studio').active, 0, 'les ressources sont independantes')
  a()
  const rc = await c
  assert.ok(third)
  const ab = new AbortController()
  const d = acquire('blender', ab.signal)
  ab.abort()
  await assert.rejects(d, /Annule/)
  assert.equal(usage('blender').waiting, 0)
  b(); b(); rc()
  assert.equal(usage('blender').active, 0, 'rendre deux fois ne compte qu une fois')
})
