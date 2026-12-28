import assert from 'node:assert/strict'
import { test } from 'node:test'
import { saveConnection } from '../src/github-connection.ts'
import { addExperience, createProject } from '../src/projects.ts'
import { createWorker, finishJob, markJobRunning } from '../src/workers.ts'
import { fakeGithub } from './fake-github.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

const R = 'acme/jeu', V = 'src/Prix.variables.ts', X = 'src/Autre.variables.ts'
const FILES = { [V]: 'export const PRICE = 10;\n', [X]: 'export const SPEED = 5;\n', 'src/main.ts': 'print("a");\n' }

async function setup(o: { protect?: string[] } = {}) {
  const gh = fakeGithub({ repos: [{ full_name: R, default_branch: 'master', branches: ['master'] }], git: { [R]: FILES }, protect: o.protect })
  const c = client({ githubFor: gh.githubFor })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  saveConnection(c.db, userId, 'acme', 'ghp_x')
  const project = createProject(c.db, userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: R, robloxAccountId: null })
  assert.ok(addExperience(c.db, project.id, { kind: 'dev', universeId: 1, placeId: 2 }).ok)
  const base = `/projects/${project.id}/balancing`
  const request = async (path: string, body?: unknown, token = csrf) => {
    const res = await c.app.request(`${ORIGIN}${base}${path}`, { method: body ? 'POST' : 'GET', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), 'x-csrf': token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json()) as Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  await request('/branch', {})
  const price = (value: number, old: string) => request('/save', { edits: [{ op: 'set', table: `${V}#`, row: 'PRICE', col: 'value', value, old }] })
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const jobs = (kind: string) => c.db.prepare('SELECT id, payload_json FROM jobs WHERE kind = ? ORDER BY id').all(kind).map((j) => ({ id: Number(j.id), payload: JSON.parse(String(j.payload_json)) as Record<string, any> })) // eslint-disable-line @typescript-eslint/no-explicit-any
  const finish = (id: number, status: 'succeeded' | 'failed', error?: string) => { markJobRunning(c.db, id, w.id); finishJob(c.db, id, status, status === 'succeeded' ? {} : undefined, error) }
  return { c, gh, userId, project, request, price, jobs, finish }
}

test('recuperer : balancing rejoint la branche principale, ou la fusionne quand il y a des reglages', async () => {
  const t = await setup()
  let s = (await t.request('/sync')).body
  assert.deepEqual([s.base, s.ahead, s.behind, s.resolve, s.check], ['master', 0, 0, null, null])
  assert.deepEqual((await t.request('/pull', {})).body, { pulled: 0, conflict: false })
  t.gh.push(R, 'master', { 'src/main.ts': 'print("b");\n' })
  assert.equal((await t.request('/sync')).body.behind, 1)
  assert.equal((await t.request('/pull', {}, 'faux')).status, 403)
  assert.deepEqual((await t.request('/pull', {})).body, { pulled: 1, conflict: false })
  assert.equal(t.gh.head(R, 'balancing'), t.gh.head(R, 'master'), 'sans reglage en attente : pas de commit de fusion')

  assert.equal((await t.price(12, '10')).status, 200)
  t.gh.push(R, 'master', { [X]: 'export const SPEED = 6;\n' })
  assert.deepEqual((await t.request('/pull', {})).body, { pulled: 1, conflict: false })
  assert.deepEqual([t.gh.branch(R, 'balancing')![V], t.gh.branch(R, 'balancing')![X]], ['export const PRICE = 12;\n', 'export const SPEED = 6;\n'])
  assert.equal(t.gh.branch(R, 'master')![V], FILES[V], 'la branche principale ne bouge pas')
  s = (await t.request('/sync')).body
  assert.deepEqual([s.behind, s.files.map((f: { name: string }) => f.name)], [0, [V]])
})

