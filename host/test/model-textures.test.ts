// Variantes de texture d'un modele : ajout par l'IA (Worker), affichage dans la fenetre et la visionneuse, import sur Roblox (asset Image), suppression.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChat } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { encryptSecret, sha256 } from '../src/crypto.ts'
import { setAutoPublish } from '../src/library-publish.ts'
import { baseColorImage, listTextures } from '../src/model-textures.ts'
import { addModel, deleteModel } from '../src/models.ts'
import { createProject } from '../src/projects.ts'
import type { AssetOperation, AssetUpload } from '../src/roblox.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-model-tex-'))

/** PNG minimal (en-tete IHDR lisible : largeur x hauteur). */
const png = (w: number, h: number, fill = 5) => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const len = Buffer.alloc(4); len.writeUInt32BE(13)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), len, Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.alloc(30, fill)])
}

/** GLB avec `images` textures de couleur de base embarquees (0 : couleurs de materiaux seulement). */
function glb(images: Buffer[]): Buffer {
  let bin = Buffer.alloc(0)
  const views: { buffer: number; byteOffset: number; byteLength: number }[] = []
  for (const im of images) { views.push({ buffer: 0, byteOffset: bin.length, byteLength: im.length }); bin = Buffer.concat([bin, im, Buffer.alloc((4 - (im.length % 4)) % 4)]) }
  const json = {
    asset: { version: '2.0' },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }],
    materials: images.length ? images.map((_, i) => ({ pbrMetallicRoughness: { baseColorTexture: { index: i } } })) : [{ name: 'm' }],
    ...(images.length ? { textures: images.map((_, i) => ({ source: i })), images: images.map((_, i) => ({ bufferView: i, mimeType: 'image/png' })), bufferViews: views, buffers: [{ byteLength: bin.length }] } : {}),
  }
  const body = Buffer.from(JSON.stringify(json))
  const jsonChunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const chunk = (data: Buffer, type: number) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, data]) }
  const parts = [chunk(jsonChunk, 0x4e4f534a), ...(bin.length ? [chunk(bin, 0x004e4942)] : [])]
  const head = Buffer.alloc(12); head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + parts.reduce((n, p) => n + p.length, 0), 8)
  return Buffer.concat([head, ...parts])
}

function fakeAssets() {
  const uploads: AssetUpload[] = []
  return {
    uploads,
    createAsset: async (_key: string, up: AssetUpload) => { uploads.push(up); return { operationId: `op${uploads.length}` } },
    getAssetOperation: async (_key: string, op: string): Promise<AssetOperation> => ({ done: true, assetId: String(5000 + Number(op.slice(2))), moderation: 'approved', error: null }),
  }
}

async function setup() {
  const roblox = fakeAssets()
  const c = client({ roblox: roblox as never })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const scopes = [{ name: 'asset', operations: ['read', 'write'], userIds: [], groupIds: [], universeIds: [] }]
  const acc = c.db.prepare("INSERT INTO roblox_accounts (user_id, label, api_key_enc, key_hash, key_name, roblox_user_id, username, scopes_json, status, checked_at, created_at) VALUES (?, 'Perso', ?, ?, 'cle', '4242', 'tanguy', ?, 'ok', 1, 1)")
    .run(userId, encryptSecret('secret-key-value'), sha256('secret-key-value'), JSON.stringify(scopes))
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: 'acme/jeu', robloxAccountId: Number(acc.lastInsertRowid) })
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const chat = createChat(c.db, project.id, 'Test')
  const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  markJobRunning(c.db, job, w.id)
  const headers = (extra: Record<string, string> = {}) => ({ host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), ...extra })
  const wpost = (path: string, body: Record<string, unknown>) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, ...body }) })
  const wget = (path: string) => c.app.request(`${ORIGIN}${path}`, { headers: { authorization: `Bearer ${w.token}` } })
  const form = (path: string, fields: Record<string, string> = {}) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), body: new URLSearchParams({ csrf, ...fields }).toString() })
  const get = (path: string) => c.app.request(`${ORIGIN}${path}`, { headers: headers({ accept: 'application/json' }) })
  return { c, userId, roblox, job, wpost, wget, form, get }
}
const json = async (r: Response) => ({ status: r.status, j: (await r.json()) as Record<string, unknown> })

