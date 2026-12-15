import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { LOCK_MS, VALID_MS, applyPrompt, beginApply, decidePatch, getPatch, patchesForJobs, revokePatch } from '../src/develop-patches.ts'
import { leaseOfChat, listBenches, releaseChatLease, releaseTestingBench, reserveBench, setLeaseState } from '../src/place-leases.ts'
import { addExperience, createProject } from '../src/projects.ts'
import type { PlaceOperation, RobloxClient } from '../src/roblox.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

const place = (tag: string) => Buffer.concat([Buffer.from('<roblox!'), Buffer.from(tag)])

// --- etats (base de donnees) --------------------------------------------------------------------------------------------------------
function bare(benches = 2) {
  const c = client()
  c.db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('a@b.c', 'x', 0)").run()
  const project = createProject(c.db, 1, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const exps = Array.from({ length: benches }, (_, i) => addExperience(c.db, project.id, { kind: 'bench', universeId: 1, placeId: 100 + i }))
  /** Un chat avec une reponse en cours (sinon sa place « working » est perimee). */
  const busyChat = (t: string) => {
    const chat = createChat(c.db, project.id, t)
    const job = c.hub.enqueue(1, 'ai.chat', { chatId: chat.id }, { requires: [] })
    addExchange(c.db, chat.id, 'go', job)
    return { chat, job }
  }
  return { db: c.db, project, benches: exps.map((e) => (e.ok ? e.experience : assert.fail())), busyChat }
}

test('etats : Available -> Working a la reservation ; Working jamais reservable ; Testing rendu Available par l\'utilisateur', () => {
  const t = bare(2)
  const [a, b, c] = ['A', 'B', 'C'].map((x) => t.busyChat(x).chat)
  assert.deepEqual(listBenches(t.db, t.project.id).map((x) => x.state), ['available', 'available'])
  assert.equal(reserveBench(t.db, t.project.id, a.id, 'develop')!.id, t.benches[0].id)
  assert.equal(reserveBench(t.db, t.project.id, b.id, 'template')!.id, t.benches[1].id)
  assert.equal(reserveBench(t.db, t.project.id, c.id, 'develop'), null, 'tout est en travail')
  assert.deepEqual(listBenches(t.db, t.project.id).map((x) => x.state), ['working', 'working'])

  // A met sa place en test : toujours pas reservable par C ; l'utilisateur ne libere qu'une place en test
  setLeaseState(t.db, a.id, 'testing')
  assert.equal(reserveBench(t.db, t.project.id, c.id, 'develop'), null)
  assert.equal(releaseTestingBench(t.db, t.project.id, t.benches[1].id), false, 'une place en travail appartient a l\'IA')
  assert.ok(releaseTestingBench(t.db, t.project.id, t.benches[0].id))
  assert.equal(reserveBench(t.db, t.project.id, c.id, 'develop')!.id, t.benches[0].id)
  assert.equal(releaseChatLease(t.db, b.id)!.id, t.benches[1].id)
  assert.equal(listBenches(t.db, t.project.id)[1].state, 'available')
})

test('etats : une place « working » dont le chat n\'a plus de reponse en cours redevient disponible ; « testing » reste', () => {
  const t = bare(2)
  const a = t.busyChat('A')
  const b = t.busyChat('B')
  reserveBench(t.db, t.project.id, a.chat.id, 'develop')
  reserveBench(t.db, t.project.id, b.chat.id, 'develop')
  setLeaseState(t.db, b.chat.id, 'testing')
  t.db.prepare("UPDATE jobs SET status = 'failed'").run() // les deux tours se terminent (Worker plante : pas de liberation)
  assert.deepEqual(listBenches(t.db, t.project.id).map((x) => x.state), ['available', 'testing'])
  assert.equal(leaseOfChat(t.db, a.chat.id), undefined)
})

test('etats : supprimer le chat libere sa place', () => {
  const t = bare(1)
  const a = t.busyChat('A').chat
  reserveBench(t.db, t.project.id, a.id, 'develop')
  t.db.prepare('DELETE FROM chats WHERE id = ?').run(a.id)
  assert.equal(listBenches(t.db, t.project.id)[0].state, 'available')
})

// --- API du Worker ------------------------------------------------------------------------------------------------------------------
type Places = Pick<RobloxClient, 'downloadPlace' | 'publishPlace' | 'getPlaceOperation'>
function fakePlaces() {
  const log: string[] = []
  const saved = new Map<string, Buffer>([['9100000002', place('develop')]]) // DEVELOP
  const published = new Map<string, Buffer>()
  const state = { busy: 0, open: new Set<string>(), last: '' } // busy : publications refusees (« Server is busy ») avant d'accepter ; open : places ou un Studio reste ouvert (toujours refusees)
  const c: Places = {
    async downloadPlace(_k, id) { log.push(`download ${id}`); return saved.get(id) ?? place(`bench ${id}`) },
    async publishPlace(_k, id, data) { log.push(`publish ${id}`); state.last = id; if (!state.open.has(id)) published.set(id, data); return { operationId: 'op' } },
    async getPlaceOperation(): Promise<PlaceOperation> {
      if (state.open.has(state.last)) return { done: true, version: null, published: false, error: 'Save failed. Server is busy.' }
      if (state.busy > 0) { state.busy--; return { done: true, version: null, published: false, error: 'Save failed. Server is busy.' } }
      return { done: true, version: '4', published: true, error: null }
    },
  }
  return { c, log, saved, published, state }
}

async function setup(benches: string[] = ['9100000003', '9100000004']) {
  const rb = fakeRoblox()
  const places = fakePlaces()
  const c = client({ roblox: { ...rb.client, ...places.c }, publishSleep: async () => {} })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  await connectRoblox(c)
  const acc = c.db.prepare('SELECT id FROM roblox_accounts ORDER BY id LIMIT 1').get() as { id: number }
  const created = await c.call('POST', '/projects', { csrf, name: 'Steal Treasure', repoMode: 'none', robloxAccountId: String(acc.id) })
  const id = Number(/\/projects\/(\d+)/.exec(created.res.headers.get('location')!)![1])
  await c.call('POST', `/projects/${id}/experiences`, { csrf, kind: 'dev', universeId: '3828411582', placeId: '9100000002' })
  for (const p of benches) await c.call('POST', `/projects/${id}/experiences`, { csrf, kind: 'bench', universeId: '3828411582', placeId: p })
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const chatFor = (title: string) => {
    const chat = createChat(c.db, id, title)
    const auth = { authorization: `Bearer ${w.token}` }
    const turn = () => { const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] }); addExchange(c.db, chat.id, 'go', job); markJobRunning(c.db, job, w.id); return job }
    let job = turn()
    return {
      chat,
      /** Le tour se termine et un nouveau commence (nouvelle tache). */
      nextTurn() { c.db.prepare("UPDATE jobs SET status = 'succeeded' WHERE id = ?").run(job); job = turn() },
      lease: (body?: Buffer) => c.app.request(`${ORIGIN}/api/worker/place-lease?jobId=${job}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: body ? new Uint8Array(body) : new Uint8Array(0) }),
      snapshot: () => c.app.request(`${ORIGIN}/api/worker/place-snapshot?jobId=${job}`, { headers: auth }),
      post: (path: string, extra: Record<string, unknown> = {}) => c.app.request(`${ORIGIN}/api/worker/${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, ...extra }) }),
    }
  }
  return { c, csrf, id, places, chatFor }
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>

