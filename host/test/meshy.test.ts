import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { setApproved } from '../src/generated.ts'
import { cleanMeshyKey, getMeshyTask, meshyFailure, meshyKeyInfo, type MeshyClient, type MeshyTaskObject } from '../src/meshy.ts'
import { getModel } from '../src/models.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

const png = () => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(6, 4); ihdr[8] = 8; ihdr[9] = 6
  const len = Buffer.alloc(4); len.writeUInt32BE(13)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), len, Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.alloc(30, 5)])
}
function glb(tag = 'a'): Buffer {
  const json = {
    asset: { version: '2.0', generator: tag },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }],
  }
  const body = Buffer.from(JSON.stringify(json))
  const chunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12); head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + chunk.length, 8)
  const ch = Buffer.alloc(8); ch.writeUInt32LE(chunk.length, 0); ch.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([head, ch, chunk])
}

/** Faux Meshy : enregistre les demandes ; les taches avancent a chaque lecture (en file, en cours, finie). */
function fakeMeshy() {
  const created: { path: string; body: Record<string, unknown>; key: string }[] = []
  const reads = new Map<string, number>()
  let fail: Error | null = null
  let failTask = false
  const m: MeshyClient & { created: typeof created; fail(e: Error | null): void; failTask(v: boolean): void } = {
    created,
    fail(e) { fail = e },
    failTask(v) { failTask = v },
    async create(key, path, body) {
      if (fail) throw fail
      const id = `meshy-${created.length + 1}`
      created.push({ path, body, key })
      return { id, status: 'PENDING', progress: 0, output: null, task_error: null, consumed_credits: null }
    },
    async get(_key, id): Promise<MeshyTaskObject> {
      const n = (reads.get(id) ?? 0) + 1
      reads.set(id, n)
      if (failTask) return { id, status: 'FAILED', progress: 40, output: null, task_error: { code: 'image_too_complex', message: 'Image trop complexe' }, consumed_credits: 0 }
      if (n === 1) return { id, status: 'IN_PROGRESS', progress: 55, output: null, task_error: null, consumed_credits: null }
      return { id, status: 'SUCCEEDED', progress: 100, output: { model_urls: { glb: `https://assets.meshy.ai/${id}.glb` } }, task_error: null, consumed_credits: id.endsWith('1') ? 20 : 10 }
    },
    async download(url) { return glb(url) },
  }
  return m
}

async function setup() {
  const meshy = fakeMeshy()
  const c = client({ meshy })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const chat = createChat(c.db, project.id, 'Test')
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  addExchange(c.db, chat.id, 'Un chevalier', job)
  markJobRunning(c.db, job, w.id)
  const headers = (extra: Record<string, string> = {}) => ({ host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), ...extra })
  const user = (path: string, fields: Record<string, string> = {}) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), body: new URLSearchParams({ csrf, ...fields }).toString(), redirect: 'manual' })
  const wpost = (path: string, body: Record<string, unknown>) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, ...body }) })
  const wget = (path: string) => c.app.request(`${ORIGIN}${path}?jobId=${job}`, { headers: { authorization: `Bearer ${w.token}` } })
  const r = await wpost('/api/worker/generated-images', { prompt: 'Un chevalier', images: [png().toString('base64')] })
  const imageId = ((await r.json()) as { images: { id: string }[] }).images[0].id
  return { c, meshy, userId, chat, job, user, wpost, wget, imageId, headers }
}
const json = async (r: Response) => ({ status: r.status, j: (await r.json()) as Record<string, unknown> })

test('cle Meshy : forme, enregistrement chiffre, page Compte, retrait', async () => {
  assert.equal(typeof cleanMeshyKey('  msy_abcdefghijklmnop  '), 'string')
  assert.ok(typeof cleanMeshyKey('') !== 'string')
  assert.ok(typeof cleanMeshyKey('msy abc def ghi jkl') !== 'string')
  const t = await setup()
  const r = await t.user('/account/meshy', { apiKey: 'msy_secretkey123456' })
  assert.equal(r.status, 303)
  const row = t.c.db.prepare('SELECT key_enc FROM meshy_keys WHERE user_id = ?').get(t.userId) as { key_enc: string }
  assert.doesNotMatch(row.key_enc, /secretkey/) // chiffree
  assert.equal(meshyKeyInfo(t.c.db, t.userId)!.hint, '3456')
  const page = await t.c.app.request(`${ORIGIN}/account`, { headers: t.headers() })
  const html = await page.text()
  assert.match(html, /Meshy \(modeles 3D\)/)
  assert.match(html, /…3456/)
  assert.doesNotMatch(html, /secretkey/)
  assert.equal((await t.user('/account/meshy/delete')).status, 303)
  assert.equal(meshyKeyInfo(t.c.db, t.userId), undefined)
})

