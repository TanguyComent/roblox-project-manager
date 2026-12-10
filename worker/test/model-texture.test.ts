// model_get depose le modele et sa texture dans l'atelier ; model_texture ajoute une variante (extraite d'un GLB construit, ou une image) ; model_publish importe des textures.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { baseColorImage } from '../src/glb-texture.ts'
import { modelPublishTools, type ModelsApi } from '../src/model-publish-tools.ts'
import type { ToolResult } from '../src/tools.ts'

const ID = 'ab'.repeat(16)
const textOf = (r: ToolResult) => r.content.map((c) => ('text' in c ? c.text : '')).join('\n')
const png = (fill: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, fill)])

function glb(images: Buffer[]): Buffer {
  let bin = Buffer.alloc(0)
  const views: { buffer: number; byteOffset: number; byteLength: number }[] = []
  for (const im of images) { views.push({ buffer: 0, byteOffset: bin.length, byteLength: im.length }); bin = Buffer.concat([bin, im, Buffer.alloc((4 - (im.length % 4)) % 4)]) }
  const json = {
    asset: { version: '2.0' },
    materials: images.length ? images.map((_, i) => ({ pbrMetallicRoughness: { baseColorTexture: { index: i } } })) : [{ name: 'm' }],
    ...(images.length ? { textures: images.map((_, i) => ({ source: i })), images: images.map((_, i) => ({ bufferView: i, mimeType: 'image/png' })), bufferViews: views } : {}),
  }
  const body = Buffer.from(JSON.stringify(json))
  const jsonChunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const chunk = (data: Buffer, type: number) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, data]) }
  const parts = [chunk(jsonChunk, 0x4e4f534a), ...(bin.length ? [chunk(bin, 0x004e4942)] : [])]
  const head = Buffer.alloc(12); head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + parts.reduce((n, p) => n + p.length, 0), 8)
  return Buffer.concat([head, ...parts])
}

test('texture de base d un GLB : extraite si unique', () => {
  assert.ok(baseColorImage(glb([png(1)])).image?.data.equals(png(1)))
  assert.deepEqual(baseColorImage(glb([])), { count: 0, image: null })
  assert.equal(baseColorImage(glb([png(1), png(2)])).count, 2)
})

test('model_get depose le modele et sa texture ; model_texture envoie la variante ; model_publish importe des textures', async () => {
  const atelier = mkdtempSync(join(tmpdir(), 'rpm-tex-'))
  const added: { modelId: string; name: string; data: string }[] = []
  const published: unknown[] = []
  const api: ModelsApi = {
    search: async () => ({ models: [{ id: ID, title: 'Bouclier', in_library: true, triangles: 10, mesh: { status: 'unpublished' }, animations: [], textures: [{ name: 'bleu', status: 'published', reference: 'rbxassetid://9' }], script: null }] }),
    publish: async (r) => { published.push(r); return { results: [{ kind: 'texture', name: 'bleu', status: 'published', reference: 'rbxassetid://9' }] } },
    file: async () => glb([png(1)]),
    addTexture: async (r) => { added.push(r); return { name: r.name, replaced: false, warning: null, width: 8, height: 8 } },
  }
  const [, get, publish, texture] = modelPublishTools({ ctx: { signal: new AbortController().signal, event: () => {} }, api, atelier })
  const sig = new AbortController().signal

  const out = textOf(await get.run({ id: ID }, sig))
  const slug = `m-${ID.slice(0, 8)}`
  assert.match(out, /variantes de texture : bleu \(importe : rbxassetid:\/\/9\)/)
  assert.match(out, new RegExp(`_library/${slug}\\.glb`))
  assert.ok(readFileSync(join(atelier, '_library', `${slug}.texture.png`)).equals(png(1)))
  assert.ok(existsSync(join(atelier, '_library', `${slug}.glb`)))

  // depuis un GLB construit : sa texture est extraite
  mkdirSync(join(atelier, '_models'), { recursive: true })
  writeFileSync(join(atelier, '_models', `${slug}-bleu.glb`), glb([png(7)]))
  let r = await texture.run({ id: ID, name: 'bleu', from: `_models/${slug}-bleu.glb` }, sig)
  assert.ok(!r.isError, textOf(r))
  assert.ok(Buffer.from(added[0].data, 'base64').equals(png(7)))
  assert.deepEqual([added[0].modelId, added[0].name], [ID, 'bleu'])
  assert.match(textOf(r), /choisir « Texture : bleu »/)
  // depuis une image
  writeFileSync(join(atelier, 'rouge.png'), png(3))
  assert.ok(!(await texture.run({ id: ID, name: 'rouge', from: 'rouge.png' }, sig)).isError)
  assert.ok(Buffer.from(added[1].data, 'base64').equals(png(3)))
  // refus
  writeFileSync(join(atelier, '_models', 'plat.glb'), glb([]))
  writeFileSync(join(atelier, 'note.txt'), 'texte')
  for (const [args, why] of [
    [{ id: ID, name: 'x', from: '_models/plat.glb' }, /pas de texture/],
    [{ id: ID, name: 'x', from: 'note.txt' }, /PNG ou JPEG/],
    [{ id: ID, name: 'x', from: '../secret.png' }, /invalide/],
    [{ id: ID, name: 'x', from: '_models/absent.glb' }, /introuvable/],
    [{ id: 'x', name: 'x', from: 'rouge.png' }, /Identifiant invalide/],
    [{ id: ID, name: '', from: 'rouge.png' }, /nom/],
  ] as const) assert.match(textOf(await texture.run(args, sig)), why, JSON.stringify(args))
  assert.equal(added.length, 2)

  // import de textures : le maillage n'est pas demande par defaut
  const pub = textOf(await publish.run({ id: ID, textures: ['bleu'] }, sig))
  assert.deepEqual(published, [{ modelId: ID, mesh: false, animations: [], textures: ['bleu'] }])
  assert.match(pub, /texture « bleu » \(asset Image\) : importe → rbxassetid:\/\/9/)
})
