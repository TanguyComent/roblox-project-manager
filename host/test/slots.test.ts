import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { leaseOfChat } from '../src/place-leases.ts'
import type { PlaceOperation, RobloxClient } from '../src/roblox.ts'
import { FIRST_ROJO_PORT, listSlots, placeForSlot, slotNameProblem } from '../src/slots.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

const place = (tag: string) => Buffer.concat([Buffer.from('<roblox!'), Buffer.from(tag)])
const UNIVERSE = '3828411582'

async function setup() {
  const rb = fakeRoblox()
  const log: string[] = []
  const saved = new Map<string, Buffer>([['9100000001', place('dev racine')], ['9100000002', place('dev lobby')]])
  const places: Pick<RobloxClient, 'downloadPlace' | 'publishPlace' | 'getPlaceOperation' | 'listUniversePlaces'> = {
    async downloadPlace(_k, id) { log.push(`download ${id}`); return saved.get(id) ?? place(`autre ${id}`) },
    async publishPlace(_k, id) { log.push(`publish ${id}`); return { operationId: 'op' } },
    async getPlaceOperation(): Promise<PlaceOperation> { return { done: true, version: '2', published: true, error: null } },
    async listUniversePlaces(u) { return u === UNIVERSE ? [1, 2, 3, 4, 5].map((n) => ({ placeId: `910000000${n}`, name: n === 1 ? 'Steal Treasure' : `Salle ${n}` })) : [] },
  }
  const c = client({ roblox: { ...rb.client, ...places }, publishSleep: async () => {} })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  await connectRoblox(c)
  const acc = c.db.prepare('SELECT id FROM roblox_accounts ORDER BY id LIMIT 1').get() as { id: number }
  const created = await c.call('POST', '/projects', { csrf, name: 'Steal Treasure', repoMode: 'none', robloxAccountId: String(acc.id) })
  const id = Number(/\/projects\/(\d+)/.exec(created.res.headers.get('location')!)![1])
  c.db.prepare("UPDATE projects SET github_repo = 'acme/steal-treasure' WHERE id = ?").run(id)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const jobs = () => c.db.prepare("SELECT id, kind, payload_json, status FROM jobs WHERE kind = 'git.slot' ORDER BY id").all() as { id: number; kind: string; payload_json: string; status: string }[]
  const finish = (jobId: number, ok: boolean, error = 'push refuse') => c.db.prepare('UPDATE jobs SET status = ?, error = ? WHERE id = ?').run(ok ? 'succeeded' : 'failed', ok ? null : error, jobId)
  return { c, csrf, id, userId, log, jobs, finish }
}

test("noms d'emplacements : ceux du dossier places/<nom>, sans ceux du template", () => {
  assert.equal(slotNameProblem('lobby'), null)
  assert.equal(slotNameProblem('game_2'), null)
  assert.match(slotNameProblem('common')!, /reserve/)
  assert.match(slotNameProblem('PLACE_NAME')!, /reserve/)
  assert.match(slotNameProblem('../x')!, /invalide/)
  assert.match(slotNameProblem('2game')!, /invalide/)
})

