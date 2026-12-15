import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CodexError, codexPrompt, codexVersion, forgetCodexDetection, generateImage } from '../src/codex.ts'
import { JobCancelled } from '../src/jobs.ts'
import { MAX_IMAGES_PER_TURN, atelierImage, imageTools, type ImageApi } from '../src/image-tools.ts'
import { hostImageApi } from '../src/upload.ts'

const FAKE = { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-codex.mjs')] }
const signal = new AbortController().signal
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 8, 0, 0, 0, 6, 8, 6, 0, 0, 0]), Buffer.alloc(30, 1)])
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))

function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const old: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v }
  return fn().finally(() => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
}

test('codex : version, consigne (une image, outil integre, pas de code), references et fond transparent', async () => {
  forgetCodexDetection()
  assert.equal(await codexVersion(FAKE), '9.9.9')
  assert.equal(await codexVersion({ cmd: join(tmpdir(), 'rpm-absent-codex.exe'), args: [] }), null)
  const p = codexPrompt('Un champignon', { transparent: true, references: 1 })
  assert.match(p, /exactly ONE image/)
  assert.match(p, /Never draw the image with code/)
  assert.match(p, /transparent/)
  assert.match(p, /visual references/)
  assert.match(p, /REQUEST:\nUn champignon$/)
  assert.doesNotMatch(codexPrompt('x', {}), /transparent|references/)
})

test('generateImage : lit le fichier du fil, nettoie ; prompt par stdin ; references en -i', async () => {
  const home = tmp('rpm-chome-')
  const log = join(tmp('rpm-clog-'), 'log.jsonl')
  const ref = join(tmp('rpm-ref-'), 'a.png')
  writeFileSync(ref, PNG)
  const r = await withEnv({ CODEX_HOME: home, FAKE_CODEX_LOG: log }, () => generateImage({ prompt: 'Une epee', transparent: true, references: [ref], signal, cli: FAKE, home }))
  assert.equal(r.mime, 'image/png')
  assert.ok(r.data.length > 40)
  assert.match(r.summary, /Generated one image/)
  const call = JSON.parse(readFileSync(log, 'utf8').trim())
  assert.deepEqual(call.args.slice(0, 2), ['exec', '--json'])
  for (const a of ['--json', '--skip-git-repo-check', '--ephemeral']) assert.ok(call.args.includes(a), a)
  assert.equal(call.args[call.args.indexOf('-s') + 1], 'read-only')
  assert.equal(call.args[call.args.indexOf('-i') + 1], ref)
  assert.equal(call.args.at(-1), '-')
  assert.ok(!call.args.some((a: string) => a.includes('Une epee')), 'le prompt ne passe jamais par la ligne de commande')
  assert.match(call.prompt, /REQUEST:\nUne epee/)
  assert.notEqual(call.cwd, process.cwd(), 'dossier de travail temporaire')
  assert.deepEqual(readdirSync(join(home, 'generated_images')), [], 'le dossier du fil est supprime apres lecture')
})

test('generateImage : aucune image, echec, fil inconnu, trop gros, annulation, delai', async () => {
  const home = tmp('rpm-chome-')
  const run = (mode: string) => withEnv({ CODEX_HOME: home, FAKE_CODEX_MODE: mode }, () => generateImage({ prompt: 'x', signal, cli: FAKE, home }))
  await assert.rejects(run('none'), (e: unknown) => e instanceof CodexError && /aucune image/.test(e.message) && /not available/.test(e.message) && /abonnement/.test(e.message))
  await assert.rejects(run('fail'), (e: unknown) => e instanceof CodexError && /usage limit reached/.test(e.message))
  const orphan = await run('noid') // pas d'identifiant de fil : on cherche les fichiers recents
  assert.equal(orphan.mime, 'image/png')
  await assert.rejects(run('big'), /aucune image/) // plus de 16 Mo : ignore
  await assert.rejects(generateImage({ prompt: 'x', signal, cli: { cmd: join(tmpdir(), 'rpm-absent-codex.exe'), args: [] }, home }), CodexError)
  const ac = new AbortController()
  const p = withEnv({ CODEX_HOME: home, FAKE_CODEX_MODE: 'hang' }, () => generateImage({ prompt: 'x', signal: ac.signal, cli: FAKE, home }))
  setTimeout(() => ac.abort(), 400)
  await assert.rejects(p, JobCancelled)
  await assert.rejects(withEnv({ CODEX_HOME: home, FAKE_CODEX_MODE: 'hang' }, () => generateImage({ prompt: 'x', signal, cli: FAKE, home, timeoutMs: 500 })), /pas termine/)
})