test('API : reserver publie DEVELOP sur une place disponible ; rappeler rend la meme place', async () => {
  const t = await setup()
  const a = t.chatFor('Combat')
  const r = await a.lease()
  assert.equal(r.status, 200)
  const j = await json(r)
  assert.deepEqual([j.placeId, j.universeId, j.source, j.status], ['9100000003', '3828411582', 'develop', 'published'])
  assert.equal(j.robloxUserId, '1001', "Studio s'ouvre avec le compte du projet")
  assert.deepEqual(t.places.log, ['download 9100000002', 'publish 9100000003'])
  assert.deepEqual(t.places.published.get('9100000003'), place('develop'))
  assert.equal((await json(await a.lease())).status, 'already-leased')
  assert.equal(t.places.log.length, 2, 'rien n\'est republie')
})

test('API : Template.rbxl publie tel quel ; plus de place disponible ; fichier refuse ; publication qui attend que Studio soit vu ferme', async () => {
  const t = await setup(['9100000003'])
  const a = t.chatFor('Decor')
  t.places.state.busy = 2 // Studio vient d'etre ferme : Roblox refuse deux fois, puis accepte
  const j = await json(await a.lease(place('mon decor')))
  assert.deepEqual([j.placeId, j.source, j.status], ['9100000003', 'template', 'published'])
  assert.deepEqual(t.places.published.get('9100000003'), place('mon decor'))
  assert.ok(!t.places.log.includes('download 9100000002'), 'DEVELOP n\'est pas telecharge')
  const b = t.chatFor('Autre')
  const full = await b.lease()
  assert.equal(full.status, 409)
  assert.match(String((await json(full)).error), /Aucune place de test disponible \(1 au total/)
  assert.equal((await b.lease(Buffer.from('pas une place'))).status, 400)
})

test('API : une place ou Studio est encore ouvert est sautee : la place libre suivante est prise', async () => {
  const t = await setup(['9100000003', '9100000004', '9100000005'])
  t.places.state.open.add('9100000003')
  const a = t.chatFor('Combat')
  const j = await json(await a.lease())
  assert.deepEqual([j.placeId, j.label, j.status, j.skipped], ['9100000004', 'Bench 2', 'published', ['Bench 1']])
  assert.deepEqual(t.places.log, ['download 9100000002', 'publish 9100000003', 'publish 9100000004'], 'DEVELOP telecharge une fois, Bench 1 essayee une seule fois')
  assert.equal(leaseOfChat(t.c.db, a.chat.id)!.experience.label, 'Bench 2')
  // Bench 1 reste libre pour un autre chat
  t.places.state.open.clear()
  assert.equal((await json(await t.chatFor('Autre').lease())).label, 'Bench 1')
})

test('API : toutes les places libres refusees : on attend la premiere', async () => {
  const t = await setup()
  t.places.state.open.add('9100000003').add('9100000004')
  const a = t.chatFor('Combat')
  const r = await a.lease()
  assert.equal(r.status, 502)
  assert.match(String((await json(r)).error), /Bench 1 impossible .*Roblox refusait aussi : Bench 2/)
  assert.equal(leaseOfChat(t.c.db, a.chat.id), undefined)
  assert.ok(t.places.log.filter((l) => l === 'publish 9100000003').length > 2, 'la premiere place est reessayee')
})

test('API : une publication toujours refusee ne garde pas la place', async () => {
  const t = await setup()
  t.places.state.busy = 99
  const a = t.chatFor('Combat')
  const r = await a.lease()
  assert.equal(r.status, 502)
  assert.match(String((await json(r)).error), /Bench 1 impossible .*place de destination/)
  assert.equal(leaseOfChat(t.c.db, a.chat.id), undefined)
})

test('API : mise en test (publiee, reservee a ce chat), reprise au tour suivant, liberation', async () => {
  const t = await setup(['9100000003'])
  const a = t.chatFor('Combat')
  await a.lease()
  t.places.saved.set('9100000003', place('travail de l IA'))
  const r = await json(await a.post('place-release', { state: 'testing' }))
  assert.deepEqual([r.state, r.published, r.version], ['testing', true, '4'])
  assert.deepEqual(t.places.published.get('9100000003'), place('travail de l IA'), 'la derniere sauvegarde est publiee')
  assert.equal(leaseOfChat(t.c.db, a.chat.id)!.state, 'testing')

  // fin du tour : la place reste en test ; un autre chat ne peut pas la prendre
  a.nextTurn()
  const b = t.chatFor('Autre')
  assert.equal((await b.lease()).status, 409)
  // l'utilisateur fait un retour : le chat reprend sa place, rien n'est republie
  const before = t.places.log.length
  assert.equal((await json(await a.lease())).status, 'resumed')
  assert.equal(t.places.log.length, before)
  assert.equal(leaseOfChat(t.c.db, a.chat.id)!.state, 'working')
  assert.deepEqual(await json(await a.post('place-release')), { released: { label: 'Bench 1', placeId: '9100000003', slot: null }, state: 'available' })
  assert.deepEqual(await json(await a.post('place-release')), { released: null })
  assert.equal((await a.post('place-release', { state: 'garde' })).status, 400)
})

test('API : etat 3D renvoye seulement pour un chat « Modifications 3D » ; jeton exige', async () => {
  const t = await setup()
  const a = t.chatFor('Combat')
  assert.equal((await a.snapshot()).status, 404, 'pas encore de place')
  await a.lease()
  assert.equal((await a.snapshot()).status, 204, 'code seul : rien a sauvegarder')
  assert.deepEqual(await json(await a.post('place-3d')), { threeD: true })
  t.places.saved.set('9100000003', place('decor modifie'))
  const snap = await a.snapshot()
  assert.equal(snap.status, 200)
  assert.deepEqual(Buffer.from(await snap.arrayBuffer()), place('decor modifie'))
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/place-lease?jobId=1`, { method: 'POST', headers: { authorization: 'Bearer faux' } })).status, 403)
})

test('API : projet sans place de test', async () => {
  const t = await setup([])
  const r = await t.chatFor('Combat').lease()
  assert.equal(r.status, 409)
  assert.match(String((await json(r)).error), /aucune place de test/)
})

// --- pages --------------------------------------------------------------------------------------------------------------------------
test('pages : etats des places, liberation d\'une place en test, pilule « Modifications 3D » du chat', async () => {
  const t = await setup()
  const a = t.chatFor('Combat')
  await a.lease()
  let page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  assert.match(page, />Working<\/span> <a href="\/projects\/\d+\/chats\/\d+">Combat<\/a>/)
  assert.match(page, /<span class="chip">Available<\/span>/, 'la seconde place est disponible')
  assert.doesNotMatch(page, /\/lease\/release/, 'une place en travail ne se libere pas depuis la page')

  let chat = (await t.c.call('GET', `/projects/${t.id}/chats/${a.chat.id}`)).text
  assert.match(chat, /Place : Bench 1/)
  await a.post('place-release', { state: 'testing' })
  page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  assert.match(page, />Testing<\/span>/)
  chat = (await t.c.call('GET', `/projects/${t.id}/chats/${a.chat.id}`)).text
  assert.match(chat, /A tester : Bench 1/)
  // sous la reponse qui a mis la place en test : un bouton vers la page du jeu (pas le Creator Hub), dans un nouvel onglet
  const box = /<div class="place-test">[\s\S]*?<\/div>\s*<\/div>/.exec(chat)?.[0] ?? ''
  assert.match(box, /Bench 1/)
  assert.match(box, /<a class="button primary" href="https:\/\/www\.roblox\.com\/games\/9100000003" target="_blank" rel="noopener noreferrer">Jouer/)
  assert.equal(chat.match(/class="place-test"/g)?.length, 1, 'une seule reponse a mis la place en test')
  assert.match(JSON.parse((await t.c.call('GET', `/projects/${t.id}/chats/${a.chat.id}/live`)).text).thread, /class="place-test"/, 'aussi dans le fil rafraichi')

  // pilule 3D
  assert.doesNotMatch(chat, /chip accent"[^>]*>Modifications 3D/)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/chats/${a.chat.id}/three-d`, { csrf: t.csrf, on: '1' })).res.status, 303)
  chat = (await t.c.call('GET', `/projects/${t.id}/chats/${a.chat.id}`)).text
  assert.match(chat, /chip accent"[^>]*>Modifications 3D/)
  assert.match(chat, /Desactiver les modifications 3D/)

  const eid = (t.c.db.prepare('SELECT id FROM experiences WHERE place_id = 9100000003').get() as { id: number }).id
  assert.equal((await t.c.call('POST', `/projects/${t.id}/experiences/${eid}/lease/release`, { csrf: 'faux' })).res.status, 403)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/experiences/${eid}/lease/release`, { csrf: t.csrf })).res.status, 303)
  assert.equal(leaseOfChat(t.c.db, a.chat.id), undefined)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/experiences/${eid}/lease/release`, { csrf: t.csrf })).res.status, 404)
})