test('emplacements : ajout (tache git, port), etat suivi, echec puis oubli, suppression', async () => {
  const t = await setup()
  const add = (name: string) => t.c.call('POST', `/projects/${t.id}/slots`, { csrf: t.csrf, name })
  const r = await add('lobby')
  assert.equal(r.res.status, 303)
  const [job] = t.jobs()
  assert.deepEqual(JSON.parse(job.payload_json), { project: 'steal-treasure', url: 'https://github.com/acme/steal-treasure.git', action: 'add', name: 'lobby', port: FIRST_ROJO_PORT })
  let page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.match(page, /<strong>lobby<\/strong>.*port Rojo 8100.*Creation dans le depot/s)
  assert.match(page, /data-refresh="5"/, 'la page se rafraichit pendant la creation')
  assert.doesNotMatch(page, /<h2>Experiences<\/h2>|Ajouter une experience/, "les experiences ont leur onglet")
  assert.match(page, /href="\/projects\/\d+\/experiences">Experiences<\/a>/)

  assert.equal((await add('lobby')).res.status, 409)
  assert.equal((await add('common')).res.status, 400)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/slots`, { csrf: 'faux', name: 'game' })).res.status, 403)

  t.finish(job.id, true)
  page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.doesNotMatch(page, /Creation dans le depot/)
  assert.match(page, /Retirer l(?:'|&#39;)emplacement « lobby »/)

  // un deuxieme emplacement dont la creation echoue : erreur affichee, puis « Oublier »
  await add('game')
  const gameJob = t.jobs().at(-1)!
  assert.equal(JSON.parse(gameJob.payload_json).port, 8101, 'premier port libre')
  t.finish(gameJob.id, false, "Le depot n'a pas de script npm « createPlace »")
  page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.match(page, /Creation echouee/)
  assert.match(page, /pas de script npm/)
  const game = listSlots(t.c.db, t.id).find((s) => s.name === 'game')!
  assert.equal((await t.c.call('POST', `/projects/${t.id}/slots/${game.id}/forget`, { csrf: t.csrf })).res.status, 303)
  assert.deepEqual(listSlots(t.c.db, t.id).map((s) => s.name), ['lobby'])

  // suppression : tache git, puis la ligne disparait ; un echec la remet en place avec l'erreur
  const lobby = listSlots(t.c.db, t.id)[0]
  assert.equal((await t.c.call('POST', `/projects/${t.id}/slots/${lobby.id}/delete`, { csrf: t.csrf })).res.status, 303)
  const del = t.jobs().at(-1)!
  assert.equal(JSON.parse(del.payload_json).action, 'remove')
  assert.equal((await t.c.call('POST', `/projects/${t.id}/slots/${lobby.id}/delete`, { csrf: t.csrf })).res.status, 409, 'deja en cours')
  t.finish(del.id, false)
  page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.match(page, /Suppression impossible : push refuse/)
  await t.c.call('POST', `/projects/${t.id}/slots/${lobby.id}/delete`, { csrf: t.csrf })
  t.finish(t.jobs().at(-1)!.id, true)
  await t.c.call('GET', `/projects/${t.id}`)
  assert.deepEqual(listSlots(t.c.db, t.id), [])
})

async function withSlots(names: string[]) {
  const t = await setup()
  for (const n of names) {
    await t.c.call('POST', `/projects/${t.id}/slots`, { csrf: t.csrf, name: n })
    t.finish(t.jobs().at(-1)!.id, true)
  }
  await t.c.call('GET', `/projects/${t.id}`) // reporte les taches terminees
  const slot = (n: string) => listSlots(t.c.db, t.id).find((s) => s.name === n)!
  const addExp = (kind: string, placeId: string) => t.c.call('POST', `/projects/${t.id}/experiences`, { csrf: t.csrf, kind, universeId: UNIVERSE, placeId })
  const expId = (placeId: number) => (t.c.db.prepare('SELECT id FROM experiences WHERE place_id = ?').get(placeId) as { id: number }).id
  const link = (eid: number, placeId: string, slotId: number | '') => t.c.call('POST', `/projects/${t.id}/experiences/${eid}/places/${placeId}`, { csrf: t.csrf, slot: String(slotId) })
  return { ...t, slot, addExp, expId, link }
}

test('onglet Experiences : places de chaque univers, association a un emplacement', async () => {
  const t = await withSlots(['lobby', 'game'])
  await t.addExp('dev', '9100000001')
  const dev = t.expId(9100000001)
  let page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  // une puce par place de l'univers ; un clic ouvre la modale (une par page) avec les emplacements
  assert.match(page, new RegExp(`class="place-chip" data-place-modal data-action="/projects/${t.id}/experiences/${dev}/places/9100000002"[^>]*data-slot=""`))
  assert.match(page, /data-place-id="9100000001"[^>]*data-start/)
  assert.match(page, /<dialog id="place-modal"[\s\S]*<select name="slot"><option value="">— Aucun —<\/option><option value="\d+">game<\/option><option value="\d+">lobby<\/option>/)

  assert.equal((await t.link(dev, '9100000002', t.slot('lobby').id)).res.status, 303)
  assert.equal(placeForSlot(t.c.db, dev, 'lobby'), 9100000002)
  // un emplacement n'a qu'une place par experience : la nouvelle remplace l'ancienne
  await t.link(dev, '9100000003', t.slot('lobby').id)
  assert.equal(placeForSlot(t.c.db, dev, 'lobby'), 9100000003)
  await t.link(dev, '9100000003', '')
  assert.equal(placeForSlot(t.c.db, dev, 'lobby'), null)
  page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  assert.doesNotMatch(page, /place-chip linked/)
  await t.link(dev, '9100000002', t.slot('game').id)
  page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  assert.match(page, /class="place-chip linked"[^>]*data-place-id="9100000002"[^>]*data-slot="\d+"[\s\S]*?<span class="place-slot-name">game<\/span>/)

  assert.equal((await t.link(dev, '424242', t.slot('lobby').id)).res.status, 400, "place hors de l'univers")
  assert.equal((await t.link(dev, '9100000002', 99999)).res.status, 404)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/experiences/${dev}/places/9100000002`, { csrf: 'faux', slot: '' })).res.status, 403)
})

