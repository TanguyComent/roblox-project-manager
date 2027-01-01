import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AXES } from '../../host/src/art-axes.ts'
import { artHandlers, type ArtApi, type ArtOptions } from '../src/art.ts'
import { quota, varietyProblems, type Axis, type Brief } from '../src/art-variety.ts'
import { JobCancelled, type JobContext } from '../src/jobs.ts'

const axes: Axis[] = AXES.map((a) => ({ id: a.id, share: a.share, values: a.values.map((v) => ({ id: v.id, hint: v.hint })) }))
const freeShares = { subject: 0.12, fantasy: 0.5, pattern: 0.34, element: 0.25 }
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('image')])
const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-art-test-'))
const KEY = `upload:${'a'.repeat(32)}`

const brief = (n: number, over: Partial<Brief> = {}): Brief => ({
  n, title: `B${n}`, fantasy: 'f' + (n % 3), pattern: 'p' + (n % 5), subject: 's' + n, overlay: '', refs: [], prompt: `unique${String.fromCharCode(97 + n).repeat(6)} picture${String.fromCharCode(97 + n).repeat(4)}`,
  axes: Object.fromEntries(axes.map((a, k) => [a.id, a.values[(n * (1 + (k % 3)) + k * k) % a.values.length].id])), ...over,
})

test('variete : un lot contraste passe ; repetitions, quasi-doublons et axes manquants sont nommes', () => {
  const good = Array.from({ length: 10 }, (_, i) => brief(i + 1))
  assert.deepEqual(varietyProblems(good, { axes, freeShares }), [])
  assert.deepEqual([quota(0.14, 50), quota(0.14, 10), quota(0.14, 2)], [7, 2, 1])

  const many = good.map((b, i) => (i < 4 ? { ...b, axes: { ...b.axes, composition: 'versus' } } : b))
  assert.match(varietyProblems(many, { axes, freeShares }).join('\n'), /composition « versus » : \d fois \(briefs 1, 2, 3, 4.*2 au maximum/)
  const twin = [...good.slice(0, 9), { ...good[0], n: 10, subject: 'autre' }]
  assert.match(varietyProblems(twin, { axes, freeShares }).join('\n'), /briefs 1 et 10 trop proches/)
  const boss = good.map((b, i) => (i < 4 ? { ...b, refs: [KEY, KEY] } : b))
  assert.match(varietyProblems(boss, { axes, freeShares }).join('\n'), /element montre « upload:a+ » : 4 fois \(briefs 1, 2, 3, 4\), 3 au maximum/, 'le meme boss sous quatre sujets differents')
  const reworded = [...good.slice(0, 9), { ...good[9], prompt: good[0].prompt }]
  assert.match(varietyProblems(reworded, { axes, freeShares }).join('\n'), /briefs 1 et 10.*presque la meme image/, 'des axes differents ne cachent pas un prompt recopie')
  assert.match(varietyProblems([brief(1, { axes: {} })], { axes, freeShares }).join('\n'), /composition absent/)
})

test('variete : les remplacants contrastent avec ce qui est garde, sans reprocher l existant ; « comme celle-ci » peut garder le sujet', () => {
  const kept = [brief(1), { ...brief(1), n: 2 }]
  assert.ok(!varietyProblems([brief(5)], { axes, freeShares }, kept).some((p) => /trop proches/.test(p)), 'deux images deja faites et proches : plus son affaire')
  assert.match(varietyProblems([{ ...brief(1), n: 3 }], { axes, freeShares }, [brief(1)]).join('\n'), /1 et 3 trop proches/)
  const around = Array.from({ length: 10 }, (_, i) => brief(i + 1, { subject: 'dragon', fantasy: 'f', pattern: 'p' }))
  assert.deepEqual(varietyProblems(around, { axes }), [])
  assert.ok(varietyProblems(around, { axes, freeShares }).some((p) => p.startsWith('subject « dragon »')))
})

interface Saved { saved: string[]; failed: string[]; asked: string[] }
function run(kind: 'art.plan' | 'art.render' | 'art.review', input: Record<string, unknown>, o: { mode?: string; codex?: string; payload?: object; git?: ArtOptions['git']; signal?: AbortSignal; save?: () => Promise<void> } = {}) {
  const log = join(tmp(), 'log.jsonl'), codexLog = join(tmp(), 'codex.jsonl')
  Object.assign(process.env, { FAKE_ART_LOG: log, FAKE_ART_MODE: o.mode ?? 'ok', FAKE_ART_AXES: JSON.stringify(axes), FAKE_ART_COUNT: String(input.count ?? 4), FAKE_CODEX_LOG: codexLog, FAKE_CODEX_MODE: o.codex ?? 'ok', CODEX_HOME: tmp() })
  const done: Saved = { saved: [], failed: [], asked: [] }
  const artApi: ArtApi = {
    input: async () => input, file: async (key) => { done.asked.push(key); if (key.includes('absent')) throw new Error('404'); return PNG },
    save: async (id) => { await o.save?.(); done.saved.push(id) }, fail: async (id) => { done.failed.push(id) },
  }
  const events: string[] = []
  const handlers = artHandlers({ claude: { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-claude-art.mjs')] }, codex: { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-codex.mjs')] }, git: o.git })
  const ctx: JobContext = { jobId: 1, payload: o.payload ?? {}, signal: o.signal ?? new AbortController().signal, event: (_l, t) => { events.push(t) }, artApi }
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>) : [])
  return { result: handlers[kind](ctx) as Promise<any>, done, events, calls: () => lines(log), codex: () => lines(codexLog) }
}
const shared = { kind: 'thumbnail', count: 10, genre: 'Tycoon', note: '', axes, freeShares, analysis: null, elements: [{ key: KEY, name: 'Oeuf dore' }] }
const plan = { ...shared, project: 'Mon jeu', context: 'Le joueur vend des oeufs.', seed: null, refs: [{ id: 'r1', n: 1, name: 'Steal [UPD]', players: 1000, rating: 0.9, why: 'Top' }, { id: 'absent', n: 2, name: 'Autre', players: 1, rating: null, why: '' }], already: ['Oeuf geant (oeuf, hero-closeup)'] }

