// Versions d'un modele 3D : modifier ne duplique plus, l'ancienne version reste consultable et restaurable, les imports Roblox suivent la bonne version.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChat } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { fingerprint, sameMesh } from '../src/model-fingerprint.ts'
import { DRAFT_TTL_MS, addAnimation, addModel, addToLibrary, deleteModel, getModel, listAnimationRows, listModels, listVersions, mergeAsVersion, modelBytesUsed, modelsForJobs, readFbx, readModel, resolveModel, restoreVersion, sweepDrafts, updateModel } from '../src/models.ts'
import { modelBlockHtml } from '../src/models-views.ts'
import { publishModelParts } from '../src/models-publish.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, insertJob, markJobRunning } from '../src/workers.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-versions-'))

/** Un GLB avec de vraies donnees : `shape` change la geometrie, chaque animation est { nom: valeur du mouvement }, `normal` ne change que les normales. */
function glb(shape: number, anims: Record<string, number> = {}, normal = 0): Buffer {
  const parts: Buffer[] = []
  const f32 = (...v: number[]) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeFloatLE(x, i * 4)); parts.push(b); return parts.length - 1 }
  const accessors: object[] = []
  const acc = (view: number, count: number, type: string, extra = {}) => { accessors.push({ bufferView: view, componentType: 5126, count, type, ...extra }); return accessors.length - 1 }
  const pos = acc(f32(0, 0, 0, shape, 0, 0, 0, 1, 0), 3, 'VEC3', { min: [0, 0, 0], max: [shape, 1, 0] })
  const nor = acc(f32(0, normal, 1, 0, 0, 1, 0, 0, 1), 3, 'VEC3')
  const animations = Object.entries(anims).map(([name, v]) => {
    const input = acc(f32(0, 1), 2, 'SCALAR', { min: [0], max: [1] })
    const output = acc(f32(0, 0, 0, v, 0, 0), 2, 'VEC3')
    return { name, samplers: [{ input, output }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }
  })
  let at = 0
  const bufferViews = parts.map((b) => { const v = { buffer: 0, byteOffset: at, byteLength: b.length }; at += b.length; return v })
  const bin = Buffer.concat(parts)
  let json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, nodes: [{ name: 'Root', mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: pos, NORMAL: nor } }] }], accessors, bufferViews, buffers: [{ byteLength: bin.length }], animations }))
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)])
  const u32 = (...v: number[]) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32LE(x, i * 4)); return b }
  return Buffer.concat([Buffer.from('glTF'), u32(2, 28 + json.length + bin.length, json.length, 0x4e4f534a), json, u32(bin.length, 0x004e4942), bin])
}
const fbx = (tag: string) => Buffer.concat([Buffer.from('Kaydara FBX Binary  \0'), Buffer.alloc(80, tag)])
const RIG = { bones: [{ name: 'Root', parent: null }] }

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const token = w.token
  const project = createProject(c.db, userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const job = (chatId: number) => { const id = insertJob(c.db, userId, 'ai.chat', { chatId }); markJobRunning(c.db, id, w.id); return id }
  const chat = () => createChat(c.db, project.id, 'Test').id
  const send = async (jobId: number, over: Record<string, unknown>) => {
    const r = await c.app.request('http://localhost:3000/api/worker/models', { method: 'POST', headers: { host: 'localhost:3000', 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jobId, n: 0, title: 'Coffre', script: 'v1', ...over, glb: (over.glb as Buffer).toString('base64') }) })
    return { status: r.status, body: (await r.json()) as { id: string; version?: number; proposal?: boolean; unchanged?: boolean; error?: string } }
  }
  const get = async (path: string) => (await c.app.request(`http://localhost:3000${path}`, { headers: { host: 'localhost:3000', authorization: `Bearer ${token}` } })).json() as Promise<{ models: Record<string, unknown>[] }>
  const publish = (id: string, asset: string) => c.db.prepare("UPDATE models SET roblox_status = 'published', roblox_asset_id = ? WHERE id = ?").run(asset, id)
  const publishAnim = (id: string, name: string, asset: string) => c.db.prepare("UPDATE model_animations SET roblox_status = 'published', roblox_asset_id = ? WHERE model_id = ? AND name = ?").run(asset, id, name)
  return { c, db: c.db, csrf, userId, job, chat, send, get, publish, publishAnim }
}

