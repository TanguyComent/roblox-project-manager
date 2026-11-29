import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUser } from '../src/auth.ts'
import { createChat } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { renderMarkdown } from '../src/markdown.ts'
import { DRAFT_TTL_MS, ModelError, addModel, animationsOf, deleteModel, getModel, listModels, modelsForJobs, parseGlb, cleanTags, sweepDrafts } from '../src/models.ts'
import { modelBlockHtml, matchesModel } from '../src/models-views.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, insertJob, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-models-data-'))

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])

/** Un GLB minimal valide : un maillage de 2 triangles (4 sommets), boite englobante connue. */
function glb(over: Record<string, unknown> = {}, tag = 'a'): Buffer {
  const json = {
    asset: { version: '2.0', generator: tag },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }],
    materials: [{ name: 'm' }],
    ...over,
  }
  const body = Buffer.from(JSON.stringify(json))
  const pad = Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)
  const jsonChunk = Buffer.concat([body, pad])
  const head = Buffer.alloc(12)
  head.write('glTF', 0, 'latin1')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(12 + 8 + jsonChunk.length, 8)
  const ch = Buffer.alloc(8)
  ch.writeUInt32LE(jsonChunk.length, 0)
  ch.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([head, ch, jsonChunk])
}

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const headers = (extra: Record<string, string> = {}) => ({ host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), ...extra })
  const req = (method: string, path: string, over: { headers?: Record<string, string>; body?: BodyInit } = {}) => c.app.request(`${ORIGIN}${path}`, { method, headers: headers(over.headers), body: over.body })
  const up = (name: string, data: Buffer, extra: Record<string, string> = {}) => req('POST', '/models/upload', { headers: { 'x-csrf': csrf, 'x-file-name': encodeURIComponent(name), ...extra }, body: new Uint8Array(data) })
  const add = (title: string, tag = title, extra: Record<string, unknown> = {}) => addModel(c.db, userId, { title, glb: glb({}, tag), source: 'ai', inLibrary: true, ...extra })
  return { c, csrf, userId, req, up, add, headers }
}

test('lecture d un GLB : statistiques, ressources externes et fichiers corrompus refuses', () => {
  const ok = parseGlb(glb())
  assert.ok(ok.ok)
  assert.deepEqual(ok.ok && ok.stats, { vertices: 4, triangles: 2, objects: 1, materials: 1, size: [1, 2, 3], animations: [] })
  assert.equal(parseGlb(glb({ meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] })).ok && (parseGlb(glb({ meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] })) as { stats: { triangles: number } }).stats.triangles, 1, 'sans indices : sommets / 3')
  const bad = (b: Buffer, re: RegExp) => { const r = parseGlb(b); assert.equal(r.ok, false); assert.match((r as { error: string }).error, re) }
  bad(Buffer.from('pas un glb du tout, vraiment pas du tout, non'), /pas un modele GLB/)
  bad(Buffer.alloc(10), /pas un modele GLB/)
  const v1 = glb(); v1.writeUInt32LE(1, 4); bad(v1, /glTF 2\.0/)
  const trunc = glb(); bad(trunc.subarray(0, trunc.length - 10), /tronque/)
  const chunk = glb(); chunk.writeUInt32LE(0x004e4942, 16); bad(chunk, /bloc JSON/)
  const broken = glb(); broken[30] = 0x7b; broken[31] = 0x7b; bad(broken, /JSON invalide/)
  bad(glb({ buffers: [{ uri: 'http://evil.example/x.bin', byteLength: 1 }] }), /externes/)
  bad(glb({ images: [{ uri: 'textures/a.png' }] }), /externes/)
  assert.ok(parseGlb(glb({ images: [{ uri: 'data:image/png;base64,AAAA' }] })).ok, 'les donnees integrees sont acceptees')
})

