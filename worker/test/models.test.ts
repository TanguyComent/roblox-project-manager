import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildResult } from '../src/blender.ts'
import { modelTools } from '../src/model-tools.ts'
import { MAX_GLB_BYTES, MAX_MODEL_BLOCKS, ModelSync, modelPaths, parseModelBlocks, slugOfModel, uploadModels, type AnimationUpload, type ModelSink, type ModelUpload } from '../src/models.ts'
import { modelPublishTools, type ModelsApi } from '../src/model-publish-tools.ts'
import { hostModelSink, hostModelsApi } from '../src/upload.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-models-'))
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.from([2, 0, 0, 0]), Buffer.alloc(40, 1)])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const STATS = { objects: 2, vertices: 16, triangles: 24, size: [0.5, 0.06, 1.49], materials: 1 }
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')

function setup(over: { ok?: boolean; error?: string; blender?: string | null; bigGlb?: boolean } = {}) {
  const atelier = tmp()
  const scripts: string[] = []
  const build = async (o: { script: string; dir: string }): Promise<BuildResult> => {
    scripts.push(o.script)
    if (over.ok === false) return { ok: false, error: over.error ?? 'Erreur dans le script : ZeroDivisionError', stats: null, files: {}, blender: null, dir: o.dir }
    writeFileSync(join(o.dir, 'model.glb'), over.bigGlb ? Buffer.alloc(MAX_GLB_BYTES + 1, 1) : GLB)
    for (const v of ['iso', 'face', 'cote']) writeFileSync(join(o.dir, `view_${v}.png`), PNG)
    return { ok: true, error: null, stats: STATS, files: { glb: 'model.glb', iso: 'view_iso.png', face: 'view_face.png', cote: 'view_cote.png' }, blender: '5.3.0', seconds: 1.5, dir: o.dir }
  }
  const events: string[] = []
  const [tool] = modelTools({ ctx: { signal: new AbortController().signal, event: (_l, t) => { events.push(t) } }, atelier, build, blender: async () => (over.blender === undefined ? 'blender' : over.blender) })
  return { atelier, scripts, events, run: (args: Record<string, unknown>) => tool.run(args, new AbortController().signal) }
}

test('model_build : le modele est garde dans l atelier, l IA recoit statistiques et trois rendus', async () => {
  const t = setup()
  const r = await t.run({ name: 'Epee-Acier', title: 'Epee en acier', description: 'Une epee.', tags: ['epee', 'sword', '', 'x'.repeat(100)], script: 'import bpy\nbpy.ops.mesh.primitive_cube_add()' })
  assert.ok(!r.isError, textOf(r))
  assert.match(textOf(r), /Modele « epee-acier » construit/)
  assert.match(textOf(r), /24 triangles/)
  assert.match(textOf(r), /_models\/epee-acier\.glb/)
  assert.equal(r.content.filter((c) => c.type === 'image').length, 3, 'trois rendus')
  const p = modelPaths(t.atelier, 'epee-acier')
  assert.deepEqual(readFileSync(p.glb), GLB)
  assert.deepEqual(readFileSync(p.png), PNG, 'vignette = vue 3/4')
  const meta = JSON.parse(readFileSync(p.json, 'utf8'))
  assert.deepEqual([meta.slug, meta.title, meta.description, meta.blender], ['epee-acier', 'Epee en acier', 'Une epee.', '5.3.0'])
  assert.deepEqual(meta.tags.map((x: string) => x.length), [4, 5, 30], 'mots-cles nettoyes et bornes')
  assert.deepEqual(readdirSync(join(t.atelier, '_models')).sort(), ['epee-acier.glb', 'epee-acier.json', 'epee-acier.png', 'epee-acier.py'])
})

