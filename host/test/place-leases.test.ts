import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { LOCK_MS, VALID_MS, applyPrompt, beginApply, decidePatch, getPatch, patchesForJobs, revokePatch } from '../src/develop-patches.ts'
import { leaseOfChat, listBenches, releaseChatLease, releaseTestingBench, reserveBench, setLeaseState } from '../src/place-leases.ts'
import { addExperience, createProject } from '../src/projects.ts'
import type { PlaceOperation, RobloxClient } from '../src/roblox.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { fakeRogit } from './fake-rogit.ts'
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
  assert.equal(reserveBench(t.db, t.project.id, b.id, 'rogit')!.id, t.benches[1].id)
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

async function setup(benches: string[] = ['9100000003', '9100000004'], o: { activate?: boolean; rogitInstalled?: boolean } = {}) {
  const rb = fakeRoblox()
  const places = fakePlaces()
  const rg = fakeRogit({ installed: o.rogitInstalled })
  const c = client({ roblox: { ...rb.client, ...places.c }, publishSleep: async () => {}, rogit: rg.rogit })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  await connectRoblox(c)
  const acc = c.db.prepare('SELECT id FROM roblox_accounts ORDER BY id LIMIT 1').get() as { id: number }
  const created = await c.call('POST', '/projects', { csrf, name: 'Steal Treasure', repoMode: 'none', robloxAccountId: String(acc.id) })
  const id = Number(/\/projects\/(\d+)/.exec(created.res.headers.get('location')!)![1])
  await c.call('POST', `/projects/${id}/experiences`, { csrf, kind: 'dev', universeId: '3828411582', placeId: '9100000002' })
  for (const p of benches) await c.call('POST', `/projects/${id}/experiences`, { csrf, kind: 'bench', universeId: '3828411582', placeId: p })
  // RoGit active pour le projet (sans emplacements) : DEVELOP marquee et republiee, premier commit sur main
  if (o.activate ?? true) {
    await c.call('POST', `/projects/${id}/rogit`, { csrf, slot: '' })
    places.log.length = 0
    rg.log.length = 0
  }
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
      lease: () => c.app.request(`${ORIGIN}/api/worker/place-lease?jobId=${job}`, { method: 'POST', headers: auth }),
      post: (path: string, extra: Record<string, unknown> = {}) => c.app.request(`${ORIGIN}/api/worker/${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, ...extra }) }),
    }
  }
  return { c, csrf, id, places, rg, chatFor, repo: `p${id}` }
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>
const str = (b: Buffer | undefined) => b?.toString('latin1')

test('RoGit : activation (DEVELOP marquee et republiee, premier commit) ; refusee si Studio est ouvert sur DEVELOP ; sans RoGit, pas de place', async () => {
  const t = await setup(['9100000003'], { activate: false })
  let page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.match(page, /Activer RoGit/)
  t.places.state.open.add('9100000002')
  let r = await t.c.call('POST', `/projects/${t.id}/rogit`, { csrf: t.csrf, slot: '' })
  assert.equal(r.res.status, 409)
  assert.match(r.text, /Un Studio est ouvert sur la place DEVELOP/)
  assert.equal(t.rg.repos.size, 0, 'le depot cree est supprime : rien n\'a change')
  assert.ok(t.rg.log.includes(`drop ${t.repo}`))
  assert.equal((await t.chatFor('Combat').lease()).status, 409, 'pas de place de test sans RoGit actif')
  t.places.state.open.clear()
  r = await t.c.call('POST', `/projects/${t.id}/rogit`, { csrf: t.csrf, slot: '' })
  assert.equal(r.res.status, 200)
  assert.match(r.text, /RoGit actif pour ce projet : premier commit [0-9a-f]{8} sur main, DEVELOP republiee avec les identifiants/)
  assert.equal(str(t.places.published.get('9100000002')), '<roblox!develop +ids', 'DEVELOP porte les memes identifiants que RoGit')
  assert.equal(t.rg.repos.get(t.repo)!.get('main')![0].data, '<roblox!develop +ids')
  page = (await t.c.call('GET', `/projects/${t.id}`)).text
  assert.match(page, /3D versionnee \(RoGit\)/)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/rogit`, { csrf: t.csrf, slot: '' })).res.status, 409, 'deja actif')

  const u = await setup(['9100000003'], { activate: false, rogitInstalled: false })
  assert.match((await u.c.call('GET', `/projects/${u.id}`)).text, /RoGit n'est pas installe sur le Host/)
  assert.match(String((await json(await u.chatFor('Combat').lease())).error), /RoGit n'est pas installe/)
})

