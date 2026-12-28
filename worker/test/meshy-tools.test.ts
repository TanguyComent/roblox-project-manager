import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BuildResult } from '../src/blender.ts'
import { MAX_MESHY_STARTS_PER_TURN, meshyTools, type MeshyApi, type MeshyTaskInfo } from '../src/meshy-tools.ts'
import { modelTools } from '../src/model-tools.ts'
import { ModelSync, modelPaths, persistedModelId, type ModelMeta, type ModelUpload } from '../src/models.ts'
import { hostMeshyApi } from '../src/upload.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-meshy-'))
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.from([2, 0, 0, 0]), Buffer.alloc(40, 1)])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const STATS = { objects: 1, vertices: 5000, triangles: 9800, size: [0.8, 0.5, 1.8], materials: 1 }
const ID = (n: number) => String(n).padStart(32, 'a')
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')

function fakeApi(o: { steps?: MeshyTaskInfo['status'][]; startError?: string; textureError?: string; failWith?: string } = {}) {
  const calls: string[] = []
  const reads = new Map<string, number>()
  const steps = o.steps ?? ['running', 'succeeded']
  const info = (id: string, status: MeshyTaskInfo['status']): MeshyTaskInfo => ({ id, status, progress: status === 'succeeded' ? 100 : 40, error: status === 'failed' ? (o.failWith ?? 'image_too_complex : trop complexe') : null, credits: status === 'succeeded' ? 20 : null, ready: status === 'succeeded' })
  const api: MeshyApi = {
    async startMesh(a) { calls.push(`mesh ${a.imageId} ${a.pose ?? '-'}`); if (o.startError) throw new Error(o.startError); return info(ID(1), 'pending') },
    async startTexture(a) { calls.push(`texture ${a.modelId} ${a.prompt ?? '-'}`); if (o.startError ?? o.textureError) throw new Error(o.startError ?? o.textureError); return info(ID(2), 'pending') },
    async startRemesh(a) { calls.push(`remesh ${a.modelId} ${a.polycount ?? '-'}`); if (o.startError) throw new Error(o.startError); return info(ID(3), 'pending') },
    async task(id) { const n = reads.get(id) ?? 0; reads.set(id, n + 1); calls.push(`task ${id.slice(-1)}`); return info(id, steps[Math.min(n, steps.length - 1)]) },
    async download(id) { calls.push(`download ${id.slice(-1)}`); return GLB },
  }
  return { api, calls }
}

function setup(o: Parameters<typeof fakeApi>[0] & { maxWaitMs?: number; sync?: ModelSync; atelier?: string } = {}) {
  const atelier = o.atelier ?? tmp()
  const { api, calls } = fakeApi(o)
  const builds: { script: string; base: string; name: string }[] = []
  const build = async (b: { script: string; dir: string; name: string; base: string }): Promise<BuildResult> => {
    builds.push({ script: b.script, base: b.base, name: b.name })
    writeFileSync(join(b.dir, 'model.glb'), GLB)
    writeFileSync(join(b.dir, 'model.fbx'), Buffer.from('Kaydara FBX Binary'))
    for (const v of ['iso', 'face', 'cote']) writeFileSync(join(b.dir, `view_${v}.png`), PNG)
    return { ok: true, error: null, stats: STATS, files: { glb: 'model.glb', fbx: 'model.fbx', iso: 'view_iso.png', face: 'view_face.png', cote: 'view_cote.png' }, blender: '5.3.1', dir: b.dir }
  }
  const events: string[] = []
  const [generate, texture, reduce] = meshyTools({ ctx: { signal: new AbortController().signal, event: (_l, t) => { events.push(t) }, meshyApi: api }, atelier, build, blender: async () => 'blender', sleep: async () => {}, pollMs: 1, maxWaitMs: o.maxWaitMs, sync: o.sync })
  const signal = new AbortController().signal
  return { atelier, calls, builds, events, gen: (a: Record<string, unknown>) => generate.run(a, signal), tex: (a: Record<string, unknown>) => texture.run(a, signal), red: (a: Record<string, unknown>) => reduce.run(a, signal) }
}

