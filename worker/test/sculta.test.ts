import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildResult } from '../src/blender.ts'
import { detectCapabilities } from '../src/capabilities.ts'
import { modelPublishTools } from '../src/model-publish-tools.ts'
import { modelTools, type ModelToolsState } from '../src/model-tools.ts'
import { ModelSync, modelPaths, type ModelUpload } from '../src/models.ts'
import { buildSculta, glbStats, isRiggedGlb, resolveSculta, scultaFiles, software3dOf } from '../src/sculta.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-sculta-'))
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const signal = () => new AbortController().signal
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const FBX = Buffer.from('Kaydara FBX Binary')
const SCRIPT = 'caisse = box(1, 1, 1)'

/** GLB d'un triangle (1 x 2 en X et Y du fichier), place par les noeuds donnes. */
function glb(over: Record<string, unknown> = {}): Buffer {
  const bin = Buffer.alloc(36)
  for (const [i, v] of [0, 0, 0, 1, 0, 0, 0, 2, 0].entries()) bin.writeFloatLE(v, i * 4)
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ count: 3, bufferView: 0, componentType: 5126, type: 'VEC3' }], bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ byteLength: 36 }], ...over,
  }))
  const chunk = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)])
  const u32 = (...n: number[]) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32LE(v, i * 4)); return b }
  return Buffer.concat([Buffer.from('glTF'), u32(2, 28 + chunk.length + bin.length, chunk.length, 0x4e4f534a), chunk, u32(bin.length, 0x004e4942), bin])
}

function setup(over: Partial<ModelToolsState> = {}) {
  const atelier = tmp()
  const used: string[] = []
  const result = (software: string, dir: string): BuildResult => {
    used.push(software)
    writeFileSync(join(dir, 'model.glb'), glb())
    writeFileSync(join(dir, 'view_iso.png'), PNG)
    return { ok: true, error: null, stats: { objects: 1, vertices: 3, triangles: 1, size: [1, 0, 2], materials: 0 }, files: { glb: 'model.glb', iso: 'view_iso.png' }, blender: '9.9', dir }
  }
  const [tool] = modelTools({
    ctx: { signal: signal(), event: () => {} }, atelier, blender: async () => 'blender', sculta: async () => 'sculta',
    build: async (o) => result('blender', o.dir), buildSculta: async (o) => result('sculta', o.dir), toFbx: async () => FBX, ...over,
  })
  return { atelier, used, tool, run: (args: Record<string, unknown>) => tool.run({ name: 'caisse', ...args }, signal()) }
}

test('choix du logiciel : le reglage quand rien n est precise, sinon celui demande', async () => {
  const byDefault = setup()
  await byDefault.run({ script: 'x = 1' })
  assert.deepEqual(byDefault.used, ['blender'], 'sans reglage : Blender')
  const t = setup({ defaultSoftware: 'sculta' })
  assert.match(t.tool.description, /actuellement Sculta/)
  await t.run({ script: SCRIPT })
  await t.run({ script: 'import bpy', software: 'blender' })
  const b = setup({ defaultSoftware: 'blender' })
  await b.run({ script: SCRIPT, software: 'sculta' })
  assert.deepEqual([...t.used, ...b.used], ['sculta', 'blender', 'sculta'])
  assert.equal((await t.run({ script: SCRIPT, software: 'maya' })).isError, true)
  assert.deepEqual([software3dOf('sculta'), software3dOf('blender'), software3dOf(undefined), software3dOf('x')], ['sculta', 'blender', 'blender', 'blender'])
})

test('Sculta : ce que seul Blender sait faire est refuse ou passe par Blender', async () => {
  const t = setup({ defaultSoftware: 'sculta' })
  mkdirSync(join(t.atelier, '_uploads'))
  writeFileSync(join(t.atelier, '_uploads', 'rig.blend'), 'BLENDER')
  writeFileSync(join(t.atelier, '_uploads', 'rig.glb'), glb({ skins: [{}] }))
  assert.match(textOf(await t.run({ script: 'import bpy\nbpy.ops.mesh.primitive_cube_add()' })), /Python Blender/)
  assert.match(textOf(await t.run({ script: SCRIPT, base: '_uploads/rig.glb' })), /squelette/)
  assert.match(textOf(await t.run({ script: SCRIPT, software: 'sculta', base: '_uploads/rig.blend' })), /\.blend/)
  assert.deepEqual(t.used, [], 'rien n a ete construit')
  await t.run({ script: 'rig()', base: '_uploads/rig.blend' })
  await t.run({ base: '_uploads/rig.glb' })
  assert.deepEqual(t.used, ['blender', 'blender'], '.blend ou reimport sans script : Blender d office')
})

