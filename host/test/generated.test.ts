import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { DRAFT_TTL_MS, MAX_DRAFTS, addGenerated, deleteGeneratedOfChat, getGenerated, readGenerated, sweepGenerated } from '../src/generated.ts'
import { getImage, listImages } from '../src/library.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

// un vrai PNG 8x6 (en-tete + IHDR) : le Host lit les dimensions dans les octets
const png = (w = 8, h = 6, pad = 30) => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const len = Buffer.alloc(4); len.writeUInt32BE(13)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), len, Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.alloc(pad, 5)])
}
const b64 = (b: Buffer) => b.toString('base64')

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const chat = createChat(c.db, project.id, 'Test')
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  addExchange(c.db, chat.id, 'Fais une epee', job)
  markJobRunning(c.db, job, w.id)
  const headers = (extra: Record<string, string> = {}) => ({ host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), ...extra })
  const user = (path: string, fields: Record<string, string> = {}) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), body: new URLSearchParams({ csrf, ...fields }).toString(), redirect: 'manual' })
  const get = (path: string) => c.app.request(`${ORIGIN}${path}`, { headers: headers() })
  const wpost = (path: string, body: Record<string, unknown>, jobId = job) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId, ...body }) })
  const wget = (path: string, jobId = job) => c.app.request(`${ORIGIN}${path}${path.includes('?') ? '&' : '?'}jobId=${jobId}`, { headers: { authorization: `Bearer ${w.token}` } })
  const send = async (n = 1, prompt = 'Une epee <b>rouge</b>') => {
    const r = await wpost('/api/worker/generated-images', { prompt, images: Array.from({ length: n }, (_, i) => b64(png(8 + i, 6))) })
    return { r, j: (await r.json()) as { images?: { id: string; width: number; height: number }[]; error?: string } }
  }
  return { c, csrf, userId, project, chat, job, user, get, wpost, wget, send, token: w.token, headers }
}

test('depot par un Worker : images rattachees a la tache et au chat, dimensions lues dans les octets, XSS echappe dans le fil', async () => {
  const t = await setup()
  const { r, j } = await t.send(2)
  assert.equal(r.status, 200)
  assert.equal(j.images!.length, 2)
  assert.deepEqual(j.images!.map((i) => [i.width, i.height]), [[8, 6], [9, 6]])
  const row = getGenerated(t.c.db, t.userId, j.images![0].id)!
  assert.deepEqual([row.job_id, row.chat_id, row.approved, row.library_id, row.mime], [t.job, t.chat.id, 0, null, 'image/png'])
  assert.ok(readGenerated(row.id)!.equals(png(8, 6)))
  // le chat affiche les images sous la reponse (vignette, boutons), prompt echappe
  const page = (await (await t.get(`/projects/${t.project.id}/chats/${t.chat.id}/live`)).json()) as { thread: string }
  assert.match(page.thread, new RegExp(`class="gen-card" data-gen="${row.id}"`))
  assert.match(page.thread, new RegExp(`src="/generated/${row.id}/file"`))
  assert.match(page.thread, /data-gen-add=/)
  assert.doesNotMatch(page.thread, /<b>rouge<\/b>/)
  assert.match(page.thread, /&lt;b&gt;rouge&lt;\/b&gt;/)
  assert.doesNotMatch(page.thread, /onclick=|onerror=/)
})

