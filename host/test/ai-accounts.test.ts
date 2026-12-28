import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { startWorker, type RunningWorker } from '../../worker/src/worker.ts'
import type { JobHandler } from '../../worker/src/jobs.ts'
import { ACCOUNTS_CAP, codexAccountCap, listAiAccounts, readSecret, saveUsage, usageOf, workerScope } from '../src/ai-accounts.ts'
import { createChat, getChat, listMessages } from '../src/chats.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, getJob, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

const TOKEN = 'sk-ant-oat01-' + 'faux_jeton-de-test'.repeat(3)
const OPENAI = 'sk-proj-' + 'fausse-cle'.repeat(4)

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/account')).text)
  const userId = c.db.prepare('SELECT id FROM users').get()!.id as number
  const post = (path: string, body: Record<string, string> = {}) => c.call('POST', `/account/ai-accounts${path}`, { csrf, ...body })
  const page = async () => (await c.call('GET', '/account')).text
  const add = async (label: string, body: Record<string, string> = { provider: 'claude', secret: TOKEN }) => {
    const r = await post('', { label, ...body })
    assert.equal(r.res.status, 303, r.text)
    return listAiAccounts(c.db, userId).find((a) => a.label === label)!
  }
  return { c, csrf, userId, post, page, add }
}

test('ajouter, renommer, activer, remplacer et supprimer un compte ; le secret ne ressort jamais', async () => {
  const t = await setup()
  assert.match(await t.page(), /Comptes IA[\s\S]*Compte du PC <span class="pill ok">Par defaut/)
  const a = await t.add('Perso')
  assert.deepEqual([a.kind, a.hint, a.provider], ['oauth_token', TOKEN.slice(-4), 'claude'])
  const html = await t.page()
  assert.ok(html.includes('Perso') && !html.includes(TOKEN))
  assert.equal((await t.post('', { provider: 'claude', label: 'Perso', secret: TOKEN })).res.status, 400, 'nom deja pris')
  assert.equal((await t.post('', { provider: 'claude', label: 'Autre', secret: OPENAI })).res.status, 400, 'cle d\'une autre IA')
  assert.equal((await t.post('', { provider: 'gemini', label: 'Autre', secret: TOKEN })).res.status, 400)
  assert.equal((await t.post(`/${a.id}/rename`, { label: '<b>Studio</b>' })).res.status, 303)
  assert.ok((await t.page()).includes('&lt;b&gt;Studio'))
  assert.equal((await t.post('/active', { provider: 'codex', id: String(a.id) })).res.status, 400, 'compte Claude pour Codex')
  assert.equal((await t.post('/active', { provider: 'claude', id: String(a.id) })).res.status, 303)
  assert.equal((await t.post(`/${a.id}/secret`, { secret: 'sk-ant-api03-' + 'x'.repeat(30) })).res.status, 303)
  assert.equal(listAiAccounts(t.c.db, t.userId)[0].kind, 'api_key')
  assert.equal((await t.post(`/${a.id}/delete`)).res.status, 303)
  assert.equal(t.c.db.prepare('SELECT COUNT(*) AS n FROM ai_active').get()!.n, 0, 'retour au compte du PC')
  assert.equal((await t.c.call('POST', '/account/ai-accounts', { provider: 'claude', label: 'x', secret: TOKEN })).res.status, 403, 'sans jeton CSRF')
})

test('lecture de ce que l\'utilisateur colle : retours a la ligne du terminal, mauvaise cle', () => {
  assert.deepEqual(readSecret('claude', ` ${TOKEN.slice(0, 20)}\r\n${TOKEN.slice(20)} `), { kind: 'oauth_token', secret: TOKEN })
  assert.deepEqual(readSecret('codex', OPENAI), { kind: 'api_key', secret: OPENAI })
  for (const [p, s] of [['codex', TOKEN], ['claude', OPENAI], ['claude', ''], ['claude', 'sk-ant-oat01-é'.padEnd(40, 'a')]] as const) assert.ok('error' in readSecret(p, s), s)
})