test('logiciel absent : jamais de changement silencieux', async () => {
  const t = setup({ defaultSoftware: 'sculta', sculta: async () => null })
  const r = await t.run({ script: SCRIPT })
  assert.ok(r.isError)
  assert.match(textOf(r), /Sculta n'est pas installe.*software="blender".*DIS a l'utilisateur/)
  assert.match(textOf(await t.run({ script: SCRIPT, software: 'sculta' })), /demande a l'utilisateur/)
  assert.deepEqual(t.used, [])
})

test('modele Sculta : script, logiciel et FBX gardes puis envoyes ; sans Blender, le GLB seul', async () => {
  const t = setup({ defaultSoftware: 'sculta' })
  await t.run({ script: SCRIPT })
  const p = modelPaths(t.atelier, 'caisse')
  assert.equal(readFileSync(p.sculta, 'utf8'), SCRIPT)
  assert.ok(!existsSync(p.py))
  const sent: ModelUpload[] = []
  const sink = { upload: async (m: ModelUpload) => { sent.push(m); return { id: 'a'.repeat(32) } }, attach: async () => {}, addAnimation: async () => 'added' }
  await new ModelSync(t.atelier, sink, () => {}).sync('caisse', 0)
  assert.deepEqual([sent[0].software, sent[0].blender, sent[0].script, sent[0].fbx], ['sculta', '9.9', SCRIPT, FBX.toString('base64')])
  await t.run({ script: 'pass', software: 'blender' })
  assert.ok(existsSync(p.py) && !existsSync(p.sculta), 'un seul script : celui de la derniere version')

  const alone = setup({ defaultSoftware: 'sculta', toFbx: async () => null })
  assert.match(textOf(await alone.run({ script: SCRIPT })), /Pas de FBX/)
  assert.ok(!existsSync(modelPaths(alone.atelier, 'caisse').fbx))
})

test('model_get : le logiciel du script est donne a l IA', async () => {
  const model = (software?: string) => ({ models: [{ id: 'b'.repeat(32), title: 'Caisse', script: SCRIPT, software }] })
  const get = async (software?: string) => {
    const tool = modelPublishTools({ ctx: { signal: signal(), event: () => {} }, api: { search: async () => model(software) } as never }).find((x) => x.name === 'model_get')!
    return textOf(await tool.run({ id: 'b'.repeat(32) }, signal()))
  }
  assert.match(await get('sculta'), /Script Sculta du modele \(model_build avec software="sculta"/)
  assert.match(await get(), /Script Blender du modele \(model_build avec software="blender"/)
})

test('statistiques du GLB : instances et transformations comprises, Z vers le haut', () => {
  assert.deepEqual(glbStats(glb()), { objects: 1, vertices: 3, triangles: 1, size: [1, 0, 2], materials: 0 })
  const two = glbStats(glb({ scenes: [{ nodes: [0, 1] }], nodes: [{ mesh: 0 }, { translation: [3, 0, 0], children: [2] }, { mesh: 0, scale: [2, 1, 1] }] }))
  assert.deepEqual([two.objects, two.triangles, two.size], [2, 2, [5, 0, 2]])
  assert.deepEqual([isRiggedGlb(glb()), isRiggedGlb(glb({ skins: [{}] })), isRiggedGlb(Buffer.from('x'))], [false, true, false])
})

test('detection de Sculta : SCULTA_PATH, dossier de l installeur', async () => {
  const env = { LOCALAPPDATA: 'C:\\Local', USERPROFILE: 'C:\\U' }
  const file = scultaFiles(env, 'win32')[0]
  assert.match(file, /Local.sculta.bin.sculta\.exe$/)
  assert.equal(scultaFiles({ ...env, SCULTA_PATH: 'D:\\s.exe' }, 'win32')[0], 'D:\\s.exe')
  const caps = await detectCapabilities({ platform: 'win32', env, listDir: () => [], exists: (p) => p === file, run: async (c) => (c === `"${file}" --version` ? 'sculta 0.4.7' : null) })
  assert.deepEqual(caps, [{ id: 'sculta', label: 'Sculta', version: '0.4.7' }])
})

// Avec le vrai Sculta (ignore s'il n'est pas installe ; SCULTA_PATH pour en designer un).
const sculta = await resolveSculta()
test('vrai Sculta : GLB, rendus, erreurs, et acces aux fichiers limite au maillage de depart', { skip: sculta ? false : 'Sculta absent' }, async () => {
  const build = (script: string, base?: string) => buildSculta({ sculta: sculta!, script, dir: tmp(), signal: signal(), base })
  const r = await build('_p = box(0.1, 0.1, 1)\ninst(_p, at=[(0,0,0.5),(1,0,0.5)], name="barreau")\nsocle = box(2, 1, 0.4, z0=0) | mat("bois", color=(0.6,0.3,0.1)) | pivot((1, 0, 0))')
  assert.equal(r.error, null)
  assert.deepEqual([r.stats!.objects, r.stats!.triangles, r.stats!.size], [3, 36, [2.05, 1, 1]])
  assert.deepEqual(Object.keys(r.files).sort(), ['cote', 'face', 'glb', 'iso'])
  assert.match(r.blender ?? '', /^\d+\.\d+/)
  const model = join(r.dir, 'model.glb')
  assert.match((await build('x = box(1,1,')).error ?? '', /Erreur dans le script Sculta : line \d/)
  assert.match((await build('_x = box(1,1,1)')).error ?? '', /./)
  assert.match((await build(`x = load("${model.replaceAll('\\', '/')}")`)).error ?? '', /disabled/)
  assert.equal((await build('x = load("base.glb") | move(0, 0, 1)', model)).error, null)
  assert.equal((await build('load_scene("base.glb")', model)).stats!.objects, 3)
  assert.match((await build('x = load("../script.sculta")', model)).error ?? '', /escapes/)
  const stop = new AbortController(); stop.abort()
  assert.equal((await buildSculta({ sculta: sculta!, script: SCRIPT, dir: tmp(), signal: stop.signal })).error, 'Annule.')
})