// --- changements 3D de DEVELOP : proposes par l'IA, valides par l'utilisateur, appliques sous verrou court ----------------------------
test('DEVELOP : propose (avec sa place de test en travail), valide par l\'utilisateur, applique sous verrou, compte rendu', async () => {
  const t = await setup()
  const a = t.chatFor('Map')
  const SCRIPT = 'local p = Instance.new("Part")\np.Name = "Pont"\np.Parent = workspace'
  // sans place de test : refuse
  assert.equal((await a.post('develop-propose', { title: 'Pont', script: SCRIPT })).status, 409)
  await a.lease()
  const pr = await json(await a.post('develop-propose', { title: '  Pont  ', script: SCRIPT, rehearsal: 'ok' }))
  assert.equal(pr.status, 'proposed')
  const id = pr.id as number
  // pas encore valide : l'application est refusee, rien n'est verrouille
  const early = await a.post('develop-apply', { patchId: id })
  assert.equal(early.status, 409)
  assert.match(String((await json(early)).error), /pas encore valide/)

  // l'utilisateur valide (accord explicite) : un message pour l'IA est renvoye
  const v = await t.c.call('POST', `/projects/${t.id}/chats/${a.chat.id}/develop/${id}`, { csrf: t.csrf, do: 'validate' })
  assert.equal(v.res.status, 303)
  assert.equal(getPatch(t.c.db, id)!.status, 'validated')
  assert.match(applyPrompt(getPatch(t.c.db, id)!), new RegExp(`develop_apply", patch=${id}`))

  a.nextTurn()
  const ap = await json(await a.post('develop-apply', { patchId: id }))
  assert.deepEqual([ap.placeId, ap.universeId, ap.script, ap.robloxUserId], ['9100000002', '3828411582', SCRIPT, '1001'], 'le script VALIDE, sur DEVELOP')
  assert.equal(getPatch(t.c.db, id)!.status, 'applying')
  // un autre chat ne peut pas toucher DEVELOP pendant ce temps
  const b = t.chatFor('Autre')
  await b.lease()
  const idB = (await json(await b.post('develop-propose', { title: 'Arbre', script: 'x()' }))).id as number
  await t.c.call('POST', `/projects/${t.id}/chats/${b.chat.id}/develop/${idB}`, { csrf: t.csrf, do: 'validate' })
  const locked = await b.post('develop-apply', { patchId: idB })
  assert.equal(locked.status, 409)
  assert.match(String((await json(locked)).error), /deja en cours de modification/)

  assert.equal((await json(await a.post('develop-done', { patchId: id, ok: true, version: 31 }))).status, 'applied')
  assert.deepEqual([getPatch(t.c.db, id)!.version, getPatch(t.c.db, id)!.place_id], [31, 9100000002])
  // DEVELOP libre : l'autre chat passe ; un echec avant modification le laisse valide
  assert.equal((await json(await b.post('develop-apply', { patchId: idB }))).script, 'x()')
  assert.equal((await json(await b.post('develop-done', { patchId: idB, ok: false, retry: true, error: 'DEVELOP ouvert ailleurs' }))).status, 'validated')
  // le patch d'un autre chat est introuvable
  assert.equal((await a.post('develop-apply', { patchId: idB })).status, 404)
})