test('empreinte : une animation ajoutee ne change pas le maillage ; les normales sont comparees avec tolerance', () => {
  const f = (b: Buffer) => fingerprint(b)
  assert.ok(sameMesh(f(glb(1)), f(glb(1, { Idle: 2 }))))
  assert.ok(sameMesh(f(glb(1)), f(glb(1, {}, 0.0005))))
  assert.equal(sameMesh(f(glb(1)), f(glb(1, {}, 0.5))), false)
  assert.equal(sameMesh(f(glb(1)), f(glb(1.1))), false)
  const [a, b] = [f(glb(1, { Idle: 2, Marche: 3 }))!, f(glb(4, { Idle: 2, Marche: 5 }))!]
  assert.equal(a.animations.get('Idle'), b.animations.get('Idle'))
  assert.notEqual(a.animations.get('Marche'), b.animations.get('Marche'))
  assert.equal(f(Buffer.from('rien')), null)
})

test('chat : la meme forme retouchee sur plusieurs reponses reste UN modele ; chaque reponse garde la version qu elle montrait', async () => {
  const t = await setup()
  const chatId = t.chat()
  const [j1, j2] = [t.job(chatId), t.job(chatId)]
  const a = await t.send(j1, { glb: glb(1) })
  const b = await t.send(j2, { glb: glb(2), script: 'v2', modelId: a.body.id, saved: true, note: 'socle allonge' })
  assert.deepEqual(b.body, { id: a.body.id, version: 2, proposal: false })
  const [v1] = listVersions(t.db, a.body.id)
  assert.deepEqual([v1.version, v1.script, v1.in_library], [1, 'v1', 0])
  assert.deepEqual(readModel(v1.id), glb(1))
  assert.deepEqual(readModel(a.body.id), glb(2))
  assert.equal(getModel(t.db, t.userId, a.body.id)!.note, 'socle allonge')
  const shown = modelsForJobs(t.db, [j1, j2])
  assert.deepEqual([shown.get(j1)![0].id, shown.get(j2)![0].id], [v1.id, a.body.id])
  assert.match(modelBlockHtml(0, shown.get(j1)), /Ancienne version/)
  assert.match(modelBlockHtml(0, shown.get(j2)), />v2</)
  // remontre sans changement : pas de version de plus ; la recherche de l'IA ne liste pas les anciennes versions
  await t.send(j2, { glb: glb(2), script: 'v2', modelId: a.body.id, saved: true })
  assert.equal(listVersions(t.db, a.body.id).length, 1)
  assert.deepEqual((await t.get('/api/worker/model-search')).models.map((m) => m.id), [a.body.id])
  const detail = (await t.get(`/api/worker/model-search?id=${a.body.id}&jobId=${j2}`)).models[0] as { version: number; versions: { id: string }[] }
  assert.deepEqual([detail.version, detail.versions.map((v) => v.id)], [2, [v1.id]])
  // identifiant garde dans l'atelier mais modele supprime : un nouveau ; sans « saved » : erreur
  deleteModel(t.db, t.userId, a.body.id)
  assert.equal(readModel(v1.id), null, 'les versions partent avec le modele')
  assert.equal((await t.send(j2, { glb: glb(3), modelId: a.body.id })).status, 404)
  assert.notEqual((await t.send(j2, { glb: glb(3), modelId: a.body.id, saved: true })).body.id, a.body.id)
})

