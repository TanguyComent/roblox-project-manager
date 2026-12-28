import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { createProject } from '../src/projects.ts'
import type { AssetUpload } from '../src/roblox.ts'
import { SORT_BATCH, searchSounds, soundCounts } from '../src/sound-library.ts'
import { getSound } from '../src/sounds.ts'
import { createWorker, finishJob, getJob, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'
import { flac, mp3, ogg, wav } from './make-audio.ts'
import { makeZip } from './make-zip.ts'
import { connectRoblox } from './roblox-helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-sndlib-data-'))
const file = (id: string) => join(config.dataDir, 'sounds', id)

async function setup(o: { roblox?: boolean } = {}) {
  const uploads: AssetUpload[] = []
  const base = fakeRoblox().client
  const roblox = { ...base, createAsset: async (_k: string, up: AssetUpload) => { uploads.push(up); return { operationId: 'op' } }, getAssetOperation: async () => ({ done: true, assetId: '777', moderation: 'approved', error: null }) } as typeof base
  const c = client({ roblox, publishSleep: async () => {} })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const account = o.roblox ? (await connectRoblox(c)).accountId ?? null : null
  c.db.prepare('UPDATE roblox_accounts SET scopes_json = ?').run(JSON.stringify([{ name: 'asset', operations: ['write'], userIds: [], groupIds: [], universeIds: [] }]))
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: account })
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const up = async (name: string, data: Buffer, over: Record<string, string> = {}, path = '/sounds/upload') => {
    const r = await c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie: c.getCookie(), 'x-csrf': csrf, 'x-file-name': encodeURIComponent(name), ...over }, body: new Uint8Array(data) })
    return { status: r.status, j: (r.status === 302 ? {} : await r.json()) as Record<string, any> }
  }
  let n = 0
  const add = async (name: string) => { const r = await up(name, mp3(40, ++n)); assert.equal(r.status, 200, r.j.error); return r.j.id as string }
  const post = async (path: string, body: Record<string, string> = {}) => { const r = await c.call('POST', path, { csrf, ...body }, { accept: 'application/json' }); return { status: r.res.status, j: JSON.parse(r.text) as Record<string, any> } }
  const info = async (id: string) => (JSON.parse((await c.call('GET', `/sounds/${id}/info`)).text) as { html: string }).html
  const jobs = (kind: string) => (c.db.prepare('SELECT id FROM jobs WHERE kind = ? ORDER BY id').all(kind) as { id: number }[]).map((r) => r.id)
  const finish = (job: number, output: unknown, ok = true) => { markJobRunning(c.db, job, w.id); if (ok) finishJob(c.db, job, 'succeeded', output); else finishJob(c.db, job, 'failed', undefined, 'panne') }
  return { c, csrf, userId, project, worker: w, uploads, up, add, post, info, jobs, finish, sound: (id: string) => getSound(c.db, userId, id)! }
}