test("atelierImage : seulement des images DANS l'atelier", () => {
  const dir = tmp('rpm-atelier-')
  mkdirSync(join(dir, '_uploads'))
  writeFileSync(join(dir, '_uploads', 'a.png'), PNG)
  writeFileSync(join(dir, 'notes.txt'), 'x')
  const outside = tmp('rpm-outside-')
  writeFileSync(join(outside, 'secret.png'), PNG)
  assert.ok('path' in atelierImage(dir, '_uploads/a.png'))
  for (const bad of ['', '../x.png', '_uploads/../../x.png', 'notes.txt', '_uploads/absent.png', join(outside, 'secret.png'), '_uploads\u0000.png']) assert.ok('error' in atelierImage(dir, bad), bad)
  try { symlinkSync(join(outside, 'secret.png'), join(dir, 'lien.png')); assert.ok('error' in atelierImage(dir, 'lien.png'), "lien symbolique vers l'exterieur") } catch { /* liens non autorises (Windows) */ }
})

type Gen = (o: { prompt: string; transparent: boolean; references: string[]; signal: AbortSignal }) => Promise<{ data: Buffer; mime: string; summary: string }>
function setup(over: Partial<ImageApi> = {}, gen?: Gen) {
  const atelier = tmp('rpm-img-atelier-')
  const calls: { fn: string; arg: unknown }[] = []
  const events: string[] = []
  let n = 0
  const api: ImageApi = {
    upload: async (prompt, images) => { calls.push({ fn: 'upload', arg: { prompt, count: images.length } }); return images.map(() => ({ id: (++n).toString(16).padStart(32, 'a'), width: 8, height: 6 })) },
    listApproved: async () => { calls.push({ fn: 'list', arg: null }); return [{ id: 'b'.repeat(32), prompt: 'Un gobelin vert', width: 8, height: 6 }] },
    download: async (id) => { calls.push({ fn: 'download', arg: id }); return { data: PNG, mime: 'image/png' } },
    ...over,
  }
  const generate: Gen = gen ?? (async (o) => { calls.push({ fn: 'generate', arg: o }); return { data: PNG, mime: 'image/png', summary: 'ok' } })
  const [generateTool, referenceTool] = imageTools({ ctx: { signal, event: (_l, t) => { events.push(t) }, imageApi: api }, atelier, generate })
  return { atelier, calls, events, generateTool, referenceTool }
}

