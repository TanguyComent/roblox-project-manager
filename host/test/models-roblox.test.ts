import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChat } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { encryptSecret, sha256 } from '../src/crypto.ts'
import { setAutoPublish } from '../src/library-publish.ts'
import { ModelError, addAnimation, addModel, bonesOf, checkFbx, deleteModel, getModel, listAnimationRows, modelsForJobs, readAnimation, readFbx, updateModel } from '../src/models.ts'
import { modelInfoHtml, rbxBoxHtml } from '../src/models-views.ts'
import { publishModelParts, syncModelPublishing } from '../src/models-publish.ts'
import { createProject } from '../src/projects.ts'
import type { AssetOperation, AssetUpload } from '../src/roblox.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-models-rbx-'))

function glb(over: Record<string, unknown> = {}, tag = 'a'): Buffer {
  const json = {
    asset: { version: '2.0', generator: tag },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }, { count: 3, type: 'SCALAR', componentType: 5126, min: [0], max: [1.5] }],
    materials: [{ name: 'm' }],
    ...over,
  }
  const body = Buffer.from(JSON.stringify(json))
  const jsonChunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12)
  head.write('glTF', 0, 'latin1')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(12 + 8 + jsonChunk.length, 8)
  const ch = Buffer.alloc(8)
  ch.writeUInt32LE(jsonChunk.length, 0)
  ch.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([head, ch, jsonChunk])
}
const anim = (...names: string[]) => ({ animations: names.map((name) => ({ name, samplers: [{ input: 2 }], channels: [] })) })
const fbx = (tag = 'm') => Buffer.concat([Buffer.from('Kaydara FBX Binary  \u0000'), Buffer.alloc(60, 1), Buffer.from(tag)])
const RIG = { bones: [{ name: 'Root', parent: null }, { name: 'Torso', parent: 'Root' }, { name: 'ArmR', parent: 'Torso' }] }

/** Faux Roblox : enregistre les envois ; `script` decide de l'etat de chaque operation. */
function fakeAssets(script: (op: string, n: number) => AssetOperation = (op) => ({ done: true, assetId: String(1000 + Number(op.slice(2))), moderation: 'approved', error: null })) {
  const uploads: { key: string; up: AssetUpload }[] = []
  const polls = new Map<string, number>()
  return {
    uploads,
    createAsset: async (key: string, up: AssetUpload) => { uploads.push({ key, up }); return { operationId: `op${uploads.length}` } },
    getAssetOperation: async (_key: string, op: string) => { const n = (polls.get(op) ?? 0) + 1; polls.set(op, n); return script(op, n) },
  }
}

async function setup(opts: { roblox?: ReturnType<typeof fakeAssets>; group?: boolean } = {}) {
  const roblox = opts.roblox ?? fakeAssets()
  const c = client({ roblox: roblox as never })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const scopes = [{ name: 'asset', operations: ['read', 'write'], userIds: [], groupIds: [], universeIds: [] }]
  const acc = c.db.prepare("INSERT INTO roblox_accounts (user_id, label, api_key_enc, key_hash, key_name, roblox_user_id, username, scopes_json, status, checked_at, created_at) VALUES (?, 'Perso', ?, ?, 'cle', '4242', 'tanguy', ?, 'ok', 1, 1)")
    .run(userId, encryptSecret('secret-key-value'), sha256('secret-key-value'), JSON.stringify(scopes))
  const accountId = Number(acc.lastInsertRowid)
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: opts.group ? 99 : null, groupName: opts.group ? 'Mon Groupe' : null, githubRepo: 'acme/jeu', robloxAccountId: accountId })
  const headers = (extra: Record<string, string> = {}) => ({ host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), ...extra })
  const req = (method: string, path: string, over: { headers?: Record<string, string>; body?: BodyInit } = {}) => c.app.request(`${ORIGIN}${path}`, { method, headers: headers(over.headers), body: over.body })
  const robot = (extra: Record<string, unknown> = {}) => addModel(c.db, userId, { title: 'Robot', glb: glb(anim('Wave', 'Idle'), 'robot'), fbx: fbx('mesh'), rig: RIG, script: 'rig()', source: 'ai', inLibrary: true, ...extra })
  // un Worker avec un chat en cours (le Host verifie qu'une tache tourne)
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const chat = createChat(c.db, project.id, 'Test')
  const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  markJobRunning(c.db, job, w.id)
  const wpost = (path: string, body: unknown) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const wget = (path: string) => c.app.request(`${ORIGIN}${path}`, { headers: { authorization: `Bearer ${w.token}` } })
  const form = (path: string, fields: Record<string, string>) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), body: new URLSearchParams({ csrf, ...fields }).toString() })
  return { c, csrf, userId, accountId, project, roblox, robot, job, chat, wpost, wget, form, req, headers }
}