test('meshy_generate : maillage seul, suivi, import Blender depuis le GLB brut, origine Meshy gardee, consignes de validation', async () => {
  const t = setup()
  const r = await t.gen({ image_id: ID(9), name: 'chevalier', title: 'Chevalier', pose: 'a-pose' })
  assert.ok(!r.isError, textOf(r))
  assert.deepEqual(t.calls, [`mesh ${ID(9)} a-pose`, 'task 1', 'task 1', 'download 1'])
  assert.ok(readFileSync(join(t.atelier, '_meshy', 'chevalier.glb')).equals(GLB))
  assert.equal(t.builds[0].script, '', 'simple reimport, sans script')
  assert.equal(t.builds[0].base, join(t.atelier, '_meshy', 'chevalier.glb'))
  const meta = JSON.parse(readFileSync(modelPaths(t.atelier, 'chevalier').json, 'utf8')) as ModelMeta
  assert.deepEqual(meta.meshy, { task: ID(1), stage: 'mesh' })
  assert.equal(meta.title, 'Chevalier')
  assert.ok(!existsSync(modelPaths(t.atelier, 'chevalier').fbx), 'etape intermediaire : pas de FBX (rien pour Roblox avant la reduction)')
  const txt = textOf(r)
  assert.match(txt, /Etape 1\/3/)
  assert.match(txt, /SANS texture ni reduction/)
  assert.match(txt, /20 credits/)
  assert.match(txt, /« Valider ce maillage »/)
  assert.equal(r.content.filter((c) => c.type === 'image').length, 3, 'trois rendus')
})

