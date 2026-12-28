import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChat, getChat, nextBranch } from '../src/chats.ts'
import { saveConnection } from '../src/github-connection.ts'
import { addExperience, createProject } from '../src/projects.ts'
import { fakeGithub } from './fake-github.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'

const SHA = 'a'.repeat(40)
const commitOf = (sha: string, message: string) => ({ sha, commit: { message } })

// Projet « acme/jeu » (branche principale main) et un chat dont la branche est ouverte ; GitHub connecte sauf `noToken`.
async function setup(o: { compare?: NonNullable<Parameters<typeof fakeGithub>[0]>['compare']; mergeStatus?: number; noToken?: boolean; branchOpen?: boolean } = {}) {
  const gh = fakeGithub({ repos: [{ full_name: 'acme/jeu', default_branch: 'main', branches: ['main'] }], compare: o.compare, mergeStatus: o.mergeStatus })
  const c = client({ githubFor: gh.githubFor })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  if (!o.noToken) saveConnection(c.db, userId, 'acme', 'ghp_merge_token')
  const project = createProject(c.db, userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: 'acme/jeu', robloxAccountId: null })
  const chat = createChat(c.db, project.id, 'Inventaire')
  if (o.branchOpen !== false) c.db.prepare('UPDATE chats SET branch_open = 1 WHERE id = ?').run(chat.id)
  const url = `/projects/${project.id}/chats/${chat.id}`
  const preview = async () => { const r = await c.call('GET', `${url}/merge`, undefined, { accept: 'application/json' }); return { status: r.res.status, j: JSON.parse(r.text) } }
  const merge = async (body: Record<string, string>) => { const r = await c.call('POST', `${url}/merge`, { csrf, ...body }, { accept: 'application/json' }); return { status: r.res.status, j: JSON.parse(r.text) } }
  return { c, gh, csrf, project, chat, url, preview, merge }
}

const ahead = (branch: string, extra: Partial<{ behind_by: number; files: { filename: string; status: string; additions: number; deletions: number }[] }> = {}) => ({
  [`acme/jeu main...${branch}`]: {
    ahead_by: 2, behind_by: extra.behind_by ?? 0,
    commits: [commitOf('b'.repeat(40), 'Ajoute l inventaire\n\ndetails'), commitOf(SHA, 'Modifications de la conversation IA')],
    files: extra.files ?? [{ filename: 'src/inventory.luau', status: 'added', additions: 40, deletions: 0 }],
  },
})

test('nextBranch : -v2, -v3…', () => {
  assert.equal(nextBranch('ai/chat-3-inventaire'), 'ai/chat-3-inventaire-v2')
  assert.equal(nextBranch('ai/chat-3-inventaire-v2'), 'ai/chat-3-inventaire-v3')
  assert.equal(nextBranch('ai/chat-3-inventaire-v9'), 'ai/chat-3-inventaire-v10')
})

test('apercu : commits, fichiers, tete ; fichiers suspects signales', async () => {
  const branch = 'ai/chat-1-inventaire'
  const t = await setup({ compare: ahead(branch, { files: [{ filename: 'src/a.luau', status: 'modified', additions: 3, deletions: 1 }, { filename: 'yarn.lock', status: 'modified', additions: 900, deletions: 850 }] }) })
  assert.equal(t.chat.branch, branch)
  const p = await t.preview()
  assert.equal(p.status, 200)
  assert.deepEqual([p.j.base, p.j.branch, p.j.ahead, p.j.behind, p.j.headSha], ['main', branch, 2, 0, SHA])
  assert.deepEqual(p.j.blockers, [])
  assert.equal(p.j.files.length, 2)
  assert.match(p.j.warnings[0], /yarn\.lock/)
  assert.ok(!JSON.stringify(p.j).includes('ghp_merge_token'))
})