test('publier : a jour, compile, puis un commit de fusion au contenu exact ; les deux branches repartent du meme point', async () => {
  const t = await setup()
  await t.price(12, '10')
  t.gh.push(R, 'master', { 'src/main.ts': 'print("b");\n' })
  let s = (await t.request('/sync')).body
  assert.match((await t.request('/push', { head: s.head })).body.error, /master a avance/)
  await t.request('/pull', {})
  assert.match((await t.request('/push', { head: s.head })).body.error, /a change depuis/, 'l\'utilisateur doit voir ce qu\'il publie')
  s = (await t.request('/sync')).body
  assert.match((await t.request('/push', { head: s.head })).body.error, /compilation n'a pas ete verifiee/)

  const k = await t.request('/check', { head: s.head })
  assert.equal(k.body.check.status, 'queued')
  await t.request('/check', { head: s.head })
  assert.equal(t.jobs('place.build').length, 1, 'une verification en cours est reprise')
  const job = t.jobs('place.build')[0]
  assert.deepEqual([job.payload.branch, job.payload.check, job.payload.slots, job.payload.target], ['balancing', s.head, [''], undefined])
  t.finish(job.id, 'failed', 'error TS2322')
  assert.deepEqual((await t.request(`/check?head=${s.head}`)).body.check, { id: job.id, status: 'failed', error: 'error TS2322' })
  assert.equal((await t.request('/push', { head: s.head })).status, 409)
  await t.request('/check', { head: s.head })
  t.finish(t.jobs('place.build')[1].id, 'succeeded')

  const before = t.gh.head(R, 'master')
  const r = await t.request('/push', { head: s.head })
  assert.deepEqual([r.status, r.body.base], [200, 'master'])
  assert.deepEqual(t.gh.branch(R, 'master'), t.gh.branch(R, 'balancing'))
  assert.equal(t.gh.branch(R, 'master')![V], 'export const PRICE = 12;\n')
  const commit = t.gh.commits.at(-1)!
  assert.deepEqual(commit.parents, [before, s.head], 'vrai commit de fusion')
  assert.match(commit.message, /^Balancing : publie sur master\n\n- Balancing : Prix\.variables/)
  assert.equal(t.gh.head(R, 'balancing'), t.gh.head(R, 'master'))
  const build = t.jobs('place.build').at(-1)!
  assert.deepEqual([r.body.build, build.id, build.payload.branch, build.payload.check], [build.id, build.id, undefined, undefined], 'DEVELOP est reconstruite depuis la branche principale')
  s = (await t.request('/sync')).body
  assert.deepEqual([s.ahead, s.behind], [0, 0])
  assert.match((await t.request('/push', { head: s.head, force: true })).body.error, /Rien a publier/)
})

test('publier : sans verification sur demande explicite ; branche protegee, rien ne change', async () => {
  const t = await setup({ protect: [`${R}:master`] })
  await t.price(12, '10')
  const s = (await t.request('/sync')).body
  const r = await t.request('/push', { head: s.head, force: true })
  assert.equal(r.status, 409)
  assert.match(r.body.error, /GitHub refuse d'ecrire sur master.*Protected branch/)
  assert.equal(t.gh.branch(R, 'master')![V], FILES[V])
  assert.equal(t.gh.head(R, 'balancing'), s.head)
  assert.equal(t.jobs('place.build').length, 0)
  const free = await setup()
  await free.price(12, '10')
  assert.equal((await free.request('/push', { head: (await free.request('/sync')).body.head, force: true })).status, 200)
})

test('conflit : rien ne change, un agent part de balancing, son resultat est applique sur demande', async () => {
  const t = await setup()
  await t.price(12, '10')
  assert.equal((await t.request('/resolve', {})).status, 409, 'rien a recuperer : pas d\'agent')
  t.gh.push(R, 'master', { [V]: 'export const BASE_PRICE = 10;\n' })
  const head = t.gh.head(R, 'balancing')
  assert.deepEqual((await t.request('/pull', {})).body, { pulled: 0, conflict: true })
  assert.equal(t.gh.head(R, 'balancing'), head)

  const { chatId } = (await t.request('/resolve', {})).body
  assert.equal((await t.request('/resolve', {})).body.chatId, chatId, 'un seul agent par conflit')
  const [ai] = t.jobs('ai.chat')
  assert.equal(t.jobs('ai.chat').length, 1)
  const branch = ai.payload.project.branch as string
  assert.deepEqual([ai.payload.chatId, ai.payload.project.base, ai.payload.checkMode], [chatId, 'balancing', false])
  assert.match(ai.payload.prompt, /sync_main[\s\S]*master/)
  assert.deepEqual((await t.request('/sync')).body.resolve, { chatId, title: 'Balancing : conflits avec master', state: 'queued', ready: false })
  assert.match((await t.request('/resolve/apply', { chatId })).body.error, /pas encore fini/)

  t.gh.fork(R, branch, 'balancing')
  t.gh.mergeInto(R, branch, 'master', { [V]: 'export const BASE_PRICE = 12;\n' })
  t.c.db.prepare('UPDATE chats SET branch_open = 1 WHERE id = ?').run(chatId)
  t.finish(ai.id, 'succeeded')
  // le resultat ne part jamais sur la branche principale depuis le chat
  const merge = await t.c.call('GET', `/projects/${t.project.id}/chats/${chatId}/merge`)
  assert.match(JSON.parse(merge.text).blockers[0], /onglet Balancing/)
  assert.match((await t.c.call('GET', `/projects/${t.project.id}/chats/${chatId}`)).text, /data-merge [^>]*hidden>/, 'pas de « Merger dans main » dans ce chat')
  assert.equal((await t.request('/sync')).body.resolve.ready, true)
  assert.equal((await t.request('/resolve/apply', { chatId: chatId + 1 })).status, 409)
  // un reglage fait entre-temps dans un autre fichier est garde
  await t.request('/save', { edits: [{ op: 'set', table: `${X}#`, row: 'SPEED', col: 'value', value: 9, old: '5' }] })
  assert.deepEqual((await t.request('/resolve/apply', { chatId })).body, { pulled: 1, conflict: false })
  assert.deepEqual([t.gh.branch(R, 'balancing')![V], t.gh.branch(R, 'balancing')![X]], ['export const BASE_PRICE = 12;\n', 'export const SPEED = 9;\n'])
  const s = (await t.request('/sync')).body
  assert.deepEqual([s.behind, s.resolve], [0, null])
  t.gh.push(R, 'master', { 'src/main.ts': 'print("c");\n' })
  assert.equal((await t.request('/sync')).body.resolve, null, 'l\'ancien chat ne concerne pas les commits suivants')
})
