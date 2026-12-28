import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChat } from '../src/chats.ts'
import { saveConnection } from '../src/github-connection.ts'
import { leaseOfChat, reserveBench, setLeaseState } from '../src/place-leases.ts'
import { createProject } from '../src/projects.ts'
import type { RobloxClient } from '../src/roblox.ts'
import { fakeGithub } from './fake-github.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { fakeRogit } from './fake-rogit.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

const SHA = 'a'.repeat(40)

// Projet sans emplacements (depot RoGit « p<id> »), un chat ; `code` : la branche git apporte des commits ; `three` : sa branche RoGit en apporte.
async function setup(o: { code?: boolean; three?: boolean; behind?: boolean; rogitOn?: boolean; roblox?: RobloxClient } = {}) {
  const branch = 'ai/chat-1-maison'
  const gh = fakeGithub({
    repos: [{ full_name: 'acme/jeu', default_branch: 'main', branches: ['main', branch] }],
    compare: o.code ? { [`acme/jeu main...${branch}`]: { ahead_by: 1, behind_by: 0, commits: [{ sha: SHA, commit: { message: 'Maison' } }], files: [{ filename: 'src/a.luau', status: 'added', additions: 1, deletions: 0 }] } }
      : { [`acme/jeu main...${branch}`]: { ahead_by: 0, behind_by: 0, commits: [], files: [] } },
  })
  const rg = fakeRogit()
  const c = client({ githubFor: gh.githubFor, rogit: rg.rogit, ...(o.roblox ? { roblox: o.roblox } : {}) })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  saveConnection(c.db, userId, 'acme', 'ghp_token')
  const project = createProject(c.db, userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: 'acme/jeu', robloxAccountId: null })
  const chat = createChat(c.db, project.id, 'Maison')
  c.db.prepare('UPDATE chats SET branch_open = ? WHERE id = ?').run(o.code ? 1 : 0, chat.id)
  const repo = `p${project.id}`
  if (o.rogitOn !== false) {
    const main = [{ hash: '0001main', data: 'map' }]
    const mine = [...main, ...(o.three ? [{ hash: '0002chat', data: 'map+maison' }] : [])]
    rg.repos.set(repo, new Map([['main', main], [`chat-${chat.id}`, mine]]))
    if (o.behind) main.push({ hash: '0003main', data: 'map+pont' })
    if (o.three) c.db.prepare('UPDATE chats SET three_d = 1 WHERE id = ?').run(chat.id)
  }
  const url = `/projects/${project.id}/chats/${chat.id}`
  const preview = async () => { const r = await c.call('GET', `${url}/merge`, undefined, { accept: 'application/json' }); return { status: r.res.status, j: JSON.parse(r.text) } }
  const merge = async (body: Record<string, string>) => { const r = await c.call('POST', `${url}/merge`, { csrf, ...body }, { accept: 'application/json' }); return { status: r.res.status, j: JSON.parse(r.text) } }
  return { c, gh, rg, project, chat, repo, url, preview, merge }
}

test('apercu : une partie code et une partie 3D, chacune « a fusionner » ou non', async () => {
  let t = await setup({ code: true, three: true })
  let p = (await t.preview()).j
  assert.equal(p.codeChanges, true)
  assert.equal(p.threeD.active, true)
  assert.equal(p.threeD.branch, `chat-${t.chat.id}`)
  assert.deepEqual(p.threeD.slots.map((s: { slot: null; ahead: number; behind: number }) => [s.slot, s.ahead, s.behind]), [[null, 1, 0]])
  assert.deepEqual(p.threeD.blockers, [])

  t = await setup({ code: false, three: true })
  p = (await t.preview()).j
  assert.equal(p.codeChanges, false, 'branche git fermee : rien a fusionner cote code')
  assert.equal(p.threeD.slots.length, 1)

  t = await setup({ code: true, three: false })
  p = (await t.preview()).j
  assert.deepEqual([p.codeChanges, p.threeD.active, p.threeD.slots.length], [true, true, 0])

  t = await setup({ code: true, rogitOn: false })
  assert.equal((await t.preview()).j.threeD.active, false)
})