test('depot : quatre formats reconnus par leur contenu, refus, doublon, limites, CSRF, authentification', async () => {
  const t = await setup()
  const r = await t.up('UI_Click-01.wav', wav(500, 48000))
  assert.deepEqual([r.status, r.j.name], [200, 'UI Click 01'])
  const s = t.sound(r.j.id)
  assert.deepEqual([s.status, s.in_library, s.source, s.kind, s.mime, s.duration_ms, s.sample_rate, s.project_id], ['pending', 1, 'upload', 'effect', 'audio/wav', 500, 48000, null])
  assert.equal((await t.up('faux-nom.mp3', ogg(60_000, 44100))).status, 200)
  assert.deepEqual(t.c.db.prepare("SELECT kind, mime FROM sounds WHERE file_name = 'faux-nom.mp3'").get(), Object.assign(Object.create(null), { kind: 'music', mime: 'audio/ogg' }), 'contenu et non extension ; un son long est suppose musical')
  assert.equal((await t.up('a.flac', flac(900, 44100))).status, 200)
  const twin = await t.up('copie.wav', wav(500, 48000))
  assert.deepEqual([twin.status, /UI Click 01/.test(twin.j.error)], [409, true])
  assert.equal((await t.up('x.mp3', Buffer.from('MZ pas un son'))).status, 400)
  assert.equal((await t.up('a.mp3', mp3(), { 'x-csrf': 'faux' })).status, 403)
  assert.equal((await t.up('a.mp3', mp3(), { cookie: '' })).status, 302)
  const keep = { ...config.sounds }
  try {
    config.sounds.maxSounds = 3
    assert.match((await t.up('b.mp3', mp3())).j.error, /pleine/)
    Object.assign(config.sounds, keep, { userQuota: 10 })
    assert.equal((await t.up('b.mp3', mp3())).status, 413)
    Object.assign(config.sounds, keep, { maxFile: 10 })
    assert.equal((await t.up('b.mp3', mp3())).status, 413)
  } finally { Object.assign(config.sounds, keep) }
  const played = await t.c.app.request(`${ORIGIN}/sounds/${r.j.id}/file`, { headers: { cookie: t.c.getCookie() } })
  assert.equal(played.headers.get('content-type'), 'audio/wav')
})

test('pack ZIP : seuls les sons sont gardes, avec leur pack et leur dossier ; doublons et fichiers illisibles comptes', async () => {
  const t = await setup()
  const zip = makeZip([
    { name: 'Pas/Herbe/step_01.wav', data: wav(300, 44100, 1) }, { name: 'Pas/Herbe/step_02.wav', data: wav(300, 44100, 2) }, { name: 'Pas/copie.wav', data: wav(300, 44100, 1) },
    { name: 'licence.txt', data: Buffer.from('CC0') }, { name: 'casse.mp3', data: Buffer.from('rien') },
  ])
  const r = await t.up('Foley Pack.zip', zip, {}, '/sounds/upload-zip')
  assert.deepEqual(r.j, { added: 2, duplicates: 1, ignored: 1, rejected: 1, stopped: null })
  assert.deepEqual({ ...t.c.db.prepare("SELECT title, origin, hint, status FROM sounds WHERE file_name = 'step_01.wav'").get() }, { title: 'step 01', origin: 'Foley Pack', hint: 'Pas/Herbe', status: 'pending' })
  assert.equal((await t.up('x.zip', Buffer.from('pas une archive'), {}, '/sounds/upload-zip')).status, 400)
})

test('tri : lot envoye a l agent, resultat revalide, serie poursuivie, echec et annulation', async () => {
  const t = await setup()
  assert.equal((await t.post('/sounds/sort')).status, 409, 'rien a trier')
  const [a, b, c] = [await t.add('sword_hit.mp3'), await t.add('0042.mp3'), await t.add('rain.mp3')]
  assert.equal((await t.post('/sounds/sort', { count: '0' })).status, 400)
  assert.equal((await t.post('/sounds/sort', { count: '2' })).status, 200)
  assert.equal((await t.post('/sounds/sort')).status, 409, 'un tri a la fois')
  assert.equal((await t.post(`/sounds/${a}/edit`, { title: 'x' })).status, 409)
  assert.equal((await t.post(`/sounds/${a}/delete`)).status, 409)
  const [job] = t.jobs('sound.sort')
  const payload = getJob(t.c.db, t.userId, job)!.payload as { sounds: { id: string; name: string }[]; categories: string[] }
  assert.deepEqual(payload.sounds.map((s) => [s.id, s.name]), [[a, 'sword_hit.mp3'], [b, '0042.mp3']])
  assert.ok(payload.categories.includes('combat'))
  t.finish(job, { sorted: [
    { id: a, kind: 'effect', category: 'Combat !', subject: 'Épée', title: 'Coup <i>', description: 'Coup d\'epee.', tags: ['Epee', 'sword', 'sword'] },
    { id: b, category: '', description: 'Nom sans indication.' }, { id: c, category: 'pirate', description: 'pas dans ce lot' }, 'x', null,
  ] })
  await t.c.call('GET', '/sounds')
  const s = t.sound(a)
  assert.deepEqual([s.status, s.category, s.subject, s.title, s.tags], ['sorted', 'combat', 'epee', 'Coup <i>', 'epee,sword'])
  assert.deepEqual([t.sound(b).category, t.sound(c).status], ['a-identifier', 'pending'])
  assert.equal(t.jobs('sound.sort').length, 1, 'deux sons demandes, deux sons ranges : la serie s arrete')

  await t.post('/sounds/sort')
  t.finish(t.jobs('sound.sort')[1], null, false)
  assert.match((await t.c.call('GET', '/sounds?view=pending')).text, /Le tri a echoue : panne/)
  assert.equal(t.sound(c).status, 'pending')
  await t.post('/sounds/sort')
  await t.post('/sounds/sort/cancel')
  assert.deepEqual(soundCounts(t.c.db, t.userId), { pending: 1, sorting: 0, sorted: 2 })
})

