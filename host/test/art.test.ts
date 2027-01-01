import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AXES } from '../src/art-axes.ts'
import { cleanAnalysis, cleanBrief, sweepArt } from '../src/art.ts'
import { createItem, rootBoard } from '../src/boards.ts'
import { config } from '../src/config.ts'
import { createProject, getProject } from '../src/projects.ts'
import type { Charts } from '../src/roblox-charts.ts'
import { createWorker as newWorker, finishJob, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, registerAndEnable } from './helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-art-'))
const png = (n = 1, w = 1254, h = 1254) => { const size = Buffer.alloc(8); size.writeUInt32BE(w, 0); size.writeUInt32BE(h, 4); return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), size, Buffer.from([8, 6, 0, 0, 0]), Buffer.alloc(30, n)]) }
const charts = (o: { games?: number; fail?: string } = {}): Charts => ({
  async find({ exclude }) { if (o.fail) throw new Error(o.fail); return { games: Array.from({ length: o.games ?? 3 }, (_, i) => ({ universeId: i + 1, placeId: 10 + i, name: `Jeu ${i + 1}`, players: 100, rating: 0.9, why: ['Top Trending'] })).filter((g) => !exclude.includes(g.universeId)), warnings: [] } },
  async images(games) { return games.map((game) => ({ game, url: `u${game.universeId}` })) },
  async download(url) { if (url === 'u2') throw new Error('absente'); return png() },
})
const analysis = { summary: 'Un jeu.', fantasies: [{ key: 'riche', name: 'Devenir riche', why: 'x' }, { key: 'fort', name: 'Etre fort', why: 'x' }], patterns: [{ key: 'contraste', name: 'Contraste', why: 'x', examples: [1] }] }
const brief = (n: number, over: Record<string, unknown> = {}) => ({ n, title: `Brief ${n}`, fantasy: 'riche', pattern: 'contraste', subject: `Objet ${n}`, axes: Object.fromEntries(AXES.map((a) => [a.id, a.values[n % a.values.length].id])), overlay: '', refs: [], prompt: `A detailed description of the picture number ${n}.`, ...over })

const createWorker = (...a: Parameters<typeof newWorker>) => { const w = newWorker(...a); if (!w.ok) throw new Error(w.error); return w }

async function setup(o: Parameters<typeof charts>[0] = {}) {
  const c = client({ charts: charts(o) })
  await registerAndEnable(c)
  const user = c.db.prepare('SELECT id FROM users').get() as { id: number }
  const project = createProject(c.db, user.id, { name: 'Mon jeu', groupId: null, groupName: null, githubRepo: 'moi/jeu', robloxAccountId: null })
  const csrf = (c.db.prepare('SELECT csrf FROM sessions ORDER BY rowid DESC LIMIT 1').get() as { csrf: string }).csrf
  const url = `/projects/${project.id}/art`
  const call = async (path: string, body?: object, headers: Record<string, string> = { 'x-csrf': csrf }) => {
    const res = await c.app.request(ORIGIN + url + path, { method: body ? 'POST' : 'GET', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const text = await res.text()
    return { status: res.status, body: (text.startsWith('{') ? JSON.parse(text) : {}) as any, text, res }
  }
  const worker = createWorker(c.db, user.id, 'pc', null)
  const job = () => c.db.prepare('SELECT id, kind, status, payload_json FROM jobs ORDER BY id DESC LIMIT 1').get() as { id: number; kind: string; status: string; payload_json: string }
  const start = () => { const j = job(); markJobRunning(c.db, j.id, worker.id); return j }
  const settle = async (status: 'succeeded' | 'failed' | 'cancelled', result?: unknown, error?: string) => { const j = job(); if (j.status === 'queued') markJobRunning(c.db, j.id, worker.id); finishJob(c.db, j.id, status, result, error); c.hub.onFinish!(j.id) }
  const api = (path: string, init: RequestInit = {}, token = worker.token) => c.app.request(ORIGIN + path, { ...init, headers: { host: 'localhost:3000', authorization: `Bearer ${token}` } })
  const create = async (over: object = {}) => { const r = await call('/batches', { kind: 'thumbnail', genre: 'Simulation', count: 4, ...over }); await until(async () => (await call(`/batches/${r.body.id}`)).body.status !== 'collecting'); return r.body.id as number }
  return { c, user, project, call, worker, job, start, settle, api, create, csrf }
}
async function until(ok: () => Promise<boolean>) { for (let i = 0; i < 100; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 5) }) } throw new Error('trop long') }