test('bouton « Merger dans main » visible avec de la 3D a fusionner, meme sans branche git', async () => {
  const t = await setup({ code: false, three: true })
  const live = JSON.parse((await t.c.call('GET', `${t.url}/live`, undefined, { accept: 'application/json' })).text)
  assert.equal(live.canMerge, true)
  t.c.db.prepare('UPDATE chats SET three_d = 0 WHERE id = ?').run(t.chat.id)
  assert.equal(JSON.parse((await t.c.call('GET', `${t.url}/live`, undefined, { accept: 'application/json' })).text).canMerge, false)
})

test('fusion de la 3D seule : branche du chat -> main RoGit, code non touche', async () => {
  const t = await setup({ code: true, three: true })
  const r = await t.merge({ code: '0', threeD: '1' })
  assert.equal(r.status, 200, JSON.stringify(r.j))
  assert.deepEqual([r.j.code, r.j.threeD.slots.length, r.j.threeD.slots[0].slot], [false, 1, null])
  assert.ok(t.rg.log.includes(`merge ${t.repo} chat-${t.chat.id}->main {}`), 'seule la branche du chat entre dans main')
  assert.deepEqual(t.rg.repos.get(t.repo)!.get('main')!.map((c) => c.hash), ['0001main', '0002chat'])
  assert.equal(t.gh.pulls.length, 0, 'aucune pull request')
  assert.equal((t.c.db.prepare('SELECT three_d FROM chats WHERE id = ?').get(t.chat.id) as { three_d: number }).three_d, 0, 'plus rien a fusionner')
})

test('fusion du code et de la 3D ensemble', async () => {
  const t = await setup({ code: true, three: true })
  const r = await t.merge({ code: '1', threeD: '1', sha: SHA, squash: '1' })
  assert.equal(r.status, 200, JSON.stringify(r.j))
  assert.equal(r.j.code, true)
  assert.equal(r.j.pr.number, 1)
  assert.equal(r.j.threeD.slots.length, 1)
})

