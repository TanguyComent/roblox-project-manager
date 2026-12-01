import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TEMPLATE_FILE, placeTools, type PlacesApi } from '../src/place-tools.ts'
import { createStudio, studioUrl, type Studio } from '../src/studio.ts'

const place = (tag: string) => Buffer.concat([Buffer.from('<roblox!'), Buffer.from(tag)])
const LEASED = { placeId: '9100000003', universeId: '3828411582', label: 'Bench 1', source: 'develop', status: 'published' }

function setup(o: { open?: boolean; snapshot?: Buffer | null; leaseStatus?: string; publishFails?: boolean; studioFails?: boolean; alsoOpen?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-places-'))
  const calls: string[] = []
  const sent: (Buffer | null)[] = []
  const api: PlacesApi = {
    async lease(t) { calls.push('lease'); sent.push(t); return { ...LEASED, source: t ? 'template' : 'develop', status: o.leaseStatus ?? 'published' } },
    async snapshot() { calls.push('snapshot'); return o.snapshot ?? null },
    async release(state) {
      calls.push(`release ${state}`)
      return { released: { label: 'Bench 1', placeId: '9100000003' }, state, ...(state === 'testing' ? (o.publishFails ? { published: false, error: 'Server is busy' } : { published: true, version: '12' }) : {}) }
    },
    async mark3d() { calls.push('mark3d') },
  }
  const studio: Studio = {
    async open(p, u) { calls.push(`studio open ${p} ${u}`); if (o.studioFails) throw new Error("Studio n'est pas pret apres 180 s."); return { instanceId: 'inst-1', alsoOpen: o.alsoOpen ?? 0 } },
    async close(p) { calls.push(`studio close ${p}`); return 1 },
  }
  const open = o.open ?? true
  const places = placeTools({ ctx: { signal: new AbortController().signal, event: () => {} }, api, studio, project: () => ({ open, dir: open ? dir : null }) })
  const run = async (args: Record<string, unknown>) => { const r = await places.tools[0].run(args, new AbortController().signal); return { text: (r.content[0] as { text: string }).text, error: !!r.isError } }
  return { dir, calls, sent, run, places }
}

test('lease : DEVELOP ou Template.rbxl de la branche, Studio ouvert sur la place (une seule fois)', async () => {
  const t = setup()
  const r = await t.run({ action: 'lease' })
  assert.equal(t.sent[0], null)
  assert.match(r.text, /« Bench 1 » reservee, partie de DEVELOP/)
  assert.match(r.text, /Studio est ouvert et PRET sur cette place/)
  assert.equal(t.places.instance(), 'inst-1')
  assert.deepEqual(t.calls, ['lease', 'studio open 9100000003 3828411582'])
  await t.run({ action: 'lease' })
  assert.equal(t.calls.filter((c) => c.startsWith('studio open')).length, 1, 'deja ouvert pendant ce tour')

  const u = setup()
  writeFileSync(join(u.dir, TEMPLATE_FILE), place('decor'))
  assert.match((await u.run({ action: 'lease' })).text, /partie de ton Template\.rbxl/)
  assert.deepEqual(u.sent[0], place('decor'))
  assert.match((await setup({ leaseStatus: 'resumed' }).run({ action: 'lease' })).text, /Tu reprends ta place en test/)
})

test('release : Studio ferme d\'office, puis place rendue ou mise en test (publiee)', async () => {
  const t = setup()
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release' })
  assert.deepEqual(t.calls.slice(2), ['snapshot', 'studio close 9100000003', 'release available'])
  assert.match(r.text, /liberee : elle est de nouveau disponible\.\nStudio ferme/)

  const u = setup()
  await u.run({ action: 'lease' })
  const r2 = await u.run({ action: 'release', test: true })
  assert.deepEqual(u.calls.slice(2), ['snapshot', 'studio close 9100000003', 'release testing'])
  assert.match(r2.text, /mise en TEST : sa derniere sauvegarde est publiee \(version 12\)/)
  const v = setup({ publishFails: true })
  await v.run({ action: 'lease' })
  assert.match((await v.run({ action: 'release', test: true })).text, /publication a echoue : Server is busy/)
})

test('release d\'un chat 3D : Template.rbxl ecrit ; sans branche ouverte, rien n\'est ferme ni libere', async () => {
  const t = setup({ snapshot: place('etat 3D') })
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release' })
  assert.deepEqual(readFileSync(join(t.dir, TEMPLATE_FILE)), place('etat 3D'))
  assert.match(r.text, /Etat 3D de la place ecrit dans .*Template\.rbxl/)

  const u = setup({ open: false, snapshot: place('etat 3D') })
  await u.run({ action: 'lease' })
  const r2 = await u.run({ action: 'release' })
  assert.equal(r2.error, true)
  assert.match(r2.text, /open_branch/)
  assert.deepEqual(u.calls.slice(2), ['snapshot'], 'Studio reste ouvert, la place reste en travail')
})

test('fin de tour : une place encore en travail est liberee ; rien a faire sinon', async () => {
  const t = setup()
  await t.places.finish()
  assert.deepEqual(t.calls, [])
  await t.run({ action: 'lease' })
  await t.places.finish()
  assert.deepEqual(t.calls.slice(2), ['snapshot', 'studio close 9100000003', 'release available'])
  await t.places.finish()
  assert.equal(t.calls.length, 5, 'deja liberee')

  const u = setup()
  await u.run({ action: 'lease' })
  await u.run({ action: 'release', test: true })
  await u.places.finish()
  assert.equal(u.calls.filter((c) => c.startsWith('release')).length, 1, 'une place en test n\'est pas rendue en fin de tour')
})

test('mark_3d et action inconnue', async () => {
  const t = setup()
  assert.match((await t.run({ action: 'mark_3d' })).text, /Modifications 3D/)
  assert.deepEqual(t.calls, ['mark3d'])
  assert.equal((await t.run({ action: 'autre' })).error, true)
})

test('lease : Studio jamais pret, la place est rendue ; un Studio deja ouvert sur la place est signale', async () => {
  const t = setup({ studioFails: true })
  const r = await t.run({ action: 'lease' })
  assert.equal(r.error, true)
  assert.match(r.text, /Reservation annulee : Studio n'est pas pret .* La place a ete rendue/)
  assert.deepEqual(t.calls, ['lease', 'studio open 9100000003 3828411582', 'release available'])
  assert.equal(t.places.instance(), null)
  await t.places.finish()
  assert.equal(t.calls.length, 3, 'rien a liberer en fin de tour')
  assert.match((await setup({ alsoOpen: 1 }).run({ action: 'lease' })).text, /1 autre\(s\) Studio deja ouvert/)
})

test("release : l'instance n'est plus utilisable par les outils Studio", async () => {
  const t = setup()
  await t.run({ action: 'lease' })
  await t.run({ action: 'release' })
  assert.equal(t.places.instance(), null)
})