test('art.plan : tout est fourni a l agent, droits minimaux, code du jeu lu puis remis en etat, dossier supprime', async () => {
  const repo = tmp()
  const git: string[] = []
  const t = run('art.plan', plan, { payload: { project: { slug: 'jeu', url: 'https://github.com/a/b.git' } }, git: { reference: async (p) => { git.push(`ref ${p}`); return { path: repo, defaultBranch: 'main', cloned: false } }, cleanReference: async (p) => { git.push(`clean ${p}`); return 0 } } })
  const r = await t.result
  assert.equal(r.briefs.length, 10)
  assert.equal(r.rounds, 0)
  assert.equal(r.analysis.fantasies.length, 3)
  assert.deepEqual(git, ['ref jeu', 'clean jeu'])
  const [c] = t.calls()
  assert.deepEqual(c.refs, ['01-steal-upd.png'], 'une image introuvable ne bloque pas')
  assert.deepEqual(c.elements, ['01-oeuf-dore.png'])
  assert.match(c.context, /vend des oeufs/)
  assert.match(c.prompt, /1\. refs\/01-steal-upd\.png — Steal \[UPD\] \(1000 joueurs en ce moment, 90 % d'avis positifs, Top\)/)
  assert.ok(c.prompt.includes(KEY) && c.prompt.includes('Oeuf geant (oeuf, hero-closeup)') && c.prompt.includes(repo))
  assert.ok(c.args.includes('--strict-mcp-config') && c.args[c.args.indexOf('--add-dir') + 1] === repo)
  assert.ok(['Bash', 'PowerShell', 'WebFetch'].every((x) => c.settings.permissions.deny.includes(x)))
  assert.equal(existsSync(c.cwd), false)
})

test('art.plan : un plan uniforme est renvoye a l agent, dans la meme conversation ; un agent qui n ecrit rien est un echec', async () => {
  const t = run('art.plan', plan, { mode: 'same' })
  const r = await t.result
  assert.deepEqual([r.rounds, r.left], [1, 0])
  const [, second] = t.calls()
  assert.match(second.prompt, /composition « hero-closeup » : 10 fois/)
  assert.ok(second.args.includes('--resume'))

  const s = run('art.plan', plan, { mode: 'stubborn' })
  const kept = await s.result
  assert.equal(s.calls().length, 3, 'deux corrections demandees au plus')
  assert.ok(kept.left > 0 && s.events.some((e) => /Repetitions restantes/.test(e)), 'ce qui reste est dit')
  await assert.rejects(run('art.plan', plan, { mode: 'none' }).result, /briefs utilisables/)
  await assert.rejects(run('art.plan', { ...plan, refs: [{ ...plan.refs[1] }] }).result, /telechargees/)
})

test('art.plan : « comme celle-ci » montre l image de depart et garde l analyse', async () => {
  const analysis = { summary: '', fantasies: ['riche', 'fort', 'libre'].map((key) => ({ key, name: key, why: '' })), patterns: ['p0', 'p1', 'p2', 'p3', 'p4'].map((key) => ({ key, name: key, why: '' })) }
  const { n: _, ...seed } = brief(25, { prompt: 'completely unrelated seed picture wording here' })
  const t = run('art.plan', { ...plan, count: 3, freeShares: null, analysis, seed: { image: 's1', brief: seed } })
  const r = await t.result
  assert.deepEqual(r.analysis, analysis)
  const [c] = t.calls()
  assert.ok(c.root.includes('seed.png') && !c.root.includes('refs'))
  assert.ok(t.done.asked.includes('art:s1') && !t.done.asked.includes('art:r1'))
  assert.match(c.prompt, /Garde son subject/)
})

const image = (n: number, over = {}) => ({ id: `i${n}`, n, title: `T${n}`, prompt: `A scene ${n}`, overlay: '', refs: [] as string[], ...over })

test('art.render : chaque image est deposee ; format, texte et references du jeu dans la demande', async () => {
  const t = run('art.render', { kind: 'thumbnail', images: [image(1, { refs: [KEY, 'model:absent'], overlay: 'GET RICH' }), image(2), image(3, { refs: [KEY] })] })
  assert.deepEqual(await t.result, { done: 3, failed: 0, stopped: '' })
  assert.deepEqual(t.done.saved.sort(), ['i1', 'i2', 'i3'])
  assert.equal(t.done.asked.filter((k) => k === KEY).length, 1, 'un element n\'est telecharge qu\'une fois')
  const first = t.codex().find((c) => c.prompt.includes('A scene 1'))!
  assert.equal(first.args.filter((a: string) => a === '-i').length, 1, 'un element introuvable est laisse de cote')
  assert.match(first.prompt, /16:9/)
  assert.match(first.prompt, /only lettering in the image is "GET RICH"/)
  const second = t.codex().find((c) => c.prompt.includes('A scene 2'))!
  assert.match(second.prompt, /no lettering anywhere/)
  assert.doesNotMatch(second.prompt, /REFERENCES/)
  const icon = run('art.render', { kind: 'icon', images: [image(1)] })
  await icon.result
  assert.match(icon.codex()[0].prompt, /square 1:1/)
})

test('art.render : limite d usage = arret sans marquer les images en echec ; echecs repetes = arret ; annulation', async () => {
  const limited = run('art.render', { kind: 'icon', images: [1, 2, 3, 4, 5, 6].map((n) => image(n)) }, { codex: 'fail' })
  const r = await limited.result
  assert.match(r.stopped, /limite d'usage/)
  assert.deepEqual([r.done, limited.done.failed], [0, []])
  assert.ok(limited.codex().length <= 2, 'on ne s\'acharne pas')

  const broken = run('art.render', { kind: 'icon', images: [1, 2, 3, 4, 5, 6, 7].map((n) => image(n)) }, { codex: 'none' })
  const b = await broken.result
  assert.match(b.stopped, /3 echecs de suite/)
  assert.ok(broken.done.failed.length >= 3 && broken.done.failed.length <= 4)

  const abort = new AbortController()
  const t = run('art.render', { kind: 'icon', images: [image(1), image(2)] }, { codex: 'hang', signal: abort.signal })
  setTimeout(() => abort.abort(), 300)
  await assert.rejects(t.result, JobCancelled)
  assert.deepEqual(t.done.failed, [])
})

test('art.render : un depot refuse une fois est retente (l image a deja coute)', async () => {
  let n = 0
  const t = run('art.render', { kind: 'icon', images: [image(1)] }, { save: async () => { if (n++ === 0) throw new Error('reseau') } })
  assert.equal((await t.result).done, 1)
})

test('art.review : images montrees avec leurs briefs, remplacants rendus, numeros inconnus ignores', async () => {
  const analysis = { summary: '', fantasies: ['riche', 'fort', 'libre'].map((key) => ({ key, name: key, why: '' })), patterns: ['p0', 'p1', 'p2', 'p3', 'p4'].map((key) => ({ key, name: key, why: '' })) }
  const images = [1, 2, 3, 4].map((n) => { const { n: _, ...b } = brief(n); return { id: `i${n}`, n, brief: b } })
  const t = run('art.review', { ...shared, count: 4, analysis, images })
  const r = await t.result
  assert.deepEqual(r.flags.map((f: any) => [f.n, f.reason]), [[2, 'Trop proche de 1']])
  assert.equal(t.calls()[0].images.length, 4)
  assert.deepEqual(await run('art.review', { ...shared, analysis, images: images.slice(0, 1) }).result, { flags: [] })
})