test('image de couleur de base : une seule, aucune, plusieurs', () => {
  const one = baseColorImage(glb([png(8, 8)]))
  assert.equal(one.count, 1)
  assert.ok(one.image && one.image.data.equals(png(8, 8)))
  assert.deepEqual(baseColorImage(glb([])), { count: 0, image: null })
  assert.equal(baseColorImage(glb([png(8, 8), png(4, 4, 9)])).count, 2)
  assert.deepEqual(baseColorImage(Buffer.from('pas un glb')), { count: 0, image: null })
})

test('variantes : ajout par le Worker, remplacement, garde-fous, fenetre, visionneuse, import Roblox, suppression', async () => {
  const t = await setup()
  const m = addModel(t.c.db, t.userId, { title: 'Bouclier', glb: glb([png(8, 8)]), source: 'upload' })
  const flat = addModel(t.c.db, t.userId, { title: 'Cube', glb: glb([]), source: 'upload' })
  const multi = addModel(t.c.db, t.userId, { title: 'Robot', glb: glb([png(8, 8), png(4, 4, 9)]), source: 'upload' })
  const add = (modelId: string, name: string, data: Buffer) => t.wpost('/api/worker/models/textures', { modelId, name, data: data.toString('base64') })

  // ajout, puis remplacement a nom egal (insensible a la casse) ; taille differente : avertissement
  let r = await json(await add(m.id, 'Bleu', png(8, 8, 1)))
  assert.equal(r.status, 200)
  assert.deepEqual([r.j.name, r.j.replaced, r.j.warning], ['Bleu', false, null])
  r = await json(await add(m.id, 'vert', png(16, 16, 2)))
  assert.match(String(r.j.warning), /16x16 pixels, l'originale 8x8/)
  r = await json(await add(m.id, 'BLEU', png(8, 8, 3)))
  assert.equal(r.j.replaced, true)
  assert.deepEqual(listTextures(t.c.db, m.id).map((x) => x.name), ['BLEU', 'vert'])

  // garde-fous
  assert.match(String((await json(await add(flat.id, 'bleu', png(8, 8)))).j.error), /pas de texture/)
  assert.match(String((await json(await add(multi.id, 'bleu', png(8, 8)))).j.error), /2 images de couleur/)
  assert.match(String((await json(await add(m.id, 'Originale', png(8, 8)))).j.error), /reserve|autre nom/)
  assert.match(String((await json(await add(m.id, 'x', Buffer.from('pas une image')))).j.error), /PNG ou JPEG/)
  assert.match(String((await json(await add(m.id, '', png(8, 8)))).j.error), /nom/)
  assert.equal((await t.wpost('/api/worker/models/textures', { jobId: 999, modelId: m.id, name: 'z', data: png(8, 8).toString('base64') })).status, 403, 'sans tache en cours')

  // la fiche du modele vue par l'IA liste les variantes ; le Worker peut telecharger le GLB
  const search = await json(await t.wget(`/api/worker/model-search?id=${m.id}`))
  const listed = (search.j.models as { textures: { name: string; status: string }[] }[])[0].textures
  assert.deepEqual(listed.map((x) => [x.name, x.status]), [['BLEU', 'unpublished'], ['vert', 'unpublished']])
  const file = await t.wget(`/api/worker/models/${m.id}/file?jobId=${t.job}`)
  assert.equal(file.status, 200)
  assert.equal((await t.wget(`/api/worker/models/${m.id}/file?jobId=999`)).status, 403)

  // fenetre : originale + variantes ; images servies ; visionneuse agrandie : liste des variantes
  const info = String((await json(await t.get(`/models/${m.id}/info`))).j.html)
  assert.match(info, /class="tex-box"/)
  assert.match(info, /<strong>Originale<\/strong>/)
  assert.match(info, /name="texture" value="BLEU"/)
  const bleu = listTextures(t.c.db, m.id)[0]
  const orig = await t.get(`/models/${m.id}/textures/original`)
  assert.equal(orig.headers.get('content-type'), 'image/png')
  assert.ok(Buffer.from(await orig.arrayBuffer()).equals(png(8, 8)))
  assert.ok(Buffer.from(await (await t.get(`/models/${m.id}/textures/${bleu.id}`)).arrayBuffer()).equals(png(8, 8, 3)))
  assert.equal((await t.get(`/models/${flat.id}/textures/original`)).status, 404)
  const embed = await (await t.get(`/models/${m.id}/embed?controls=1`)).text()
  assert.match(embed, /data-textures="\[\{&quot;name&quot;:&quot;BLEU&quot;/)
  assert.doesNotMatch(await (await t.get(`/models/${m.id}/embed`)).text(), /data-textures/, 'petite visionneuse du chat : pas de liste')
  assert.doesNotMatch(String((await json(await t.get(`/models/${flat.id}/info`))).j.html), /tex-box/, 'modele sans texture : pas de bloc')

  // import sur Roblox : asset Image, reference rendue, pas de second envoi
  r = await json(await t.form(`/models/${m.id}/publish`, { target: 'auto', texture: 'BLEU' }))
  const target = String(r.j.error ?? '')
  if (target) { // cible : l'option proposee dans la fenetre
    const value = /<option value="([^"]+)"/.exec(info)![1]
    r = await json(await t.form(`/models/${m.id}/publish`, { target: value.replace(/&amp;/g, '&'), texture: 'BLEU' }))
  }
  const res = (r.j.results as { kind: string; status: string; reference: string }[])[0]
  assert.deepEqual([res.kind, res.status, res.reference], ['texture', 'published', 'rbxassetid://5001'])
  assert.equal(t.roblox.uploads[0].type, 'Image')
  assert.equal(t.roblox.uploads[0].contentType, 'image/png')
  assert.equal(t.roblox.uploads[0].name, 'Bouclier - BLEU')
  const again = await json(await t.form(`/models/${m.id}/publish`, { target: /<option value="([^"]+)"/.exec(info)![1].replace(/&amp;/g, '&'), texture: 'BLEU' }))
  assert.equal((again.j.results as { status: string }[])[0].status, 'published')
  assert.equal(t.roblox.uploads.length, 1)
  // remplacer une variante importee : elle repart non importee (c'est une autre image)
  await add(m.id, 'bleu', png(8, 8, 7))
  assert.equal(listTextures(t.c.db, m.id)[0].roblox_status, 'unpublished')

  // l'IA demande l'import : confirmation de l'utilisateur sans publication automatique, sinon publication
  setAutoPublish(t.c.db, t.userId, false)
  const ask = await json(await t.wpost('/api/worker/model-publish', { modelId: m.id, mesh: false, textures: ['vert'] }))
  assert.deepEqual((ask.j.results as { kind: string; status: string }[]).map((x) => [x.kind, x.status]), [['texture', 'needs-confirmation']])
  setAutoPublish(t.c.db, t.userId, true)
  const auto = await json(await t.wpost('/api/worker/model-publish', { modelId: m.id, mesh: false, textures: ['vert'] }))
  assert.deepEqual((auto.j.results as { kind: string; status: string }[]).map((x) => [x.kind, x.status]), [['texture', 'published']])

  // suppression d'une variante, puis du modele (les fichiers partent avec lui)
  assert.equal((await t.form(`/models/${m.id}/textures/${bleu.id}/delete`)).status, 200)
  assert.equal((await t.form(`/models/${m.id}/textures/${bleu.id}/delete`)).status, 404)
  assert.deepEqual(listTextures(t.c.db, m.id).map((x) => x.name), ['vert'])
  const vert = listTextures(t.c.db, m.id)[0]
  assert.ok(deleteModel(t.c.db, t.userId, m.id))
  assert.equal(listTextures(t.c.db, m.id).length, 0)
  assert.equal((await t.get(`/models/${m.id}/textures/${vert.id}`)).status, 404)
})