test('ajout : nettoyage, statistiques de Blender prioritaires, vignette verifiee, limites', async () => {
  const t = await setup()
  const m = addModel(t.c.db, t.userId, {
    title: '  Epee <b>de feu</b>‮ ', description: 'Une\nepee', tags: ['Epee', 'epee', 'Arme Blanche', '', 5], glb: glb(), thumb: PNG, source: 'ai', blender: '5.3.0', jobId: 7, n: 2,
    stats: { triangles: 162, vertices: 95, objects: 7, materials: 3, size: [0.34, 0.08, 1.33] },
  })
  assert.deepEqual([m.title, m.description, m.tags, m.triangles, m.vertices, m.objects, m.materials, m.dims, m.source, m.blender, m.job_id, m.block_n, m.has_thumb],
    ['Epee <b>de feu</b>', 'Une epee', 'epee,arme-blanche', 162, 95, 7, 3, '0.34,0.08,1.33', 'ai', '5.3.0', 7, 2, 1])
  const lu = t.add('Sans stats')
  assert.deepEqual([lu.triangles, lu.vertices, lu.dims], [2, 4, '1,2,3'], 'statistiques lues dans le fichier')
  assert.throws(() => addModel(t.c.db, t.userId, { title: 'x', glb: glb(), thumb: Buffer.from('pas un png'), source: 'ai' }), /Vignette invalide/)
  assert.throws(() => addModel(t.c.db, t.userId, { title: 'x', glb: Buffer.from('nope'), source: 'ai' }), ModelError)
  const keep = { ...config.models }
  try {
    config.models.maxFile = 10
    assert.throws(() => t.add('gros'), /trop gros/)
    config.models.maxFile = keep.maxFile
    config.models.maxModels = 2
    assert.throws(() => t.add('trois'), /pleine/)
    config.models.maxModels = keep.maxModels
    config.models.userQuota = 100
    assert.throws(() => t.add('quota'), /Espace des modeles plein/)
  } finally { Object.assign(config.models, keep) }
  assert.equal(cleanTags('un, Deux;trois'), 'un,deux,trois')
})

test('routes : depot, page, fichier, vignette, visionneuse, informations (proprietaire seulement)', async () => {
  const t = await setup()
  assert.match((await (await t.req('GET', '/models')).text()), /Aucun modele 3D/)
  const ok = await t.up('Epee de feu.glb', glb())
  assert.equal(ok.status, 200)
  const { id, title } = (await ok.json()) as { id: string; title: string }
  assert.equal(title, 'Epee de feu')
  assert.equal((await t.up('x.glb', Buffer.from('pas un glb vraiment pas du tout'))).status, 400)
  assert.equal((await t.up('x.glb', glb(), { 'x-csrf': 'faux' })).status, 403)
  assert.equal((await t.up('x.glb', glb(), { cookie: '' })).status, 302)
  assert.equal((await t.up('x.glb', glb(), { origin: 'http://evil.example' })).status, 403)
  const m = t.add('Avec vignette', 'v', { thumb: PNG })

  const page = await (await t.req('GET', '/models')).text()
  assert.match(page, new RegExp(`id="m${id}"`))
  assert.match(page, /<span class="no-thumb">3D<\/span>/, 'sans vignette : pastille 3D')
  assert.match(page, new RegExp(`<img src="/models/${m.id}/thumb"`))
  assert.match(page, /src="\/static\/models\.js/)
  const card = new RegExp(`<article class="lib-card" id="m${m.id}">(.*?)</article>`, 's').exec(page)![1]
  assert.equal(card.replace(/<[^>]*>/g, '').trim(), '', 'aucun texte dans la vignette')

  const f = await t.req('GET', `/models/${id}/file`)
  assert.equal(f.status, 200)
  assert.equal(f.headers.get('content-type'), 'model/gltf-binary')
  assert.equal(f.headers.get('x-content-type-options'), 'nosniff')
  assert.match(f.headers.get('content-security-policy')!, /sandbox/)
  assert.match(f.headers.get('content-disposition')!, /^inline;/)
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), glb())
  assert.match((await t.req('GET', `/models/${id}/file?download=1`)).headers.get('content-disposition')!, /^attachment;/)
  assert.equal((await t.req('GET', `/models/${id}/thumb`)).status, 404, 'pas de vignette')
  const th = await t.req('GET', `/models/${m.id}/thumb`)
  assert.equal(th.headers.get('content-type'), 'image/png')

  const embed = await t.req('GET', `/models/${id}/embed`)
  assert.equal(embed.status, 200)
  const csp = embed.headers.get('content-security-policy')!
  assert.match(csp, /script-src 'self'/)
  assert.match(csp, /frame-ancestors 'self'/)
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/)
  assert.equal(embed.headers.get('x-frame-options'), 'SAMEORIGIN')
  const html = await embed.text()
  assert.match(html, new RegExp(`data-src="/models/${id}/file"`))
  assert.match(html, /src="\/static\/model-viewer\.js"/)
  assert.doesNotMatch(html, /<script>|onload=|https?:\/\//)

  const info = ((await (await t.req('GET', `/models/${m.id}/info`, { headers: { accept: 'application/json' } })).json()) as { html: string }).html
  assert.match(info, new RegExp(`<iframe class="model-frame" src="/models/${m.id}/embed\\?controls=1" sandbox="allow-scripts allow-same-origin"`))
  assert.doesNotMatch(info, /modal-add/, 'deja dans la bibliotheque : pas de bouton d ajout')
  assert.match(info, /Dans ta bibliotheque/)
  assert.match(info, /Telecharger le \.glb/)
  assert.match(info, new RegExp(`action="/models/${m.id}/edit" class="modal-edit"`))
  assert.match(info, new RegExp(`action="/models/${m.id}/delete" class="modal-delete"`))
  assert.match(info, /Origine<\/dt><dd>construit par une IA/)

  // fichiers statiques servis
  for (const p of ['/static/models.js', '/static/model-viewer.js', '/static/model-modal.js']) assert.equal((await t.req('GET', p)).status, 200, p)
  // acces : session obligatoire, autre utilisateur = introuvable
  assert.equal((await t.c.app.request(`${ORIGIN}/models/${id}/file`)).status, 302)
  assert.equal((await t.req('GET', `/models/${'0'.repeat(32)}/file`)).status, 404)
  const other = await createUser(t.c.db, 'autre@example.com', 'correct horse battery')
  const foreign = addModel(t.c.db, other.id, { title: 'Prive', glb: glb({}, 'prive'), source: 'upload' })
  for (const p of ['file', 'thumb', 'embed', 'info']) assert.equal((await t.req('GET', `/models/${foreign.id}/${p}`)).status, 404, p)
  assert.equal((await t.c.call('POST', `/models/${foreign.id}/delete`, { csrf: t.csrf }, { accept: 'application/json' })).res.status, 404)
  assert.ok(getModel(t.c.db, other.id, foreign.id), 'pas supprime')
})

