// Elements de la bibliotheque (images, modeles 3D) joints a un message de chat : selecteur, copie en piece jointe, ce que recoit le Worker, Meshy.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChat, listMessages } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { addImage } from '../src/library.ts'
import type { MeshyClient } from '../src/meshy.ts'
import { addModel } from '../src/models.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, getJob, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-libref-data-'))

const png = () => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(6, 4); ihdr[8] = 8; ihdr[9] = 6
  const len = Buffer.alloc(4); len.writeUInt32BE(13)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), len, Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.alloc(30, 5)])
}
function glb(): Buffer {
  const json = {
    asset: { version: '2.0' },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }],
  }
  const body = Buffer.from(JSON.stringify(json))
  const chunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12); head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + chunk.length, 8)
  const ch = Buffer.alloc(8); ch.writeUInt32LE(chunk.length, 0); ch.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([head, ch, chunk])
}

const created: Record<string, unknown>[] = []
const meshy: MeshyClient = {
  async create(_key, _path, body) { created.push(body); return { id: `meshy-${created.length}`, status: 'PENDING', progress: 0, output: null, task_error: null, consumed_credits: null } },
  async get(_key, id) { return { id, status: 'IN_PROGRESS', progress: 10, output: null, task_error: null, consumed_credits: null } },
  async download() { return glb() },
}

test('bibliotheque dans un chat : selecteur, copie en piece jointe, payload du Worker, Meshy depuis une image jointe', async () => {
  const c = client({ meshy })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const chat = createChat(c.db, project.id, 'Test')
  const base = `/projects/${project.id}/chats/${chat.id}`
  const img = addImage(c.db, userId, 'bouclier-rouge.png', png())
  c.db.prepare("UPDATE library_images SET title = 'Bouclier rouge', scope = 'icon' WHERE id = ?").run(img.id)
  const other = addImage(c.db, userId, 'fond.png', png())
  const model = addModel(c.db, userId, { title: 'Chevalier', glb: glb(), source: 'upload' })
  const headers = { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie() }
  const get = async (path: string) => (await c.app.request(`${ORIGIN}${path}`, { headers: { ...headers, accept: 'application/json' } })).json() as Promise<{ items: { id: string; title: string; thumb: string | null }[] }>
  const add = (kind: string, id: string) => c.app.request(`${ORIGIN}${base}/attachments/from-library`, { method: 'POST', headers: { ...headers, 'x-csrf': csrf, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ kind, id }) })

  // selecteur : recherche dans les images, liste des modeles
  let list = await get(`${base}/library-picker?type=images&q=bouclier`)
  assert.deepEqual(list.items.map((i) => i.id), [img.id])
  assert.equal(list.items[0].thumb, `/library/${img.id}/file`)
  c.db.prepare('UPDATE library_images SET created_at = ? WHERE id = ?').run(1000, img.id)
  c.db.prepare('UPDATE library_images SET created_at = ? WHERE id = ?').run(2000, other.id)
  assert.deepEqual((await get(`${base}/library-picker?type=images`)).items.map((i) => i.id), [other.id, img.id], 'la plus recente d abord')
  list = await get(`${base}/library-picker?type=models&q=cheval`)
  assert.deepEqual(list.items.map((i) => [i.id, i.title]), [[model.id, 'Chevalier']])

  // ajout : copie en attente, liee a l'original ; un element inconnu est refuse ; sans jeton CSRF, rien
  const ri = await add('image', img.id)
  assert.equal(ri.status, 200)
  const ai = (await ri.json()) as { id: string; url: string | null }
  assert.ok(ai.url, 'image affichee dans le composeur')
  const rm = await add('model', model.id)
  assert.equal(rm.status, 200)
  const am = (await rm.json()) as { id: string; name: string; model: string; thumb: string }
  assert.deepEqual([am.name, am.model, am.thumb], ['Chevalier.glb', model.id, `/models/${model.id}/thumb`])
  assert.equal((await add('image', 'f'.repeat(32))).status, 404)
  assert.equal((await add('model', img.id)).status, 404)
  const noCsrf = await c.app.request(`${ORIGIN}${base}/attachments/from-library`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'image', id: other.id }) })
  assert.notEqual(noCsrf.status, 200)

  // Meshy refuse une image de la bibliotheque tant qu'elle n'a pas ete ENVOYEE dans ce chat
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  await c.call('POST', '/account/meshy', { csrf, apiKey: 'msy_secretkey123456' })

  // envoi : le Worker recoit les fichiers avec le lien vers la bibliotheque
  const sent = await c.call('POST', `${base}/messages`, { csrf, prompt: 'Fais un modele de ce bouclier', model: '', effort: '', attachments: `${ai.id},${am.id}` }, { accept: 'application/json' })
  assert.equal(sent.res.status, 200, sent.text)
  const job = getJob(c.db, userId, listMessages(c.db, chat.id).find((m) => m.role === 'assistant')!.job_id!)!
  const files = (job.payload as { attachments: { name: string; current: boolean; ref?: { kind: string; id: string; title: string } }[] }).attachments
  assert.deepEqual(files.map((f) => [f.name, f.current, f.ref]), [
    ['bouclier-rouge.png', true, { kind: 'library', id: img.id }],
    ['Chevalier.glb', true, { kind: 'model', id: model.id, title: 'Chevalier' }],
  ])
  // le fil montre le modele joint (vignette, ouvre la fenetre du modele)
  assert.match((await c.call('GET', base)).text, new RegExp(`data-model-expand="${model.id}"`))

  markJobRunning(c.db, job.id, w.id)
  const wpost = (body: Record<string, unknown>) => c.app.request(`${ORIGIN}/api/worker/meshy/mesh`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job.id, ...body }) })
  const refused = await wpost({ imageId: other.id }) // jamais jointe a ce chat
  assert.equal(refused.status, 404)
  assert.equal(created.length, 0)
  const ok = await wpost({ imageId: img.id })
  assert.equal(ok.status, 200)
  assert.equal(created.length, 1)
  assert.match(String(created[0].image_url), /^data:image\/png;base64,/)
  // une image JOINTE normalement (televersee) : refusee tant qu'elle n'est pas envoyee, acceptee ensuite par son id de fichier joint
  const upload = (data: Buffer) => c.app.request(`${ORIGIN}${base}/attachments`, { method: 'POST', headers: { ...headers, 'x-csrf': csrf, 'x-file-name': 'panneau.png' }, body: new Uint8Array(data) })
  const att = (await (await upload(png())).json()) as { id: string }
  assert.equal((await wpost({ imageId: att.id })).status, 404, 'pas encore envoyee')
  c.db.prepare('UPDATE chat_attachments SET message_id = (SELECT MAX(id) FROM chat_messages) WHERE id = ?').run(att.id)
  assert.equal((await wpost({ imageId: att.id })).status, 200)
  assert.equal(created.length, 2)
})