test('tri d un gros depot : charge utile bornee, et les lots s enchainent', async () => {
  const t = await setup()
  const put = t.c.db.prepare("INSERT INTO sounds (id, user_id, source, in_library, status, kind, title, file_name, origin, hint, duration_ms, size, created_at) VALUES (?, ?, 'upload', 1, 'pending', 'effect', 't', ?, ?, ?, 1000, 1, ?)")
  for (let i = 0; i < 200; i++) put.run(i.toString(16).padStart(32, '0'), t.userId, `${'"nom" '.repeat(18)}${i}.wav`, 'pack '.repeat(12), 'dossier/'.repeat(15), i)
  await t.post('/sounds/sort')
  const sent = () => (getJob(t.c.db, t.userId, t.jobs('sound.sort').at(-1)!)!.payload as { sounds: { id: string }[] } | null)?.sounds ?? []
  const first = sent()
  assert.ok(first.length > 20 && first.length <= SORT_BATCH, `${first.length} sons dans une charge lisible`)
  t.finish(t.jobs('sound.sort')[0], { sorted: first.map((s) => ({ id: s.id, category: 'pas', description: 'd' })) })
  await t.c.call('GET', '/sounds/live')
  assert.equal(t.jobs('sound.sort').length, 2, 'lot suivant lance')
  assert.notEqual(sent()[0].id, first[0].id)
})

test('page : regroupement, filtre, echappement, fenetre, modification, renommage, suppression', async () => {
  const t = await setup()
  const id = await t.add('<b>clic.mp3')
  let page = (await t.c.call('GET', '/sounds')).text
  assert.match(page, /data-view="pending"/, 'rien de range : la page s ouvre sur les sons en attente')
  assert.ok(!page.includes('<b>clic'))
  assert.match(await t.info(id), /En attente de tri[\s\S]*name="category"/)
  assert.equal((await t.post(`/sounds/${id}/edit`, { title: 'Clic menu', kind: 'effect', category: 'Interface', subject: 'bouton', description: 'Clic <doux>', tags: 'clic, click', loop: '1' })).status, 200)
  assert.deepEqual([t.sound(id).status, t.sound(id).category, t.sound(id).looped], ['sorted', 'interface', 1], 'ranger a la main suffit')
  page = (await t.c.call('GET', '/sounds')).text
  assert.match(page, /class="folder">interface<[\s\S]*Clic menu[\s\S]*Effet en boucle · 1 s[\s\S]*<audio controls preload="none" loop[\s\S]*Clic &lt;doux&gt;/)
  assert.match((await t.c.call('GET', '/sounds?q=CLICK')).text, /Clic menu/)
  assert.match((await t.c.call('GET', '/sounds?q=tambour')).text, /Aucun son ne correspond/)
  for (const g of ['subject', 'kind', 'recent']) assert.match((await t.c.call('GET', `/sounds?view=sorted&group=${g}`)).text, /Clic menu/)
  assert.equal((await t.c.call('POST', '/sounds/rename', { csrf: t.csrf, facet: 'category', from: 'interface', to: 'Menus' })).res.headers.get('location'), '/sounds?group=category')
  assert.equal(t.sound(id).category, 'menus')
  assert.equal((await t.post('/sounds/rename', { facet: 'title', from: 'a', to: 'b' })).status, 400)
  assert.equal((await t.post(`/sounds/${id}/delete`, { csrf: 'faux' })).status, 403)
  assert.equal((await t.post(`/sounds/${id}/delete`)).status, 200)
  assert.deepEqual([t.sound(id), existsSync(file(id))], [undefined, false])
  assert.equal((await t.post(`/sounds/${id}/delete`)).status, 404)
})