test('modification et suppression (JSON), recherche par mots, fichiers supprimes', async () => {
  const t = await setup()
  const a = t.add('Epee', 'a', { description: 'Une epee en acier', tags: 'epee,sword' })
  t.add('Bouclier', 'b', { description: 'Un bouclier rond' })
  const post = (path: string, body: Record<string, string>) => t.c.call('POST', path, { csrf: t.csrf, ...body }, { accept: 'application/json' })
  const e = await post(`/models/${a.id}/edit`, { title: 'Epee de feu', description: 'Nouvelle', tags: 'feu, epee' })
  assert.deepEqual([e.res.status, JSON.parse(e.text)], [200, { ok: true }])
  const edited = getModel(t.c.db, t.userId, a.id)!
  assert.deepEqual([edited.title, edited.description, edited.tags], ['Epee de feu', 'Nouvelle', 'feu,epee'])
  assert.equal((await post(`/models/${a.id}/edit`, { csrf: 'faux' })).res.status, 403)
  const q = async (s: string) => (await t.req('GET', `/models?q=${encodeURIComponent(s)}`)).text()
  assert.match(await q('FEU epee'), new RegExp(`id="m${a.id}"`))
  assert.doesNotMatch(await q('bouclier'), new RegExp(`id="m${a.id}"`))
  assert.match(await q('zzzz'), /Aucun modele ne correspond/)
  assert.doesNotMatch(await q('"><script>x</script>'), /<script>x<\/script>/)
  assert.ok(matchesModel(edited, 'ÉPÉE'))
  const del = await post(`/models/${a.id}/delete`, {})
  assert.deepEqual([del.res.status, JSON.parse(del.text)], [200, { ok: true }])
  assert.equal(getModel(t.c.db, t.userId, a.id), undefined)
  assert.equal(existsSync(join(config.dataDir, 'models', `${a.id}.glb`)), false, 'fichier supprime')
  assert.equal((await post(`/models/${a.id}/delete`, {})).res.status, 404)
  assert.equal(deleteModel(t.c.db, t.userId, a.id), false)
  assert.equal(listModels(t.c.db, t.userId).length, 1)
})