test('DEVELOP : verrou perime libere tout seul ; validation trop ancienne ; refus et retrait de l\'accord ; nouvelle proposition remplace l\'ancienne', async () => {
  const t = await setup()
  const a = t.chatFor('Map')
  await a.lease()
  const first = (await json(await a.post('develop-propose', { title: 'Un', script: 'x()' }))).id as number
  const second = (await json(await a.post('develop-propose', { title: 'Deux', script: 'y()' }))).id as number
  assert.equal(getPatch(t.c.db, first)!.status, 'superseded')
  // une proposition remplacee ne se valide plus
  const stale = await t.c.call('POST', `/projects/${t.id}/chats/${a.chat.id}/develop/${first}`, { csrf: t.csrf, do: 'validate' }, { accept: 'application/json' })
  assert.equal(stale.res.status, 409)

  await t.c.call('POST', `/projects/${t.id}/chats/${a.chat.id}/develop/${second}`, { csrf: t.csrf, do: 'validate' })
  assert.equal(revokePatch(t.c.db, a.chat.id, second), true)
  assert.equal((await a.post('develop-apply', { patchId: second })).status, 409, 'accord retire')

  const third = (await json(await a.post('develop-propose', { title: 'Trois', script: 'z()' }))).id as number
  decidePatch(t.c.db, a.chat.id, third, true, Date.now() - VALID_MS - 1000)
  assert.match(String((await json(await a.post('develop-apply', { patchId: third }))).error), /plus de 24 h/)

  const fourth = (await json(await a.post('develop-propose', { title: 'Quatre', script: 'w()' }))).id as number
  decidePatch(t.c.db, a.chat.id, fourth, true)
  const begun = beginApply(t.c.db, t.id, a.chat.id, fourth, 9100000002, Date.now() - LOCK_MS - 1000)
  assert.notEqual(typeof begun, 'string')
  // le Worker n'a jamais rendu compte : le verrou tombe, le changement redevient valide et peut etre reapplique
  assert.equal(patchesForJobs(t.c.db, [getPatch(t.c.db, fourth)!.job_id]).get(getPatch(t.c.db, fourth)!.job_id)!.at(-1)!.status, 'validated')
  assert.equal((await a.post('develop-apply', { patchId: fourth })).status, 200)
  // refus par l'utilisateur
  const fifth = (await json(await a.post('develop-propose', { title: 'Cinq', script: 'v()' }))).id as number
  await t.c.call('POST', `/projects/${t.id}/chats/${a.chat.id}/develop/${fifth}`, { csrf: t.csrf, do: 'reject' })
  assert.equal(getPatch(t.c.db, fifth)!.status, 'rejected')
})