test("sans cle : erreur calme pour l'IA, aucun appel a Meshy", async () => {
  const t = await setup()
  setApproved(t.c.db, t.userId, t.imageId, true)
  const { status, j } = await json(await t.wpost('/api/worker/meshy/mesh', { imageId: t.imageId }))
  assert.equal(status, 409)
  assert.equal(j.code, 'not_configured')
  assert.match(String(j.error), /pas encore enregistre de cle/)
  assert.match(String(j.error), /ne reessaie pas/)
  assert.equal(t.meshy.created.length, 0)
})

test('trois etapes : maillage detaille, validation, texture, validation, reduction', async () => {
  const t = await setup()
  await t.user('/account/meshy', { apiKey: 'msy_secretkey123456' })
  // une image de ce chat suffit (la demande explicite de l'utilisateur vaut validation) ; une image inconnue est refusee
  let r = await json(await t.wpost('/api/worker/meshy/mesh', { imageId: 'f'.repeat(32) }))
  assert.equal(r.j.code, 'bad_input')
  r = await json(await t.wpost('/api/worker/meshy/mesh', { imageId: t.imageId, pose: 'a-pose', polycount: 99999 }))
  assert.equal(r.status, 200)
  const task = r.j.id as string
  const sent = t.meshy.created[0]
  assert.equal(sent.path, '/openapi/v2/image-to-3d')
  assert.equal(sent.key, 'msy_secretkey123456')
  assert.equal(sent.body.should_texture, false) // pas de texture avant validation
  assert.equal(sent.body.pose_mode, 'a-pose')
  assert.equal(sent.body.should_remesh, false) // etape 1 : aucune limite de triangles
  assert.equal(sent.body.target_polycount, undefined)
  assert.match(String(sent.body.image_url), /^data:image\/png;base64,/)
  // suivi : en cours, puis fini (GLB telecharge chez nous)
  r = await json(await t.wget(`/api/worker/meshy/tasks/${task}`))
  assert.deepEqual([r.j.status, r.j.progress, r.j.ready], ['running', 55, false])
  assert.equal((await t.wget(`/api/worker/meshy/tasks/${task}/model`)).status, 404)
  r = await json(await t.wget(`/api/worker/meshy/tasks/${task}`))
  assert.deepEqual([r.j.status, r.j.ready, r.j.credits], ['succeeded', true, 20])
  const file = await t.wget(`/api/worker/meshy/tasks/${task}/model`)
  assert.equal(file.status, 200)
  // le Worker depose le modele importe, relie a la tache
  const up = await json(await t.wpost('/api/worker/models', { n: 0, title: 'Chevalier', glb: glb('v1').toString('base64'), meshyTask: task }))
  const modelId = up.j.id as string
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_task, task)
  // texture refusee tant que l'utilisateur n'a pas valide le maillage
  r = await json(await t.wpost('/api/worker/meshy/texture', { modelId }))
  assert.equal(r.j.code, 'not_approved')
  assert.equal(t.meshy.created.length, 1)
  // la fenetre du modele propose la validation
  const info = (await (await t.c.app.request(`${ORIGIN}/models/${modelId}/info`, { headers: t.headers({ accept: 'application/json' }) })).json()) as { html: string }
  assert.match(info.html, /Valider ce maillage</)
  assert.match(info.html, /meshy-steps/)
  // pas de reduction avant la texture
  assert.match(String((await json(await t.wpost('/api/worker/meshy/remesh', { modelId }))).j.error), /pas encore sa texture/)
  assert.equal((await t.user(`/models/${modelId}/meshy-approve`, { approved: '1' })).status, 200)
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_approved, 1)
  // une nouvelle version du fichier annule la validation
  await t.wpost('/api/worker/models', { title: 'Chevalier', glb: glb('v2').toString('base64'), modelId, meshyTask: task })
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_approved, 0)
  await t.user(`/models/${modelId}/meshy-approve`, { approved: '1' })
  r = await json(await t.wpost('/api/worker/meshy/texture', { modelId }))
  assert.equal(r.status, 200)
  const tex = t.meshy.created[1]
  assert.equal(tex.path, '/openapi/v2/retexture')
  assert.equal(tex.body.input_task_id, 'meshy-1') // repart de la tache Meshy du maillage (pas d'envoi d'un gros fichier)
  assert.equal(tex.body.model_url, undefined)
  assert.match(String(tex.body.texture_image_url), /^data:image\/png;base64,/) // style : l'image d'origine
  assert.equal(tex.body.texture_model, 'meshy-7')
  const texTask = r.j.id as string
  assert.equal(getMeshyTask(t.c.db, t.userId, texTask)!.image_id, t.imageId)
  // la texture finie remplace le modele : validation remise a zero, etape 2
  await t.wget(`/api/worker/meshy/tasks/${texTask}`)
  assert.equal((await json(await t.wget(`/api/worker/meshy/tasks/${texTask}`))).j.ready, true)
  await t.wpost('/api/worker/models', { title: 'Chevalier', glb: glb('v3').toString('base64'), modelId, meshyTask: texTask })
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_kind, 'texture')
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_approved, 0)
  assert.match(String((await json(await t.wpost('/api/worker/meshy/texture', { modelId }))).j.error), /deja sa texture/)
  r = await json(await t.wpost('/api/worker/meshy/remesh', { modelId }))
  assert.equal(r.j.code, 'not_approved')
  const info2 = (await (await t.c.app.request(`${ORIGIN}/models/${modelId}/info`, { headers: t.headers({ accept: 'application/json' }) })).json()) as { html: string }
  assert.match(info2.html, /Valider ce modele texture/)
  await t.user(`/models/${modelId}/meshy-approve`, { approved: '1' })
  r = await json(await t.wpost('/api/worker/meshy/remesh', { modelId, polycount: 50000 }))
  assert.equal(r.status, 200)
  const rem = t.meshy.created[2]
  assert.equal(rem.path, '/openapi/v2/remesh')
  assert.equal(rem.body.input_task_id, 'meshy-2') // le modele texture
  assert.equal(rem.body.target_polycount, 20000) // borne : limite de Roblox
  assert.equal(rem.body.topology, 'triangle')
  const remTask = r.j.id as string
  await t.wget(`/api/worker/meshy/tasks/${remTask}`)
  await t.wget(`/api/worker/meshy/tasks/${remTask}`)
  await t.wpost('/api/worker/models', { title: 'Chevalier', glb: glb('v4').toString('base64'), modelId, meshyTask: remTask })
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_kind, 'remesh')
  assert.match(String((await json(await t.wpost('/api/worker/meshy/remesh', { modelId }))).j.error), /deja reduit/)
  const info3 = (await (await t.c.app.request(`${ORIGIN}/models/${modelId}/info`, { headers: t.headers({ accept: 'application/json' }) })).json()) as { html: string }
  assert.match(info3.html, /Modele final/)
  // une version envoyee sans tache Meshy (retouchee dans Blender) sort des etapes Meshy
  await t.wpost('/api/worker/models', { title: 'Chevalier', glb: glb('v5').toString('base64'), modelId })
  assert.equal(getModel(t.c.db, t.userId, modelId)!.meshy_task, null)
})