test('meshy_generate : refus clairs, erreurs du Host transmises sans panique, reprise d une tache longue, limite par reponse', async () => {
  let t = setup()
  assert.match(textOf(await t.gen({ name: 'X Y', image_id: ID(1) })), /Nom invalide/)
  assert.match(textOf(await t.gen({ name: 'a' })), /image_id manquant/)
  assert.equal(t.calls.length, 0)
  // Meshy non configure : le message du Host (ecrit pour l'IA) est transmis tel quel
  t = setup({ startError: "Meshy n'est pas configure : ... ne reessaie pas pendant cette reponse." })
  const nc = await t.gen({ name: 'a', image_id: ID(1) })
  assert.equal(nc.isError, true)
  assert.match(textOf(nc), /^Meshy : Meshy n'est pas configure/)
  assert.match(textOf(nc), /ne reessaie pas/)
  // echec de la tache
  t = setup({ steps: ['running', 'failed'] })
  assert.match(textOf(await t.gen({ name: 'a', image_id: ID(1) })), /a echoue : image_too_complex/)
  // trop long : on rend la main avec l'identifiant, puis on reprend sans relancer
  t = setup({ steps: ['running'], maxWaitMs: -1 })
  const long = await t.gen({ name: 'a', image_id: ID(1) })
  assert.ok(!long.isError)
  assert.match(textOf(long), new RegExp(`task="${ID(1)}"`))
  // limite : 2 lancements par reponse (une reprise ne compte pas)
  t = setup()
  for (let i = 0; i < MAX_MESHY_STARTS_PER_TURN; i++) assert.ok(!(await t.gen({ name: `m${i}`, image_id: ID(1) })).isError)
  assert.match(textOf(await t.gen({ name: 'm9', image_id: ID(1) })), /Limite atteinte/)
  assert.ok(!(await t.gen({ name: 'm9', task: ID(1) })).isError)
  // pas de liaison avec le Host
  const [g] = meshyTools({ ctx: { signal: new AbortController().signal, event: () => {} }, atelier: tmp() })
  assert.match(textOf(await g.run({ name: 'a', image_id: ID(1) }, new AbortController().signal)), /pas disponible/)
})

test('meshy_texture : seulement un maillage Meshy deja montre ; vise le modele du Host ; remplace le modele et garde la cible de mise a jour', async () => {
  const uploads: ModelUpload[] = []
  const sync = new ModelSync(tmp(), { upload: async (m) => { uploads.push(m); return { id: ID(7) } }, attach: async () => {}, addAnimation: async () => 'added' }, () => {})
  const t = setup({ sync })
  assert.match(textOf(await t.tex({ name: 'inconnu' })), /Aucun modele Meshy/)
  await t.gen({ image_id: ID(9), name: 'chevalier' })
  assert.match(textOf(await t.tex({ name: 'chevalier' })), /pas encore ete montre/)
  // montre au tour precedent : l'identifiant du Host est garde dans l'atelier
  writeFileSync(join(t.atelier, '_models', 'chevalier.host'), ID(5))
  assert.equal(persistedModelId(t.atelier, 'chevalier'), ID(5))
  const r = await t.tex({ name: 'chevalier', prompt: 'armure doree' })
  assert.ok(!r.isError, textOf(r))
  assert.ok(t.calls.includes(`texture ${ID(5)} armure doree`))
  assert.ok(existsSync(join(t.atelier, '_meshy', 'chevalier.texture.glb')))
  const meta = JSON.parse(readFileSync(modelPaths(t.atelier, 'chevalier').json, 'utf8')) as ModelMeta
  assert.deepEqual(meta.meshy, { task: ID(2), stage: 'texture' })
  assert.equal(sync.idOf('chevalier'), ID(5), 'le bloc rpm-model mettra a jour le meme modele')
  assert.match(textOf(r), /Valider ce modele texture/)
  assert.match(textOf(await t.tex({ name: 'chevalier' })), /deja sa texture/, 'pas deux textures')
  // une erreur du Host (maillage non valide) est transmise
  const t2 = setup({ textureError: "L'utilisateur n'a pas encore valide ce maillage" })
  await t2.gen({ image_id: ID(9), name: 'c' })
  writeFileSync(join(t2.atelier, '_models', 'c.host'), ID(5))
  assert.match(textOf(await t2.tex({ name: 'c' })), /pas encore valide/)
})

test('meshy_reduce : apres la texture seulement ; polycount borne a 20000 ; modele final avec FBX ; alerte si la texture est perdue', async () => {
  const uploads: ModelUpload[] = []
  const atelier = tmp()
  const sync = new ModelSync(atelier, { upload: async (m) => { uploads.push(m); return { id: ID(7) } }, attach: async () => {}, addAnimation: async () => 'added' }, () => {})
  const t = setup({ sync, atelier })
  await t.gen({ image_id: ID(9), name: 'chevalier' })
  writeFileSync(join(t.atelier, '_models', 'chevalier.host'), ID(5))
  assert.match(textOf(await t.red({ name: 'chevalier' })), /pas encore sa texture/)
  assert.ok(!(await t.tex({ name: 'chevalier' })).isError)
  const before = t.calls.length
  Object.assign(t, setup({ sync, atelier: t.atelier })) // reponse suivante (2 etapes Meshy par reponse au plus)
  assert.equal(before > 0, true)
  assert.match(textOf(await t.red({ name: 'chevalier', polycount: 50000 })), /polycount/)
  assert.ok(!t.calls.some((c) => c.startsWith('remesh')))
  const r = await t.red({ name: 'chevalier', polycount: 8000 })
  assert.ok(!r.isError, textOf(r))
  assert.ok(t.calls.includes(`remesh ${ID(5)} 8000`))
  assert.ok(existsSync(join(t.atelier, '_meshy', 'chevalier.final.glb')))
  assert.ok(existsSync(modelPaths(t.atelier, 'chevalier').fbx), 'modele final : FBX pour Roblox')
  const meta = JSON.parse(readFileSync(modelPaths(t.atelier, 'chevalier').json, 'utf8')) as ModelMeta
  assert.deepEqual(meta.meshy, { task: ID(3), stage: 'remesh' })
  assert.match(textOf(r), /Etape 3\/3/)
  assert.match(textOf(r), /n'a pas garde la texture/, 'le GLB de test n a pas d image : on previent')
  assert.match(textOf(await t.red({ name: 'chevalier' })), /deja le modele final/)
  await sync.sync('chevalier', 0)
  assert.ok(uploads.at(-1)!.fbx, 'le FBX du modele final part au Host')
})

test('envoi au Host : la tache Meshy accompagne le modele et son identifiant est garde ; model_build sur une etape intermediaire sort des etapes Meshy', async () => {
  const atelier = tmp()
  const uploads: ModelUpload[] = []
  const sync = new ModelSync(atelier, { upload: async (m) => { uploads.push(m); return { id: ID(7) } }, attach: async () => {}, addAnimation: async () => 'added' }, () => {})
  mkdirSync(join(atelier, '_meshy'), { recursive: true })
  writeFileSync(join(atelier, '_meshy', 'orc.glb'), GLB)
  const { api } = fakeApi()
  const [gen] = meshyTools({ ctx: { signal: new AbortController().signal, event: () => {}, meshyApi: api }, atelier, sleep: async () => {}, blender: async () => 'blender',
    build: async (b) => { writeFileSync(join(b.dir, 'model.glb'), GLB); return { ok: true, error: null, stats: STATS, files: { glb: 'model.glb' }, blender: '5.3.1', dir: b.dir } } })
  await gen.run({ name: 'orc', image_id: ID(3) }, new AbortController().signal)
  await sync.sync('orc', 0)
  assert.equal(uploads[0].meshyTask, ID(1))
  assert.equal(persistedModelId(atelier, 'orc'), ID(7))
  // model_build repart du modele : le script recoit la base ; une etape intermediaire retouchee n'est plus un modele Meshy (Meshy repartirait de ses propres fichiers)
  const seen: { base?: string | null; script: string }[] = []
  const [build] = modelTools({ ctx: { signal: new AbortController().signal, event: () => {} }, atelier, blender: async () => 'blender',
    build: async (o) => { seen.push({ base: o.base, script: o.script }); writeFileSync(join(o.dir, 'model.glb'), GLB); return { ok: true, error: null, stats: STATS, files: { glb: 'model.glb' }, blender: '5.3.1', dir: o.dir, warnings: ['3 sommet(s) sur 10 sans poids'] } } })
  const r = await build.run({ name: 'orc', base: '_models/orc.glb', script: 'pass' }, new AbortController().signal)
  assert.ok(!r.isError, textOf(r))
  assert.equal(seen[0].base, join(atelier, '_models', 'orc.glb'))
  assert.match(textOf(r), /ATTENTION : 3 sommet/)
  assert.equal((JSON.parse(readFileSync(modelPaths(atelier, 'orc').json, 'utf8')) as ModelMeta).meshy, undefined)
  // sans script : simple reimport ; base hors de l'atelier ou introuvable : refus
  assert.ok(!(await build.run({ name: 'orc2', base: '_meshy/orc.glb' }, new AbortController().signal)).isError)
  assert.match(textOf(await build.run({ name: 'x', base: '../secret.glb' }, new AbortController().signal)), /base invalide/)
  assert.match(textOf(await build.run({ name: 'x', base: '_meshy/absent.glb' }, new AbortController().signal)), /introuvable/)
  assert.match(textOf(await build.run({ name: 'x' }, new AbortController().signal)), /Script vide/)
  // modele joint depuis la bibliotheque : _uploads/<fichier>.glb accepte, sans sortir du dossier
  mkdirSync(join(atelier, '_uploads'), { recursive: true })
  writeFileSync(join(atelier, '_uploads', 'Chevalier (2).glb'), GLB)
  assert.ok(!(await build.run({ name: 'chevalier', base: '_uploads/Chevalier (2).glb' }, new AbortController().signal)).isError)
  assert.equal(seen.at(-1)!.base, join(atelier, '_uploads', 'Chevalier (2).glb'))
  for (const bad of ['_uploads/../secret.glb', '_uploads/sub/x.glb', '_uploads/..glb', '_uploads/x.png']) assert.match(textOf(await build.run({ name: 'x', base: bad }, new AbortController().signal)), /base invalide/, bad)
})

test('client Meshy du Worker : adresses, jeton, tache, message d erreur du Host', async () => {
  const seen: string[] = []
  const f = (async (url: URL, init: RequestInit) => {
    seen.push(`${init.method ?? 'GET'} ${url.pathname}${url.search}`)
    if (url.pathname.endsWith('/model')) return new Response(new Uint8Array(GLB), { status: 200 })
    if (url.pathname.endsWith('/texture')) return Response.json({ error: "Meshy n'est pas configure", code: 'not_configured' }, { status: 409 })
    return Response.json({ id: ID(1), status: 'running', progress: 30, error: null, credits: null, ready: false })
  }) as unknown as typeof fetch
  const api = hostMeshyApi('http://host', 'tok', 42, f)
  assert.equal((await api.startMesh({ imageId: ID(9) })).status, 'running')
  assert.equal((await api.task(ID(1))).progress, 30)
  assert.ok((await api.download(ID(1))).equals(GLB))
  await assert.rejects(api.startTexture({ modelId: ID(5) }), /pas configure/)
  assert.equal((await api.startRemesh({ modelId: ID(5), polycount: 8000 })).id, ID(1))
  assert.deepEqual(seen, ['POST /api/worker/meshy/mesh', `GET /api/worker/meshy/tasks/${ID(1)}?jobId=42`, `GET /api/worker/meshy/tasks/${ID(1)}/model?jobId=42`, 'POST /api/worker/meshy/texture', 'POST /api/worker/meshy/remesh'])
})
