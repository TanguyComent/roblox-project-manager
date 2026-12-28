import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Splice } from '../src/place-build.ts'
import { reserveBench, setLeaseState } from '../src/place-leases.ts'
import { addExperience } from '../src/projects.ts'
import type { PlaceOperation, RobloxClient } from '../src/roblox.ts'
import { addSlot, setPlaceSlot, setSlotJob } from '../src/slots.ts'
import { createWorker, finishJob, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { fakeRogit } from './fake-rogit.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

const PROJECT_JSON = JSON.stringify({ name: 'jeu', tree: { $className: 'DataModel', ReplicatedStorage: { Shared: { $path: 'out/shared' } } } })
const DEV = 9100000002, RELEASE = 9100000001, BENCH = 9100000003

async function setup(o: { slots?: boolean } = {}) {
  const published = new Map<string, Buffer>()
  const places: Pick<RobloxClient, 'downloadPlace' | 'publishPlace' | 'getPlaceOperation'> = {
    async downloadPlace(_k, id) { return Buffer.from(`<roblox!${id}`, 'latin1') },
    async publishPlace(_k, id, data) { published.set(id, data); return { operationId: 'op' } },
    async getPlaceOperation(): Promise<PlaceOperation> { return { done: true, version: '7', published: true, error: null } },
  }
  const splice: Splice = async (base, code, paths, out) => { writeFileSync(out, `${readFileSync(base, 'latin1')} + ${readFileSync(code, 'latin1')}`, 'latin1'); return { replaced: paths.length, removed: 0, created: 0 } }
  const rg = fakeRogit()
  const c = client({ roblox: { ...fakeRoblox().client, ...places }, publishSleep: async () => {}, rogit: rg.rogit, splice })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  await connectRoblox(c)
  const acc = c.db.prepare('SELECT id FROM roblox_accounts ORDER BY id LIMIT 1').get() as { id: number }
  const created = await c.call('POST', '/projects', { csrf, name: 'Mon Jeu', repoMode: 'none', robloxAccountId: String(acc.id) })
  const id = Number(/\/projects\/(\d+)/.exec(created.res.headers.get('location')!)![1])
  c.db.prepare("UPDATE projects SET github_repo = 'acme/jeu' WHERE id = ?").run(id)
  const exp = (kind: 'dev' | 'release' | 'bench', placeId: number) => { const r = addExperience(c.db, id, { kind, universeId: 38284, placeId }); assert.ok(r.ok); return r.experience.id }
  const ids = { dev: exp('dev', DEV), release: exp('release', RELEASE), bench: exp('bench', BENCH) }
  if (o.slots) {
    for (const [i, name] of ['lobby', 'game'].entries()) {
      const s = addSlot(c.db, id, name)
      setSlotJob(c.db, s.id, 'ready', null)
      setPlaceSlot(c.db, id, ids.dev, DEV + 100 + i, s.id)
      setPlaceSlot(c.db, id, ids.release, RELEASE + 200 + i, s.id)
    }
  }
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const at = `/projects/${id}/balancing/publish`
  const request = async (body?: unknown, token = csrf) => {
    const res = await c.app.request(`${ORIGIN}${at}`, { method: body ? 'POST' : 'GET', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), 'x-csrf': token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, j: (await res.json()) as any } // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  /** Ce que le Worker envoie apres la compilation. */
  const send = async (jobId: number, body: Record<string, unknown> = {}) => {
    const res = await c.app.request(`${ORIGIN}/api/worker/develop-build`, {
      method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jobId, slot: '', commit: 'abcdef1234', branch: 'balancing', projectJson: PROJECT_JSON, code: Buffer.from('<roblox!code', 'latin1').toString('base64'), ...body }),
    })
    return { status: res.status, j: (await res.json()) as any } // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  const jobs = () => Number(c.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'place.build'").get()!.n)
  const chat = (title: string) => Number(c.db.prepare("INSERT INTO chats (project_id, title, branch, mode, created_at, updated_at) VALUES (?, ?, 'b', 'project', 1, 1)").run(id, title).lastInsertRowid)
  return { c, id, ids, rg, published, userId, worker: w, request, send, jobs, chat }
}

test('publication du balancing : le code de la branche et la 3D de DEVELOP vont sur la place choisie, DEVELOP n\'est que lue', async () => {
  const t = await setup()
  t.c.db.prepare('UPDATE projects SET github_repo = NULL WHERE id = ?').run(t.id)
  await t.c.call('POST', `/projects/${t.id}/rogit`, { csrf: csrfOf((await t.c.call('GET', `/projects/${t.id}`)).text), slot: '' })
  t.c.db.prepare("UPDATE projects SET github_repo = 'acme/jeu' WHERE id = ?").run(t.id)
  assert.ok(t.rg.repos.has(`p${t.id}`))
  t.published.clear()

  const first = await t.request()
  assert.deepEqual(first.j.targets.map((x: any) => [x.label, x.kind, x.places, x.blocked]), [ // eslint-disable-line @typescript-eslint/no-explicit-any
    ['Release', 'release', [{ slot: null, placeId: RELEASE }], null], ['Dev', 'dev', [{ slot: null, placeId: DEV }], null], ['Bench 1', 'bench', [{ slot: null, placeId: BENCH }], null],
  ])
  assert.equal(first.j.job, null)
  const r = await t.request({ experienceId: t.ids.bench, slots: [null] })
  assert.equal(r.status, 200, JSON.stringify(r.j))
  assert.deepEqual([r.j.job.status, r.j.job.label, r.j.job.places], ['queued', 'Bench 1', [{ slot: null, placeId: BENCH, done: false, url: `https://www.roblox.com/games/${BENCH}` }]])
  const row = t.c.db.prepare('SELECT payload_json FROM jobs WHERE id = ?').get(r.j.job.id) as { payload_json: string }
  assert.deepEqual(JSON.parse(row.payload_json).slots, [''])
  assert.equal(JSON.parse(row.payload_json).branch, 'balancing')
  assert.equal((await t.request({ experienceId: t.ids.bench, slots: [null] })).status, 409, 'une seule publication a la fois sur une experience')

  markJobRunning(t.c.db, r.j.job.id, t.worker.id)
  const done = await t.send(r.j.job.id)
  assert.equal(done.status, 200, JSON.stringify(done.j))
  assert.match(done.j.message, /^Bench 1 publiee \(version 7\) : code de balancing@abcdef12/)
  assert.deepEqual([...t.published.keys()], [String(BENCH)], 'seule la place choisie change')
  assert.equal(t.published.get(String(BENCH))!.toString('latin1').endsWith('+ <roblox!code'), true)
  assert.equal(t.published.get(String(BENCH))!.toString('latin1').startsWith(`<roblox!rogit p${t.id} main`), true)
  assert.ok(!t.published.get(String(BENCH))!.toString('latin1').includes(String(BENCH)), 'l\'ancien contenu de la place n\'est pas repris')
  finishJob(t.c.db, r.j.job.id, 'succeeded', { built: ['Bench 1'], failed: [] })
  const end = (await t.request()).j.job
  assert.deepEqual([end.status, end.places[0].done], ['succeeded', true])
})

test('publication du balancing : places reservees par un agent, jeu des joueurs, demandes invalides', async () => {
  const t = await setup()
  const chat = t.chat('Le pont')
  assert.ok(reserveBench(t.c.db, t.id, chat, 'rogit'))
  setLeaseState(t.c.db, chat, 'testing')
  const busy = await t.request({ experienceId: t.ids.bench, slots: [null] })
  assert.equal(busy.status, 409)
  assert.match(busy.j.error, /Reservee pour le test du chat « Le pont »/)
  assert.match((await t.request({ experienceId: t.ids.release, slots: [null] })).j.error, /jeu des joueurs/)
  assert.equal((await t.request({ experienceId: t.ids.release, slots: [null], confirm: 'mon jeu' })).status, 400)
  for (const bad of [{ experienceId: 999, slots: [null] }, { experienceId: t.ids.dev, slots: [] }, { experienceId: t.ids.dev, slots: ['lobby'] }, { experienceId: t.ids.dev }]) assert.equal((await t.request(bad)).status, 400)
  assert.equal((await t.request({ experienceId: t.ids.dev, slots: [null] }, 'faux')).status, 403)
  assert.equal(t.jobs(), 0)
  assert.equal((await t.request({ experienceId: t.ids.release, slots: [null], confirm: 'Mon Jeu' })).status, 200)
  assert.equal(t.jobs(), 1)
})

test('publication du balancing : reverifiee a l\'arrivee du code (Worker trop ancien, place changee, place reservee) ; un agent ne prend pas la place entre-temps', async () => {
  const t = await setup()
  const job = (await t.request({ experienceId: t.ids.bench, slots: [null] })).j.job.id as number
  markJobRunning(t.c.db, job, t.worker.id)
  assert.equal(reserveBench(t.c.db, t.id, t.chat('A'), 'rogit'), null, 'la place en cours de publication n\'est pas proposee aux agents')
  const old = await t.send(job, { branch: undefined })
  assert.equal(old.status, 409)
  assert.match(old.j.error, /n'a pas construit la branche balancing/)
  const chat = t.chat('B')
  t.c.db.prepare("INSERT INTO place_leases (experience_id, chat_id, state, source, leased_at, updated_at) VALUES (?, ?, 'testing', 'rogit', 1, 1)").run(t.ids.bench, chat)
  assert.match((await t.send(job)).j.error, /Reservee pour le test du chat « B ».*n'a pas change/)
  t.c.db.prepare('DELETE FROM place_leases').run()
  t.c.db.prepare('UPDATE experiences SET place_id = 42 WHERE id = ?').run(t.ids.bench)
  assert.match((await t.send(job)).j.error, /a change dans le projet/)
  assert.equal(t.published.size, 0)
  finishJob(t.c.db, job, 'failed', undefined, 'x')
  assert.ok(reserveBench(t.c.db, t.id, t.chat('C'), 'rogit'), 'la place redevient disponible')
})

test('publication du balancing : jeu a plusieurs places, chacune sur celle de son emplacement', async () => {
  const t = await setup({ slots: true })
  const targets = (await t.request()).j.targets
  assert.deepEqual(targets[0].places, [{ slot: 'game', placeId: RELEASE + 201 }, { slot: 'lobby', placeId: RELEASE + 200 }])
  assert.deepEqual(targets[2].places, [{ slot: 'game', placeId: BENCH }, { slot: 'lobby', placeId: BENCH }], 'banc d\'essai sans association : sa place de depart')
  assert.match((await t.request({ experienceId: t.ids.bench, slots: ['lobby', 'game'] })).j.error, /partagent la meme place/)
  const job = (await t.request({ experienceId: t.ids.release, slots: ['lobby', 'game'], confirm: 'Mon Jeu' })).j.job
  markJobRunning(t.c.db, job.id, t.worker.id)
  for (const slot of ['lobby', 'game']) assert.equal((await t.send(job.id, { slot })).status, 200)
  assert.deepEqual([...t.published].map(([id, d]) => [id, d.toString('latin1')]), [[String(RELEASE + 200), `<roblox!${DEV + 100} + <roblox!code`], [String(RELEASE + 201), `<roblox!${DEV + 101} + <roblox!code`]])
  finishJob(t.c.db, job.id, 'succeeded', { built: ['game'], failed: [{ slot: 'lobby', error: 'x' }] })
  assert.deepEqual((await t.request()).j.job.places.map((p: any) => [p.slot, p.done]), [['game', true], ['lobby', false]]) // eslint-disable-line @typescript-eslint/no-explicit-any
})