test('blocages : pas de GitHub, branche fermee, en retard sur main (synchronisation proposee), rien a fusionner', async () => {
  const branch = 'ai/chat-1-inventaire'
  let t = await setup({ noToken: true, compare: ahead(branch) })
  assert.match((await t.preview()).j.blockers[0], /Connecte ton compte GitHub/)

  t = await setup({ branchOpen: false, compare: ahead(branch) })
  assert.match((await t.preview()).j.blockers[0], /pas encore ouvert/)
  assert.equal((await t.c.call('GET', t.url)).text.includes('data-merge title') && /data-merge[^>]*hidden/.test((await t.c.call('GET', t.url)).text), true, 'bouton cache tant que la branche est fermee')

  t = await setup({ compare: ahead(branch, { behind_by: 3 }) })
  const late = await t.preview()
  assert.equal(late.j.behindBlocker, true)
  assert.match(late.j.blockers[0], /3 commit\(s\) de retard sur main/)
  const refused = await t.merge({ sha: SHA, squash: '1' })
  assert.equal(refused.status, 409)
  assert.equal(t.gh.pulls.length, 0, 'aucune PR creee')

  t = await setup({ compare: { [`acme/jeu main...${branch}`]: { ahead_by: 0, behind_by: 0, commits: [], files: [] } } })
  assert.match((await t.preview()).j.blockers[0], /n'apporte rien/)

  t = await setup({ compare: {} })
  assert.match((await t.preview()).j.blockers[0], /pas \(encore\) sur GitHub/)
})

test('squash (par defaut) : PR creee puis fusionnee avec la tete vue ; le prochain tour repart d une nouvelle branche', async () => {
  const branch = 'ai/chat-1-inventaire'
  const t = await setup({ compare: ahead(branch) })
  // tete differente de l'apercu : refus, rien n'est fusionne
  const stale = await t.merge({ sha: 'c'.repeat(40), squash: '1' })
  assert.equal(stale.status, 409)
  assert.match(stale.j.error, /a change/)
  assert.equal((await t.merge({ sha: 'pas-un-sha', squash: '1' })).status, 400)

  const r = await t.merge({ sha: SHA, squash: '1' })
  assert.equal(r.status, 200)
  assert.deepEqual([r.j.ok, r.j.method, r.j.pr.number], [true, 'squash', 1])
  const pr = t.gh.pulls[0]
  assert.deepEqual([pr.head, pr.base, pr.title, pr.open], [branch, 'main', 'Inventaire', false])
  assert.match(pr.body, /- Ajoute l inventaire/)
  assert.deepEqual([pr.merge!.merge_method, pr.merge!.sha, pr.merge!.commit_title], ['squash', SHA, 'Inventaire (#1)'])
  const after = getChat(t.c.db, t.project.id, t.chat.id)!
  assert.deepEqual([after.merged_pr, after.merged_method, after.branch_open, after.branch], [1, 'squash', false, `${branch}-v2`])
  const page = (await t.c.call('GET', t.url)).text
  assert.match(page, /Merge · PR #1/)
  // une fois fusionnee (branche refermee) : plus rien a fusionner
  assert.match((await t.preview()).j.blockers[0], /deja ete fusionnee \(PR #1\)/)
})

test('case Squash decochee : merge commit, la branche reste ouverte ; une PR deja ouverte est reutilisee', async () => {
  const branch = 'ai/chat-1-inventaire'
  const t = await setup({ compare: ahead(branch) })
  t.gh.pulls.push({ repo: 'acme/jeu', number: 7, url: 'https://github.com/acme/jeu/pull/7', open: true, head: branch, base: 'main', title: 'x', body: '', merge: null })
  const r = await t.merge({ sha: SHA, squash: '0' })
  assert.equal(r.status, 200)
  assert.deepEqual([r.j.method, r.j.pr.number, t.gh.pulls.length], ['merge', 7, 1])
  assert.deepEqual([t.gh.pulls[0].merge!.merge_method, t.gh.pulls[0].merge!.commit_title], ['merge', undefined])
  const after = getChat(t.c.db, t.project.id, t.chat.id)!
  assert.deepEqual([after.merged_pr, after.merged_method, after.branch_open, after.branch], [7, 'merge', true, branch])
})

test('GitHub refuse la fusion (branche protegee) : message clair, PR laissee ouverte, chat inchange', async () => {
  const branch = 'ai/chat-1-inventaire'
  const t = await setup({ compare: ahead(branch), mergeStatus: 405 })
  const r = await t.merge({ sha: SHA, squash: '1' })
  assert.equal(r.status, 409)
  assert.match(r.j.error, /GitHub refuse la fusion/)
  assert.equal(r.j.pr.number, 1)
  assert.equal(t.gh.pulls[0].open, true)
  const after = getChat(t.c.db, t.project.id, t.chat.id)!
  assert.deepEqual([after.merged_pr, after.branch_open, after.branch], [null, true, branch])
})

test('les routes de fusion exigent le jeton CSRF', async () => {
  const t = await setup({ compare: ahead('ai/chat-1-inventaire') })
  const r = await t.c.call('POST', `${t.url}/merge`, { sha: SHA, squash: '1' }, { accept: 'application/json' })
  assert.equal(r.res.status, 403)
  assert.equal(t.gh.pulls.length, 0)
})

test('apres la fusion : construction de DEVELOP lancee (code + 3D) si le projet a une place DEVELOP, sinon rien', async () => {
  const branch = 'ai/chat-1-inventaire'
  let t = await setup({ compare: ahead(branch) })
  let r = await t.merge({ sha: SHA, squash: '1' })
  assert.equal(r.status, 200)
  assert.equal(r.j.build, null, 'pas de place DEVELOP : rien a construire')

  t = await setup({ compare: ahead(branch) })
  addExperience(t.c.db, t.project.id, { kind: 'dev', universeId: 1, placeId: 9100000002 })
  r = await t.merge({ sha: SHA, squash: '1' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.j.build.slots, ['DEVELOP'])
  const job = t.c.db.prepare('SELECT kind, payload_json FROM jobs WHERE id = ?').get(r.j.build.jobId) as { kind: string; payload_json: string }
  assert.equal(job.kind, 'place.build')
  assert.deepEqual(JSON.parse(job.payload_json), { projectId: t.project.id, project: t.project.slug, url: 'https://github.com/acme/jeu.git', slots: [''], reason: 'Apres la fusion de la PR #1' })
})