test('depot refuse : jeton, tache, formats, nombre, taille, utilisateur', async () => {
  const t = await setup()
  const bad = (r: Response, status: number, re: RegExp) => r.json().then((j) => { assert.equal(r.status, status); assert.match(String((j as { error: string }).error), re) })
  await bad(await t.c.app.request(`${ORIGIN}/api/worker/generated-images`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: JSON.stringify({ jobId: t.job, images: [b64(png())] }) }), 403, /Jeton invalide/)
  await bad(await t.wpost('/api/worker/generated-images', { images: [b64(png())] }, 99999), 403, /Aucune conversation en cours/)
  await bad(await t.wpost('/api/worker/generated-images', { images: [] }), 400, /1 a 4/)
  await bad(await t.wpost('/api/worker/generated-images', { images: Array(5).fill(b64(png())) }), 400, /1 a 4/)
  await bad(await t.wpost('/api/worker/generated-images', { images: ['pas du base64 !'] }), 400, /invalide/)
  await bad(await t.wpost('/api/worker/generated-images', { images: [b64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))] }), 400, /PNG, JPEG et WebP/)
  await bad(await t.wpost('/api/worker/generated-images', { images: [b64(Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]))] }), 400, /programme|PNG/)
  // une tache qui n'est pas un chat (ou terminee) ne peut rien deposer
  const other = t.c.hub.enqueue(t.userId, 'echo', {}, { requires: [] })
  markJobRunning(t.c.db, other, (t.c.db.prepare('SELECT id FROM workers LIMIT 1').get() as { id: number }).id)
  await bad(await t.wpost('/api/worker/generated-images', { images: [b64(png())] }, other), 403, /Aucune conversation/)
  assert.equal((t.c.db.prepare('SELECT COUNT(*) AS n FROM generated_images').get() as { n: number }).n, 0)
  // plafond de brouillons
  t.c.db.prepare("INSERT INTO generated_images (id, user_id, job_id, chat_id, prompt, mime, size, width, height, sha256, approved, library_id, created_at) SELECT lower(hex(randomblob(16))), ?, ?, ?, '', 'image/png', 1, 1, 1, 'x', 0, NULL, 1 FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) SELECT i FROM n)").run(t.userId, t.job, t.chat.id, MAX_DRAFTS)
  await bad(await t.wpost('/api/worker/generated-images', { images: [b64(png())] }), 413, /Trop d'images generees/)
})

test('fichier : proprietaire seulement, en ligne, sans pouvoir executer', async () => {
  const t = await setup()
  const id = (await t.send()).j.images![0].id
  const r = await t.get(`/generated/${id}/file`)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'image/png')
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  assert.match(r.headers.get('content-security-policy')!, /sandbox/)
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(png(8, 6)))
  assert.equal((await t.get(`/generated/${'0'.repeat(32)}/file`)).status, 404)
  assert.notEqual((await t.c.app.request(`${ORIGIN}/generated/${id}/file`, { headers: { host: 'localhost:3000' }, redirect: 'manual' })).status, 200, 'sans session')
})

test('ajout a la bibliotheque : une fois, en attente de tri, source generee, validee d\'office ; jeton CSRF exige', async () => {
  const t = await setup()
  const id = (await t.send(1, 'Une piece d\'or')).j.images![0].id
  const noCsrf = await t.c.app.request(`${ORIGIN}/generated/${id}/add`, { method: 'POST', headers: t.headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), body: 'csrf=faux' })
  assert.equal(noCsrf.status, 403)
  assert.equal(listImages(t.c.db, t.userId).length, 0)
  const r = await t.user(`/generated/${id}/add`)
  const j = (await r.json()) as { in_library: boolean; approved: boolean; library_id: string }
  assert.deepEqual([r.status, j.in_library, j.approved], [200, true, true])
  const img = getImage(t.c.db, t.userId, j.library_id)!
  assert.deepEqual([img.source, img.status, img.width, img.height, img.origin, img.hint], ['generated', 'pending', 8, 6, 'Generee par IA (chat)', "Une piece d'or"])
  const again = await t.user(`/generated/${id}/add`)
  assert.equal(again.status, 409)
  assert.equal(listImages(t.c.db, t.userId).length, 1)
  assert.equal((await t.user(`/generated/${'1'.repeat(32)}/add`)).status, 404)
})