test('API : reserver publie la branche RoGit du chat (creee depuis main) ; rappeler rend la meme place', async () => {
  const t = await setup()
  const a = t.chatFor('Combat')
  const r = await a.lease()
  assert.equal(r.status, 200)
  const j = await json(r)
  assert.deepEqual([j.placeId, j.universeId, j.source, j.status, j.branch, j.branchCreated], ['9100000003', '3828411582', 'rogit', 'published', `chat-${a.chat.id}`, true])
  assert.equal(j.robloxUserId, '1001', "Studio s'ouvre avec le compte du projet")
  assert.deepEqual(t.places.log, ['download 9100000002', 'publish 9100000003'], 'DEVELOP sert de base a l\'export')
  assert.deepEqual(t.rg.log, [`branch ${t.repo} chat-${a.chat.id}`, `export ${t.repo} chat-${a.chat.id}`])
  assert.equal(str(t.places.published.get('9100000003')), `<roblox!rogit ${t.repo} chat-${a.chat.id} <roblox!develop +ids`)
  assert.equal((await json(await a.lease())).status, 'already-leased')
  assert.equal(t.places.log.length, 2, 'rien n\'est republie')
})

test('API : plus de place disponible ; publication qui attend que Studio soit vu ferme', async () => {
  const t = await setup(['9100000003'])
  const a = t.chatFor('Decor')
  t.places.state.busy = 2 // Studio vient d'etre ferme : Roblox refuse deux fois, puis accepte
  const j = await json(await a.lease())
  assert.deepEqual([j.placeId, j.source, j.status], ['9100000003', 'rogit', 'published'])
  const b = t.chatFor('Autre')
  const full = await b.lease()
  assert.equal(full.status, 409)
  const error = String((await json(full)).error)
  assert.match(error, /Aucune place de test disponible \(1 au total.*NE REESSAIE PAS.*seul l'utilisateur/)
  assert.ok(error.length < 390, "l'outil test_place coupe les erreurs a 400 caracteres")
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

test('API : liberation = commit RoGit de la place ; mise en test (publiee), reprise au tour suivant, prochaine reservation depuis la branche', async () => {
  const t = await setup(['9100000003'])
  const a = t.chatFor('Combat')
  await a.lease()
  t.places.saved.set('9100000003', place('travail de l IA'))
  const r = await json(await a.post('place-release', { state: 'testing' }))
  assert.deepEqual([r.state, r.published, r.version], ['testing', true, '4'])
  assert.deepEqual((r.rogit as Record<string, unknown>).created, true)
  assert.equal((r.rogit as Record<string, unknown>).text, '2 ajouts')
  assert.ok(t.rg.log.includes(`commit ${t.repo} chat-${a.chat.id} <roblox!travail de l IA`), 'la derniere sauvegarde est commitee sur la branche du chat')
  assert.deepEqual(t.places.published.get('9100000003'), place('travail de l IA'), 'la meme sauvegarde est publiee')
  assert.equal(t.places.log.filter((l) => l === 'download 9100000003').length, 1, 'telechargee une seule fois')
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
  const again = await json(await a.post('place-release'))
  assert.deepEqual([again.state, (again.rogit as Record<string, unknown>).created], ['available', false], 'rien de nouveau a commiter')
  assert.deepEqual(await json(await a.post('place-release')), { released: null })
  assert.equal((await a.post('place-release', { state: 'garde' })).status, 400)

  // la prochaine reservation repart de la branche du chat, pas de DEVELOP
  await a.lease()
  assert.equal(str(t.places.published.get('9100000003')), `<roblox!rogit ${t.repo} chat-${a.chat.id} <roblox!travail de l IA`)
})

test('API : commit RoGit impossible, la place reste au chat (rien ne l\'ecrase) ; jeton exige', async () => {
  const t = await setup(['9100000003'])
  const a = t.chatFor('Combat')
  await a.lease()
  t.rg.state.commitFails = 'disque plein'
  const r = await json(await a.post('place-release'))
  assert.equal(r.state, 'kept')
  assert.match(String(r.error), /Commit RoGit impossible : disque plein/)
  assert.equal(leaseOfChat(t.c.db, a.chat.id)!.state, 'testing')
  assert.equal(leaseOfChat(t.c.db, a.chat.id)!.uncommitted, 1, '« Merger dans main » ne doit pas rendre la place')
  a.nextTurn()
  assert.equal((await t.chatFor('Autre').lease()).status, 409, 'la place n\'est pas reprise par un autre chat')
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/place-lease?jobId=1`, { method: 'POST', headers: { authorization: 'Bearer faux' } })).status, 403)
})

test('API RoGit : etat de la branche ; fusion de main refusee tant que la place est au chat ; conflits renvoyes ; resolutions transmises', async () => {
  const t = await setup(['9100000003'])
  const a = t.chatFor('Combat')
  let st = await json(await a.post('rogit', { action: 'status' }))
  assert.equal(st.exists, false)
  await a.lease()
  t.places.saved.set('9100000003', place('maison'))
  const refused = await a.post('rogit', { action: 'merge' })
  assert.equal(refused.status, 409)
  assert.match(String((await json(refused)).error), /libere-la d'abord/)
  await a.post('place-release')
  // l'utilisateur committe DEVELOP sur main
  t.rg.repos.get(t.repo)!.get('main')!.push({ hash: '9999abcdef', data: 'pont' })
  st = await json(await a.post('rogit', { action: 'status' }))
  assert.deepEqual([st.exists, st.behind, st.diffFromMain], [true, 1, '1 ajout'])
  t.rg.state.merge = { status: 'conflicts', unknown: [], conflicts: [{ id: 'c-0123abcd', kind: 'property', path: 'Workspace/Mur', class: 'Part', field: 'Color', base: 1, ours: 2, theirs: 3 }] }
  const c = await json(await a.post('rogit', { action: 'merge', resolutions: { 'c-0123abcd': { pick: 'theirs' }, 'pas-un-id': { pick: 'ours' }, 'c-11111111': { value: { Color3: [1, 0, 0] } } } }))
  assert.equal(c.status, 'conflicts')
  assert.ok(t.rg.log.includes(`merge ${t.repo} main->chat-${a.chat.id} {"c-0123abcd":{"pick":"theirs"},"c-11111111":{"value":{"Color3":[1,0,0]}}}`), 'identifiants invalides ecartes')
  t.rg.state.merge = null
  const m = await json(await a.post('rogit', { action: 'merge' }))
  assert.deepEqual([m.status, m.text], ['merged', '1 ajout'])
  assert.equal((await a.post('rogit', { action: 'autre' })).status, 400)
})

test('API : projet sans place de test', async () => {
  const t = await setup([])
  const r = await t.chatFor('Combat').lease()
  assert.equal(r.status, 409)
  assert.match(String((await json(r)).error), /aucune place de test/)
})

// --- pages --------------------------------------------------------------------------------------------------------------------------
test('pages : etats des places, liberation d\'une place en test (commitee avant)', async () => {
  const t = await setup()
  const a = t.chatFor('Combat')
  await a.lease()
  let page = (await t.c.call('GET', `/projects/${t.id}/experiences`)).text
  assert.match(page, />Working<\/span> <a href="\/projects\/\d+\/chats\/\d+">Combat<\/a> <span class="muted">· partie de sa branche RoGit chat-\d+/)
  assert.match(page, /<span class="chip">Available<\/span>/, 'la seconde place est disponible')
  assert.doesNotMatch(page, /\/lease\/release/, 'une place en travail ne se libere pas depuis la page')

  let chat = (await t.c.call('GET', `/projects/${t.id}/chats/${a.chat.id}`)).text
  assert.match(chat, /Place : Bench 1/)
  assert.doesNotMatch(chat, /Modifications 3D/, 'plus de pilule 3D : toute place est commitee')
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

  // l'utilisateur a retouche la place pendant son test : sa liberation commite ces retouches
  t.places.saved.set('9100000003', place('retouche a la main'))
  const eid = (t.c.db.prepare('SELECT id FROM experiences WHERE place_id = 9100000003').get() as { id: number }).id
  assert.equal((await t.c.call('POST', `/projects/${t.id}/experiences/${eid}/lease/release`, { csrf: 'faux' })).res.status, 403)
  assert.equal((await t.c.call('POST', `/projects/${t.id}/experiences/${eid}/lease/release`, { csrf: t.csrf })).res.status, 303)
  assert.ok(t.rg.log.includes(`commit ${t.repo} chat-${a.chat.id} <roblox!retouche a la main`))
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