test('model_build : refus clairs (nom, script, Blender absent, erreur du script, trop gros, trop de constructions)', async () => {
  const t = setup()
  for (const name of ['', '../evil', 'Epee Acier', 'a'.repeat(41), '-x', 42]) assert.equal((await t.run({ name, script: 'x' })).isError, true, String(name))
  assert.match(textOf(await t.run({ name: 'ok', script: '   ' })), /Script vide/)
  assert.match(textOf(await t.run({ name: 'ok', script: 'x'.repeat(60_001) })), /Script trop long/)
  assert.equal(t.scripts.length, 0, 'rien n a ete execute')
  const none = setup({ blender: null })
  assert.match(textOf(await none.run({ name: 'ok', script: 'pass' })), /Blender n'est pas installe/)
  const bad = setup({ ok: false })
  const r = await bad.run({ name: 'ok', script: 'x = 1/0' })
  assert.equal(r.isError, true)
  assert.match(textOf(r), /ZeroDivisionError/)
  assert.equal(existsSync(join(bad.atelier, '_models')), false, 'aucun fichier garde apres un echec')
  assert.match(textOf(await setup({ bigGlb: true }).run({ name: 'ok', script: 'pass' })), /Modele trop gros/)
  const many = setup()
  for (let i = 0; i < 12; i++) assert.ok(!(await many.run({ name: `m${i}`, script: 'pass' })).isError, 'pas de limite de constructions')
})

test('blocs rpm-model : chemin impose, 6 au plus, numerotes dans l ordre', () => {
  const block = (o: unknown) => '```rpm-model\n' + (typeof o === 'string' ? o : JSON.stringify(o)) + '\n```'
  const text = ['Voici :', block({ file: '_models/epee.glb', title: 'Epee' }), block({ file: '../../secret.glb' }), block('pas du json'), block({ file: '_models/Bad Name.glb' }), block({ file: '_models/bouclier.glb' }),
    ...Array.from({ length: 4 }, (_, i) => block({ file: `_models/m${i}.glb` })), '```markdown\n```rpm-model\n{"file":"_models/exemple.glb"}\n```\n```'].join('\n\n')
  const { blocks, invalid } = parseModelBlocks(text)
  assert.deepEqual(blocks.map((b) => [b.n, b.slug, b.title]), [[0, 'epee', 'Epee'], [4, 'bouclier', ''], [5, 'm0', '']])
  assert.equal(blocks.length, 3, 'le septieme bloc et les suivants sont refuses')
  assert.deepEqual(invalid.map((i) => i.n), [1, 2, 3, 6, 7, 8])
  assert.match(invalid[0].error, /_models\/<nom>\.glb/)
  assert.match(invalid[1].error, /JSON invalide/)
  assert.match(invalid[3].error, new RegExp(`${MAX_MODEL_BLOCKS} au plus`))
})

const ID1 = 'a'.repeat(31) + '1'
const fakeSink = (log: string[] = [], fail: (m: ModelUpload) => boolean = () => false) => {
  const uploads: ModelUpload[] = []
  const anims: { id: string; a: AnimationUpload }[] = []
  const sink: ModelSink = {
    async upload(m) { if (fail(m)) throw new Error('refuse par le Host (413)'); uploads.push(m); log.push('upload ' + m.title); return { id: m.modelId ?? ID1.slice(0, 31) + uploads.length } },
    async attach(id, n) { log.push('attach ' + id + ' ' + n) },
    async addAnimation(id, a) { anims.push({ id, a }); return 'added' },
  }
  return { sink, uploads, anims }
}

test('envoi au Host : modeles montres envoyes avec leurs donnees, introuvables et refuses signales', async () => {
  const t = setup()
  await t.run({ name: 'epee', title: 'Epee', description: 'Une epee.', tags: ['epee'], script: 'import bpy' })
  await t.run({ name: 'bouclier', script: 'pass' })
  const events: string[] = []
  const f = fakeSink([], (m) => m.title === 'Refuse')
  const sync = new ModelSync(t.atelier, f.sink, (_l, e) => events.push(e))
  const fence = (o: string) => '```rpm-model\n' + o + '\n```'
  const text = [fence('{"file":"_models/epee.glb","title":"Epee de feu"}'), fence('{"file":"_models/absent.glb"}'), fence('{"file":"_models/bouclier.glb","title":"Refuse"}'), fence('non')].join('\n')
  const r = await uploadModels(text, sync, (_l, e) => events.push(e))
  assert.deepEqual(r.map((x) => [x.n, x.ok, x.modelId]), [[0, true, ID1], [1, false, null], [2, false, null], [3, false, null]])
  assert.match(r[1].error!, /introuvable/)
  assert.match(r[2].error!, /413/)
  const m = f.uploads[0]
  assert.deepEqual([m.title, m.description, m.tags, m.stats?.triangles, m.blender, m.n, m.script, m.modelId, m.fbx, m.rig], ['Epee de feu', 'Une epee.', ['epee'], 24, '5.3.0', 0, 'import bpy', null, null, null])
  assert.deepEqual(Buffer.from(m.glb, 'base64'), GLB)
  assert.deepEqual(Buffer.from(m.thumb!, 'base64'), PNG)
  assert.ok(events.some((e) => /ajoute a ta bibliotheque de modeles/.test(e)))
  assert.deepEqual(await uploadModels('Pas de modele ici', sync, () => {}), [])
})

const rigged = (atelier: string, slug = 'robot') => {
  const p = modelPaths(atelier, slug)
  mkdirSync(p.dir, { recursive: true })
  writeFileSync(p.glb, GLB)
  writeFileSync(p.fbx, Buffer.from('MESH'))
  writeFileSync(p.anim(0), Buffer.from('WAVE'))
  writeFileSync(p.anim(1), Buffer.from('IDLE'))
  writeFileSync(p.py, 'rig()')
  writeFileSync(p.json, JSON.stringify({ slug, title: 'Robot', description: '', tags: [], stats: STATS, blender: '5.3.0', rig: { bones: [{ name: 'Root', parent: null }, { name: 'Arm', parent: 'Root' }], armature: 'RobotRig', mesh: 'Robot' }, animations: [{ name: 'Wave', duration: 1.5, fps: 24 }, { name: 'Idle', duration: 2, fps: 24 }] }))
  return p
}

test('envoi au Host : maillage FBX, squelette, script, puis UNE requete par animation ; une version n est envoyee qu une fois', async () => {
  const atelier = tmp()
  rigged(atelier)
  const log: string[] = []
  const f = fakeSink(log)
  const sync = new ModelSync(atelier, f.sink, () => {})
  const first = await sync.sync('robot', null)
  assert.deepEqual(first, { id: ID1, animations: [{ name: 'Wave', status: 'added' }, { name: 'Idle', status: 'added' }] })
  assert.equal(Buffer.from(f.uploads[0].fbx!, 'base64').toString(), 'MESH')
  assert.deepEqual(f.uploads[0].rig!.bones.map((b) => b.name), ['Root', 'Arm'])
  assert.deepEqual(f.anims.map((x) => [x.id, x.a.name, x.a.duration, x.a.fps, Buffer.from(x.a.fbx, 'base64').toString()]), [[ID1, 'Wave', 1.5, 24, 'WAVE'], [ID1, 'Idle', 2, 24, 'IDLE']])
  // deja envoye : l'outil model_publish puis le bloc rpm-model ne renvoient rien, le bloc montre le modele (attach)
  await sync.sync('robot', null)
  assert.deepEqual(await sync.sync('robot', 3), { id: ID1, animations: [] })
  assert.deepEqual(log, ['upload Robot', 'attach ' + ID1 + ' 3'])
  // une nouvelle version (fichier change) est renvoyee, comme MISE A JOUR du meme modele
  writeFileSync(modelPaths(atelier, 'robot').glb, Buffer.concat([GLB, Buffer.from('v2')]))
  await sync.sync('robot', 0)
  assert.equal(f.uploads[1].modelId, ID1)
  assert.deepEqual([f.uploads[0].rebuilt, f.uploads[1].rebuilt], [undefined, true])
  assert.equal(f.anims.length, 4)
  // reponse suivante, meme fichier : remontre, pas reconstruit
  await new ModelSync(atelier, f.sink, () => {}).sync('robot', 0)
  assert.equal(f.uploads[2].rebuilt, undefined)
})

test('envoi au Host : un modele de la bibliotheque (model_get) est mis a jour, pas duplique ; FBX trop gros refuse', async () => {
  const atelier = tmp()
  const slug = slugOfModel('ab'.repeat(16))
  rigged(atelier, slug)
  const f = fakeSink()
  const sync = new ModelSync(atelier, f.sink, () => {})
  sync.register(slug, 'ab'.repeat(16))
  await sync.sync(slug, 0)
  assert.equal(f.uploads[0].modelId, 'ab'.repeat(16))
  const big = rigged(atelier, 'gros')
  writeFileSync(big.anim(1), Buffer.alloc(21 * 1024 * 1024))
  const r = await sync.sync('gros', null)
  assert.match(r.animations[1].status, /trop gros pour Roblox/)
  const huge = rigged(atelier, 'enorme')
  writeFileSync(huge.fbx, Buffer.alloc(21 * 1024 * 1024))
  await assert.rejects(sync.sync('enorme', null), /trop gros pour Roblox/)
})

test('client d envoi : adresses, jeton, erreur du Host', async () => {
  const seen: string[] = []
  const f = (async (u: URL, init: RequestInit) => { seen.push(init.method + ' ' + u.pathname + u.search + ' ' + new Headers(init.headers).get('authorization') + ' ' + (init.body ? JSON.parse(String(init.body)).jobId : '-')); return Response.json({ id: 'abc', status: 'replaced' }) }) as unknown as typeof fetch
  const sink = hostModelSink('http://h:3000', 'rpmw_t', 7, f)
  const m: ModelUpload = { n: 0, title: 'x', description: '', tags: [], stats: null, software: 'blender', blender: null, glb: 'AA==', thumb: null, fbx: null, rig: null, script: '', modelId: null }
  assert.deepEqual(await sink.upload(m), { id: 'abc', proposal: false, unchanged: false })
  await sink.attach('abc', 2)
  assert.equal(await sink.addAnimation('abc', { name: 'Wave', duration: 1, fps: 24, fbx: 'AA==' }), 'replaced')
  const api = hostModelsApi('http://h:3000', 'rpmw_t', f)
  await api.search({ query: 'robot', id: 'x' })
  await api.publish({ modelId: 'abc', mesh: true, animations: ['Wave'] })
  assert.deepEqual(seen, ['POST /api/worker/models Bearer rpmw_t 7', 'POST /api/worker/models/attach Bearer rpmw_t 7', 'POST /api/worker/models/animations Bearer rpmw_t 7', 'GET /api/worker/model-search?q=robot&id=x&jobId=0 Bearer rpmw_t -', 'POST /api/worker/model-publish Bearer rpmw_t undefined'])
  await assert.rejects(hostModelSink('http://h', 't', 1, (async () => Response.json({ error: 'Modele trop gros' }, { status: 413 })) as unknown as typeof fetch).upload(m), /Modele trop gros/)
})

const ID = 'cd'.repeat(16)
const hostModel = (over: Record<string, unknown> = {}) => ({ id: ID, title: 'Robot', description: 'Un robot', tags: ['robot'], in_library: true, rigged: true, bones: ['Root', 'Arm'], triangles: 36, mesh: { status: 'unpublished' }, animations: [{ name: 'Wave', duration: 1.5, status: 'published', reference: 'rbxassetid://123' }, { name: 'Idle', duration: 2, status: 'unpublished' }], script: 'rig()', ...over })

test('model_search / model_get : etat sur Roblox, script, squelette ; model_get fait du modele la cible d une mise a jour', async () => {
  const seen: unknown[] = []
  const api: ModelsApi = { search: async (q) => { seen.push(q); return { models: [hostModel(), { id: 'pas-un-id' }, hostModel({ id: 'ef'.repeat(16), title: 'Brouillon', in_library: false, rigged: false, mesh: null, animations: [], script: '' })] } }, publish: async () => ({}) }
  const sync = new ModelSync(tmp(), fakeSink().sink, () => {})
  const [search, get] = modelPublishTools({ ctx: { signal: new AbortController().signal, event: () => {} }, api, sync })
  const found = textOf(await search.run({ query: 'robot' }, new AbortController().signal))
  assert.match(found, /Robot \[id cdcd/)
  assert.match(found, /rigge \(2 os\)/)
  assert.match(found, /Wave \(1\.5 s, importe : rbxassetid:\/\/123\)/)
  assert.match(found, /Idle \(2 s, pas encore importe sur Roblox\)/)
  assert.match(found, /Brouillon.*brouillon d'un chat/s)
  assert.deepEqual(seen[0], { query: 'robot' })
  const got = textOf(await get.run({ id: ID }, new AbortController().signal))
  assert.match(got, /model_build avec name = « m-cdcdcdcd »/)
  assert.match(got, /Script Blender du modele [^\n]*:\n[^\n]*python\nrig\(\)/)
  assert.equal(sync.idOf('m-cdcdcdcd'), ID)
  assert.equal((await get.run({ id: 'x' }, new AbortController().signal)).isError, true)
  const none = textOf(await modelPublishTools({ ctx: { signal: new AbortController().signal, event: () => {} } })[0].run({}, new AbortController().signal))
  assert.match(none, /ne sont pas disponibles/)
})

test('model_publish : envoie le modele s il ne l est pas, demande au Host, rend les references et les etats', async () => {
  const atelier = tmp()
  rigged(atelier)
  const reqs: unknown[] = []
  const api: ModelsApi = {
    search: async () => ({}),
    publish: async (r) => { reqs.push(r); return { results: [{ kind: 'mesh', name: '', status: 'published', reference: 'rbxassetid://77' }, { kind: 'animation', name: 'Wave', status: 'publishing' }, { kind: 'animation', name: 'Idle', status: 'needs-confirmation' }, { kind: 'animation', name: 'Nope', status: 'failed', error: 'Animation introuvable.' }] } },
  }
  const f = fakeSink()
  const sync = new ModelSync(atelier, f.sink, () => {})
  const [, , publish] = modelPublishTools({ ctx: { signal: new AbortController().signal, event: () => {} }, api, sync })
  const out = textOf(await publish.run({ name: 'robot', animations: ['*', 'Wave'] }, new AbortController().signal))
  assert.deepEqual(reqs, [{ modelId: ID1, mesh: true, animations: ['*', 'Wave'] }])
  assert.equal(f.uploads.length, 1, 'le modele a ete envoye au Host d abord')
  assert.match(out, /maillage : importe → rbxassetid:\/\/77/)
  assert.match(out, /animation « Wave » : en cours de moderation/)
  assert.match(out, /animation « Idle » : a confirmer par l'utilisateur/)
  assert.match(out, /animation « Nope » : ECHEC : Animation introuvable/)
  // par identifiant : rien n'est envoye ; refus clairs
  assert.ok(!(await publish.run({ id: ID, mesh: false, animations: ['Wave'] }, new AbortController().signal)).isError)
  assert.equal(f.uploads.length, 1)
  for (const bad of [{}, { id: 'x' }, { name: 'Pas Un Slug' }, { id: ID, mesh: false }]) assert.equal((await publish.run(bad, new AbortController().signal)).isError, true, JSON.stringify(bad))
  const down = modelPublishTools({ ctx: { signal: new AbortController().signal, event: () => {} }, api: { search: async () => ({}), publish: async () => { throw new Error('Ce projet n a pas de compte Roblox lie') } }, sync })[2]
  assert.match(textOf(await down.run({ id: ID }, new AbortController().signal)), /Import impossible : Ce projet n a pas de compte Roblox lie/)
})

test('model_build : animations signalees a l IA avec leurs planches de rendu, et gardees dans les metadonnees', async () => {
  const atelier = tmp()
  const build = async (o: { script: string; dir: string }): Promise<BuildResult> => {
    writeFileSync(join(o.dir, 'model.glb'), GLB)
    for (const v of ['iso', 'face', 'cote', 'anim_0', 'anim_1']) writeFileSync(join(o.dir, `${v}.png`), PNG)
    return {
      ok: true, error: null, stats: STATS, blender: '5.3.0', seconds: 4, dir: o.dir, strips: ['Tourne', 'Leve'],
      files: { glb: 'model.glb', iso: 'iso.png', face: 'face.png', cote: 'cote.png', anim_0: 'anim_0.png', anim_1: 'anim_1.png' },
      animations: [{ name: 'Tourne', duration: 2, channels: 3 }, { name: 'Leve', duration: 1, channels: 6 }],
    }
  }
  const [tool] = modelTools({ ctx: { signal: new AbortController().signal, event: () => {} }, atelier, build, blender: async () => 'blender' })
  const r = await tool.run({ name: 'moulin', script: "animation('Tourne')" }, new AbortController().signal)
  assert.ok(!r.isError)
  assert.match(textOf(r), /Animations \(un FBX chacune\) : Tourne \(2 s\), Leve \(1 s\)/)
  assert.match(textOf(r), /2 planche\(s\) de 4 instants \(Tourne, Leve\)/)
  assert.equal(r.content.filter((c) => c.type === 'image').length, 5, 'trois vues + deux planches')
  assert.deepEqual(JSON.parse(readFileSync(modelPaths(atelier, 'moulin').json, 'utf8')).animations, [{ name: 'Tourne', duration: 2, fps: 24 }, { name: 'Leve', duration: 1, fps: 24 }])
  const plain = await modelTools({ ctx: { signal: new AbortController().signal, event: () => {} }, atelier: tmp(), build: async (o) => { writeFileSync(join(o.dir, 'model.glb'), GLB); writeFileSync(join(o.dir, 'iso.png'), PNG); return { ok: true, error: null, stats: STATS, blender: '5.3.0', dir: o.dir, files: { glb: 'model.glb', iso: 'iso.png' } } }, blender: async () => 'blender' })[0].run({ name: 'cube', script: 'pass' }, new AbortController().signal)
  assert.match(textOf(plain), /Aucune animation/)
})

test('model_build : un mouvement invisible est signale a l IA', async () => {
  const [tool] = modelTools({
    ctx: { signal: new AbortController().signal, event: () => {} }, atelier: tmp(), blender: async () => 'blender',
    build: async (o) => {
      writeFileSync(join(o.dir, 'model.glb'), GLB)
      for (const v of ['iso', 'anim_0', 'anim_1']) writeFileSync(join(o.dir, `${v}.png`), PNG)
      return { ok: true, error: null, stats: STATS, blender: '5.3.0', dir: o.dir, files: { glb: 'model.glb', iso: 'iso.png', anim_0: 'anim_0.png', anim_1: 'anim_1.png' }, strips: ['Bouge', 'Immobile'], animations: [{ name: 'Bouge', duration: 1, channels: 1 }, { name: 'Immobile', duration: 1, channels: 1 }], motion: { Bouge: 0.2, Immobile: 0 } }
    },
  })
  const r = await tool.run({ name: 'x', script: 'pass' }, new AbortController().signal)
  assert.match(textOf(r), /ATTENTION : aucun mouvement visible dans « Immobile »/)
  assert.doesNotMatch(textOf(r), /« Bouge »/)
})

test('model_build : un .blend de depart (joint ou de la bibliotheque) est ouvert, garde avec le modele et envoye au Host ; une version sans .blend l oublie', async () => {
  const t = setup()
  mkdirSync(join(t.atelier, '_models'), { recursive: true })
  const BLEND = Buffer.concat([Buffer.from('BLENDER-v405'), Buffer.alloc(30, 3)])
  mkdirSync(join(t.atelier, '_library'), { recursive: true })
  writeFileSync(join(t.atelier, '_library', 'm-abcdef12.blend'), BLEND)
  const bases: (string | null | undefined)[] = []
  const [tool] = modelTools({
    ctx: { signal: new AbortController().signal, event: () => {} }, atelier: t.atelier, blender: async () => 'blender',
    build: async (o) => { bases.push(o.base); writeFileSync(join(o.dir, 'model.glb'), GLB); return { ok: true, error: null, stats: STATS, files: { glb: 'model.glb' }, blender: '5.3.1', dir: o.dir } },
  })
  const args = { name: 'm-abcdef12', base: '_library/m-abcdef12.blend', script: "a = animation('Wave')" }
  assert.match(textOf(await tool.run(args, new AbortController().signal)), /pas encore recupere.*model_get/, 'nom reserve a un modele de la bibliotheque : model_get d abord')
  writeFileSync(join(t.atelier, '_models', 'm-abcdef12.host'), 'abcdef12'.repeat(4)) // ce que fait model_get
  const r = await tool.run(args, new AbortController().signal)
  assert.ok(!r.isError, textOf(r))
  assert.equal(bases[0], join(t.atelier, '_library', 'm-abcdef12.blend'), 'le runner recoit le .blend tel quel')
  const p = modelPaths(t.atelier, 'm-abcdef12')
  assert.deepEqual(readFileSync(p.blend), BLEND)
  const f = fakeSink()
  const sync = new ModelSync(t.atelier, f.sink, () => {})
  await sync.sync('m-abcdef12', 0)
  assert.deepEqual(Buffer.from(f.uploads[0].blend!, 'base64'), BLEND)
  // refus : extension inconnue, fichier absent
  assert.ok((await tool.run({ name: 'x', base: '_uploads/rig.blend1', script: 'pass' }, new AbortController().signal)).isError)
  assert.match(textOf(await tool.run({ name: 'x', base: '_uploads/absent.blend', script: 'pass' }, new AbortController().signal)), /introuvable/)
  // reconstruit sans .blend : la source n'est plus celle du modele
  await tool.run({ name: 'm-abcdef12', script: 'pass' }, new AbortController().signal)
  assert.equal(existsSync(p.blend), false)
})
