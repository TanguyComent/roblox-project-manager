// Modifier un modele, pas en refaire un autre : nom repris d'une reponse a l'autre, doublons refuses, version actuelle montree a l'IA, scripts en deux temps conserves.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildResult } from '../src/blender.ts'
import { keptShare, splitOrigin, withOrigin } from '../src/model-lineage.ts'
import { modelPublishTools } from '../src/model-publish-tools.ts'
import { modelTools } from '../src/model-tools.ts'
import { ModelSync, uploadModels, type ModelSink, type ModelUpload } from '../src/models.ts'

const LIB = 'abcdef12'.repeat(4)
const SCRIPT = Array.from({ length: 12 }, (_, i) => `piece_${i} = box(${i + 1}, 1, 1)`).join('\n')
const signal = new AbortController().signal

function setup(library: { id: string; title: string }[] = []) {
  const atelier = mkdtempSync(join(tmpdir(), 'rpm-lineage-'))
  const uploads: ModelUpload[] = []
  let next = 1
  const versions = new Map<string, number>()
  const sink: ModelSink = {
    async upload(m) { uploads.push(m); const id = m.modelId ?? String(next++).repeat(32); versions.set(id, (versions.get(id) ?? 0) + 1); return { id, version: versions.get(id)! } },
    async attach() {}, async addAnimation() { return 'added' },
  }
  let built = 0
  const result = async (o: { dir: string }): Promise<BuildResult> => {
    built++
    writeFileSync(join(o.dir, 'model.glb'), Buffer.from(`glTF ${built}`)); writeFileSync(join(o.dir, 'iso.png'), Buffer.from(`png ${built}`))
    return { ok: true, error: null, stats: { objects: 1, triangles: 10 * built, vertices: 8, materials: 1, size: [1, 1, built] }, files: { glb: 'model.glb', iso: 'iso.png' }, blender: '5', dir: o.dir } as BuildResult
  }
  // chaque reponse du chat a son propre etat en memoire : seul l'atelier reste
  const turn = () => {
    const sync = new ModelSync(atelier, sink, () => {})
    const ctx = { signal, event: () => {} }
    const [tool] = modelTools({ ctx, atelier, blender: async () => 'blender', sculta: async () => 'sculta', defaultSoftware: 'sculta', build: result, buildSculta: result, toFbx: async () => null, find: async () => library })
    const build = async (args: Record<string, unknown>) => { const r = await tool.run(args, signal); return { error: !!r.isError, text: (r.content[0] as { text: string }).text, images: r.content.slice(1).map((c) => Buffer.from((c as { data: string }).data, 'base64').toString()) } }
    const show = (name: string) => uploadModels('```rpm-model\n' + JSON.stringify({ file: `_models/${name}.glb`, title: name }) + '\n```', sync, () => {})
    return { sync, ctx, build, show }
  }
  return { atelier, uploads, turn, count: () => built }
}

test('le meme nom d une reponse a l autre vise le meme modele, et l IA voit la version actuelle', async () => {
  const t = setup()
  const a = t.turn()
  assert.equal((await a.build({ name: 'machine', script: SCRIPT })).images.length, 1)
  await a.show('machine')
  assert.equal(t.uploads[0].modelId, null)
  const b = t.turn()
  const r = await b.build({ name: 'machine', script: SCRIPT.replace('box(3', 'box(9'), changes: 'socle allonge' })
  assert.match(r.text, /nouvelle version de « machine »/); assert.match(r.text, /Avant : 10 triangles, dimensions 1 × 1 × 1/); assert.doesNotMatch(r.text, /tu as REFAIT/)
  assert.deepEqual(r.images, ['png 2', 'png 1'], 'son essai, puis la version actuelle')
  // un deuxieme essai se compare toujours a la version MONTREE, pas au premier essai
  assert.deepEqual((await b.build({ name: 'machine', script: SCRIPT })).images, ['png 3', 'png 1'])
  assert.match((await b.build({ name: 'machine', script: 'tout = sphere(1)' })).text, /tu as REFAIT/)
  await b.build({ name: 'machine', script: SCRIPT, changes: 'socle allonge' })
  const [res] = await b.show('machine')
  assert.deepEqual([t.uploads[1].modelId, t.uploads[1].saved, t.uploads[1].note, res.modelId], ['1'.repeat(32), true, 'socle allonge', '1'.repeat(32)])
})

test('doublons refuses avant construction : nom prolonge, maillage d un autre nom, titre deja pris ; separate les autorise', async () => {
  const t = setup([{ id: LIB, title: 'Épée en fer' }])
  const a = t.turn()
  for (const n of ['coffre-1', 'epee-v1']) { await a.build({ name: n, script: SCRIPT }); await a.show(n) }
  const b = t.turn()
  const before = t.count()
  for (const args of [
    { name: 'coffre-1-anime', script: SCRIPT }, { name: 'epee-v2', script: SCRIPT }, { name: 'autre', script: SCRIPT, base: '_models/coffre-1.glb' }, { name: 'autre', script: SCRIPT, base: '_versions/coffre-1.glb' },
  ]) { const r = await b.build(args); assert.ok(r.error, args.name); assert.match(r.text, /reprends name="(coffre-1|epee-v1)".*separate: true/) }
  assert.match((await b.build({ name: 'lame', title: 'epee en fer', script: SCRIPT })).text, new RegExp(`model_get avec id="${LIB}"`))
  assert.match((await b.build({ name: 'm-abcdef12', script: SCRIPT })).text, /model_search/)
  assert.equal(t.count(), before, 'rien de construit')
  assert.ok(!(await b.build({ name: 'coffre-2', script: SCRIPT })).error, 'un autre coffre de la serie')
  assert.ok(!(await b.build({ name: 'coffre-1-or', script: SCRIPT, separate: true })).error)
  assert.ok(!(await b.build({ name: 'coffre-1-or', script: SCRIPT })).error, 'declare une fois pour la reponse')
  await b.show('coffre-1-or')
  assert.equal(t.uploads.at(-1)!.modelId, null)
})