test("reservation par emplacement : place DEVELOP de l'emplacement publiee sur la place du banc associee (sinon sa place de depart)", async () => {
  const t = await withSlots(['lobby', 'game'])
  await t.addExp('dev', '9100000001')
  await t.addExp('bench', '9100000003')
  const dev = t.expId(9100000001)
  const bench = t.expId(9100000003)
  await t.link(dev, '9100000002', t.slot('lobby').id)
  await t.link(bench, '9100000004', t.slot('lobby').id)

  const w = createWorker(t.c.db, t.userId, 'PC', null)
  assert.ok(w.ok)
  const chat = createChat(t.c.db, t.id, 'Lobby')
  const job = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  addExchange(t.c.db, chat.id, 'go', job)
  markJobRunning(t.c.db, job, w.id)
  const lease = (slot?: string) => t.c.app.request(`${ORIGIN}/api/worker/place-lease?jobId=${job}${slot ? `&slot=${slot}` : ''}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(0) })
  const json = async (r: Response) => (await r.json()) as Record<string, unknown>

  const none = await lease()
  assert.equal(none.status, 400)
  assert.match(String((await json(none)).error), /Precise l'emplacement a tester \(place\) : game, lobby/)
  assert.match(String((await json(await lease('tutorial'))).error), /Emplacement inconnu : « tutorial »/)
  const noDev = await lease('game')
  assert.equal(noDev.status, 409)
  assert.match(String((await json(noDev)).error), /Aucune place DEVELOP n'est associee a l'emplacement game/)

  const r = await json(await lease('lobby'))
  assert.deepEqual([r.placeId, r.slot, r.label, r.source], ['9100000004', 'lobby', 'Bench 1', 'develop'])
  assert.deepEqual(t.log, ['download 9100000002', 'publish 9100000004'], 'DEVELOP lobby -> banc lobby')
  assert.deepEqual([leaseOfChat(t.c.db, chat.id)!.slot, leaseOfChat(t.c.db, chat.id)!.target_place_id], ['lobby', 9100000004])
  assert.equal((await lease('game')).status, 409, 'une place a la fois par chat')

  // l'etat 3D et la mise en test visent la place de l'emplacement
  t.c.db.prepare('UPDATE chats SET three_d = 1 WHERE id = ?').run(chat.id)
  const snap = await t.c.app.request(`${ORIGIN}/api/worker/place-snapshot?jobId=${job}`, { headers: { authorization: `Bearer ${w.token}` } })
  assert.deepEqual([snap.headers.get('x-place-id'), snap.headers.get('x-slot')], ['9100000004', 'lobby'])
  const page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  assert.match(page, /emplacement lobby \(place 9100000004\)/)
  const rel = await json(await t.c.app.request(`${ORIGIN}/api/worker/place-release`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, state: 'testing' }) }))
  assert.deepEqual(rel.released, { label: 'Bench 1', placeId: '9100000004', slot: 'lobby' })
  assert.deepEqual(t.log.slice(-2), ['download 9100000004', 'publish 9100000004'])
})