test('secret : seulement au Worker qui execute la tache, pour le compte de cette tache, et chiffre en base', async () => {
  const t = await setup()
  const a = await t.add('Perso')
  const w1 = createWorker(t.c.db, t.userId, 'PC', null); const w2 = createWorker(t.c.db, t.userId, 'Autre', null)
  assert.ok(w1.ok && w2.ok)
  const server = serve({ fetch: t.c.app.fetch, port: 0, hostname: '127.0.0.1' })
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const get = async (token: string, jobId: number, provider = 'claude', headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/api/worker/ai-credential?jobId=${jobId}&provider=${provider}`, { headers: { authorization: `Bearer ${token}`, ...headers } })
    return { status: r.status, body: (await r.json()) as Record<string, unknown> }
  }
  try {
    await t.post('/active', { provider: 'claude', id: String(a.id) })
    const jobId = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: 1, accounts: { claude: { id: a.id, label: 'Perso' }, codex: { id: null, label: 'Compte du PC' } } })
    assert.equal((await get(w1.token, jobId)).status, 403, 'pas encore en cours')
    markJobRunning(t.c.db, jobId, w1.id)
    assert.equal((await get(w1.token, jobId)).body.secret, TOKEN)
    assert.deepEqual((await get(w1.token, jobId, 'codex')).body, { id: null, label: 'Compte du PC' })
    assert.equal((await get(w2.token, jobId)).status, 403, 'autre Worker')
    assert.equal((await get('rpmw_faux', jobId)).status, 403)
    const remote = await get(w1.token, jobId, 'claude', { 'x-forwarded-for': '203.0.113.9' })
    assert.deepEqual([remote.status, 'secret' in remote.body], [403, false], 'reseau non chiffre')
    // autre sorte de tache : jamais de secret
    const other = t.c.hub.enqueue(t.userId, 'echo', { accounts: { claude: { id: a.id, label: 'Perso' } } })
    markJobRunning(t.c.db, other, w1.id)
    assert.equal((await get(w1.token, other)).status, 403)
    // la tache garde SON compte, meme si l'utilisateur en change pendant la reponse
    await t.post('/active', { provider: 'claude', id: '' })
    assert.equal((await get(w1.token, jobId)).body.secret, TOKEN)
    await t.post(`/${a.id}/delete`)
    assert.equal((await get(w1.token, jobId)).status, 409, 'supprime : refuse, sans se rabattre sur un autre')
    await t.add('Encore')
    for (const { name } of t.c.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
      assert.ok(!JSON.stringify(t.c.db.prepare(`SELECT * FROM "${name}"`).all()).includes(TOKEN), `en clair dans ${name}`)
    }
    assert.ok(!(await t.c.call('GET', `/jobs/${jobId}`)).text.includes(TOKEN))
  } finally { server.close() }
})

test('utilisation : releve verifie, couleurs, remise a zero, cout d\'une cle API', async () => {
  const t = await setup()
  const w = createWorker(t.c.db, t.userId, 'PC', null)
  assert.ok(w.ok)
  const key = await t.add('Cle', { provider: 'claude', secret: 'sk-ant-api03-' + 'x'.repeat(30) })
  const send = async (accounts: unknown, body: Record<string, unknown>) => {
    const jobId = t.c.hub.enqueue(t.userId, 'ai.chat', { accounts })
    markJobRunning(t.c.db, jobId, w.id)
    return t.c.app.request(ORIGIN + '/api/worker/ai-usage', { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId, provider: 'claude', ...body }) })
  }
  const later = Date.now() + 3600_000
  assert.equal((await send(undefined, { fiveHour: { percent: 84.4, resetsAt: later }, week: { percent: 900, resetsAt: later } })).status, 200)
  const u = usageOf(t.c.db, t.userId, 'claude', workerScope(w.id))!
  assert.deepEqual([u.fiveHour, u.week?.percent], [{ percent: 84, resetsAt: later }, 100])
  await send(undefined, { fiveHour: { percent: '<b>', resetsAt: 1 } })
  assert.equal(usageOf(t.c.db, t.userId, 'claude', workerScope(w.id))!.fiveHour?.percent, 84, 'valeur illisible ignoree')
  await send({ claude: { id: key.id, label: 'Cle' } }, { costUsd: 0.5 })
  await send({ claude: { id: key.id, label: 'Cle' } }, { costUsd: 0.25 })
  assert.match(await t.page(), /cout estime 0,75 \$/)

  const project = createProject(t.c.db, t.userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const chatId = createChat(t.c.db, project.id, 'Essai').id
  const chat = async () => (await t.c.call('GET', `/projects/${project.id}/chats/${chatId}`)).text
  assert.match(await chat(), /ai-usage bad"[^>]*><svg class="ai-ring warn"[^>]*>.*?stroke-dasharray="84 100".*?<\/svg><span>5 h 84 % · 7 j 100 %/, 'jauge : la session de 5 h ; texte : la pire des deux fenetres')
  saveUsage(t.c.db, t.userId, 'claude', workerScope(w.id), { fiveHour: { percent: 84, resetsAt: Date.now() - 1000 }, week: { percent: 81, resetsAt: later } })
  assert.match(await chat(), /ai-usage warn"[^>]*><svg class="ai-ring ok"[^>]*><circle class="track"[^>]*><\/svg><span>5 h remis a zero · 7 j 81 %/, 'session finie : jauge vide')
  await t.post('/active', { provider: 'claude', id: String(key.id) })
  assert.match(await chat(), /<\/svg><span>Cle API</, 'pas de pourcentage, mais la modale reste accessible')
})

test('modale d\'un chat : tous les comptes, l\'IA du chat en premier, sans gestion ; actions en JSON', async () => {
  const t = await setup()
  const w = createWorker(t.c.db, t.userId, 'PC', null)
  assert.ok(w.ok)
  const a = await t.add('Perso')
  await t.add('Cle A', { provider: 'codex', secret: OPENAI })
  saveUsage(t.c.db, t.userId, 'claude', workerScope(w.id), { fiveHour: { percent: 42, resetsAt: Date.now() + 3600_000 } })
  const project = createProject(t.c.db, t.userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const base = `/projects/${project.id}/chats/${createChat(t.c.db, project.id, 'Essai').id}`
  const live = async (path: string) => (JSON.parse((await t.c.call('GET', path)).text) as { html: string }).html
  const html = await live(`${base}/accounts?ai=codex`)
  assert.ok(html.includes('Perso') && html.includes('Cle A') && html.includes('42 %'), 'Worker eteint : ses derniers chiffres restent affiches')
  assert.ok(html.indexOf('Cle A') < html.indexOf('Perso'))
  assert.ok(!html.includes('Supprimer ce compte') && (await live('/account/ai-accounts/live')).includes('Supprimer ce compte'))
  const post = (path: string, body: Record<string, string>) => t.c.call('POST', `/account/ai-accounts${path}`, { csrf: t.csrf, ...body }, { accept: 'application/json' })
  const used = await post('/active', { provider: 'claude', id: String(a.id) })
  assert.deepEqual([used.res.status, JSON.parse(used.text)], [200, { ok: true }])
  const refused = await post('/refresh', { provider: 'claude', id: String(a.id) })
  assert.equal(refused.res.status, 400)
  assert.match((JSON.parse(refused.text) as { error: string }).error, /Aucun Worker connecte/)
})

test('compte par chat : chacun le sien, les autres suivent le compte par defaut', async () => {
  const t = await setup()
  const perso = await t.add('Perso')
  const pro = await t.add('Pro', { provider: 'claude', secret: TOKEN + 'pro' })
  const cle = await t.add('Cle A', { provider: 'codex', secret: OPENAI })
  const project = createProject(t.c.db, t.userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const [un, deux, trois] = ['Un', 'Deux', 'Trois'].map((x) => createChat(t.c.db, project.id, x).id)
  const url = (chat: number) => `/projects/${project.id}/chats/${chat}`
  const choose = async (chat: number, provider: string, id: string, csrf = t.csrf) => (await t.c.call('POST', `${url(chat)}/account`, { csrf, provider, id }, { accept: 'application/json' })).res.status
  const accounts = async (chat: number) => {
    assert.equal((await t.c.call('POST', `${url(chat)}/messages`, { csrf: t.csrf, prompt: 'Salut' })).res.status, 303)
    const job = listMessages(t.c.db, chat).at(-1)!.job_id!
    t.c.db.prepare("UPDATE jobs SET status = 'failed', finished_at = 1 WHERE id = ?").run(job)
    const { accounts } = getJob(t.c.db, t.userId, job)!.payload as { accounts: { claude: { id: number | null }; codex: { id: number | null } } }
    return [accounts.claude.id, accounts.codex.id]
  }
  const selected = async (chat: number) => /data-ai-account="claude".*?<option value="([^"]*)" selected>/.exec((await t.c.call('GET', url(chat))).text)![1]

  await t.post('/active', { provider: 'claude', id: String(perso.id) })
  assert.equal(await choose(un, 'claude', String(pro.id)), 200)
  assert.equal(await choose(un, 'codex', String(cle.id)), 200)
  assert.equal(await choose(deux, 'claude', ''), 200)
  assert.deepEqual([await selected(un), await selected(deux), await selected(trois)], [String(pro.id), '', 'default'])
  assert.deepEqual([await accounts(un), await accounts(deux), await accounts(trois)], [[pro.id, cle.id], [null, null], [perso.id, null]])

  // changer le compte par defaut ne touche que les chats sans choix
  await t.post('/active', { provider: 'claude', id: '' })
  assert.deepEqual([await accounts(un), await accounts(trois)], [[pro.id, cle.id], [null, null]])
  await t.post('/active', { provider: 'claude', id: String(perso.id) })
  const modal = JSON.parse((await t.c.call('GET', `${url(un)}/accounts?ai=claude`)).text).html as string
  assert.match(modal, /Suivre le compte par defaut \(Perso\)/)
  assert.match(modal, /<strong>Perso <span class="pill">Par defaut<[\s\S]*<strong>Pro <span class="pill ok">Ce chat</)

  assert.equal(await choose(un, 'claude', 'default'), 200)
  assert.deepEqual(await accounts(un), [perso.id, cle.id])
  await choose(deux, 'claude', String(pro.id))
  await t.post(`/${pro.id}/delete`)
  assert.deepEqual(await accounts(deux), [perso.id, null], 'compte supprime : retour au compte par defaut')

  assert.equal(await choose(un, 'codex', String(perso.id)), 400, 'compte Claude pour Codex')
  assert.equal(await choose(un, 'claude', 'x'), 400)
  assert.equal(await choose(un, 'claude', '', 'faux'), 403)
  const other = Number(t.c.db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('b@c.d', 'x', 1)").run().lastInsertRowid)
  const theirs = Number(t.c.db.prepare("INSERT INTO ai_accounts (user_id, provider, kind, label, acc_key, created_at) VALUES (?, 'claude', 'oauth_token', 'Autre', 'k', 1)").run(other).lastInsertRowid)
  assert.equal(await choose(un, 'claude', String(theirs)), 400, 'compte d\'un autre utilisateur')
})

test('changer de compte : bon compte au message suivant ; un Worker trop ancien ne recoit rien ; Codex repart d\'un resume', async () => {
  const t = await setup()
  const server = serve({ fetch: t.c.app.fetch, port: 0, hostname: '127.0.0.1'})
  await new Promise((r) => server.once('listening', r))
  t.c.hub.attach(server as never)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const seen: { sessionId: string | null; relayNote?: string; provider: string; secret: string | null; label: string }[] = []
  const ai: JobHandler = async ({ payload, aiAccountApi, hide, event }) => {
    const p = payload as { provider: 'claude' | 'codex'; prompt: string; chatId: number; sessionId: string | null; relayNote?: string; accounts?: unknown }
    const cred = await aiAccountApi!.credential(p.provider)
    if (cred.secret) hide!(cred.secret)
    seen.push({ sessionId: p.sessionId, relayNote: p.relayNote, provider: p.provider, secret: cred.secret ?? null, label: cred.label })
    event('info', `jeton ${cred.secret}`, 'text')
    if (p.prompt.includes('BOOM')) throw new Error(`refus de ${cred.secret}`)
    return { text: `Fait. ${cred.secret ?? ''}`, provider: p.provider, sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', chatId: p.chatId, project: null, branch: null, commits: [], diff: '', diffStat: '', costUsd: null }
  }
  const running: RunningWorker[] = []
  const worker = async (name: string, caps: string[]) => {
    const w = createWorker(t.c.db, t.userId, name, null)
    assert.ok(w.ok)
    running.push(startWorker({ hostUrl: url, token: w.token, handlers: { 'ai.chat': ai }, backoff: { minMs: 20, maxMs: 60 }, getCapabilities: () => caps.map((id) => ({ id, label: id, version: null })) }))
    await until(() => t.c.hub.status(w.id) !== 'offline')
  }
  const until = async (ok: () => boolean) => { const end = Date.now() + 8000; while (!ok()) { assert.ok(Date.now() < end, 'delai depasse'); await new Promise((r) => setTimeout(r, 15)) } }
  try {
    const project = createProject(t.c.db, t.userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
      const chatId = createChat(t.c.db, project.id, 'Essai').id
    const base = `/projects/${project.id}/chats/${chatId}`
    const send = async (prompt: string, provider = 'claude') => { const r = await t.c.call('POST', `${base}/messages`, { csrf: t.csrf, prompt, provider }); assert.equal(r.res.status, 303, r.text) }
    const last = () => listMessages(t.c.db, chatId).at(-1)!
    const settle = async () => { await until(() => ['succeeded', 'failed'].includes(last().job_status ?? '')); return (await t.c.call('GET', base)).text }

    await worker('Ancien', ['git', 'claude', 'codex'])
    const perso = await t.add('Perso')
    const pro = await t.add('Pro', { provider: 'claude', secret: TOKEN + 'pro' })
    await t.post('/active', { provider: 'claude', id: String(perso.id) })
    await send('Un')
    assert.match((await t.c.call('GET', base)).text, /avec le compte « Perso »/)
    assert.equal(seen.length, 0, 'le Worker ancien utiliserait le compte du PC')
    const codexKey = await t.add('Cle A', { provider: 'codex', secret: OPENAI })
    const plus = await t.add('Plus', { provider: 'codex', mode: 'chatgpt' })
    await worker('Neuf', ['git', 'claude', 'codex', ACCOUNTS_CAP])
    const html = await settle()
    assert.deepEqual([seen[0].secret, seen[0].sessionId], [TOKEN, null])
    assert.match(html, /Compte IA utilise pour cette reponse">Perso</)
    assert.ok(!html.includes(TOKEN) && html.includes('***'), 'secret masque par le Worker')

    await t.post('/active', { provider: 'claude', id: String(pro.id) })
    await send('Deux')
    await settle()
    assert.deepEqual([seen[1].secret, seen[1].sessionId], [TOKEN + 'pro', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'], 'Claude reprend la conversation avec un autre compte')
    await send('BOOM')
    await settle()
    assert.equal(last().status, 'failed')
    assert.ok(!JSON.stringify([getJob(t.c.db, t.userId, last().job_id!), t.c.db.prepare('SELECT * FROM job_events').all()]).includes(TOKEN))

    await send('Trois', 'codex'); await settle()
    await t.post('/active', { provider: 'codex', id: String(codexKey.id) })
    await send('Quatre', 'codex'); await settle()
    assert.equal(seen.at(-1)!.sessionId, null, 'une session Codex reste avec son compte')
    assert.match(seen.at(-1)!.relayNote ?? '', /changer de compte .*Codex/)
    await send('Cinq', 'codex'); await settle()
    assert.ok(seen.at(-1)!.sessionId, 'meme compte : la conversation continue')
    assert.equal(getChat(t.c.db, project.id, chatId)!.session_account, codexKey.id)

    // abonnement ChatGPT : seulement sur un Worker ou il est connecte
    await t.post('/active', { provider: 'codex', id: String(plus.id) })
    await send('Six', 'codex')
    assert.deepEqual(getJob(t.c.db, t.userId, last().job_id!)!.requires, ['git', 'codex', ACCOUNTS_CAP, codexAccountCap(plus.key)])
    assert.equal(last().job_status, 'queued')
  } finally { await Promise.all(running.map((w) => w.stop())); t.c.hub.close(); server.close() }
})