test('forme dans Sculta puis animations dans Blender : meme modele, base stable, le script de la forme n est pas perdu', async () => {
  const t = setup()
  const a = t.turn()
  await a.build({ name: 'coffre', script: SCRIPT }); await a.show('coffre')
  const b = t.turn()
  const anim = "import bpy\nrig()\na = animation('Ouvre')"
  for (let i = 0; i < 2; i++) assert.ok(!(await b.build({ name: 'coffre', software: 'blender', base: '_versions/coffre.glb', script: anim })).error)
  assert.equal(readFileSync(join(t.atelier, '_versions', 'coffre.glb'), 'utf8'), 'glTF 1', 'les essais ne touchent pas la base')
  await b.show('coffre')
  const sent = t.uploads.at(-1)!
  assert.equal(sent.modelId, '1'.repeat(32))
  const { body, origin } = splitOrigin(sent.script)
  assert.equal(body, anim); assert.match(origin, /Sculta/); assert.ok(origin.includes('# piece_0 = box(1, 1, 1)'))
  assert.equal(readFileSync(join(t.atelier, '_versions', 'coffre.base.glb'), 'utf8'), 'glTF 1')
  // animation suivante, sur le meme maillage de depart : la section origine est reprise une seule fois
  const c = t.turn()
  assert.ok(!(await c.build({ name: 'coffre', software: 'blender', base: '_versions/coffre.base.glb', script: `${anim}\nb = animation('Saute')` })).error)
  await c.show('coffre')
  const last = t.uploads.at(-1)!.script
  assert.equal(last.match(/=== ORIGINE/g)!.length, 1); assert.ok(last.includes('# piece_0')); assert.ok(last.startsWith(`${anim}\nb = `))
  for (const bad of ['_versions/../x.glb', '_versions/coffre.txt', '_versions/a/b.glb']) assert.match((await c.build({ name: 'coffre', script: SCRIPT, base: bad })).text, /base invalide/)
})

test('scripts : part conservee, origine imbriquee quand le script ne fait que retoucher sa propre version, plafond', () => {
  assert.equal(keptShare(SCRIPT, SCRIPT), 1); assert.equal(keptShare(SCRIPT, 'x = 1'), 0); assert.equal(keptShare('a = 1', 'b = 1'), null)
  const t = setup()
  const at = (body: string, max = 60_000) => withOrigin({ atelier: t.atelier, name: 'x', body, given: '', base: '_library/x.glb', software: 'sculta', max })
  assert.equal(at('retouche'), 'retouche', 'pas de script connu')
  const dir = join(t.atelier, '_versions')
  assert.equal(existsSync(dir), false)
})

test('model_get : historique, ancienne version recuperable, proposition en attente signalee', async () => {
  const t = setup()
  const b = t.turn()
  const V1 = '12'.repeat(16)
  const base = { title: 'Coffre', in_library: true, bones: [], triangles: 5, animations: [], software: 'sculta', script: SCRIPT }
  let pending: string | null = null
  const api = {
    search: async (q: { id?: string }) => ({ models: [q.id === V1 ? { ...base, id: V1, in_library: false, version: 1, version_of: LIB } : { ...base, id: LIB, version: 2, pending, versions: [{ id: V1, version: 1, note: 'socle', software: 'sculta', triangles: 4, date: '2026-12-28', mesh: { status: 'published', reference: 'rbxassetid://9' } }] }] }),
    publish: async () => ({}), file: async (id: string, kind = 'glb') => Buffer.from(`${kind} ${id.slice(0, 4)}`),
  }
  const get = modelPublishTools({ ctx: b.ctx, api: api as never, sync: b.sync, atelier: t.atelier }).find((x) => x.name === 'model_get')!
  const run = async (id: string) => ((await get.run({ id }, signal)).content[0] as { text: string }).text
  assert.match(await run(LIB), new RegExp(`v1 \\[id ${V1}\\] 2026-12-28 « socle ».*rbxassetid://9`))
  assert.match(await run(V1), /ANCIENNE version 1.*_library\/m-abcdef12\.v1\.glb/s)
  // le nom donne vise le modele lui-meme, meme a la reponse suivante, et l'IA compare a sa vignette
  const r = await t.turn().build({ name: 'm-abcdef12', script: SCRIPT })
  assert.equal(r.images.at(-1), 'thumb abcd')
  await t.turn().show('m-abcdef12')
  assert.equal(t.uploads.at(-1)!.modelId, LIB)
  pending = '34'.repeat(16)
  assert.match(await run(LIB), new RegExp(`deja PROPOSE.*${pending}`))
})