test('validation comme reference : bascule, vue par le Worker (liste et fichier) de CE chat seulement', async () => {
  const t = await setup()
  const ids = (await t.send(2)).j.images!.map((i) => i.id)
  assert.deepEqual(((await (await t.wget('/api/worker/generated-images')).json()) as { images: unknown[] }).images, [], 'rien de valide au depart')
  assert.equal((await t.wget(`/api/worker/generated-images/${ids[0]}`)).status, 200, 'le Worker relit les images de son chat (reference pour une nouvelle generation)')
  let r = await t.user(`/generated/${ids[0]}/approve`, { approved: '1' })
  assert.equal(((await r.json()) as { approved: boolean }).approved, true)
  const list = ((await (await t.wget('/api/worker/generated-images')).json()) as { images: { id: string; prompt: string; mime: string }[] }).images
  assert.deepEqual(list.map((i) => i.id), [ids[0]])
  assert.match(list[0].prompt, /Une epee/)
  const file = await t.wget(`/api/worker/generated-images/${ids[0]}`)
  assert.equal(file.headers.get('x-image-mime'), 'image/png')
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(png(8, 6)))
  r = await t.user(`/generated/${ids[0]}/approve`, { approved: '0' })
  assert.equal(((await r.json()) as { approved: boolean }).approved, false)
  assert.equal(((await (await t.wget('/api/worker/generated-images')).json()) as { images: unknown[] }).images.length, 0)
  // une image ajoutee a la bibliotheque compte comme validee, et on ne peut plus retirer cette validation
  await t.user(`/generated/${ids[1]}/add`)
  assert.deepEqual(((await (await t.wget('/api/worker/generated-images')).json()) as { images: { id: string }[] }).images.map((i) => i.id), [ids[1]])
  // une image d'un autre chat n'est pas lisible par ce chat
  const other = createChat(t.c.db, t.project.id, 'Autre')
  t.c.db.prepare('UPDATE generated_images SET chat_id = ? WHERE id = ?').run(other.id, ids[0])
  assert.equal((await t.wget(`/api/worker/generated-images/${ids[0]}`)).status, 404)
  // jeton invalide / sans tache en cours
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/generated-images?jobId=${t.job}`, { headers: { authorization: 'Bearer faux' } })).status, 403)
  assert.equal((await t.wget('/api/worker/generated-images', 424242)).status, 403)
})

test('suppression : une image, les images d\'un chat (celles de la bibliotheque restent), balayage des anciennes', async () => {
  const t = await setup()
  const [a, b, c] = (await t.send(3)).j.images!.map((i) => i.id)
  const lib = ((await (await t.user(`/generated/${a}/add`)).json()) as { library_id: string }).library_id
  assert.equal((await t.user(`/generated/${b}/delete`)).status, 200)
  assert.equal(getGenerated(t.c.db, t.userId, b), undefined)
  assert.equal(readGenerated(b), null, 'le fichier est supprime')
  assert.equal((await t.user(`/generated/${b}/delete`)).status, 404)
  // suppression du chat : les images generees partent, la copie de la bibliotheque reste
  assert.equal(deleteGeneratedOfChat(t.c.db, t.chat.id), 2)
  assert.equal(getGenerated(t.c.db, t.userId, a), undefined)
  assert.ok(getImage(t.c.db, t.userId, lib), 'la bibliotheque garde sa copie')
  // balayage : plus de 30 jours
  const d = (await t.send()).j.images![0].id
  assert.equal(sweepGenerated(t.c.db), 0)
  assert.equal(sweepGenerated(t.c.db, Date.now() + DRAFT_TTL_MS + 1000), 1)
  assert.equal(getGenerated(t.c.db, t.userId, d), undefined)
  void c
})

test('suppression du chat par la page : images generees supprimees', async () => {
  const t = await setup()
  const id = (await t.send()).j.images![0].id
  const r = await t.user(`/projects/${t.project.id}/chats/${t.chat.id}/delete`)
  assert.equal(r.status, 200) // la page (Accept: JSON) recoit une reponse JSON ; sans JavaScript, une redirection (303)
  assert.equal(getGenerated(t.c.db, t.userId, id), undefined)
  assert.equal(readGenerated(id), null)
})

test('addGenerated direct : JPEG accepte, trop gros refuse', async () => {
  const t = await setup()
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from('JFIF\0'), Buffer.alloc(40, 1), Buffer.from([0xff, 0xd9])])
  assert.equal(addGenerated(t.c.db, t.userId, { jobId: t.job, chatId: t.chat.id, prompt: 'x\u0000y', data: jpeg }).mime, 'image/jpeg')
  assert.throws(() => addGenerated(t.c.db, t.userId, { jobId: t.job, chatId: t.chat.id, prompt: 'x', data: png(8, 6, 17 * 1024 * 1024) }), /trop grosse/)
})