test("image_generate : envoie au Host, copie dans l'atelier, reference provisoire pour l'apercu, images rendues a l'IA", async () => {
  const t = setup()
  const r = await t.generateTool.run({ prompt: '  Une icone de piece or  ', count: 2, transparent: true }, signal)
  assert.ok(!isErr(r))
  const out = textOf(r)
  assert.match(out, /2 image\(s\) generee\(s\)/)
  const id1 = `${'a'.repeat(31)}1`
  assert.match(out, new RegExp(`id ${id1} \\(8x6\\) · fichier _images/${id1}\\.png · reference provisoire pour une interface : rbxlib://${id1}`))
  assert.match(out, /sers-t'en DIRECTEMENT/)
  assert.equal(r.content.filter((c) => c.type === 'image').length, 2)
  assert.deepEqual(t.calls.filter((c) => c.fn === 'upload').map((c) => c.arg), [{ prompt: 'Une icone de piece or', count: 2 }])
  const gens = t.calls.filter((c) => c.fn === 'generate').map((c) => c.arg as { prompt: string; transparent: boolean })
  assert.equal(gens[0].transparent, true)
  assert.match(gens[1].prompt, /Variation 2 of 2/)
  assert.ok(existsSync(join(t.atelier, '_images', `${id1}.png`)))
  assert.ok(existsSync(join(t.atelier, '_library', `gen-${id1.slice(0, 8)}.png`)))
  const index = JSON.parse(readFileSync(join(t.atelier, '_library', 'index.json'), 'utf8'))
  assert.equal(index[`rbxlib://${id1}`], `gen-${id1.slice(0, 8)}.png`, "l'apercu d'interface sait l'afficher")
  assert.ok(t.events.some((e) => /Codex genere 2 images/.test(e)))
})

test('image_generate : arguments refuses, limite par reponse, echecs partiels, annulation, Host indisponible', async () => {
  const t = setup()
  const err = async (args: Record<string, unknown>) => { const r = await t.generateTool.run(args, signal); assert.ok(isErr(r)); return textOf(r) }
  assert.match(await err({ prompt: '' }), /vide/)
  assert.match(await err({ prompt: 'x'.repeat(1501) }), /trop longue/)
  assert.match(await err({ prompt: 'x', count: 5 }), /entre 1 et 4/)
  assert.match(await err({ prompt: 'x', count: 0 }), /entre 1 et 4/)
  assert.match(await err({ prompt: 'x', reference_files: ['../../etc/passwd'] }), /Reference refusee/)
  assert.match(await err({ prompt: 'x', reference_ids: ['pas-un-id'] }), /invalide/)
  assert.match(await err({ prompt: 'x', reference_files: ['a.png', 'b.png', 'c.png'], reference_ids: ['d'.repeat(32), 'e'.repeat(32)] }), /4 au plus/)
  for (let i = 0; i < MAX_IMAGES_PER_TURN / 4; i++) await t.generateTool.run({ prompt: 'y', count: 4 }, signal)
  assert.match(await err({ prompt: 'z' }), new RegExp(`Limite atteinte : ${MAX_IMAGES_PER_TURN} images`))

  // un echec partiel : l'image reussie est gardee et l'echec est signale
  let k = 0
  const p = setup({}, async () => { if (k++ === 1) throw new CodexError('limite atteinte'); return { data: PNG, mime: 'image/png', summary: '' } })
  assert.match(textOf(await p.generateTool.run({ prompt: 'x', count: 2 }, signal)), /1 image\(s\) generee\(s\)[\s\S]*1 generation\(s\) en echec : limite atteinte/)
  // tout echoue : erreur claire, rien d'envoye, et ces generations ne comptent pas dans la limite
  const f = setup({}, async () => { throw new CodexError("Codex n'a produit aucune image") })
  const fr = await f.generateTool.run({ prompt: 'x', count: 4 }, signal)
  assert.ok(isErr(fr))
  assert.match(textOf(fr), /Generation impossible : Codex n'a produit aucune image/)
  assert.equal(f.calls.filter((c) => c.fn === 'upload').length, 0)
  for (let i = 0; i < 3; i++) assert.ok(isErr(await f.generateTool.run({ prompt: 'x', count: 4 }, signal)))
  assert.doesNotMatch(textOf(await f.generateTool.run({ prompt: 'x', count: 4 }, signal)), /Limite atteinte/)
  // annulation
  const c = setup({}, async () => { throw new JobCancelled() })
  assert.match(textOf(await c.generateTool.run({ prompt: 'x' }, signal)), /Annule/)
  // le Host refuse l'envoi
  const h = setup({ upload: async () => { throw new Error('refuse par le Host (413)') } })
  assert.match(textOf(await h.generateTool.run({ prompt: 'x' }, signal)), /n'ont pas pu etre envoyees au Host : refuse par le Host \(413\)/)
  // pas d'API : outil indisponible
  const [g] = imageTools({ ctx: { signal, event: () => {} }, atelier: tmp('rpm-x-'), generate: async () => ({ data: PNG, mime: 'image/png', summary: '' }) })
  assert.match(textOf(await g.run({ prompt: 'x' }, signal)), /pas disponible/)
})

test("image_generate : references (fichier de l'atelier, image du chat) passees a Codex", async () => {
  const t = setup()
  mkdirSync(join(t.atelier, '_uploads'))
  writeFileSync(join(t.atelier, '_uploads', 'style.png'), PNG)
  await t.generateTool.run({ prompt: 'meme style', reference_files: ['_uploads/style.png'], reference_ids: ['b'.repeat(32)] }, signal)
  const g = t.calls.find((c) => c.fn === 'generate')!.arg as { references: string[] }
  assert.equal(g.references.length, 2)
  assert.ok(g.references.every((p) => existsSync(p)))
  assert.ok(t.calls.some((c) => c.fn === 'download' && c.arg === 'b'.repeat(32)))
})

test('image_reference : liste les images validees, recupere une, et aussi une image generee non validee', async () => {
  const t = setup()
  assert.match(textOf(await t.referenceTool.run({}, signal)), /1 image\(s\) validee\(s\)[\s\S]*bbbb.*Un gobelin vert/)
  const one = await t.referenceTool.run({ id: 'b'.repeat(32) }, signal)
  assert.match(textOf(one), /Copiee dans l'atelier : _images\/b{32}\.png/)
  assert.equal(one.content.filter((c) => c.type === 'image').length, 1)
  assert.ok(existsSync(join(t.atelier, '_images', `${'b'.repeat(32)}.png`)))
  const other = await t.referenceTool.run({ id: 'c'.repeat(32) }, signal)
  assert.ok(!isErr(other))
  assert.match(textOf(other), /Image generee c{32}/)
  assert.match(textOf(await t.referenceTool.run({ id: 'zz' }, signal)), /invalide/)
  assert.match(textOf(await setup({ listApproved: async () => [] }).referenceTool.run({}, signal)), /sers-toi directement des images generees/)
  assert.match(textOf(await setup({ listApproved: async () => { throw new Error('refuse par le Host (403)') } }).referenceTool.run({}, signal)), /Recuperation impossible : refuse par le Host/)
})

test('hostImageApi : routes, jeton, jobId ; reponses mal formees ignorees', async () => {
  const seen: { url: string; method: string; auth: string | null; body: unknown }[] = []
  const f = (async (url: URL, init: RequestInit) => {
    const u = new URL(url)
    seen.push({ url: u.pathname + u.search, method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization'), body: init.body ? JSON.parse(String(init.body)) : null })
    if (u.pathname === '/api/worker/generated-images' && init.method === 'POST') return new Response(JSON.stringify({ images: [{ id: 'a'.repeat(32), width: 5, height: 4 }, 'x', { id: 3 }] }), { status: 200 })
    if (u.pathname === '/api/worker/generated-images') return new Response(JSON.stringify({ images: [{ id: 'b'.repeat(32), prompt: 'p', width: 1, height: 2 }, null] }), { status: 200 })
    if (u.pathname.endsWith(`/${'c'.repeat(32)}`)) return new Response(PNG, { status: 200, headers: { 'x-image-mime': 'image/png' } })
    return new Response(JSON.stringify({ error: 'non' }), { status: 403 })
  }) as unknown as typeof fetch
  const api = hostImageApi('http://host:3000', 'tok', 7, f)
  assert.deepEqual(await api.upload('un prompt', [PNG]), [{ id: 'a'.repeat(32), width: 5, height: 4 }])
  assert.deepEqual(seen[0], { url: '/api/worker/generated-images', method: 'POST', auth: 'Bearer tok', body: { jobId: 7, prompt: 'un prompt', images: [PNG.toString('base64')] } })
  assert.deepEqual(await api.listApproved(), [{ id: 'b'.repeat(32), prompt: 'p', width: 1, height: 2 }])
  assert.equal(seen[1].url, '/api/worker/generated-images?jobId=7')
  const d = await api.download('c'.repeat(32))
  assert.equal(d.mime, 'image/png')
  assert.deepEqual(d.data, PNG)
  await assert.rejects(api.download('d'.repeat(32)), /refuse par le Host \(403\)/)
})