test('analyse et briefs de l agent : valeurs inconnues ecartees, textes nettoyes, elements inventes retires', () => {
  const a = cleanAnalysis({ ...analysis, fantasies: [...analysis.fantasies, { key: 'riche', name: 'doublon' }, 'x', { name: '' }] })
  assert.deepEqual(a.fantasies.map((f) => f.key), ['riche', 'fort'])
  const known = new Set(['model:' + 'a'.repeat(32)])
  const b = cleanBrief(brief(1, { subject: 'Œuf  Doré !', fantasy: 'inventee', axes: { composition: 'versus', palette: 'inconnue' }, refs: [...known, 'upload:../../x'], overlay: 'GET\nRICH' }), a, known)!
  assert.equal(b.subject, 'uf-dore')
  assert.deepEqual([b.fantasy, b.pattern, b.axes.composition, b.axes.palette, b.overlay], ['', 'contraste', 'versus', '', 'GET RICH'])
  assert.deepEqual(b.refs, [...known])
  assert.equal(cleanBrief({ title: 'x', prompt: 'trop court', subject: 'y' }, a, known), null)
})

test('un lot complet : collecte, briefs, images une par une, controle avec remplacement, fin', async () => {
  const t = await setup()
  const id = await t.create()
  let d = (await t.call(`/batches/${id}`)).body
  assert.equal(d.status, 'planning')
  assert.deepEqual(d.refs.map((r: any) => r.name), ['Jeu 1', 'Jeu 3'], 'une image indisponible est simplement absente')
  const plan = t.start()
  assert.equal(plan.kind, 'art.plan')
  assert.deepEqual(JSON.parse(plan.payload_json), { batchId: id, project: { slug: 'mon-jeu', url: 'https://github.com/moi/jeu.git' } })
  const input = await (await t.api(`/api/worker/art?jobId=${plan.id}`)).json() as any
  assert.deepEqual([input.count, input.genre, input.refs.length, input.axes.length], [4, 'Simulation', 2, AXES.length])
  assert.equal((await t.api(`/api/worker/art-file?jobId=${plan.id}&key=art:${input.refs[0].id}`)).status, 200)
  assert.equal((await t.api(`/api/worker/art-image?jobId=${plan.id}&id=${'a'.repeat(32)}`, { method: 'POST', body: png() })).status, 403, 'une tache d\'analyse ne depose pas d\'image')

  await t.settle('succeeded', { analysis, briefs: [1, 2, 3, 4, 5].map((n) => brief(n)) })
  d = (await t.call(`/batches/${id}`)).body
  assert.equal(d.status, 'rendering')
  assert.equal(d.images.length, 4, 'jamais plus que demande')
  const render = t.start()
  const todo = (await (await t.api(`/api/worker/art?jobId=${render.id}`)).json() as any).images
  assert.equal(todo.length, 4)
  for (const i of todo.slice(0, 3)) assert.equal((await t.api(`/api/worker/art-image?jobId=${render.id}&id=${i.id}`, { method: 'POST', body: new Uint8Array(png(i.n, 1672, 941)) })).status, 200)
  assert.equal((await t.api(`/api/worker/art-image?jobId=${render.id}&id=${todo[3].id}`, { method: 'POST', body: 'pas une image' })).status, 400)
  await t.api(`/api/worker/art-image?jobId=${render.id}&id=${todo[3].id}&error=refus`, { method: 'POST' })
  d = (await t.call(`/batches/${id}`)).body
  assert.deepEqual(d.images.map((i: any) => i.status), ['ready', 'ready', 'ready', 'failed'], 'visibles sans attendre la fin')
  assert.deepEqual([d.images[0].width, d.images[0].height], [1672, 941])

  await t.settle('succeeded', { done: 3, failed: 1, stopped: '' })
  assert.equal(t.job().kind, 'art.review')
  await t.settle('succeeded', { flags: [{ n: 2, reason: 'Trop proche de 1', brief: brief(9) }, { n: 1, reason: 'sans brief' }, { n: 77, brief: brief(8) }, { n: 3, reason: 'de trop', brief: brief(7) }, { n: 1, reason: 'au-dela du plafond', brief: brief(6) }] })
  d = (await t.call(`/batches/${id}`)).body
  assert.equal(d.images[1].rejected, 'Trop proche de 1')
  assert.deepEqual(d.images.map((i: any) => i.n), [1, 2, 3, 4, 5, 6], '30 % du lot au plus, arrondi : 2 remplacants')
  assert.equal(t.job().kind, 'art.render')
  const second = t.start()
  const left = (await (await t.api(`/api/worker/art?jobId=${second.id}`)).json() as any).images
  assert.deepEqual(left.map((i: any) => i.n), [5, 6], 'seulement ce qui manque')
  for (const i of left) await t.api(`/api/worker/art-image?jobId=${second.id}&id=${i.id}`, { method: 'POST', body: new Uint8Array(png(i.n)) })
  await t.settle('succeeded', { stopped: '' })
  d = (await t.call(`/batches/${id}`)).body
  assert.equal(d.status, 'done', 'le controle n\'a lieu qu\'une fois')
  assert.match(d.message, /1 image\(s\) n'ont pas pu/)
  assert.equal((await t.api(`/api/worker/art?jobId=${second.id}`)).status, 403, 'tache finie : plus d\'acces')
})

test('interruptions : limite atteinte puis reprise, Worker deconnecte relance seul, arret garde les images', async () => {
  const t = await setup()
  const id = await t.create()
  await t.settle('succeeded', { analysis, briefs: [1, 2, 3, 4].map((n) => brief(n)) })
  const first = t.start()
  const one = (await (await t.api(`/api/worker/art?jobId=${first.id}`)).json() as any).images[0]
  await t.api(`/api/worker/art-image?jobId=${first.id}&id=${one.id}`, { method: 'POST', body: new Uint8Array(png()) })
  await t.settle('succeeded', { stopped: "La limite d'usage de Codex est atteinte" })
  let d = (await t.call(`/batches/${id}`)).body
  assert.equal(d.status, 'failed')
  assert.match(d.message, /limite.*3 image\(s\) restante/)
  assert.equal((await t.call(`/batches/${id}/resume`, {})).status, 200)
  const again = t.job()
  await t.settle('failed', undefined, "Le Worker « pc » s'est deconnecte pendant l'execution de la tache.")
  assert.notEqual(t.job().id, again.id, 'relance sans intervention')
  assert.equal((await t.call(`/batches/${id}`)).body.status, 'rendering')
  for (let i = 0; i < 3; i++) await t.settle('failed', undefined, 'Le Host a redemarre pendant la tache.')
  assert.equal((await t.call(`/batches/${id}`)).body.status, 'failed', 'pas de relance sans fin')
  await t.call(`/batches/${id}/resume`, {})
  assert.equal((await t.call(`/batches/${id}/resume`, {})).status, 409)
  await t.call(`/batches/${id}/cancel`, {})
  d = (await t.call(`/batches/${id}`)).body
  assert.equal(d.status, 'cancelled')
  assert.equal(d.images.filter((i: any) => i.status === 'ready').length, 1)
  assert.equal(t.job().status, 'cancelled')
})

test('collecte en echec : message clair, reprise possible ; demandes invalides refusees', async () => {
  const o: { fail?: string } = { fail: 'Roblox repond 503' }
  const t = await setup(o)
  const id = await t.create()
  assert.match((await t.call(`/batches/${id}`)).body.message, /Collecte impossible : Roblox repond 503/)
  o.fail = undefined
  await t.call(`/batches/${id}/resume`, {})
  await until(async () => (await t.call(`/batches/${id}`)).body.status === 'planning')
  for (const bad of [{ count: 0 }, { count: 51 }, { count: 2.5 }, { kind: 'video' }, { genre: ' ' }, { links: 'https://evil.com/games/1' }]) assert.equal((await t.call('/batches', { kind: 'icon', genre: 'RPG', count: 5, ...bad })).status, 400, JSON.stringify(bad))
  assert.equal((await t.call('/batches', { kind: 'icon', genre: 'RPG', count: 5 }, {})).status, 403, 'jeton CSRF exige')
})

test('comme celle-ci : nouveau lot autour de l image, sans nouvelle collecte ; favoris, ecartees, bibliotheque, suppression des fichiers', async () => {
  const t = await setup()
  const id = await t.create({ count: 1 })
  await t.settle('succeeded', { analysis, briefs: [brief(1)] })
  const j = t.start()
  const image = (await t.call(`/batches/${id}`)).body.images[0]
  assert.equal((await t.call(`/images/${image.id}/more`, { count: 3 })).status, 409, 'pas encore generee')
  await t.api(`/api/worker/art-image?jobId=${j.id}&id=${image.id}`, { method: 'POST', body: new Uint8Array(png()) })
  await t.settle('succeeded', { stopped: '' })
  assert.equal((await t.call(`/batches/${id}`)).body.status, 'done', 'trop peu d\'images pour un controle')

  const more = (await t.call(`/images/${image.id}/more`, { count: 3, note: 'la nuit' })).body.id
  const plan = t.start()
  const input = await (await t.api(`/api/worker/art?jobId=${plan.id}`)).json() as any
  assert.deepEqual([input.seed.image, input.seed.brief.subject, input.note, input.freeShares, input.analysis.fantasies.length, input.refs.length], [image.id, 'objet-1', 'la nuit', null, 2, 2])
  assert.equal((await t.api(`/api/worker/art-file?jobId=${plan.id}&key=art:${image.id}`)).status, 200)

  await t.call(`/images/${image.id}/mark`, { rejected: true })
  await t.call(`/images/${image.id}/mark`, { favorite: true })
  const d = (await t.call(`/batches/${id}`)).body.images[0]
  assert.deepEqual([d.favorite, d.rejected], [true, ''], 'un favori n\'est plus ecarte')
  assert.equal((await t.call(`/images/${image.id}/library`, { name: 'Brief 1.png' })).status, 200)
  assert.equal((t.c.db.prepare('SELECT COUNT(*) AS n FROM library_images').get() as any).n, 1)
  const file = await t.call(`/files/${image.id}`)
  assert.match(file.res.headers.get('content-security-policy')!, /sandbox/)

  await t.call(`/batches/${id}/delete`, {}); await t.call(`/batches/${more}/delete`, {})
  assert.deepEqual(readdirSync(join(config.dataDir, 'art')).filter((f) => f === image.id), [])
  assert.equal((await t.call(`/files/${image.id}`)).status, 404)
})

test('elements du jeu : captures, bibliotheque et boards ; jamais ceux d un autre ; fichiers orphelins nettoyes', async () => {
  const t = await setup()
  const up = (body: BodyInit, name = 'Ma capture.png') => t.c.app.request(`${ORIGIN}/projects/${t.project.id}/art/assets/upload?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: t.c.getCookie(), 'x-csrf': t.csrf }, body })
  assert.equal((await up(new Uint8Array(png(5)))).status, 200)
  assert.equal((await up('<svg/>')).status, 400)
  const root = rootBoard(t.c.db, t.project.id, 'Mon jeu')
  createItem(t.c.db, t.user.id, t.project.id, root.id, { kind: 'note', text: 'Le joueur eleve des dragons.', x: 0, y: 0 })
  assert.equal((await t.call('/assets', { source: 'library', ref: 'b'.repeat(32) })).status, 404)
  const { elements } = (await t.call('/elements')).body
  assert.deepEqual(elements.map((e: any) => e.name), ['Ma capture'])
  assert.equal((await t.call(`/elements/${elements[0].key.replace(':', '/')}`)).status, 200)

  const id = await t.create()
  const plan = t.start()
  const input = await (await t.api(`/api/worker/art?jobId=${plan.id}`)).json() as any
  assert.match(input.context, /eleve des dragons/)
  assert.equal((await t.api(`/api/worker/art-file?jobId=${plan.id}&key=${elements[0].key}`)).status, 200)
  assert.equal((await t.api(`/api/worker/art?jobId=${plan.id}`, {}, 'faux')).status, 403)
  const other = createWorker(t.c.db, t.user.id, 'autre', null)
  assert.equal((await t.api(`/api/worker/art?jobId=${plan.id}`, {}, other.token)).status, 403, 'la tache d\'un autre Worker')

  // un autre utilisateur ne voit rien
  const stranger = Number(t.c.db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('x@y.z', 'x', 1)").run().lastInsertRowid)
  const theirs = createProject(t.c.db, stranger, { name: 'Autre', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  assert.equal((await t.c.call('GET', `/projects/${theirs.id}/art/batches`)).res.status, 404)
  assert.ok(getProject(t.c.db, t.user.id, theirs.id) === undefined)

  const page = await t.c.call('GET', `/projects/${t.project.id}/art`)
  assert.match(page.text, /Thumbnails \/ Icons/)
  assert.match(page.text, /<option value="Tycoon"/)

  const ref = (await t.call(`/batches/${id}`)).body.refs[0].id
  assert.ok(existsSync(join(config.dataDir, 'art', ref)))
  t.c.db.prepare('DELETE FROM projects WHERE id = ?').run(t.project.id)
  sweepArt(t.c.db)
  assert.ok(!existsSync(join(config.dataDir, 'art', ref)))
})
