import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildResult } from '../src/blender.ts'
import { MAX_BUILDS_PER_TURN, modelTools } from '../src/model-tools.ts'
import { MAX_MODEL_BLOCKS, modelPaths, parseModelBlocks, uploadModels, type ModelUpload } from '../src/models.ts'
import { uploadModel } from '../src/upload.ts'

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
    writeFileSync(join(o.dir, 'model.glb'), over.bigGlb ? Buffer.alloc(41 * 1024 * 1024, 1) : GLB)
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
  assert.deepEqual(readdirSync(join(t.atelier, '_models')).sort(), ['epee-acier.glb', 'epee-acier.json', 'epee-acier.png'])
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
  for (let i = 0; i < MAX_BUILDS_PER_TURN; i++) assert.ok(!(await many.run({ name: `m${i}`, script: 'pass' })).isError)
  assert.match(textOf(await many.run({ name: 'm9', script: 'pass' })), /Limite atteinte/)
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

test('envoi au Host : modeles montres envoyes avec leurs donnees, introuvables et refuses signales', async () => {
  const t = setup()
  await t.run({ name: 'epee', title: 'Epee', description: 'Une epee.', tags: ['epee'], script: 'pass' })
  await t.run({ name: 'bouclier', script: 'pass' })
  const sent: ModelUpload[] = []
  const events: string[] = []
  const up = async (m: ModelUpload) => { if (m.title === 'Refuse') throw new Error('refuse par le Host (413)'); sent.push(m); return `id-${m.n}` }
  const text = ['```rpm-model\n{"file":"_models/epee.glb","title":"Epee de feu"}\n```', '```rpm-model\n{"file":"_models/absent.glb"}\n```', '```rpm-model\n{"file":"_models/bouclier.glb","title":"Refuse"}\n```', '```rpm-model\nnon\n```'].join('\n')
  const r = await uploadModels(text, t.atelier, up, (_l, e) => events.push(e))
  assert.deepEqual(r.map((x) => [x.n, x.ok, x.modelId]), [[0, true, 'id-0'], [1, false, null], [2, false, null], [3, false, null]])
  assert.match(r[1].error!, /introuvable/)
  assert.match(r[2].error!, /413/)
  assert.deepEqual([sent[0].title, sent[0].description, sent[0].tags, sent[0].stats?.triangles, sent[0].blender], ['Epee de feu', 'Une epee.', ['epee'], 24, '5.3.0'])
  assert.deepEqual(Buffer.from(sent[0].glb, 'base64'), GLB)
  assert.deepEqual(Buffer.from(sent[0].thumb!, 'base64'), PNG)
  assert.ok(events.some((e) => /ajoute a ta bibliotheque de modeles/.test(e)))
  assert.deepEqual(await uploadModels('Pas de modele ici', t.atelier, up, () => {}), [])
})

test('client d envoi : adresse, jeton, erreur du Host', async () => {
  let seen = ''
  const f = (async (u: URL, init: RequestInit) => { seen = `${u.pathname} ${new Headers(init.headers).get('authorization')} ${JSON.parse(String(init.body)).jobId}`; return Response.json({ id: 'abc' }) }) as unknown as typeof fetch
  const m = { n: 0, title: 'x', description: '', tags: [], stats: null, blender: null, glb: 'AA==', thumb: null }
  assert.equal(await uploadModel('http://h:3000', 'rpmw_t', 7, m, f), 'abc')
  assert.equal(seen, '/api/worker/models rpmw_t'.replace('rpmw_t', 'Bearer rpmw_t') + ' 7')
  await assert.rejects(uploadModel('http://h', 't', 1, m, (async () => Response.json({ error: 'Modele trop gros' }, { status: 413 })) as unknown as typeof fetch), /Modele trop gros/)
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
  assert.match(textOf(r), /Animations : Tourne \(2 s\), Leve \(1 s\)/)
  assert.match(textOf(r), /2 planche\(s\) de 4 instants \(Tourne, Leve\)/)
  assert.equal(r.content.filter((c) => c.type === 'image').length, 5, 'trois vues + deux planches')
  assert.deepEqual(JSON.parse(readFileSync(modelPaths(atelier, 'moulin').json, 'utf8')).animations, [{ name: 'Tourne', duration: 2, channels: 3 }, { name: 'Leve', duration: 1, channels: 6 }])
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