test('bibliotheque : un chat n a qu UNE modification en attente ; validee ou refusee, la suivante vise toujours le bon modele', async () => {
  const t = await setup()
  const m = addModel(t.db, t.userId, { title: 'Roi', glb: glb(1), script: 's1', source: 'ai', inLibrary: true })
  const chatId = t.chat()
  const p1 = await t.send(t.job(chatId), { glb: glb(2), script: 's2', modelId: m.id, note: 'plus grand' })
  assert.equal(p1.body.proposal, true)
  const j2 = t.job(chatId)
  assert.equal((await t.get(`/api/worker/model-search?id=${m.id}&jobId=${j2}`)).models[0].pending, p1.body.id)
  const p2 = await t.send(j2, { glb: glb(3), script: 's3', modelId: m.id, note: 'encore plus grand' }) // meme chat, reponse suivante
  assert.equal(p2.body.id, p1.body.id)
  const other = await t.send(t.job(t.chat()), { glb: glb(9), script: 's9', modelId: m.id }) // autre chat : sa propre proposition
  assert.notEqual(other.body.id, p1.body.id)
  assert.equal(addToLibrary(t.db, t.userId, p1.body.id).id, m.id)
  const now = getModel(t.db, t.userId, m.id)!
  assert.deepEqual([now.version, now.script, now.note], [2, 's3', 'encore plus grand'])
  assert.deepEqual(listVersions(t.db, m.id).map((v) => v.script), ['s1'])
  // l'atelier connait encore l'identifiant de la proposition : la retouche suivante en propose une nouvelle au modele
  assert.equal(resolveModel(t.db, t.userId, p1.body.id)!.id, m.id)
  const p3 = await t.send(t.job(chatId), { glb: glb(4), script: 's4', modelId: p1.body.id, saved: true })
  assert.equal(getModel(t.db, t.userId, p3.body.id)!.proposal_of, m.id)
  deleteModel(t.db, t.userId, p3.body.id) // refusee
  assert.equal(resolveModel(t.db, t.userId, p3.body.id)!.id, m.id)
  // remontrer le modele tel quel, ou une ancienne version : rien a valider
  const j = t.job(chatId)
  assert.deepEqual((await t.send(j, { glb: glb(3), script: 's3', modelId: p3.body.id, saved: true })).body, { id: m.id, version: 2, unchanged: true })
  assert.deepEqual((await t.send(j, { glb: glb(1), script: 's1', modelId: m.id })).body, { id: m.id, version: 1, unchanged: true })
  assert.equal(listModels(t.db, t.userId).length, 1)
})

test('Roblox : maillage inchange, son import est garde ; modifie, il repart a zero ; idem pour chaque animation', async () => {
  const t = await setup()
  const v = { title: 'Coffre', source: 'ai' as const, rig: RIG }
  const m = addModel(t.db, t.userId, { ...v, glb: glb(1, { Ouvre: 1, Saute: 1 }), fbx: fbx('a'), script: 's1' })
  for (const name of ['Ouvre', 'Saute']) addAnimation(t.db, t.userId, m.id, { name, duration: 1, fps: 24, fbx: fbx(name) })
  t.publish(m.id, '11'); t.publishAnim(m.id, 'Ouvre', '21'); t.publishAnim(m.id, 'Saute', '22')
  // une animation modifiee, une ajoutee, meme maillage
  let u = updateModel(t.db, t.userId, m.id, { ...v, glb: glb(1, { Ouvre: 1, Saute: 5, Danse: 1 }), fbx: fbx('b'), script: 's2' })
  assert.deepEqual([u.roblox_asset_id, readFbx(m.id)], ['11', fbx('a')])
  assert.deepEqual(listAnimationRows(t.db, m.id).map((a) => [a.name, a.roblox_asset_id]), [['Ouvre', '21']], 'l animation modifiee attend son nouveau fichier')
  assert.equal(addAnimation(t.db, t.userId, m.id, { name: 'Ouvre', duration: 1, fps: 24, fbx: fbx('x') }), 'kept')
  assert.equal(addAnimation(t.db, t.userId, m.id, { name: 'Saute', duration: 1, fps: 24, fbx: fbx('S') }), 'added')
  assert.equal(addAnimation(t.db, t.userId, m.id, { name: 'Danse', duration: 1, fps: 24, fbx: fbx('D') }), 'added')
  // maillage modifie : nouvel import possible, l'animation inchangee garde le sien
  u = updateModel(t.db, t.userId, m.id, { ...v, glb: glb(2, { Ouvre: 1, Saute: 5, Danse: 1 }), fbx: fbx('c'), script: 's3' })
  assert.deepEqual([u.version, u.roblox_status, u.roblox_asset_id, readFbx(m.id)], [3, 'unpublished', null, fbx('c')])
  assert.equal(listAnimationRows(t.db, m.id).find((a) => a.name === 'Ouvre')!.roblox_asset_id, '21')
  assert.equal(addAnimation(t.db, t.userId, m.id, { name: 'Danse', duration: 1, fps: 24, fbx: fbx('E') }), 'kept', 'mouvement identique : son fichier reste partage')
  const [v2, v1] = listVersions(t.db, m.id)
  assert.deepEqual([v2.roblox_asset_id, v1.roblox_asset_id, readFbx(v1.id)], ['11', '11', fbx('a')])
  assert.equal(listAnimationRows(t.db, v1.id).find((a) => a.name === 'Saute')!.roblox_asset_id, '22')
  assert.match((await publishModelParts(t.db, {} as never, t.userId, v1.id, { mesh: true, animations: [] }, {} as never, 'x'))[0].error!, /ancienne version/)
  // une animation importee protege le squelette ; un modele sans import peut en changer
  assert.throws(() => updateModel(t.db, t.userId, m.id, { ...v, rig: { bones: [{ name: 'Autre', parent: null }] }, glb: glb(3) }), /Ouvre/)
  const free = addModel(t.db, t.userId, { ...v, glb: glb(5) })
  assert.match(updateModel(t.db, t.userId, free.id, { ...v, rig: { bones: [{ name: 'Autre', parent: null }] }, glb: glb(6) }).rig, /Autre/)
})