test('maillage rigge : FBX, squelette et script gardes ; FBX invalide ou trop gros refuse ; telechargeable par son proprietaire seulement', async () => {
  const t = await setup()
  const m = t.robot()
  assert.deepEqual(bonesOf(m).map((b) => [b.name, b.parent]), [['Root', null], ['Torso', 'Root'], ['ArmR', 'Torso']])
  assert.deepEqual([m.script, m.fbx_size, m.roblox_status], ['rig()', fbx('mesh').length, 'unpublished'])
  assert.deepEqual(readFbx(m.id), fbx('mesh'))
  // squelette nettoye : noms invalides, doublons et parents inconnus
  const dirty = t.robot({ rig: { bones: [{ name: 'Root', parent: null }, { name: 'Root', parent: null }, { name: 'bad name!', parent: 'Root' }, { name: 'Arm', parent: 'Fantome' }, 42] }, title: 'Sale' })
  assert.deepEqual(bonesOf(dirty).map((b) => [b.name, b.parent]), [['Root', null], ['Arm', null]])
  assert.throws(() => checkFbx(Buffer.from('pas un fbx du tout, vraiment, ce fichier ne commence pas par Kaydara FBX Binary')), /pas un fichier FBX/)
  assert.throws(() => checkFbx(Buffer.alloc(config.models.maxFbx + 1)), /trop gros pour Roblox/)
  assert.throws(() => t.robot({ fbx: Buffer.from('nope') }), ModelError)
  const dl = await t.req('GET', `/models/${m.id}/fbx`)
  assert.equal(dl.status, 200)
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), fbx('mesh'))
  assert.match(dl.headers.get('content-disposition') ?? '', /attachment; filename="Robot\.fbx"/)
  assert.match(dl.headers.get('content-security-policy') ?? '', /sandbox/)
  assert.equal((await t.req('GET', `/models/${t.robot({ fbx: null, title: 'Sans' }).id}/fbx`)).status, 404, 'pas de FBX')
  assert.equal((await t.c.app.request(`${ORIGIN}/models/${m.id}/fbx`, { headers: { host: 'localhost:3000' } })).status === 200, false, 'pas connecte')
})

