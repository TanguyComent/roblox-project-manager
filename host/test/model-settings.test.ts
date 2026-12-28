import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChat } from '../src/chats.ts'
import { addModel, readFbx, updateModel } from '../src/models.ts'
import { defaultSoftwareOf } from '../src/model-settings.ts'
import { createProject } from '../src/projects.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'

function glb(tag: string): Buffer {
  const body = Buffer.from(JSON.stringify({
    asset: { version: '2.0', generator: tag }, meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }],
  }))
  const chunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(20)
  head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + chunk.length, 8); head.writeUInt32LE(chunk.length, 12); head.writeUInt32LE(0x4e4f534a, 16)
  return Buffer.concat([head, chunk])
}
const fbx = Buffer.concat([Buffer.from('Kaydara FBX Binary'), Buffer.alloc(80)])

async function account() {
  const c = client()
  await registerAndEnable(c)
  const page = await c.call('GET', '/account')
  return { c, page: page.text, csrf: csrfOf(page.text), userId: (c.db.prepare('SELECT id FROM users').get() as { id: number }).id }
}

test('Default 3D software : Blender par defaut, reglable sur la page Compte, envoye avec chaque message', async () => {
  const { c, page, csrf, userId } = await account()
  assert.match(page, /Default 3D software/)
  assert.match(page, /value="blender" selected/)
  const project = createProject(c.db, userId, { name: 'Jeu' } as never) as unknown as { id: number }
  const pid = project.id ?? (c.db.prepare('SELECT id FROM projects').get() as { id: number }).id
  const chat = createChat(c.db, pid)
  const send = async (prompt: string) => {
    const r = await c.call('POST', `/projects/${pid}/chats/${chat.id}/messages`, { csrf, prompt, checked: '1' })
    assert.ok([200, 303].includes(r.res.status), r.text.slice(0, 300))
    const job = c.db.prepare("SELECT id, payload_json FROM jobs WHERE kind = 'ai.chat' ORDER BY id DESC").get() as { id: number; payload_json: string }
    c.db.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(job.id)
    return (JSON.parse(job.payload_json) as { software3d?: string }).software3d
  }
  assert.equal(await send('un coffre'), 'blender')
  assert.equal((await c.call('POST', '/account/models3d', { csrf: 'faux', software: 'sculta' })).res.status, 403)
  assert.equal((await c.call('POST', '/account/models3d', { csrf, software: 'maya' })).res.status, 400)
  assert.equal(defaultSoftwareOf(c.db, userId), 'blender')
  const r = await c.call('POST', '/account/models3d', { csrf, software: 'sculta' })
  assert.deepEqual([r.res.status, r.res.headers.get('location')], [303, '/account?d=saved#models3d'])
  assert.match((await c.call('GET', '/account?d=saved')).text, /Reglage enregistre[\s\S]*value="sculta" selected/)
  assert.equal(await send('une table'), 'sculta')
})

test('modele : logiciel du script garde ; une version Sculta sans FBX retire l ancien FBX', async () => {
  const { c, userId } = await account()
  const m = addModel(c.db, userId, { title: 'Caisse', glb: glb('a'), fbx, script: 'import bpy', blender: '5.3', source: 'ai' })
  assert.deepEqual([m.software, m.fbx_size], ['blender', fbx.length])
  const kept = updateModel(c.db, userId, m.id, { title: 'Caisse', glb: glb('b'), fbx, software: 'sculta', source: 'ai' })
  assert.equal(kept.software, 'blender', 'sans nouveau script : langage de l ancien')
  const s = updateModel(c.db, userId, m.id, { title: 'Caisse', glb: glb('c'), script: 'c = box(1,1,1)', software: 'sculta', blender: '0.4.7', source: 'ai' })
  assert.deepEqual([s.software, s.blender, s.fbx_size, readFbx(m.id)], ['sculta', '0.4.7', 0, null])
})