test('un import en cours d examen chez Roblox ne s applique pas a la version suivante', async () => {
  const t = await setup()
  const m = addModel(t.db, t.userId, { title: 'x', source: 'ai', glb: glb(1), fbx: fbx('a') })
  t.db.prepare("UPDATE models SET roblox_status = 'publishing', roblox_op = 'op1', roblox_account_id = NULL WHERE id = ?").run(m.id)
  updateModel(t.db, t.userId, m.id, { title: 'x', source: 'ai', glb: glb(2), fbx: fbx('b') })
  assert.equal(getModel(t.db, t.userId, m.id)!.roblox_status, 'unpublished')
  assert.equal(listVersions(t.db, m.id)[0].roblox_op, 'op1')
})

test('restaurer : contenu exact, import Roblox compris, sans rien perdre ; route et fenetre', async () => {
  const t = await setup()
  const m = addModel(t.db, t.userId, { title: 'Coffre', source: 'ai', inLibrary: true, glb: glb(1, { Ouvre: 1 }), fbx: fbx('a'), script: 's1', rig: RIG })
  addAnimation(t.db, t.userId, m.id, { name: 'Ouvre', duration: 1, fps: 24, fbx: fbx('O') })
  t.publish(m.id, '11')
  updateModel(t.db, t.userId, m.id, { title: '', source: 'ai', glb: glb(2), fbx: fbx('b'), script: 's2', rig: RIG, note: 'rate' })
  assert.equal(listAnimationRows(t.db, m.id).length, 0)
  const v1 = listVersions(t.db, m.id)[0]
  const info = await t.c.call('GET', `/models/${m.id}/info`)
  const html = (JSON.parse(info.text) as { html: string }).html
  assert.match(html, /Version 2.*actuelle/s); assert.match(html, /rate/); assert.ok(html.includes(`/models/${v1.id}/restore`))
  const old = (JSON.parse((await t.c.call('GET', `/models/${v1.id}/info`)).text) as { html: string }).html
  assert.match(old, /Ancienne version 1/); assert.doesNotMatch(old, /class="modal-edit"|name="mesh"/)
  const r = await t.c.call('POST', `/models/${v1.id}/restore`, { csrf: t.csrf })
  assert.ok(r.res.status < 400, r.text)
  const now = getModel(t.db, t.userId, m.id)!
  assert.deepEqual([now.version, now.script, now.roblox_asset_id, now.note, now.in_library, now.title], [3, 's1', '11', 'Retour a la version 1', 1, 'Coffre'])
  assert.deepEqual([readModel(m.id), readFbx(m.id)], [glb(1, { Ouvre: 1 }), fbx('a')])
  assert.deepEqual(listAnimationRows(t.db, m.id).map((a) => a.name), ['Ouvre'])
  assert.deepEqual(listVersions(t.db, m.id).map((v) => v.version), [2, 1])
  assert.throws(() => restoreVersion(t.db, t.userId, m.id), /introuvable/)
  assert.throws(() => restoreVersion(t.db, t.userId + 1, v1.id), /introuvable/)
  assert.throws(() => addToLibrary(t.db, t.userId, v1.id), /ancienne version/i)
})

test('regrouper un doublon : il devient la derniere version, avec son historique et ses imports', async () => {
  const t = await setup()
  const a = addModel(t.db, t.userId, { title: 'Machine', source: 'ai', inLibrary: true, glb: glb(1), script: 'a1' })
  const b = addModel(t.db, t.userId, { title: 'Machine (couleurs)', source: 'ai', glb: glb(2), script: 'b1' })
  updateModel(t.db, t.userId, b.id, { title: '', source: 'ai', glb: glb(3), script: 'b2' })
  t.publish(b.id, '77')
  const m = mergeAsVersion(t.db, t.userId, b.id, a.id)
  assert.deepEqual([m.id, m.title, m.version, m.script, m.roblox_asset_id, m.note], [a.id, 'Machine', 3, 'b2', '77', 'Machine (couleurs)'])
  assert.deepEqual(listVersions(t.db, a.id).map((v) => [v.version, v.script]), [[2, 'b1'], [1, 'a1']])
  assert.equal(getModel(t.db, t.userId, b.id), undefined)
  assert.equal(resolveModel(t.db, t.userId, b.id)!.id, a.id)
  assert.throws(() => mergeAsVersion(t.db, t.userId, a.id, a.id), /autre modele/)
})