test('depot par un Worker : jeton, tache en cours de ce Worker, utilisateur, donnees verifiees', async () => {
  const t = await setup()
  const w = createWorker(t.c.db, t.userId, 'PC', null)
  assert.ok(w.ok)
  const post = (body: unknown, token = w.token) => t.c.app.request(`${ORIGIN}/api/worker/models`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const body = (over: Record<string, unknown> = {}) => ({ jobId: 0, n: 0, title: 'Epee', description: 'Une epee', tags: ['epee'], glb: glb().toString('base64'), thumb: PNG.toString('base64'), stats: { triangles: 162, vertices: 95, objects: 7, materials: 3, size: [0.3, 0.1, 1.3] }, blender: '5.3.0', ...over })
  const job = t.c.hub.enqueue(t.userId, 'ai.chat', {}, { requires: [] })
  assert.equal((await post(body({ jobId: job }))).status, 403, 'tache pas en cours')
  markJobRunning(t.c.db, job, w.id)
  assert.equal((await post(body({ jobId: job }), 'rpmw_' + 'x'.repeat(43))).status, 403)
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/models`, { method: 'POST', body: '{}' })).status, 403)
  assert.equal((await post(body({ jobId: 999 }))).status, 403)
  assert.equal((await post(body({ jobId: job, n: -1 }))).status, 400)
  assert.equal((await post(body({ jobId: job, glb: 'pas du base64 !!' }))).status, 400)
  assert.equal((await post(body({ jobId: job, thumb: '@@@' }))).status, 400)
  const notGlb = await post(body({ jobId: job, glb: Buffer.from('pas un glb mais assez long pour passer').toString('base64') }))
  assert.equal(notGlb.status, 400)
  assert.match(((await notGlb.json()) as { error: string }).error, /pas un modele GLB/)
  const ok = await post(body({ jobId: job }))
  assert.equal(ok.status, 200)
  const { id } = (await ok.json()) as { id: string }
  const m = getModel(t.c.db, t.userId, id)!
  assert.deepEqual([m.title, m.source, m.job_id, m.block_n, m.triangles, m.has_thumb, m.blender], ['Epee', 'ai', job, 0, 162, 1, '5.3.0'])
  assert.equal(modelsForJobs(t.c.db, [job]).get(job)!.length, 1)
  // une tache d'un autre utilisateur ne peut pas deposer dans ce compte
  const other = await createUser(t.c.db, 'autre2@example.com', 'correct horse battery')
  const w2 = createWorker(t.c.db, other.id, 'PC2', null)
  assert.ok(w2.ok)
  assert.equal((await post(body({ jobId: job }), w2.token)).status, 403, 'tache d un autre utilisateur')
})

test('chat : les blocs rpm-model montrent le modele (cadre de la visionneuse) ou expliquent son absence', async () => {
  const blocks = '```rpm-model\n{"file":"_models/a.glb"}\n```\n\n```rpm-ui\n{}\n```\n\n```rpm-model\n{"file":"_models/b.glb"}\n```'
  const seen: number[] = []
  const html = renderMarkdown(blocks, { uiBlock: () => '<ui/>', modelBlock: (n) => { seen.push(n); return `<m${n}/>` } })
  assert.deepEqual(seen, [0, 1], 'les modeles sont numerotes a part des apercus')
  assert.match(html, /<m0\/>[\s\S]*<ui\/>[\s\S]*<m1\/>/)
  assert.match(renderMarkdown('```markdown\n```rpm-model\n{}\n```\n```', { modelBlock: () => '<m/>' }), /rpm-model/, 'un exemple dans un autre bloc de code est du texte')

  const t = await setup()
  const project = createProject(t.c.db, t.userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const chat = createChat(t.c.db, project.id, 'Modeles')
  const job = insertJob(t.c.db, t.userId, 'ai.chat', {}, {})
  t.c.db.prepare("UPDATE jobs SET status = 'succeeded', finished_at = 1 WHERE id = ?").run(job)
  t.c.db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, created_at) VALUES (?, 'user', 'fais une epee', 'done', 1)").run(chat.id)
  t.c.db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, job_id, created_at, details_json) VALUES (?, 'assistant', ?, 'done', ?, 2, '{}')").run(chat.id, blocks.replace('"_models/a.glb"', '"_models/a.glb", "title": "<b>x</b>"'), job)
  const m = addModel(t.c.db, t.userId, { title: 'Epee <i>feu</i>', glb: glb({}, 'chat'), source: 'ai', jobId: job, n: 0, stats: { triangles: 162, size: [0.3, 0.1, 1.3] } })
  assert.equal(m.in_library, 0, 'un modele construit par une IA attend la validation')
  const page = (await t.c.call('GET', `/projects/${project.id}/chats/${chat.id}`)).text
  assert.match(page, new RegExp(`<div class="model-block" data-mid="${m.id}">`))
  assert.match(page, new RegExp(`<iframe class="model-frame" src="/models/${m.id}/embed" sandbox="allow-scripts allow-same-origin"`))
  assert.match(page, /162 triangles · 0,3 × 0,1 × 1,3/)
  assert.match(page, new RegExp(`<button type="button" class="expand-btn" data-model-expand="${m.id}"`), 'bouton Agrandir sous le modele')
  assert.match(page, /Pas encore dans ta bibliotheque/)
  assert.match(page, /src="\/static\/model-modal\.js/)
  assert.doesNotMatch(page, /<i>feu<\/i>/)
  assert.match(page, /Epee &lt;i&gt;feu&lt;\/i&gt;/)
  assert.match(page, /Modele indisponible pour ce bloc/, 'le second bloc n a pas de modele')
  assert.match(modelBlockHtml(5, [m]), /Modele indisponible/)
})

const ANIMATED = (tag = 'anim') => glb({
  accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }, { count: 49, type: 'SCALAR', componentType: 5126, min: [0], max: [2] }, { count: 25, type: 'SCALAR', componentType: 5126, min: [0], max: [1.5] }],
  animations: [{ name: 'Tourne', samplers: [{ input: 2 }], channels: [] }, { name: 'Leve', samplers: [{ input: 3 }, { input: 2 }], channels: [] }, { samplers: [] }],
}, tag)

test('animations : lues dans le GLB (nom, duree), bornees, affichees dans le chat et la fenetre', async () => {
  const check = parseGlb(ANIMATED())
  assert.ok(check.ok)
  assert.deepEqual(check.ok && check.stats.animations, [{ name: 'Tourne', duration: 2 }, { name: 'Leve', duration: 2 }, { name: 'Animation 3', duration: 0 }])
  const many = parseGlb(glb({ animations: Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, samplers: [] })) }))
  assert.ok(many.ok && many.stats.animations.length === 12, '12 au plus')
  const t = await setup()
  const m = addModel(t.c.db, t.userId, { title: 'Moulin', glb: ANIMATED(), source: 'ai', inLibrary: true, jobId: 5, n: 0 })
  assert.deepEqual(JSON.parse(m.animations), [{ name: 'Tourne', duration: 2 }, { name: 'Leve', duration: 2 }, { name: 'Animation 3', duration: 0 }])
  const info = ((await (await t.req('GET', `/models/${m.id}/info`, { headers: { accept: 'application/json' } })).json()) as { html: string }).html
  assert.match(info, /Animations<\/dt><dd><div class="tags"><span class="tag">Tourne · 2 s<\/span>/)
  assert.match(info, /choisis une animation sous le modele/)
  const block = modelBlockHtml(0, [m])
  assert.match(block, /3 animations/)
  assert.match(block, /title="Tourne, Leve, Animation 3"/)
  assert.doesNotMatch(block, /controls=1/, 'la version en ligne n a pas de commandes')
  const sans = modelBlockHtml(0, [{ ...m, animations: '[]' }])
  assert.doesNotMatch(sans, /\d animations?<|chip accent/)
  assert.deepEqual(animationsOf({ animations: 'pas du json' }), [])
  assert.deepEqual(animationsOf({ animations: '[{"name":5},{"name":"ok","duration":1},null]' }), [{ name: 'ok', duration: 1 }])
})

test('embed : commandes d animation seulement dans la version agrandie', async () => {
  const t = await setup()
  const m = t.add('Moulin', 'e', { glb: ANIMATED('e2') })
  const small = await (await t.req('GET', `/models/${m.id}/embed`)).text()
  const big = await (await t.req('GET', `/models/${m.id}/embed?controls=1`)).text()
  assert.doesNotMatch(small, /data-controls/)
  assert.match(big, /data-controls="1"/)
})

test('brouillons : un modele construit par une IA n entre dans la bibliotheque que valide, supprime avec son chat, balaye apres 30 jours', async () => {
  const t = await setup()
  const w = createWorker(t.c.db, t.userId, 'PC', null)
  assert.ok(w.ok)
  const project = createProject(t.c.db, t.userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const chat = createChat(t.c.db, project.id, 'Brouillons')
  const job = t.c.hub.enqueue(t.userId, 'ai.chat', {}, { requires: [] })
  markJobRunning(t.c.db, job, w.id)
  t.c.db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, job_id, created_at) VALUES (?, 'assistant', 'x', 'done', ?, 1)").run(chat.id, job)
  const up = await t.c.app.request(`${ORIGIN}/api/worker/models`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, n: 0, title: 'Epee', glb: glb({}, 'brouillon').toString('base64') }) })
  const { id } = (await up.json()) as { id: string }
  const draft = getModel(t.c.db, t.userId, id)!
  assert.equal(draft.in_library, 0)
  assert.doesNotMatch(await (await t.req('GET', '/models')).text(), new RegExp(`id="m${id}"`), 'pas dans la bibliotheque')
  assert.equal(listModels(t.c.db, t.userId).length, 0)
  // visible et utilisable dans le chat : fichier, visionneuse, fenetre avec le bouton d'ajout
  assert.equal((await t.req('GET', `/models/${id}/file`)).status, 200)
  const info = ((await (await t.req('GET', `/models/${id}/info`, { headers: { accept: 'application/json' } })).json()) as { html: string }).html
  assert.match(info, new RegExp(`action="/models/${id}/add" class="modal-add"`))
  assert.match(info, /Ajouter a la bibliotheque/)
  // l'utilisateur valide
  assert.equal((await t.c.call('POST', `/models/${id}/add`, { csrf: 'faux' }, { accept: 'application/json' })).res.status, 403)
  const ok = await t.c.call('POST', `/models/${id}/add`, { csrf: t.csrf }, { accept: 'application/json' })
  assert.deepEqual([ok.res.status, JSON.parse(ok.text)], [200, { ok: true }])
  assert.equal(getModel(t.c.db, t.userId, id)!.in_library, 1)
  assert.match(await (await t.req('GET', '/models')).text(), new RegExp(`id="m${id}"`))
  assert.doesNotMatch(((await (await t.req('GET', `/models/${id}/info`, { headers: { accept: 'application/json' } })).json()) as { html: string }).html, /modal-add/)
  assert.equal((await t.c.call('POST', `/models/${'0'.repeat(32)}/add`, { csrf: t.csrf }, { accept: 'application/json' })).res.status, 404)
  const other = await createUser(t.c.db, 'autre3@example.com', 'correct horse battery')
  const foreign = addModel(t.c.db, other.id, { title: 'Prive', glb: glb({}, 'prive3'), source: 'ai', jobId: 99, n: 0 })
  assert.equal((await t.c.call('POST', `/models/${foreign.id}/add`, { csrf: t.csrf }, { accept: 'application/json' })).res.status, 404, 'pas le modele d un autre')
  assert.equal(getModel(t.c.db, other.id, foreign.id)!.in_library, 0)

  // un depot de l'utilisateur entre directement dans sa bibliotheque
  const dep = await t.up('Perso.glb', glb({}, 'perso'))
  assert.equal(getModel(t.c.db, t.userId, ((await dep.json()) as { id: string }).id)!.in_library, 1)

  // suppression du chat : ses brouillons partent, les modeles de la bibliotheque restent
  const draft2 = addModel(t.c.db, t.userId, { title: 'Autre brouillon', glb: glb({}, 'b2'), source: 'ai', jobId: job, n: 1 })
  const del = await t.c.call('POST', `/projects/${project.id}/chats/${chat.id}/delete`, { csrf: t.csrf })
  assert.equal(del.res.status, 303)
  assert.equal(getModel(t.c.db, t.userId, draft2.id), undefined, 'brouillon supprime avec le chat')
  assert.equal(existsSync(join(config.dataDir, 'models', `${draft2.id}.glb`)), false)
  assert.ok(getModel(t.c.db, t.userId, id), 'modele valide : conserve')

  // balayage des vieux brouillons
  const old = addModel(t.c.db, t.userId, { title: 'Vieux', glb: glb({}, 'old'), source: 'ai' })
  t.c.db.prepare('UPDATE models SET created_at = ? WHERE id = ?').run(Date.now() - DRAFT_TTL_MS - 1000, old.id)
  const recent = addModel(t.c.db, t.userId, { title: 'Recent', glb: glb({}, 'rec'), source: 'ai' })
  assert.equal(sweepDrafts(t.c.db), 1)
  assert.equal(getModel(t.c.db, t.userId, old.id), undefined)
  assert.ok(getModel(t.c.db, t.userId, recent.id))
  assert.ok(getModel(t.c.db, t.userId, id), 'un modele de la bibliotheque n est jamais balaye')
})