test('agents : cherchent dans la bibliotheque depuis tout projet, y publient, sont prevenus d un autre proprietaire', async () => {
  const t = await setup({ roblox: true })
  const id = await t.add('sword_hit.mp3')
  await t.post(`/sounds/${id}/edit`, { title: 'Coup d\'epee', category: 'combat', tags: 'epee, sword' })
  const chat = createChat(t.c.db, t.project.id, 'Test')
  const job = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  addExchange(t.c.db, chat.id, 'Un son', job)
  markJobRunning(t.c.db, job, t.worker.id)
  const auth = { authorization: `Bearer ${t.worker.token}`, 'content-type': 'application/json' }
  const get = async (q: string, j = job) => { const r = await t.c.app.request(`${ORIGIN}/api/worker/sounds?jobId=${j}&${q}`, { headers: auth }); return { status: r.status, j: (await r.json()) as { sounds: Record<string, any>[]; categories: string[] } } }
  const found = await get('q=sword')
  assert.deepEqual([found.j.sounds[0].id, found.j.sounds[0].library, found.j.categories], [id, true, ['combat']])
  assert.equal((await get(`q=${id}`)).j.sounds.length, 1, 'par identifiant')
  assert.equal((await get('category=magie')).j.sounds.length, 0)
  assert.equal((await get('kind=music')).j.sounds.length, 0)
  const pub = await (await t.c.app.request(`${ORIGIN}/api/worker/sounds/publish`, { method: 'POST', headers: auth, body: JSON.stringify({ jobId: job, ids: [id] }) })).json() as { sounds: Record<string, any>[] }
  assert.deepEqual([pub.sounds[0].reference, pub.sounds[0].foreign, t.uploads.length], ['rbxassetid://777', false, 1])
  t.c.db.prepare("UPDATE sounds SET roblox_owner = 'group:9' WHERE id = ?").run(id)
  assert.equal((await get('q=epee')).j.sounds[0].foreign, true)

  // recherche par description : la meme route, sans projet, et rien d'autre
  assert.equal((await t.post('/sounds/find', { query: 'x' })).status, 400)
  const { j } = await t.post('/sounds/find', { query: 'un coup d\'epee' })
  assert.equal((await t.post('/sounds/find', { query: 'encore un' })).status, 409)
  assert.equal((await get('q=epee', j.jobId)).status, 403, 'tache pas encore commencee')
  markJobRunning(t.c.db, j.jobId, t.worker.id)
  assert.equal((await get('q=epee', j.jobId)).j.sounds.length, 1)
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/sounds/publish`, { method: 'POST', headers: auth, body: JSON.stringify({ jobId: j.jobId, ids: [id] }) })).status, 403)
  finishJob(t.c.db, j.jobId, 'succeeded', { matches: [{ id, why: 'Le <b> bon' }, { id }, { id: 'f'.repeat(32) }, 4] })
  const done = JSON.parse((await t.c.call('GET', `/sounds/find/${j.jobId}`)).text) as { state: string; html: string }
  assert.equal(done.state, 'done')
  assert.match(done.html, /1 son\(s\)[\s\S]*Le &lt;b&gt; bon/)
  assert.equal((await t.c.call('GET', `/sounds/find/${job}`)).res.status, 404)
})

test('son d un chat : garde dans la bibliotheque, il survit au chat et au projet ; sinon il disparait', async () => {
  const t = await setup()
  const chat = createChat(t.c.db, t.project.id, 'Test')
  const put = t.c.db.prepare("INSERT INTO sounds (id, user_id, project_id, chat_id, source, kind, title, prompt, category, duration_ms, size, created_at) VALUES (?, ?, ?, ?, 'generated', 'effect', ?, 'p', 'divers', 1000, 1, ?)")
  const [a, b] = ['a'.repeat(32), 'b'.repeat(32)]
  put.run(a, t.userId, t.project.id, chat.id, 'Garde', 1)
  put.run(b, t.userId, t.project.id, chat.id, 'Jete', 2)
  assert.doesNotMatch((await t.c.call('GET', '/sounds?view=sorted')).text, /Garde/)
  assert.equal((await t.post(`/sounds/${b}/edit`, { title: 'x' })).status, 404, 'hors bibliotheque')
  assert.equal(searchSounds(t.c.db, t.userId, {}).length, 0)
  assert.equal(searchSounds(t.c.db, t.userId, { projectId: t.project.id }).length, 2)
  assert.match((await t.post(`/sounds/${a}/keep`)).j.html, /✓ Bibliotheque/)
  assert.match((await t.c.call('GET', '/sounds?view=sorted')).text, /Garde/)
  await t.c.call('POST', `/projects/${t.project.id}/chats/${chat.id}/delete`, { csrf: t.csrf })
  await t.c.call('POST', `/projects/${t.project.id}/delete`, { csrf: t.csrf, confirm: 'Mon Jeu' })
  assert.deepEqual([t.sound(a)?.project_id, t.sound(b)], [null, undefined])
})

test('publication depuis la bibliotheque : cible choisie, format conserve, fichier hors limites de Roblox refuse avant l envoi', async () => {
  const t = await setup({ roblox: true })
  const ok = (await t.up('porte.ogg', ogg(2000, 44100))).j.id as string
  assert.equal((await t.post(`/sounds/${ok}/publish`)).status, 409, 'sans projet, il faut dire ou')
  assert.match(await t.info(ok), /Projet « Mon Jeu »/)
  assert.equal((await t.post(`/sounds/${ok}/publish`, { target: `project:${t.project.id}` })).status, 200)
  assert.deepEqual([t.uploads[0].type, t.uploads[0].contentType, t.uploads[0].fileName], ['Audio', 'audio/ogg', 'sound.ogg'])
  assert.match(await t.info(ok), /rbxassetid:\/\/777/)
  for (const [name, data, why] of [['long.wav', wav(421_000, 8000), /7 minutes/], ['haut.flac', flac(1000, 96000), /48 000 Hz/]] as const) {
    const id = (await t.up(name, data)).j.id as string
    assert.match(await t.info(id), why)
    assert.match((await t.post(`/sounds/${id}/publish`, { target: `project:${t.project.id}` })).j.html, why)
  }
  assert.equal(t.uploads.length, 1)
})

test('selecteur du chat : les sons de la bibliotheque', async () => {
  const t = await setup()
  const id = await t.add('pluie.mp3')
  const chat = createChat(t.c.db, t.project.id, 'Test')
  const r = JSON.parse((await t.c.call('GET', `/projects/${t.project.id}/chats/${chat.id}/library-picker?type=sounds&q=PLUIE`)).text) as { items: { id: string; title: string }[] }
  assert.deepEqual(r.items.map((i) => [i.id, i.title]), [[id, 'pluie']])
})