test('echec de tache, erreurs de Meshy traduites pour l IA, garde-fous', async () => {
  const t = await setup()
  await t.user('/account/meshy', { apiKey: 'msy_secretkey123456' })
  setApproved(t.c.db, t.userId, t.imageId, true)
  t.meshy.fail(meshyFailure(402, { code: 'insufficient_credits' }))
  let r = await json(await t.wpost('/api/worker/meshy/mesh', { imageId: t.imageId }))
  assert.equal(r.j.code, 'no_credits')
  assert.match(String(r.j.error), /Ne reessaie pas/)
  assert.equal(meshyFailure(401, {}).code, 'key_invalid')
  assert.equal(meshyFailure(403, { code: 'moderation_blocked_nsfw' }).code, 'moderation')
  assert.equal(meshyFailure(503, {}).status, 502)
  t.meshy.fail(null)
  t.meshy.failTask(true)
  r = await json(await t.wpost('/api/worker/meshy/mesh', { imageId: t.imageId }))
  const failed = await json(await t.wget(`/api/worker/meshy/tasks/${r.j.id as string}`))
  assert.equal(failed.j.status, 'failed')
  assert.match(String(failed.j.error), /image_too_complex/)
  // pas d'acces sans tache de chat en cours, ni a la tache d'un autre
  const bad = await t.c.app.request(`${ORIGIN}/api/worker/meshy/mesh`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })
  assert.equal(bad.status, 403)
  // modele qui ne vient pas de Meshy : pas de validation ni de texture
  const up = await json(await t.wpost('/api/worker/models', { n: 1, title: 'Epee', glb: glb().toString('base64') }))
  assert.equal((await t.user(`/models/${up.j.id as string}/meshy-approve`, { approved: '1' })).status, 400)
  r = await json(await t.wpost('/api/worker/meshy/texture', { modelId: up.j.id }))
  assert.match(String(r.j.error), /ne vient pas de Meshy/)
})
