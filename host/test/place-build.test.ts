import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Splice } from '../src/place-build.ts'
import type { PlaceOperation, RobloxClient } from '../src/roblox.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { fakeRogit } from './fake-rogit.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

const PROJECT_JSON = JSON.stringify({ name: 'jeu', tree: { $className: 'DataModel', ReplicatedStorage: { Shared: { $path: 'out/shared' } }, ServerScriptService: { Server: { $path: 'out/server' } }, Workspace: { $properties: { FilteringEnabled: true } } } })

// DEVELOP = 9100000002 ; l'assemblage (Lune) est simule : la place produite est « <base> + <code> »
async function setup(o: { rogit?: boolean } = {}) {
  const rb = fakeRoblox()
  const published = new Map<string, Buffer>()
  const state = { open: new Set<string>() }
  const places: Pick<RobloxClient, 'downloadPlace' | 'publishPlace' | 'getPlaceOperation'> = {
    async downloadPlace(_k, id) { return published.get(id) ?? Buffer.from(id === '9100000002' ? '<roblox!develop' : `<roblox!${id}`, 'latin1') },
    async publishPlace(_k, id, data) { if (!state.open.has(id)) published.set(id, data); return { operationId: state.open.has(id) ? 'busy' : 'op' } },
    async getPlaceOperation(_k, op): Promise<PlaceOperation> { return op === 'busy' ? { done: true, version: null, published: false, error: 'Save failed. Server is busy.' } : { done: true, version: '7', published: true, error: null } },
  }
  const splices: { paths: string[] }[] = []
  const splice: Splice = async (base, code, paths, out) => {
    splices.push({ paths })
    writeFileSync(out, `${readFileSync(base, 'latin1')} + ${readFileSync(code, 'latin1')}`, 'latin1')
    return { replaced: paths.length, removed: paths.length, created: 0 }
  }
  const rg = fakeRogit()
  const c = client({ roblox: { ...rb.client, ...places }, publishSleep: async () => {}, rogit: rg.rogit, splice })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  await connectRoblox(c)
  const acc = c.db.prepare('SELECT id FROM roblox_accounts ORDER BY id LIMIT 1').get() as { id: number }
  const created = await c.call('POST', '/projects', { csrf, name: 'Steal Treasure', repoMode: 'none', robloxAccountId: String(acc.id) })
  const id = Number(/\/projects\/(\d+)/.exec(created.res.headers.get('location')!)![1])
  await c.call('POST', `/projects/${id}/experiences`, { csrf, kind: 'dev', universeId: '3828411582', placeId: '9100000002' })
  if (o.rogit ?? true) {
    await c.call('POST', `/projects/${id}/rogit`, { csrf, slot: '' })
    published.clear()
    rg.repos.get(`p${id}`)!.get('main')!.push({ hash: 'beefbeef00000000', data: '<roblox!3d-de-main' })
  }
  c.db.prepare("UPDATE projects SET github_repo = 'acme/jeu' WHERE id = ?").run(id)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const send = (jobId: number, body: Record<string, unknown>) => c.app.request(`${ORIGIN}/api/worker/develop-build`, {
    method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jobId, slot: '', commit: 'abcdef1234', projectJson: PROJECT_JSON, code: Buffer.from('<roblox!code', 'latin1').toString('base64'), ...body }),
  })
  /** Le bouton « Construire DEVELOP » : la tache creee, prise par le Worker. */
  const start = async () => {
    const r = await c.call('POST', `/projects/${id}/develop-build`, { csrf, slot: '' })
    assert.equal(r.res.status, 200)
    const job = c.db.prepare("SELECT id, payload_json FROM jobs WHERE kind = 'place.build' ORDER BY id DESC").get() as { id: number; payload_json: string }
    markJobRunning(c.db, job.id, w.id)
    return { page: r.text, job: job.id, payload: JSON.parse(job.payload_json) as Record<string, unknown> }
  }
  return { c, id, rg, published, state, splices, send, start, userId, worker: w }
}

test('construction de DEVELOP : code (Rojo) + 3D (RoGit main, sur la base DEVELOP) assembles puis publies sur DEVELOP', async () => {
  const t = await setup()
  const page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.match(page, /Construire DEVELOP/)
  const s = await t.start()
  assert.match(s.page, /Construction de DEVELOP lancee \(DEVELOP\) : tache n°\d+/)
  assert.deepEqual(s.payload, { projectId: t.id, project: s.payload.project, url: 'https://github.com/acme/jeu.git', slots: [''], reason: 'Construction demandee depuis la page du projet' })

  const r = await t.send(s.job, {})
  const j = (await r.json()) as Record<string, unknown>
  assert.equal(r.status, 200, JSON.stringify(j))
  assert.equal(j.ok, true)
  assert.equal(j.version, '7')
  assert.match(String(j.message), /DEVELOP publiee \(version 7\) : code de main@abcdef12 \(2 dossier\(s\) Rojo\) \+ 3D de RoGit main \(beefbeef\)/)
  assert.deepEqual(t.splices[0].paths, ['ReplicatedStorage/Shared', 'ServerScriptService/Server'], 'seuls les noeuds avec $path sont remplaces')
  assert.equal(t.published.get('9100000002')!.toString('latin1'), `<roblox!rogit p${t.id} main <roblox!3d-de-main + <roblox!code`)
  assert.ok(t.rg.log.includes(`export p${t.id} main`))
})

test('construction de DEVELOP sans RoGit : le code est mis dans DEVELOP telle quelle', async () => {
  const t = await setup({ rogit: false })
  const s = await t.start()
  const r = await t.send(s.job, {})
  assert.equal(r.status, 200)
  assert.match(String(((await r.json()) as Record<string, unknown>).message), /sa 3D actuelle \(RoGit n'est pas actif/)
  assert.equal(t.published.get('9100000002')!.toString('latin1'), '<roblox!develop + <roblox!code')
})

test('construction de DEVELOP : refus (tache d\'un autre type, emplacement non demande, projet sans $path, Studio ouvert sur DEVELOP)', async () => {
  const t = await setup()
  const s = await t.start()
  // une tache de chat ne peut pas publier DEVELOP par ici
  const chatJob = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: 1 }, { requires: [] })
  markJobRunning(t.c.db, chatJob, t.worker.id)
  assert.equal((await t.send(chatJob, {})).status, 403)
  assert.equal((await t.send(s.job, { slot: 'lobby' })).status, 400)
  const noPath = await t.send(s.job, { projectJson: JSON.stringify({ tree: { Workspace: {} } }) })
  assert.equal(noPath.status, 409)
  assert.match(String(((await noPath.json()) as Record<string, unknown>).error), /aucun noeud avec \$path/)
  t.state.open.add('9100000002')
  const busy = await t.send(s.job, {})
  assert.equal(busy.status, 409)
  assert.match(String(((await busy.json()) as Record<string, unknown>).error), /Publication de DEVELOP impossible/)
  assert.equal(t.published.size, 0, 'DEVELOP n\'a pas change')
})

test('construction de DEVELOP : sans place DEVELOP, rien n\'est lance', async () => {
  const t = await setup()
  t.c.db.prepare("DELETE FROM experiences WHERE kind = 'dev'").run()
  const csrf = csrfOf((await t.c.call('GET', `/projects/${t.id}`)).text)
  const r = await t.c.call('POST', `/projects/${t.id}/develop-build`, { csrf, slot: '' })
  assert.equal(r.res.status, 409)
  assert.equal(t.c.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'place.build'").get()!.n, 0)
})