test('animations : une ligne par animation (ajoutee, remplacee, conservee si importee) ; 12 au plus ; supprimees avec le modele', async () => {
  const t = await setup()
  const m = t.robot()
  assert.equal(addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 1.5, fps: 24, fbx: fbx('w1') }), 'added')
  assert.equal(addAnimation(t.c.db, t.userId, m.id, { name: 'Idle', duration: 99, fps: 500, fbx: fbx('i1') }), 'added')
  const rows = listAnimationRows(t.c.db, m.id)
  assert.deepEqual(rows.map((r) => [r.name, r.duration, r.fps]), [['Wave', 1.5, 24], ['Idle', 60, 24]], 'duree bornee a 60 s, fps invalide : 24')
  assert.equal(addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 2, fps: 30, fbx: fbx('w2') }), 'replaced')
  assert.deepEqual(readAnimation(rows[0].id), fbx('w2'))
  t.c.db.prepare("UPDATE model_animations SET roblox_status = 'published', roblox_asset_id = '55' WHERE id = ?").run(rows[0].id)
  assert.equal(addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 3, fps: 24, fbx: fbx('w3') }), 'kept', 'deja importee : conservee telle quelle')
  assert.deepEqual(readAnimation(rows[0].id), fbx('w2'))
  assert.throws(() => addAnimation(t.c.db, t.userId, m.id, { name: '   ', duration: 1, fps: 24, fbx: fbx() }), /Nom d'animation/)
  assert.throws(() => addAnimation(t.c.db, t.userId, m.id, { name: 'X', duration: 1, fps: 24, fbx: Buffer.from('non') }), /FBX/)
  assert.throws(() => addAnimation(t.c.db, t.userId, '0'.repeat(32), { name: 'X', duration: 1, fps: 24, fbx: fbx() }), /introuvable/)
  for (let i = 0; i < 10; i++) addAnimation(t.c.db, t.userId, m.id, { name: `A${i}`, duration: 1, fps: 24, fbx: fbx(`a${i}`) })
  assert.throws(() => addAnimation(t.c.db, t.userId, m.id, { name: 'Trop', duration: 1, fps: 24, fbx: fbx() }), /12 au plus/)
  const files = [rows[0].id, rows[1].id].map((id) => join(config.dataDir, 'models', `${id}.anim.fbx`))
  assert.ok(files.every((f) => existsSync(f)))
  assert.equal(deleteModel(t.c.db, t.userId, m.id), true)
  assert.ok(files.every((f) => !existsSync(f)), 'fichiers des animations supprimes')
  assert.equal(existsSync(join(config.dataDir, 'models', `${m.id}.fbx`)), false)
  assert.equal(listAnimationRows(t.c.db, m.id).length, 0)
})

test('mise a jour : meme squelette exige, maillage importe conserve, animations disparues retirees (sauf importees)', async () => {
  const t = await setup()
  const m = t.robot({ title: 'Mon titre' })
  addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 1, fps: 24, fbx: fbx('w') })
  addAnimation(t.c.db, t.userId, m.id, { name: 'Idle', duration: 1, fps: 24, fbx: fbx('i') })
  const wave = listAnimationRows(t.c.db, m.id)[0]
  t.c.db.prepare("UPDATE model_animations SET roblox_status = 'published', roblox_asset_id = '9' WHERE id = ?").run(wave.id)
  // squelette different : refuse
  assert.throws(() => updateModel(t.c.db, t.userId, m.id, { title: 'x', glb: glb(anim('Wave'), 'v2'), rig: { bones: [{ name: 'Root', parent: null }, { name: 'Torso', parent: 'Root' }] }, source: 'ai' }), (e: unknown) => e instanceof ModelError && e.status === 409 && /squelette a change/.test(e.message))
  assert.throws(() => updateModel(t.c.db, t.userId, m.id, { title: 'x', glb: glb(anim('Wave'), 'v2'), rig: { bones: [{ name: 'Root', parent: null }, { name: 'Torso', parent: null }, { name: 'ArmR', parent: 'Torso' }] }, source: 'ai' }), /squelette a change/)
  // meme squelette : le GLB, les stats et le script changent ; le titre de l'utilisateur reste ; Idle (jamais importee, plus dans le GLB) disparait, Wave (importee) reste
  const u = updateModel(t.c.db, t.userId, m.id, { title: 'autre', glb: glb({ ...anim('Wave', 'Marche') }, 'v2'), fbx: fbx('mesh2'), rig: RIG, script: 'rig()  # v2', source: 'ai' })
  assert.deepEqual([u.title, u.script, u.fbx_size], ['Mon titre', 'rig()  # v2', fbx('mesh2').length])
  assert.deepEqual(readFbx(m.id), fbx('mesh2'), 'maillage pas encore importe : remplace')
  assert.deepEqual(listAnimationRows(t.c.db, m.id).map((r) => r.name), ['Wave'])
  // maillage importe : conserve tel quel
  t.c.db.prepare("UPDATE models SET roblox_status = 'published', roblox_asset_id = '5' WHERE id = ?").run(m.id)
  updateModel(t.c.db, t.userId, m.id, { title: 'x', glb: glb(anim('Wave'), 'v3'), fbx: fbx('mesh3'), rig: RIG, source: 'ai' })
  assert.deepEqual(readFbx(m.id), fbx('mesh2'))
  assert.throws(() => updateModel(t.c.db, t.userId, '0'.repeat(32), { title: 'x', glb: glb(), source: 'ai' }), /introuvable/)
})

