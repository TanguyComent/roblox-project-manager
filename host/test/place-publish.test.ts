import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { publishLastSaved } from '../src/place-publish.ts'
import { createRobloxClient, RobloxError, type PlaceOperation, type RobloxClient } from '../src/roblox.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

const PLACE = Buffer.concat([Buffer.from('<roblox!'), Buffer.from([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), Buffer.from('contenu de la place')])

// --- client Open Cloud -------------------------------------------------------------------------------------------------------------
function cdnFetch(body: Buffer, opts: { location?: string; assetTypeId?: number; deliveryStatus?: number } = {}) {
  const calls: { url: string; method: string; key?: string; body?: unknown }[] = []
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', key: (init.headers as Record<string, string> | undefined)?.['x-api-key'], body: init.body })
    if (url.startsWith('https://apis.roblox.com/asset-delivery-api/v1/assetId/')) {
      if (opts.deliveryStatus) return new Response(JSON.stringify({ message: 'Forbidden' }), { status: opts.deliveryStatus })
      return new Response(JSON.stringify({ location: opts.location ?? 'https://fts.rbxcdn.com/v2/sc4/abc?encoding=zstd', assetTypeId: opts.assetTypeId ?? 9 }))
    }
    if (url.startsWith('https://fts.rbxcdn.com/')) return new Response(new Uint8Array(body), { headers: { 'content-encoding': 'zstd' } })
    if (url === 'https://apis.roblox.com/assets/v1/assets/4242' && init.method === 'PATCH') return new Response(JSON.stringify({ path: 'operations/op-1' }))
    if (url === 'https://apis.roblox.com/assets/v1/operations/op-1') return new Response(JSON.stringify({ path: 'operations/op-1', done: true, response: { path: 'assets/4242', revisionId: '57', isPublished: true } }))
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  return { client: createRobloxClient({ fetchImpl }), calls }
}

test('downloadPlace : suit le lien du CDN et decompresse le zstd', async () => {
  const { client: rb, calls } = cdnFetch(zstdCompressSync(PLACE))
  const data = await rb.downloadPlace('cle', '4242')
  assert.deepEqual(data, PLACE)
  assert.equal(calls[0].url, 'https://apis.roblox.com/asset-delivery-api/v1/assetId/4242')
  assert.equal(calls[0].key, 'cle')
  assert.equal(calls[1].key, undefined, 'la cle ne part pas vers le CDN')
})

test('downloadPlace : fichier deja decompresse accepte, refus sinon', async () => {
  assert.deepEqual(await cdnFetch(PLACE).client.downloadPlace('cle', '4242'), PLACE)
  await assert.rejects(cdnFetch(Buffer.from('pas une place')).client.downloadPlace('cle', '4242'), /pas un fichier de place/)
  await assert.rejects(cdnFetch(PLACE, { assetTypeId: 10 }).client.downloadPlace('cle', '4242'), /n'est pas une place/)
  await assert.rejects(cdnFetch(PLACE, { location: 'https://evil.example.com/x' }).client.downloadPlace('cle', '4242'), /pas renvoye de lien/)
  await assert.rejects(cdnFetch(PLACE, { deliveryStatus: 403 }).client.downloadPlace('cle', '4242'), /legacy-asset:manage/)
  await assert.rejects(cdnFetch(PLACE).client.downloadPlace('cle', '12abc'), /Place invalide/)
})

test('publishPlace : PATCH de l\'API Assets avec published=true, puis suivi de l\'operation', async () => {
  const { client: rb, calls } = cdnFetch(PLACE)
  assert.deepEqual(await rb.publishPlace('cle', '4242', PLACE), { operationId: 'op-1' })
  const sent = calls.at(-1)!
  assert.equal(sent.method, 'PATCH')
  assert.equal(sent.key, 'cle')
  const form = sent.body as FormData
  assert.deepEqual(JSON.parse(String(form.get('request'))), { assetId: 4242, assetType: 'Place', published: true })
  const file = form.get('fileContent') as File
  assert.equal(file.name, 'place.rbxl')
  assert.equal(file.type, 'application/octet-stream')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PLACE)
  assert.deepEqual(await rb.getPlaceOperation('cle', 'op-1'), { done: true, version: '57', published: true, error: null })
})

// --- enchainement ------------------------------------------------------------------------------------------------------------------
type PlaceClient = Pick<RobloxClient, 'downloadPlace' | 'publishPlace' | 'getPlaceOperation'>
function fakePlaces(ops: (PlaceOperation | Error)[], opts: { download?: Error; publish?: Error } = {}) {
  const log: string[] = []
  const c: PlaceClient = {
    async downloadPlace(_k, placeId) { log.push(`download ${placeId}`); if (opts.download) throw opts.download; return PLACE },
    async publishPlace(_k, placeId, data) { log.push(`publish ${placeId} ${data.length}`); if (opts.publish) throw opts.publish; return { operationId: 'op' } },
    async getPlaceOperation() { log.push('poll'); const o = ops.shift() ?? { done: false, version: null, published: false, error: null }; if (o instanceof Error) throw o; return o },
  }
  return { c, log }
}
const noSleep = { sleep: async () => {} }

test('publishLastSaved : publie le fichier recupere et attend la fin de l\'operation', async () => {
  const { c, log } = fakePlaces([{ done: false, version: null, published: false, error: null }, new RobloxError('panne', 503), { done: true, version: '12', published: true, error: null }])
  assert.deepEqual(await publishLastSaved(c, 'cle', '4242', noSleep), { status: 'published', version: '12' })
  assert.deepEqual(log, ['download 4242', `publish 4242 ${PLACE.length}`, 'poll', 'poll', 'poll'])
})

test('publishLastSaved : echecs et operation trop longue', async () => {
  assert.match((await publishLastSaved(fakePlaces([], { download: new RobloxError('acces refuse', 403) }).c, 'k', '1', noSleep) as { error: string }).error, /recuperation .* acces refuse/)
  const refused = await publishLastSaved(fakePlaces([], { publish: new RobloxError('acces refuse', 403) }).c, 'k', '1', noSleep) as { error: string }
  assert.match(refused.error, /publication refusee .* groupe/)
  assert.match((await publishLastSaved(fakePlaces([{ done: true, version: '3', published: false, error: null }]).c, 'k', '1', noSleep) as { error: string }).error, /version 3 sans la publier/)
  assert.match((await publishLastSaved(fakePlaces([{ done: false, version: null, published: false, error: 'fichier corrompu' }]).c, 'k', '1', noSleep) as { error: string }).error, /fichier corrompu$/)
  const busy = 'Save failed. Server is busy and unable to process your upload request.'
  assert.match((await publishLastSaved(fakePlaces([{ done: true, version: null, published: false, error: busy }]).c, 'k', '1', noSleep) as { error: string }).error, /place de destination \(1, celle qu.on publie\) est encore ouverte dans Studio.*peut rester ouverte/)
  assert.deepEqual(await publishLastSaved(fakePlaces([]).c, 'k', '1', { ...noSleep, attempts: 3 }), { status: 'publishing' })
})

// --- route et bouton ---------------------------------------------------------------------------------------------------------------
async function projectWithPlace(places: PlaceClient) {
  const rb = fakeRoblox()
  const c = client({ roblox: { ...rb.client, ...places } })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  await connectRoblox(c)
  const acc = c.db.prepare('SELECT id FROM roblox_accounts ORDER BY id LIMIT 1').get() as { id: number }
  const created = await c.call('POST', '/projects', { csrf, name: 'Steal Treasure', repoMode: 'none', robloxAccountId: String(acc.id) })
  const id = Number(/\/projects\/(\d+)/.exec(created.res.headers.get('location')!)![1])
  await c.call('POST', `/projects/${id}/experiences`, { csrf, kind: 'dev', universeId: '3828411582', placeId: '9100000002' })
  const eid = (c.db.prepare('SELECT id FROM experiences').get() as { id: number }).id
  return { c, csrf, id, eid }
}

test('bouton « Publish last saved » : publie la place de l\'experience', async () => {
  const { c, log } = (() => { const f = fakePlaces([{ done: true, version: '8', published: true, error: null }]); return { c: f.c, log: f.log } })()
  const p = await projectWithPlace(c)
  const page = await p.c.call('GET', `/projects/${p.id}/experiences`)
  assert.match(page.text, new RegExp(`action="/projects/${p.id}/experiences/${p.eid}/publish"`))
  assert.match(page.text, /Publish last saved/)
  const r = await p.c.call('POST', `/projects/${p.id}/experiences/${p.eid}/publish`, { csrf: p.csrf })
  assert.equal(r.res.status, 303)
  assert.deepEqual(log, ['download 9100000002', `publish 9100000002 ${PLACE.length}`, 'poll'])
  const after = await p.c.call('GET', r.res.headers.get('location')!.replace('http://localhost:3000', ''))
  assert.match(after.text, /Derniere version sauvegardee publiee sur la place 9100000002 \(version 8\)/)
})

test('bouton « Publish last saved » : erreur affichee, jeton exige', async () => {
  const p = await projectWithPlace(fakePlaces([], { download: new RobloxError('acces refuse par Roblox', 403) }).c)
  const r = await p.c.call('POST', `/projects/${p.id}/experiences/${p.eid}/publish`, { csrf: p.csrf })
  assert.equal(r.res.status, 502)
  assert.match(r.text, /Publication de « Dev » impossible : recuperation de la derniere version sauvegardee impossible/)
  assert.equal((await p.c.call('POST', `/projects/${p.id}/experiences/${p.eid}/publish`, { csrf: 'faux' })).res.status, 403)
  assert.equal((await p.c.call('POST', `/projects/${p.id}/experiences/999/publish`, { csrf: p.csrf })).res.status, 404)
})