test('3D en retard sur main : refusee AVANT le code (rien n\'est fusionne), synchronisation a demander a l\'IA', async () => {
  const t = await setup({ code: true, three: true, behind: true })
  const p = (await t.preview()).j
  assert.equal(p.threeD.behindBlocker, true)
  assert.match(p.threeD.blockers[0], /DEVELOP \(main RoGit\) a 1 commit\(s\) que la branche du chat n'a pas/)
  const r = await t.merge({ code: '1', threeD: '1', sha: SHA, squash: '1' })
  assert.equal(r.status, 409)
  assert.equal(t.gh.pulls.length, 0, 'le code n\'a pas ete fusionne seul')
  assert.ok(!t.rg.log.some((l) => l.startsWith('merge ')))
  // le code seul reste possible
  assert.equal((await t.merge({ code: '1', threeD: '0', sha: SHA, squash: '1' })).status, 200)
})

test('rien de coche, ou 3D demandee sans 3D a fusionner : refuse', async () => {
  const t = await setup({ code: true, three: false })
  assert.equal((await t.merge({ code: '0', threeD: '0' })).status, 400)
  const r = await t.merge({ code: '0', threeD: '1' })
  assert.equal(r.status, 409)
  assert.match(r.j.error, /n'apporte aucune 3D/)
})

// --- place du chat en test : RoGit fait foi, la fusion ne relit pas la place ; elle la libere quand elle reussit ---------------------------
async function withPlace(o: { code?: boolean; three?: boolean } = {}) {
  let downloads = 0
  const t = await setup({ ...o, roblox: { ...fakeRoblox().client, async downloadPlace() { downloads++; return Buffer.from('map+maison+copies sans identifiant', 'latin1') } } })
  await connectRoblox(t.c)
  t.c.db.prepare('UPDATE projects SET roblox_account_id = (SELECT id FROM roblox_accounts LIMIT 1) WHERE id = ?').run(t.project.id)
  t.c.db.prepare("INSERT INTO experiences (project_id, kind, label, universe_id, place_id, created_at) VALUES (?, 'bench', 'Bench 1', 9200, 9100, 0)").run(t.project.id)
  assert.ok(reserveBench(t.c.db, t.project.id, t.chat.id, 'rogit'))
  setLeaseState(t.c.db, t.chat.id, 'testing')
  return { ...t, downloads: () => downloads, lease: () => leaseOfChat(t.c.db, t.chat.id) }
}
const commits = (t: { rg: { log: string[] } }) => t.rg.log.filter((l) => l.startsWith('commit '))

test('place en test differente de RoGit : ni relue ni commitee, la 3D de RoGit est fusionnee et la place liberee', async () => {
  const t = await withPlace({ code: true, three: true })
  const p = (await t.preview()).j
  assert.deepEqual([p.threeD.blockers, p.threeD.slots[0].ahead, p.place], [[], 1, { label: 'Bench 1', uncommitted: false }])
  assert.equal(t.lease()?.state, 'testing', 'l\'apercu ne libere rien')
  const r = await t.merge({ code: '1', threeD: '1', sha: SHA, squash: '1' })
  assert.equal(r.status, 200, JSON.stringify(r.j))
  assert.deepEqual([r.j.place.released, t.lease()], [true, undefined])
  assert.deepEqual([t.downloads(), commits(t)], [0, []])
  assert.equal(t.rg.repos.get(t.repo)!.get('main')!.at(-1)!.data, 'map+maison')
})

test('place en test sans rien a fusionner : pas de bouton « Merger dans main »', async () => {
  const t = await withPlace({ code: false, three: false })
  assert.equal(JSON.parse((await t.c.call('GET', `${t.url}/live`, undefined, { accept: 'application/json' })).text).canMerge, false)
})

test('code seul : la place est liberee aussi, la 3D de RoGit reste a fusionner', async () => {
  const t = await withPlace({ code: true, three: true })
  const r = await t.merge({ code: '1', threeD: '0', sha: SHA, squash: '1' })
  assert.equal(r.status, 200, JSON.stringify(r.j))
  assert.deepEqual([r.j.place.released, t.lease()], [true, undefined])
  assert.equal((await t.preview()).j.threeD.slots.length, 1)
  assert.equal(t.rg.repos.get(t.repo)!.get('main')!.length, 1)
})

test('fusion echouee (code change depuis l\'apercu) : la place reste au chat', async () => {
  const t = await withPlace({ code: true, three: true })
  assert.equal((await t.merge({ code: '1', threeD: '0', sha: 'b'.repeat(40), squash: '1' })).status, 409)
  assert.equal(t.lease()?.state, 'testing')
})

test('commit de la liberation echoue : 3D refusee, code seul accepte, place gardee (sa 3D n\'est que la)', async () => {
  const t = await withPlace({ code: true, three: true })
  setLeaseState(t.c.db, t.chat.id, 'testing', { uncommitted: true })
  const p = (await t.preview()).j
  assert.match(p.threeD.blockers[0], /« Bench 1 » n'a pas pu etre commitee dans RoGit/)
  assert.equal(p.place.uncommitted, true)
  assert.equal((await t.merge({ code: '1', threeD: '1', sha: SHA, squash: '1' })).status, 409)
  assert.equal(t.gh.pulls.length, 0)
  const r = await t.merge({ code: '1', threeD: '0', sha: SHA, squash: '1' })
  assert.equal(r.status, 200)
  assert.deepEqual([r.j.place.released, t.lease()?.state], [false, 'testing'])
})

test('place reprise par l\'IA (en travail) : pas liberee, la 3D attend', async () => {
  const t = await withPlace({ code: true, three: true })
  setLeaseState(t.c.db, t.chat.id, 'working')
  const p = (await t.preview()).j
  assert.equal(p.place, null)
  assert.match(p.threeD.blockers[0], /travaille encore sur la place de test « Bench 1 »/)
  assert.equal((await t.merge({ code: '1', threeD: '0', sha: SHA, squash: '1' })).status, 200)
  assert.equal(t.lease()?.state, 'working')
})