test('Worker : creation avec FBX, squelette et script, animations une par une, mise a jour, bloc montre par plusieurs reponses', async () => {
  const t = await setup()
  const body = { jobId: t.job, n: 0, title: 'Robot', description: 'Un robot', tags: ['robot'], glb: glb(anim('Wave'), 'w1').toString('base64'), thumb: null, fbx: fbx('mesh').toString('base64'), rig: RIG, script: 'rig()', blender: '5.3.0' }
  const r = await t.wpost('/api/worker/models', body)
  assert.equal(r.status, 200)
  const { id } = (await r.json()) as { id: string }
  const m = getModel(t.c.db, t.userId, id)!
  assert.deepEqual([m.in_library, bonesOf(m).length, m.script, m.fbx_size > 0], [0, 3, 'rig()', true])
  assert.equal(modelsForJobs(t.c.db, [t.job]).get(t.job)?.[0]?.id, id)
  const a = await t.wpost('/api/worker/models/animations', { jobId: t.job, modelId: id, name: 'Wave', duration: 1.5, fps: 24, fbx: fbx('w').toString('base64') })
  assert.deepEqual(await a.json(), { status: 'added' })
  assert.deepEqual(await (await t.wpost('/api/worker/models/animations', { jobId: t.job, modelId: id, name: 'Wave', duration: 1.5, fps: 24, fbx: fbx('w2').toString('base64') })).json(), { status: 'replaced' })
  // une reponse plus tard (autre tache) : mise a jour du meme modele et rang du bloc
  const job2 = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: t.chat.id }, { requires: [] })
  const wid = (t.c.db.prepare('SELECT worker_id FROM jobs WHERE id = ?').get(t.job) as { worker_id: number }).worker_id
  markJobRunning(t.c.db, job2, wid)
  const up = await t.wpost('/api/worker/models', { ...body, jobId: job2, n: 1, modelId: id, glb: glb(anim('Wave', 'Idle'), 'w2').toString('base64'), script: 'rig()  # v2' })
  assert.deepEqual(await up.json(), { id })
  assert.equal(getModel(t.c.db, t.userId, id)!.script, 'rig()  # v2')
  assert.equal(modelsForJobs(t.c.db, [job2]).get(job2)?.[0]?.id, id, 'le bloc de la nouvelle reponse montre le modele mis a jour')
  assert.equal(modelsForJobs(t.c.db, [t.job]).get(t.job)?.[0]?.id, id, 'et l\'ancienne reponse le montre toujours')
  // attach : montrer un modele deja envoye
  const at = await t.wpost('/api/worker/models/attach', { jobId: t.job, modelId: id, n: 3 })
  assert.equal(at.status, 200)
  assert.equal(modelsForJobs(t.c.db, [t.job]).get(t.job)?.map((x) => x.block_n).join(','), '0,3')
  // refus : jeton, tache, squelette change, fichiers invalides
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/models`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
  assert.equal((await t.wpost('/api/worker/models', { ...body, jobId: 99999 })).status, 403)
  const bad = await t.wpost('/api/worker/models', { ...body, modelId: id, rig: { bones: [{ name: 'Root', parent: null }] } })
  assert.equal(bad.status, 409)
  assert.equal((await t.wpost('/api/worker/models', { ...body, fbx: 'pas du base64 !' })).status, 400)
  assert.equal((await t.wpost('/api/worker/models', { ...body, fbx: Buffer.from('non').toString('base64') })).status, 400, 'FBX invalide')
  assert.equal((await t.wpost('/api/worker/models/animations', { jobId: t.job, modelId: '0'.repeat(32), name: 'X', duration: 1, fps: 24, fbx: fbx().toString('base64') })).status, 404)
  assert.equal((await t.wpost('/api/worker/models/attach', { jobId: t.job, modelId: '0'.repeat(32), n: 0 })).status, 404)
})

test('import sur Roblox : maillage = Model (FBX, groupe du projet), animation = Animation (FBX) avec son identifiant ; jamais renvoye ; moderation suivie', async () => {
  const t = await setup({ group: true })
  const m = t.robot()
  addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 1.5, fps: 24, fbx: fbx('wave') })
  addAnimation(t.c.db, t.userId, m.id, { name: 'Idle', duration: 2, fps: 24, fbx: fbx('idle') })
  const target = { accountId: t.accountId, creator: { groupId: '99' }, owner: 'group:99' }
  const r = await publishModelParts(t.c.db, t.roblox as never, t.userId, m.id, { mesh: true, animations: ['Wave'] }, target, 'test', { sleep: async () => {} })
  assert.deepEqual(r.map((x) => [x.kind, x.name, x.status, x.reference]), [['mesh', '', 'published', 'rbxassetid://1001'], ['animation', 'Wave', 'published', 'rbxassetid://1002']])
  const [mesh, wave] = t.roblox.uploads
  assert.deepEqual([mesh.up.type, mesh.up.contentType, mesh.up.fileName, mesh.up.creator, mesh.up.name, mesh.key], ['Model', 'model/fbx', 'model.fbx', { groupId: '99' }, 'Robot', 'secret-key-value'])
  assert.deepEqual(mesh.up.data, fbx('mesh'))
  assert.deepEqual([wave.up.type, wave.up.name, wave.up.fileName], ['Animation', 'Robot - Wave', 'animation.fbx'])
  assert.deepEqual(wave.up.data, fbx('wave'))
  const row = getModel(t.c.db, t.userId, m.id)!
  assert.deepEqual([row.roblox_status, row.roblox_asset_id, row.roblox_owner, row.published_by], ['published', '1001', 'group:99', 'test'])
  assert.deepEqual(listAnimationRows(t.c.db, m.id).map((a) => [a.name, a.roblox_status, a.roblox_asset_id]), [['Wave', 'published', '1002'], ['Idle', 'unpublished', null]])
  // deja importes : rien n'est renvoye ; « * » = toutes les animations restantes ; inconnue : echec
  const again = await publishModelParts(t.c.db, t.roblox as never, t.userId, m.id, { mesh: true, animations: ['*'] }, target, 'test', { sleep: async () => {} })
  assert.equal(t.roblox.uploads.length, 3, 'seule Idle est partie')
  assert.deepEqual(again.map((x) => [x.kind, x.name, x.status]).sort(), [['animation', 'Idle', 'published'], ['animation', 'Wave', 'published'], ['mesh', '', 'published']])
  const nope = await publishModelParts(t.c.db, t.roblox as never, t.userId, m.id, { mesh: false, animations: ['Nope'] }, target, 'test', { sleep: async () => {} })
  assert.deepEqual([nope[0].status, /introuvable/.test(nope[0].error!)], ['failed', true])
})

test('import sur Roblox : moderation en cours puis suivie a l ouverture de la fenetre ; refus et echec d envoi enregistres ; GLB si pas de FBX', async () => {
  const t = await setup({ roblox: fakeAssets((op, n) => (op === 'op1' ? (n < 3 ? { done: false, assetId: null, moderation: 'unknown', error: null } : { done: true, assetId: '4242', moderation: 'approved', error: null }) : { done: true, assetId: '7', moderation: 'rejected', error: null })) })
  const m = t.robot()
  addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 1, fps: 24, fbx: fbx() })
  const target = { accountId: t.accountId, creator: { userId: '4242' }, owner: 'user:4242' }
  const r = await publishModelParts(t.c.db, t.roblox as never, t.userId, m.id, { mesh: true, animations: ['Wave'] }, target, 'test', { sleep: async () => {}, attempts: 1 })
  assert.deepEqual(r.map((x) => [x.kind, x.status]), [['mesh', 'publishing'], ['animation', 'failed']])
  assert.match(r[1].error!, /refuse par la moderation/)
  assert.equal(getModel(t.c.db, t.userId, m.id)!.roblox_status, 'publishing')
  assert.equal(await syncModelPublishing(t.c.db, t.roblox as never, t.userId, m.id), 1)
  assert.deepEqual([getModel(t.c.db, t.userId, m.id)!.roblox_status, getModel(t.c.db, t.userId, m.id)!.roblox_asset_id], ['published', '4242'])
  assert.equal(listAnimationRows(t.c.db, m.id)[0].roblox_status, 'failed')
  // modele depose par l'utilisateur (GLB, pas de FBX) : le GLB est envoye
  const plain = addModel(t.c.db, t.userId, { title: 'Depose', glb: glb({}, 'dep'), source: 'upload' })
  await publishModelParts(t.c.db, t.roblox as never, t.userId, plain.id, { mesh: true, animations: [] }, target, 'test', { sleep: async () => {}, attempts: 1 })
  const sent = t.roblox.uploads.at(-1)!.up
  assert.deepEqual([sent.contentType, sent.fileName], ['model/gltf-binary', 'model.glb'])
  // cle sans la permission d'envoi
  t.c.db.prepare("UPDATE roblox_accounts SET scopes_json = '[]' WHERE id = ?").run(t.accountId)
  const denied = await publishModelParts(t.c.db, t.roblox as never, t.userId, t.robot({ title: 'Autre' }).id, { mesh: true, animations: [] }, target, 'test')
  assert.match(denied[0].error!, /asset:write/)
})

test('routes : import manuel (compte au choix), fenetre du modele avec ses boutons, recherche et import par l IA du chat', async () => {
  const t = await setup()
  const m = t.robot()
  addAnimation(t.c.db, t.userId, m.id, { name: 'Wave', duration: 1.5, fps: 24, fbx: fbx('wave') })
  const aid = listAnimationRows(t.c.db, m.id)[0].id
  // la fenetre : cible, bouton d'import du maillage, donnees de l'animation jouee, telechargements
  const info = ((await (await t.req('GET', `/models/${m.id}/info`, { headers: { accept: 'application/json' } })).json()) as { html: string }).html
  assert.match(info, /Importer le maillage avec son rig/)
  assert.match(info, new RegExp(`action="/models/${m.id}/publish" class="rbx-form modal-rbx"`))
  assert.match(info, /<option value="project:\d+">/)
  assert.match(info, /class="rbx-anim" data-anims="\[\{&quot;name&quot;:&quot;Wave&quot;/)
  assert.match(info, new RegExp(`/models/${m.id}/animations/${aid}/file`))
  assert.match(info, new RegExp(`/models/${m.id}/fbx`))
  assert.match(info, /3 os \(Root, Torso, ArmR\)/)
  assert.doesNotMatch(rbxBoxHtml(m, 'c', { targets: [], rows: [] }), /<form/, 'sans compte Roblox lie : pas de formulaire')
  assert.match(rbxBoxHtml(m, 'c', { targets: [], rows: [] }), /lie d'abord un compte Roblox/)
  assert.match(modelInfoHtml(m, 'c'), /class="rbx-box"/)
  // import manuel : le maillage
  const mesh = await t.form(`/models/${m.id}/publish`, { target: `project:${t.project.id}`, mesh: '1' })
  const mj = (await mesh.json()) as { results: { kind: string; status: string; reference: string }[] }
  assert.deepEqual(mj.results.map((x) => [x.kind, x.status, x.reference]), [['mesh', 'published', 'rbxassetid://1001']])
  // une animation
  const an = await t.form(`/models/${m.id}/publish`, { target: `project:${t.project.id}`, anim: 'Wave' })
  assert.deepEqual(((await an.json()) as { results: { reference: string }[] }).results.map((x) => x.reference), ['rbxassetid://1002'])
  const after = ((await (await t.req('GET', `/models/${m.id}/info`, { headers: { accept: 'application/json' } })).json()) as { html: string }).html
  assert.match(after, /Importe : <code>rbxassetid:\/\/1001<\/code>/)
  assert.doesNotMatch(after, /Importer le maillage/)
  // refus : jeton CSRF, cible, rien a importer, modele d'un autre
  assert.equal((await t.c.app.request(`${ORIGIN}/models/${m.id}/publish`, { method: 'POST', headers: t.headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), body: 'csrf=faux&mesh=1' })).status, 403)
  assert.equal((await t.form(`/models/${m.id}/publish`, { target: 'project:99999', mesh: '1' })).status, 400)
  assert.equal((await t.form(`/models/${m.id}/publish`, { target: `project:${t.project.id}` })).status, 400)
  assert.equal((await t.form(`/models/${'0'.repeat(32)}/publish`, { target: `project:${t.project.id}`, mesh: '1' })).status, 404)

  // l'IA du chat : recherche (script seulement avec id), puis import via le projet du chat
  const found = (await (await t.wget('/api/worker/model-search?q=robot')).json()) as { models: Record<string, unknown>[] }
  assert.equal(found.models.length, 1)
  assert.equal(found.models[0].script, undefined, 'la liste n envoie pas les scripts')
  assert.deepEqual((found.models[0].mesh as { reference: string }).reference, 'rbxassetid://1001')
  assert.deepEqual((found.models[0].animations as { name: string; reference: string }[]).map((a) => [a.name, a.reference]), [['Wave', 'rbxassetid://1002']])
  const one = (await (await t.wget(`/api/worker/model-search?id=${m.id}`)).json()) as { models: { script: string; rigged: boolean; bones: string[] }[] }
  assert.deepEqual([one.models[0].script, one.models[0].rigged, one.models[0].bones], ['rig()', true, ['Root', 'Torso', 'ArmR']])
  assert.deepEqual(((await (await t.wget('/api/worker/model-search?q=zzz')).json()) as { models: unknown[] }).models, [])
  const other = t.robot({ title: 'Epee' })
  addAnimation(t.c.db, t.userId, other.id, { name: 'Coup', duration: 1, fps: 24, fbx: fbx('coup') })
  const pub = await t.wpost('/api/worker/model-publish', { modelId: other.id, mesh: true, animations: ['*'] })
  const pj = (await pub.json()) as { results: { kind: string; name: string; status: string }[] }
  assert.deepEqual(pj.results.map((x) => [x.kind, x.name, x.status]), [['mesh', '', 'published'], ['animation', 'Coup', 'published']])
  // reglage « publication automatique » coupe : l'utilisateur confirme
  setAutoPublish(t.c.db, t.userId, false)
  const third = t.robot({ title: 'Troisieme' })
  addAnimation(t.c.db, t.userId, third.id, { name: 'Tourne', duration: 1, fps: 24, fbx: fbx('t') })
  const held = (await (await t.wpost('/api/worker/model-publish', { modelId: third.id, mesh: true, animations: ['*'] })).json()) as { results: { status: string }[] }
  assert.deepEqual(held.results.map((x) => x.status), ['needs-confirmation', 'needs-confirmation'])
  assert.equal(t.roblox.uploads.length, 4, 'rien n est parti')
  // garde-fous : jeton, modele d'un autre, rien a importer
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/model-publish`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
  assert.equal((await t.wpost('/api/worker/model-publish', { modelId: '0'.repeat(32), mesh: true })).status, 404)
  assert.equal((await t.wpost('/api/worker/model-publish', { modelId: m.id })).status, 400)
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/model-search`, { headers: { authorization: 'Bearer faux' } })).status, 403)
})