test('limites : nombre de versions borne, fichiers partages comptes une fois, brouillon retouche garde 48 h de plus', async () => {
  const t = await setup()
  const max = config.models.maxVersions
  config.models.maxVersions = 3
  try {
    const anims = { Ouvre: 1 }
    const m = addModel(t.db, t.userId, { title: 'x', source: 'ai', glb: glb(1, anims), rig: RIG })
    addAnimation(t.db, t.userId, m.id, { name: 'Ouvre', duration: 1, fps: 24, fbx: Buffer.concat([fbx('O'), Buffer.alloc(100_000)]) })
    const first = modelBytesUsed(t.db, t.userId)
    for (let i = 2; i <= 6; i++) updateModel(t.db, t.userId, m.id, { title: '', source: 'ai', glb: glb(1, { ...anims, [`A${i}`]: i }), rig: RIG, script: `s${i}` })
    assert.deepEqual(listVersions(t.db, m.id).map((v) => v.version), [5, 4, 3])
    assert.ok(modelBytesUsed(t.db, t.userId) < first + 10_000, 'l animation inchangee ne compte qu une fois')
    // restaurer la plus ancienne quand l'historique est plein
    assert.equal(restoreVersion(t.db, t.userId, listVersions(t.db, m.id)[2].id).script, 's3')
    assert.equal(listVersions(t.db, m.id).length, 3)
    t.db.prepare('UPDATE models SET created_at = 1 WHERE id = ?').run(m.id)
    assert.equal(sweepDrafts(t.db), 0)
    const ids = [m.id, ...listVersions(t.db, m.id).map((v) => v.id)]
    assert.equal(sweepDrafts(t.db, Date.now() + DRAFT_TTL_MS + 1000), 1)
    for (const id of ids) assert.equal(existsSync(join(config.dataDir, 'models', `${id}.glb`)), false)
  } finally { config.models.maxVersions = max }
})

test('retour en arriere demande dans un chat : reconstruit comme la version 1 = version 3 ; un vieux fichier simplement remontre ne change rien', async () => {
  const s = await setup()
  const chat = s.chat()
  const { id } = (await s.send(s.job(chat), { glb: glb(1) })).body
  await s.send(s.job(chat), { glb: glb(2), script: 'v2', modelId: id })
  assert.deepEqual((await s.send(s.job(chat), { glb: glb(1), modelId: id, saved: true })).body, { id, version: 1, unchanged: true })
  assert.deepEqual((await s.send(s.job(chat), { glb: glb(1), modelId: id, saved: true, rebuilt: true })).body, { id, version: 3, proposal: false })
  assert.deepEqual(readModel(id), glb(1))
})

test('ajouter une piece a un modele dont une animation est sur Roblox : accepte, l animation reste importee ; retirer une piece : refuse', async () => {
  const s = await setup()
  const bones = [{ name: 'Root', parent: null }, { name: 'Bras', parent: 'Root' }]
  const m = addModel(s.c.db, s.userId, { title: 'Garde', glb: glb(1, { Wave: 1 }), rig: { bones }, script: 'a', source: 'ai' })
  addAnimation(s.c.db, s.userId, m.id, { name: 'Wave', duration: 1, fps: 24, fbx: fbx('w') })
  s.publishAnim(m.id, 'Wave', '9')
  updateModel(s.c.db, s.userId, m.id, { title: 'Garde', glb: glb(2, { Wave: 1 }), rig: { bones: [...bones, { name: 'Epee', parent: 'Bras' }] }, script: 'b', source: 'ai' })
  assert.deepEqual(listAnimationRows(s.c.db, m.id).map((a) => [a.name, a.roblox_asset_id]), [['Wave', '9']])
  assert.throws(() => updateModel(s.c.db, s.userId, m.id, { title: 'Garde', glb: glb(3, { Wave: 1 }), rig: { bones: bones.slice(0, 1) }, script: 'c', source: 'ai' }), /squelette a change/)
})
