import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { createUser } from '../src/auth.ts'
import { saveConnection, updateUiTemplate } from '../src/github-connection.ts'
import { config } from '../src/config.ts'
import { createChat, createFolder, deleteChat, getChat, listChats, listFolders, listMessages, renameChat } from '../src/chats.ts'
import { createProject } from '../src/projects.ts'
import { addJobEvent, createWorker, deleteWorker, getJob } from '../src/workers.ts'
import { startWorker, type RunningWorker } from '../../worker/src/worker.ts'
import { JobCancelled, type JobHandler } from '../../worker/src/jobs.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'

/** Modeles que le CLI Codex d'un Worker annonce. */
const CODEX_MODELS = [['gpt-6.3-astra', 'GPT-6.3 Astra'], ['gpt-6.2-sol', 'GPT-6.2 Sol'], ['gpt-6-luna', 'GPT-6 Luna']].map(([id, label], i) => ({ id, label, efforts: ['low', 'medium', 'high', 'xhigh', 'max', ...(id === 'gpt-6-luna' ? [] : ['ultra'])], default: i === 0 }))

async function waitFor(cond: () => boolean, what: string, ms = 4000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) assert.fail(`delai depasse : ${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

type Payload = {
  chatId: number; prompt: string; sessionId: string | null; push: boolean; model: string | null; effort: string | null
  project: { slug: string; url: string; branch: string; base: string | null; open: boolean } | null
  atelier: { url: string; base: string | null } | null
  contextHash?: string | null; contextAge?: number
  provider?: string; mode?: string; checkMode?: boolean; contextTokens?: number | null; relayNote?: string | null; interrupted?: string | null
}

async function setup(repo: string | null = 'acme/jeu') {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: repo, robloxAccountId: null })
  const server = await new Promise<Server>((resolve) => { const s = serve({ fetch: c.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s as Server)) })
  c.hub.attach(server)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const running: RunningWorker[] = []
  const payloads: Payload[] = []
  let n = 0
  // Faux executeur d'IA : memorise ce que le Host demande et repond comme le vrai (voir worker/src/ai.ts).
  // DEMARRE : la conversation est annoncee avant la fin, comme le fait le vrai Worker des que l'IA travaille (OUVRE : avec la branche).
  const ai: JobHandler = async ({ payload, event, signal, session }) => {
    const p = payload as Payload
    payloads.push(p)
    event('info', 'Claude demarre…')
    event('info', 'Je dois <b>reflechir</b> au probleme', 'thinking')
    event('info', 'Lecture de a.txt', 'tool')
    event('info', 'Je commence par regarder.', 'text')
    if (p.prompt.includes('DEMARRE')) session?.({ provider: p.provider as 'claude', sessionId: p.sessionId ?? 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee', contextHash: 'abcdef0123456789', contextSent: p.sessionId === null, branch: p.prompt.includes('OUVRE') })
    if (p.prompt.includes('PERDUE') && p.sessionId) throw new Error(`Claude s'est arrete avec le code 1 : No conversation found with session ID: ${p.sessionId}`)
    if (p.prompt.includes('BOOM')) throw new Error('Claude n\'est pas connecte.')
    if (p.prompt.includes('SLOW')) {
      await new Promise<void>((resolve, reject) => { const t = setTimeout(resolve, 30_000); signal.addEventListener('abort', () => { clearTimeout(t); reject(new JobCancelled()) }) })
    }
    // verification du mode : « COMPLEXE » dans un chat executant (ou « PETIT » en orchestrateur) arrete le tour avant Claude, comme le vrai Worker
    const wrong = (p.prompt.includes('COMPLEXE') && p.mode === 'executant') || (p.prompt.includes('PETIT') && p.mode === 'orchestrateur')
    if (p.checkMode && wrong) return { text: '', chatId: p.chatId, modeCheck: { chosen: p.mode, suggested: p.mode === 'executant' ? 'orchestrateur' : 'executant', reason: 'Plusieurs <b>etapes</b>.' } }
    n++
    const size = /CTX=(\d+)/.exec(p.prompt)
    return {
      mode: p.mode, provider: p.provider, contextTokens: size ? Number(size[1]) : null, relay: size && Number(size[1]) >= 150_000 ? `Resume du tour ${n}` : null,
      text: `Reponse ${n} <b>gras</b>`, sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', costUsd: 0.0123, durationMs: 4200, turns: 2,
      project: p.project?.slug ?? null, branch: p.project && (p.project.open || p.prompt.includes('OUVRE')) ? p.project.branch : null, branchOpened: !!p.project && !p.project.open && p.prompt.includes('OUVRE'),
      // comme le vrai Worker : le contexte n'est renvoye qu'au demarrage, s'il change, ou tous les 10 messages
      contextHash: 'abcdef0123456789', contextSent: p.sessionId === null || p.contextHash !== 'abcdef0123456789' || (p.contextAge ?? 99) >= 10, limit: p.prompt.includes('LIMITE') ? 'turns' : null,
      head: 'abc1234', commits: [`abc1234 Commit ${n}`], diffStat: ' a.txt | 1 +', diff: '+<script>alert(1)</script>', pushed: true, pushError: null, leftoverFiles: 0,
    }
  }
  const addWorker = (name: string, caps: string[] = ['git', 'claude'], uid = userId) => {
    const r = createWorker(c.db, uid, name, null)
    assert.ok(r.ok)
    const w = startWorker({
      hostUrl: url, token: r.token, handlers: { 'ai.chat': ai }, backoff: { minMs: 20, maxMs: 60 },
      getCapabilities: () => caps.map((id) => ({ id, label: id, version: '1.0', ...(id === 'codex' ? { models: CODEX_MODELS } : {}) })),
    })
    running.push(w)
    return { id: r.id, run: w }
  }
  const online = (id: number) => waitFor(() => c.hub.status(id) !== 'offline', `Worker ${id} en ligne`)
  const base = `/projects/${project.id}/chats`
  const post = (path: string, body: Record<string, string> = {}) => c.call('POST', `${base}${path}`, { csrf, ...body })
  const send = (chatId: number, prompt: string) => post(`/${chatId}/messages`, { prompt })
  const page = async (chatId: number) => (await c.call('GET', `${base}/${chatId}`)).text
  // Attend la fin des taches du chat puis l'affiche (c'est l'affichage qui reporte les reponses dans le chat).
  const settle = async (chatId: number) => {
    await waitFor(() => listMessages(c.db, chatId).every((m) => m.job_status === null || !['queued', 'running'].includes(m.job_status)), 'taches du chat terminees')
    await page(chatId)
  }
  const close = async () => { await Promise.all(running.map((w) => w.stop())); c.hub.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)) }
  return { c, csrf, userId, project, base, url, payloads, addWorker, online, post, send, page, settle, close }
}

test('les pages de chats exigent une session complete et un jeton CSRF', async () => {
  const anon = client()
  for (const path of ['/projects/1/chats', '/projects/1/chats/1']) {
    const r = await anon.call('GET', path)
    assert.equal(r.res.status, 302, path)
    assert.equal(r.res.headers.get('location'), '/login', path)
  }
  const t = await setup()
  try {
    const r = await t.c.call('POST', t.base, { title: 'Sans jeton' })
    assert.equal(r.res.status, 403)
    assert.equal(t.c.db.prepare('SELECT COUNT(*) AS n FROM chats').get()!.n, 0)
  } finally { await t.close() }
})

test('creer, lister, ouvrir et supprimer un chat ; deux chats de meme titre ont des branches distinctes (reservees)', async () => {
  const t = await setup()
  try {
    assert.match((await t.c.call('GET', t.base)).text, /Creer le premier chat/)
    assert.equal((await t.post('', { title: 'x'.repeat(81) })).res.status, 400)
    // titre vide : un chat « Nouveau chat » (le titre sera deduit du premier message)
    const blank = await t.post('', { title: '   ' })
    assert.equal(blank.res.status, 303)
    const blankChat = getChat(t.c.db, t.project.id, Number(/chats\/(\d+)/.exec(blank.res.headers.get('location')!)![1]))!
    assert.equal(blankChat.title, 'Nouveau chat')
    assert.equal(deleteChat(t.c.db, t.project.id, blankChat.id), true)

    const a = await t.post('', { title: 'Ajouter l\'inventaire !' })
    assert.equal(a.res.status, 303)
    const b = await t.post('', { title: 'Ajouter l\'inventaire !' })
    const [ida, idb] = [a, b].map((r) => Number(/chats\/(\d+)/.exec(r.res.headers.get('location')!)![1]))
    const chatA = getChat(t.c.db, t.project.id, ida)!
    const chatB = getChat(t.c.db, t.project.id, idb)!
    assert.match(chatA.branch, /^ai\/chat-\d+-ajouter-l-inventaire$/)
    assert.notEqual(chatA.branch, chatB.branch, 'deux chats de meme titre : deux branches')

    const list = (await t.c.call('GET', `${t.base}/${ida}`)).text // la liste des chats est a gauche de chaque chat
    assert.match(list, /Ajouter l&#39;inventaire|Ajouter l'inventaire/)
    assert.ok(!list.includes(chatA.branch), "la branche n'est pas affichee : elle n'existe pas tant que l'IA ne l'ouvre pas")
    const open = await t.c.call('GET', `${t.base}/${ida}`)
    assert.equal(open.res.status, 200)
    assert.match(open.text, /Que veux-tu faire/)

    assert.equal((await t.post(`/${ida}/delete`)).res.status, 303)
    assert.equal(getChat(t.c.db, t.project.id, ida), undefined)
    assert.ok(getChat(t.c.db, t.project.id, idb), "l'autre chat reste")
    assert.equal((await t.c.call('GET', `${t.base}/${ida}`)).res.status, 404)
    assert.equal((await t.c.call('GET', t.base)).res.headers.get('location'), `${t.base}/${idb}`, 'sans chat choisi : le plus recent est ouvert')
  } finally { await t.close() }
})

test('un message part sur un Worker equipe, la reponse est stockee, la conversation est reprise ensuite', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Inventaire')

    const r = await t.send(chat.id, 'Ajoute un inventaire')
    assert.equal(r.res.status, 303)
    await t.settle(chat.id)

    const first = t.payloads[0]
    assert.deepEqual([first.chatId, first.project, first.prompt, first.sessionId, first.push, first.atelier],
      [chat.id, { slug: 'mon-jeu', url: 'https://github.com/acme/jeu.git', branch: chat.branch, base: null, open: false }, 'Ajoute un inventaire', null, true, null])
    const job = getJob(t.c.db, t.userId, listMessages(t.c.db, chat.id)[1].job_id!)!
    assert.deepEqual(job.requires, ['git', 'claude'])
    assert.equal(job.worker_id, w.id)

    const html = await t.page(chat.id)
    assert.match(html, /Ajoute un inventaire/)
    assert.match(html, /Reponse 1 &lt;b&gt;gras&lt;\/b&gt;/, 'le texte de l\'IA est echappe')
    assert.ok(!html.includes('<b>gras</b>') && !html.includes('<script>alert'), 'aucun HTML venant de l\'IA n\'est interprete')
    assert.match(html, /1 commit/)
    assert.match(html, /pousse sur GitHub/)
    assert.match(html, /abc1234 Commit 1/)
    assert.match(html, /Voir les modifications/)
    assert.match(html, /0\.012 \$/)
    const stored = getChat(t.c.db, t.project.id, chat.id)!
    assert.equal(stored.session_id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    assert.equal(stored.worker_id, w.id)
    assert.equal(stored.worker_name, 'PC')

    // 2e message : meme Worker, meme conversation, meme branche
    await t.send(chat.id, 'Ajoute aussi les quetes')
    await t.settle(chat.id)
    assert.equal(t.payloads[1].sessionId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    assert.equal(t.payloads[1].project!.branch, chat.branch)
    assert.match(await t.page(chat.id), /Reponse 2/)
    assert.equal(listMessages(t.c.db, chat.id).length, 4)
  } finally { await t.close() }
})

test('sans Worker equipe (Git + Claude Code) le message attend, puis part des qu\'un Worker adapte apparait', async () => {
  const t = await setup()
  try {
    const sansClaude = t.addWorker('Sans Claude', ['git'])
    await t.online(sansClaude.id)
    const chat = createChat(t.c.db, t.project.id, 'Attente')
    await t.send(chat.id, 'Bonjour')
    const msgs = () => listMessages(t.c.db, chat.id)
    assert.equal(msgs()[1].job_status, 'queued', "un Worker qui n'a pas Claude Code ne prend pas la tache")
    const waiting = await t.page(chat.id)
    assert.match(waiting, /En attente d&#39;un Worker|En attente d'un Worker/)
    assert.match(waiting, /Aucun Worker connecte/)
    assert.match(waiting, /data-pending="true"/)
    assert.match(waiting, /data-live="[^"]*\/live"/)
    assert.equal(t.payloads.length, 0)

    // une seule reponse a la fois
    const again = await t.send(chat.id, 'Deuxieme')
    assert.equal(again.res.status, 409)
    assert.match(again.text, /deja en cours/)
    assert.equal(msgs().length, 2)

    const outille = t.addWorker('Equipe')
    await waitFor(() => msgs()[1].job_status === 'succeeded', 'tache partie sur le Worker equipe')
    await t.page(chat.id)
    assert.equal(msgs()[1].status, 'done')
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.worker_id, outille.id)
  } finally { await t.close() }
})

test('un outil qui apparait en cours de route debloque la tache en attente', async () => {
  const t = await setup()
  try {
    const caps = ['git']
    const r = createWorker(t.c.db, t.userId, 'PC', null)
    assert.ok(r.ok)
    const w = startWorker({ hostUrl: t.url, token: r.token, handlers: {}, getCapabilities: () => caps.map((id) => ({ id, label: id, version: null })) })
    await t.online(r.id)
    const chat = createChat(t.c.db, t.project.id, 'Outil')
    await t.send(chat.id, 'Bonjour')
    assert.equal(listMessages(t.c.db, chat.id)[1].job_status, 'queued')
    // Claude Code est installe, le Worker le signale sans se reconnecter
    ;(w as RunningWorker).setCapabilities([{ id: 'git', label: 'Git', version: null }, { id: 'claude', label: 'Claude Code', version: '2.1' }])
    await waitFor(() => ['running', 'failed', 'succeeded'].includes(listMessages(t.c.db, chat.id)[1].job_status!), 'tache demarree')
    await w.stop()
  } finally { await t.close() }
})

test('echec de l\'IA, annulation et suppression d\'un chat en cours', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Echecs')

    await t.send(chat.id, 'BOOM')
    await waitFor(() => listMessages(t.c.db, chat.id)[1].job_status === 'failed', 'echec')
    const failed = await t.page(chat.id)
    assert.match(failed, /pas connecte/)
    assert.equal(listMessages(t.c.db, chat.id)[1].status, 'failed')
    assert.ok(!/disabled/.test(failed.split('class="composer"')[1] ?? ''), 'on peut reessayer apres un echec')

    await t.send(chat.id, 'SLOW 1')
    await waitFor(() => listMessages(t.c.db, chat.id)[3].job_status === 'running', 'en cours')
    assert.match(await t.page(chat.id), /L&#39;IA travaille|L'IA travaille/)
    assert.equal((await t.post(`/${chat.id}/cancel`)).res.status, 303)
    await waitFor(() => listMessages(t.c.db, chat.id)[3].job_status === 'cancelled', 'annulee')
    await t.page(chat.id)
    assert.equal(listMessages(t.c.db, chat.id)[3].status, 'cancelled')
    await waitFor(() => t.c.hub.status(w.id) === 'idle', 'Worker libere')

    // supprimer un chat dont la reponse est en cours arrete la tache
    const other = createChat(t.c.db, t.project.id, 'A supprimer')
    await t.send(other.id, 'SLOW 2')
    await waitFor(() => listMessages(t.c.db, other.id)[1].job_status === 'running', 'en cours')
    const jobId = listMessages(t.c.db, other.id)[1].job_id!
    assert.equal((await t.post(`/${other.id}/delete`)).res.status, 303)
    await waitFor(() => getJob(t.c.db, t.userId, jobId)!.status === 'cancelled', 'tache arretee')
    assert.equal(t.c.db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ?').get(other.id)!.n, 0, 'messages supprimes avec le chat')
  } finally { await t.close() }
})

test('validations : message vide, trop long, valeurs inconnues', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Validations')
    assert.equal((await t.send(chat.id, '   ')).res.status, 400)
    const long = await t.send(chat.id, 'x'.repeat(20_001))
    assert.equal(long.res.status, 400)
    assert.equal(t.c.db.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n, 0, 'aucune tache creee')
  } finally { await t.close() }
})

test('un projet sans depot GitHub marche quand meme : l\'IA n\'a que son atelier', async () => {
  const t = await setup(null)
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Sans depot')
    const r = await t.send(chat.id, 'Imagine une jauge de vie')
    assert.equal(r.res.status, 303)
    await t.settle(chat.id)
    assert.equal(t.payloads[0].project, null, 'pas de depot : aucun projet transmis au Worker')
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.branch_open, false)
    const page = await t.page(chat.id)
    assert.doesNotMatch(page, /<textarea[^>]*name="prompt"[^>]*disabled/)
    assert.match(page, /class="chip accent"[^>]*>Atelier</)
    assert.ok(!/pas de depot GitHub/.test(page), 'plus de refus : rien a configurer pour discuter')
  } finally { await t.close() }
})

test('si le Worker du chat est supprime, un autre prend le relais avec une nouvelle conversation', async () => {
  const t = await setup()
  try {
    const a = t.addWorker('Ancien')
    await t.online(a.id)
    const chat = createChat(t.c.db, t.project.id, 'Relais')
    await t.send(chat.id, 'Un')
    await t.settle(chat.id)
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.worker_id, a.id)

    await a.run.stop()
    await waitFor(() => t.c.hub.status(a.id) === 'offline', 'ancien Worker hors ligne') // (SQLite reutilise l'identifiant du Worker supprime)
    deleteWorker(t.c.db, t.userId, a.id)
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.worker_id, null)
    const b = t.addWorker('Nouveau')
    await t.online(b.id)
    await t.send(chat.id, 'Deux')
    await t.settle(chat.id)
    assert.equal(t.payloads[1].sessionId, null, 'la session Claude etait sur l\'ancienne machine')
    assert.equal(t.payloads[1].project!.branch, chat.branch, 'meme branche : le travail pousse est retrouve')
  } finally { await t.close() }
})

test('isolation : les chats et les Workers d\'un autre utilisateur sont invisibles', async () => {
  const t = await setup()
  try {
    const other = await createUser(t.c.db, 'autre@example.com', 'correct horse battery')
    const theirProject = createProject(t.c.db, other.id, { name: 'Autre', groupId: null, groupName: null, githubRepo: 'x/y', robloxAccountId: null })
    const theirChat = createChat(t.c.db, theirProject.id, 'Secret')

    for (const [method, path] of [
      ['GET', `/projects/${theirProject.id}/chats`], ['GET', `/projects/${theirProject.id}/chats/${theirChat.id}`],
      ['POST', `/projects/${theirProject.id}/chats`], ['POST', `/projects/${theirProject.id}/chats/${theirChat.id}/messages`],
      ['POST', `/projects/${theirProject.id}/chats/${theirChat.id}/delete`], ['POST', `/projects/${theirProject.id}/chats/${theirChat.id}/cancel`],
    ] as const) {
      const r = await t.c.call(method, path, method === 'POST' ? { csrf: t.csrf, title: 'x', prompt: 'x' } : undefined)
      assert.equal(r.res.status, 404, `${method} ${path}`)
    }
    // mon projet, mais le chat d'un autre projet
    const mine = createChat(t.c.db, t.project.id, 'Mien')
    assert.equal((await t.c.call('GET', `${t.base}/${theirChat.id}`)).res.status, 404)
    assert.equal((await t.c.call('GET', `${t.base}/${mine.id}`)).res.status, 200)
    assert.ok(getChat(t.c.db, theirProject.id, theirChat.id), 'rien n\'a ete supprime')

    // la tache d'un autre utilisateur ne tombe jamais sur mon Worker, meme equipe
    const mineWorker = t.addWorker('Mon PC')
    await t.online(mineWorker.id)
    const jobId = t.c.hub.enqueue(other.id, 'ai.chat', { project: 'autre', url: 'https://github.com/x/y.git', branch: 'ai/x', prompt: 'secret', sessionId: null, push: false }, { requires: ['git', 'claude'] })
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(getJob(t.c.db, other.id, jobId)!.status, 'queued')
    assert.equal(t.payloads.length, 0)
  } finally { await t.close() }
})

test('le projet propose le lien vers ses chats', async () => {
  const t = await setup()
  try {
    assert.ok((await t.c.call('GET', `/projects/${t.project.id}`)).text.includes(`/projects/${t.project.id}/chats`))
  } finally { await t.close() }
})

test('pastilles : en attente, en cours, reponse non lue, echec, puis lu en ouvrant le chat', async () => {
  const t = await setup()
  try {
    const state = (id: number) => listChats(t.c.db, t.project.id).find((c) => c.id === id)!.state
    const chat = createChat(t.c.db, t.project.id, 'Etats')
    assert.equal(state(chat.id), 'idle')

    await t.send(chat.id, 'Bonjour') // aucun Worker : en attente
    assert.equal(state(chat.id), 'queued')
    const w = t.addWorker('PC')
    await t.online(w.id)
    await waitFor(() => state(chat.id) === 'unread', 'reponse non lue') // terminee, personne n'a regarde
    await t.page(chat.id)
    assert.equal(state(chat.id), 'idle', 'ouvrir le chat marque la reponse comme lue')

    await t.send(chat.id, 'SLOW 1')
    await waitFor(() => state(chat.id) === 'running', 'en cours')
    await t.post(`/${chat.id}/cancel`)
    await waitFor(() => listMessages(t.c.db, chat.id)[3].job_status === 'cancelled', 'annulee')
    await t.page(chat.id)
    assert.equal(state(chat.id), 'idle', 'une annulation ne declenche pas de pastille')

    await t.send(chat.id, 'BOOM')
    await waitFor(() => state(chat.id) === 'error', 'echec non lu')
    await t.page(chat.id)
    assert.equal(state(chat.id), 'idle')

    // depuis un AUTRE chat, la pastille du premier est visible dans la liste de gauche
    const other = createChat(t.c.db, t.project.id, 'Autre')
    await t.send(chat.id, 'Encore')
    await waitFor(() => state(chat.id) === 'unread', 'non lu')
    const html = await t.page(other.id)
    assert.match(html, /chat-item is-unread/)
    assert.match(html, /dot unread/)
  } finally { await t.close() }
})

test('endpoint live : fragments HTML, compteur de non lus, jamais mis en cache', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Direct')
    const live = `${t.base}/${chat.id}/live`
    const idle = await t.c.call('GET', live, undefined, { accept: 'application/json' })
    assert.equal(idle.res.status, 200)
    assert.match(idle.res.headers.get('cache-control') ?? '', /no-store/)
    const j0 = JSON.parse(idle.text) as { thread: string; pending: boolean; unread: number; title: string }
    assert.equal(j0.pending, false)
    assert.equal(j0.title, 'Direct')
    assert.match(j0.thread, /Que veux-tu faire/)
    const side0 = JSON.parse((await t.c.call('GET', `${t.base}/sidebar`, undefined, { accept: 'application/json' })).text) as { list: string; unread: number }
    assert.match(side0.list, /Direct/)

    await t.send(chat.id, 'Bonjour')
    await waitFor(() => listMessages(t.c.db, chat.id)[1].job_status === 'succeeded', 'reponse')
    const done = JSON.parse((await t.c.call('GET', live)).text) as typeof j0
    assert.equal(done.pending, false)
    assert.match(done.thread, /Reponse 1/)
    assert.equal(done.unread, 0, 'le chat ouvert est lu')

    const other = createChat(t.c.db, t.project.id, 'Autre')
    await t.send(chat.id, 'Encore')
    await waitFor(() => listMessages(t.c.db, chat.id)[3].job_status === 'succeeded', '2e reponse')
    const fromOther = JSON.parse((await t.c.call('GET', `${t.base}/${other.id}/live`)).text) as typeof j0
    assert.equal(fromOther.unread, 1, "la reponse du premier chat est signalee depuis l'autre")
    const sideOther = JSON.parse((await t.c.call('GET', `${t.base}/sidebar`)).text) as { list: string; unread: number }
    assert.equal(sideOther.unread, 1)
    assert.match(sideOther.list, /dot unread/)

    // pas de fuite : le live d'un chat qui n'est pas a moi
    const intruder = await createUser(t.c.db, 'autre@example.com', 'correct horse battery')
    const theirs = createChat(t.c.db, createProject(t.c.db, intruder.id, { name: 'X', groupId: null, groupName: null, githubRepo: 'x/y', robloxAccountId: null }).id, 'Prive')
    assert.equal((await t.c.call('GET', `${t.base}/${theirs.id}/live`)).res.status, 404)
  } finally { await t.close() }
})

test('modele et effort : memorises par chat, transmis au Worker, valeurs inconnues refusees', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Reglages')
    const first = await t.send(chat.id, 'Un')
    assert.equal(first.res.status, 303)
    await t.settle(chat.id)
    assert.deepEqual([t.payloads[0].model, t.payloads[0].effort], [null, null], 'sans choix : valeurs par defaut du CLI')

    await t.post(`/${chat.id}/messages`, { prompt: 'Deux', model: 'opus', effort: 'high' })
    await t.settle(chat.id)
    assert.deepEqual([t.payloads[1].model, t.payloads[1].effort], ['opus', 'high'])
    const html = await t.page(chat.id)
    assert.match(html, /<option value="opus" selected>/)
    assert.match(html, /<option value="high" selected>/)
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.model, 'opus')

    const badValues: Record<string, string>[] = [{ model: '--dangerously-skip-permissions' }, { model: 'gpt-9' }, { effort: 'extreme' }, { effort: '--x' }]
    for (const bad of badValues) {
      const r = await t.post(`/${chat.id}/messages`, { prompt: 'Mauvais', ...bad })
      assert.equal(r.res.status, 400, JSON.stringify(bad))
    }
    assert.equal(t.payloads.length, 2, 'aucune tache pour des valeurs refusees')
  } finally { await t.close() }
})

test('IA du chat : Claude ou Codex, ses modeles et ses efforts ; changer d IA repart d une conversation neuve avec les derniers echanges', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC', ['git', 'claude', 'codex'])
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'IA')
    const say = async (prompt: string, body: Record<string, string> = {}) => { const r = await t.post(`/${chat.id}/messages`, { prompt, ...body }); await t.settle(chat.id); return r.res.status }
    const last = () => t.payloads[t.payloads.length - 1]
    const get = () => getChat(t.c.db, t.project.id, chat.id)!

    await say('Premier CTX=5000')
    assert.deepEqual([last().provider, last().sessionId], ['claude', null])
    assert.deepEqual([get().session_provider, get().context_tokens], ['claude', 5000])

    // un echec de la nouvelle IA ne perd rien : la conversation de l'autre reste reprenable
    await say('BOOM', { provider: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' })
    assert.deepEqual([last().provider, last().model, last().effort, last().sessionId, last().contextTokens], ['codex', 'gpt-6.2-sol', 'ultra', null, null])
    assert.match(last().relayNote!, /Claude -> Astra \(Codex\)[\s\S]*\[Utilisateur\]\nPremier CTX=5000[\s\S]*\[IA\]\nReponse 1/)
    await say('Retour', { provider: 'claude' })
    assert.deepEqual([last().sessionId, last().relayNote], ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', null])

    // Codex repond : la conversation est a lui, les messages suivants la reprennent
    await say('Avec Codex', { provider: 'codex' })
    assert.deepEqual([get().provider, get().session_provider, get().context_tokens], ['codex', 'codex', null])
    await say('Suite') // sans preciser l'IA : celle du chat
    assert.deepEqual([last().provider, last().sessionId, last().relayNote], ['codex', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', null])
    await say('Encore', { provider: 'codex', model: 'gpt-6-luna', effort: 'max' })
    const html = await t.page(chat.id)
    assert.match(html, /<option value="codex" selected>Astra \(Codex\)/)
    assert.match(html, /<option value="gpt-6-luna" selected>/)
    assert.doesNotMatch(html, /<option value="(opus|ultra)"/, 'ni les modeles de Claude, ni un effort que Luna n a pas')
    assert.match(html, /<span>Astra \(Codex\)<\/span>/, 'la reponse dit quelle IA a repondu')

    const n = t.payloads.length
    for (const bad of [{ provider: 'gemini' }, { provider: 'claude', model: 'gpt-6.2-sol' }, { provider: 'codex', model: 'opus' }, { provider: 'claude', effort: 'ultra' }, { provider: 'codex', model: 'gpt-6-luna', effort: 'ultra' }]) {
      assert.equal(await say('Mauvais', bad as Record<string, string>), 400, JSON.stringify(bad))
    }
    assert.equal(t.payloads.length, n)
  } finally { await t.close() }
})

test('un chat Codex attend un Worker qui a Codex, et le dit', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('Sans Codex')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'IA')
    await t.post(`/${chat.id}/messages`, { prompt: 'Salut', provider: 'codex' })
    assert.match(await t.page(chat.id), /ne dispose de Git et de Codex/)
    assert.equal(t.payloads.length, 0)
  } finally { await t.close() }
})

test('envoi sans rechargement : reponses JSON (succes, erreurs, une reponse a la fois)', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Ajax')
    const json = { accept: 'application/json' }
    const post = (path: string, body: Record<string, string>) => t.c.call('POST', `${t.base}/${chat.id}${path}`, { csrf: t.csrf, ...body }, json)

    const empty = await post('/messages', { prompt: '  ' })
    assert.equal(empty.res.status, 400)
    assert.match((JSON.parse(empty.text) as { error: string }).error, /Ecris un message/)
    const ok = await post('/messages', { prompt: 'SLOW 1' })
    assert.equal(ok.res.status, 200)
    assert.deepEqual(JSON.parse(ok.text), { ok: true })
    const busy = await post('/messages', { prompt: 'Deux' })
    assert.equal(busy.res.status, 409)
    assert.match((JSON.parse(busy.text) as { error: string }).error, /deja en cours/)
    assert.deepEqual(JSON.parse((await post('/cancel', {})).text), { ok: true })
    const noCsrf = await t.c.call('POST', `${t.base}/${chat.id}/messages`, { prompt: 'x' }, json)
    assert.equal(noCsrf.res.status, 403)
    assert.ok(typeof (JSON.parse(noCsrf.text) as { error: string }).error === 'string')
  } finally { await t.close() }
})

test('titre et branche deduits du premier message ; renommer ne change pas la branche', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id)
    assert.equal(chat.title, 'Nouveau chat')
    assert.match(chat.branch, /^ai\/chat-\d+-nouveau-chat$/)

    await t.send(chat.id, "Corrige le bug de l'inventaire\nPlus de details ici")
    await t.settle(chat.id)
    const after = getChat(t.c.db, t.project.id, chat.id)!
    assert.equal(after.title, "Corrige le bug de l'inventaire")
    assert.equal(after.branch, `ai/chat-${chat.id}-corrige-le-bug-de-l-inventaire`)
    assert.equal(t.payloads[0].project!.branch, after.branch, 'la branche envoyee au Worker est celle deduite du titre')

    await t.send(chat.id, 'Autre sujet completement')
    await t.settle(chat.id)
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.branch, after.branch, 'la branche est figee apres le premier message')

    assert.equal((await t.post(`/${chat.id}/rename`, { title: 'Inventaire v2' })).res.status, 303)
    const renamed = getChat(t.c.db, t.project.id, chat.id)!
    assert.equal(renamed.title, 'Inventaire v2')
    assert.equal(renamed.branch, after.branch)
    assert.equal((await t.post(`/${chat.id}/rename`, { title: 'x'.repeat(81) })).res.status, 400)
    assert.equal(renameChat(t.c.db, t.project.id, chat.id, 'Inventaire v2'), true)
  } finally { await t.close() }
})

test("activite de l'IA affichee (pensee, outils, texte), echappee, et conservee apres la reponse", async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Activite')
    await t.send(chat.id, 'Bonjour')
    await t.settle(chat.id)
    const html = await t.page(chat.id)
    assert.match(html, /class="activity"/)
    assert.match(html, /Activite · 3 etapes · pensee/)
    assert.match(html, /step thinking/)
    assert.match(html, /Je dois &lt;b&gt;reflechir&lt;\/b&gt; au probleme/)
    assert.ok(!html.includes('<b>reflechir</b>'), "la pensee n'est jamais interpretee comme du HTML")
    assert.match(html, /step tool[^]*Lecture de a\.txt/)
    // le texte intermediaire de l'agent est hors de l'encadre des outils
    assert.match(html, /<\/ul><\/details><div class="agent-note">Je commence par regarder\.<\/div>/)
    assert.ok(!html.includes('step text'))
    assert.match(html, /Claude demarre/)
  } finally { await t.close() }
})

test('reponses en Markdown, scripts et CSP corrects', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Markdown')
    await t.send(chat.id, 'Bonjour')
    await t.settle(chat.id)
    const page = await t.c.call('GET', `${t.base}/${chat.id}`)
    assert.match(page.text, /<div class="answer md">/)
    assert.match(page.res.headers.get('content-security-policy') ?? '', /connect-src 'self'/)
    assert.doesNotMatch(page.res.headers.get('content-security-policy') ?? '', /unsafe-inline/)
    const js = await t.c.call('GET', '/static/chat.js')
    assert.equal(js.res.status, 200)
    assert.match(js.res.headers.get('content-type') ?? '', /javascript/)
    assert.match(page.text, /<script src="\/static\/chat\.js\?v=\d+" defer>/)
    assert.ok(!/<script>[^<]/.test(page.text), 'aucun script en ligne')
  } finally { await t.close() }
})

test('un chat se cree sans branche ni depot : seule la ligne en base existe', async () => {
  const t = await setup()
  try {
    const r = await t.post('', {})
    assert.equal(r.res.status, 303)
    const chat = getChat(t.c.db, t.project.id, Number(/chats\/(\d+)/.exec(r.res.headers.get('location')!)![1]))!
    assert.equal(chat.title, 'Nouveau chat')
    assert.equal(chat.branch_open, false)
    assert.equal(t.c.db.prepare("SELECT COUNT(*) AS n FROM jobs").get()!.n, 0, 'aucune tache : rien n\'est prepare sur un Worker')
    const page = (await t.c.call('GET', `${t.base}/${chat.id}`)).text
    assert.match(page, /class="chip accent"[^>]*>Atelier</, 'l\'en-tete montre l\'atelier')
    assert.ok(!page.includes(`>${chat.branch}<`), 'aucune branche n\'est affichee tant qu\'elle n\'est pas ouverte')
    assert.doesNotMatch(page, /Maquette UI/, 'plus de bouton « Maquette UI » : un seul type de chat')
    assert.match(page, /Que veux-tu faire/)
    assert.match(page, /idee d'interface/)
  } finally { await t.close() }
})

test('la branche s\'ouvre quand l\'IA modifie le projet : le chat s\'en souvient et la transmet aux tours suivants', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Branche')
    await t.send(chat.id, 'Une idee de HUD ?')
    await t.settle(chat.id)
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.branch_open, false, 'discussion : aucune branche')
    assert.equal(t.payloads[0].project!.open, false)
    assert.ok(!(await t.page(chat.id)).includes(`>${getChat(t.c.db, t.project.id, chat.id)!.branch}<`))

    await t.send(chat.id, 'Ok, OUVRE la branche et code-le')
    await t.settle(chat.id)
    const opened = getChat(t.c.db, t.project.id, chat.id)!
    assert.equal(opened.branch_open, true, 'l\'IA a ouvert la branche pendant ce tour')
    assert.equal(t.payloads[1].project!.open, false, 'au moment de la demande, elle n\'etait pas ouverte')
    const html = await t.page(chat.id)
    assert.ok(html.includes(`${opened.branch}</span>`), 'la branche apparait dans l\'en-tete')
    assert.doesNotMatch(html, /class="chip accent"[^>]*>Atelier</)

    await t.send(chat.id, 'Continue')
    await t.settle(chat.id)
    assert.equal(t.payloads[2].project!.open, true, 'les tours suivants savent que la branche est ouverte')
    assert.equal(t.payloads[2].project!.branch, opened.branch)
  } finally { await t.close() }
})

test('l\'atelier part du depot de maquette choisi dans le compte GitHub (et sa branche) ; le jeton GitHub n\'est jamais transmis', async () => {
  const t = await setup()
  const savedFallback = config.uiTemplateRepo
  config.uiTemplateRepo = null
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Atelier')
    // 1. rien choisi, pas de depot par defaut : atelier vide
    await t.send(chat.id, 'Un')
    await t.settle(chat.id)
    assert.equal(t.payloads[0].atelier, null)
    // 2. depot choisi dans Compte > GitHub
    saveConnection(t.c.db, t.userId, 'acme', 'ghp_secret_token')
    updateUiTemplate(t.c.db, t.userId, 'acme/mon-kit-ui', 'ui-v2')
    await t.send(chat.id, 'Deux')
    await t.settle(chat.id)
    assert.deepEqual(t.payloads[1].atelier, { url: 'https://github.com/acme/mon-kit-ui.git', base: 'ui-v2' })
    assert.ok(!JSON.stringify(t.payloads).includes('ghp_secret_token'))
    // 3. sans branche choisie
    updateUiTemplate(t.c.db, t.userId, 'acme/mon-kit-ui', null)
    await t.send(chat.id, 'Trois')
    await t.settle(chat.id)
    assert.deepEqual(t.payloads[2].atelier, { url: 'https://github.com/acme/mon-kit-ui.git', base: null })
    // 4. depot par defaut de l'instance pour qui n'a rien choisi
    updateUiTemplate(t.c.db, t.userId, null, null)
    config.uiTemplateRepo = 'org/defaut'
    await t.send(chat.id, 'Quatre')
    await t.settle(chat.id)
    assert.deepEqual(t.payloads[3].atelier, { url: 'https://github.com/org/defaut.git', base: null })
  } finally { config.uiTemplateRepo = savedFallback; await t.close() }
})

test('consommation : le Host retient le contexte deja envoye et le Worker ne le renvoie que s il change', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Cout')
    const ctx = () => ({ ...(t.c.db.prepare('SELECT context_hash AS h, context_age AS a FROM chats WHERE id = ?').get(chat.id) as { h: string | null; a: number }) })
    assert.deepEqual(ctx(), { h: null, a: 0 })
    await t.send(chat.id, 'Premier message')
    await t.settle(chat.id)
    assert.deepEqual([t.payloads[0].contextHash, t.payloads[0].contextAge], [null, 0], 'rien envoye encore')
    assert.deepEqual(ctx(), { h: 'abcdef0123456789', a: 0 }, 'contexte envoye : age remis a zero')
    await t.send(chat.id, 'Deuxieme')
    await t.settle(chat.id)
    assert.deepEqual([t.payloads[1].contextHash, t.payloads[1].contextAge], ['abcdef0123456789', 0])
    assert.deepEqual(ctx(), { h: 'abcdef0123456789', a: 1 }, 'contexte NON renvoye : un message de plus')
    await t.send(chat.id, 'Troisieme')
    await t.settle(chat.id)
    assert.equal(t.payloads[2].contextAge, 1)
    assert.equal(ctx().a, 2)
    // rappel periodique apres 10 messages
    t.c.db.prepare('UPDATE chats SET context_age = 10 WHERE id = ?').run(chat.id)
    await t.send(chat.id, 'Quatrieme')
    await t.settle(chat.id)
    assert.equal(ctx().a, 0, 'contexte renvoye : age remis a zero')
  } finally { await t.close() }
})

test('consommation : cout cumule du chat dans l en-tete (et en direct), plafond atteint signale', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Cout')
    assert.match(await t.page(chat.id), /class="chip chat-cost"[^>]* hidden>/, 'pas de cout avant la premiere reponse')
    await t.send(chat.id, 'Un')
    await t.settle(chat.id)
    await t.send(chat.id, 'Deux')
    await t.settle(chat.id)
    const html = await t.page(chat.id)
    assert.match(html, /class="chip chat-cost"[^>]*>≈ 0\.025 \$ · 2 reponses<\/span>/, '2 x 0,0123 $')
    const live = JSON.parse((await t.c.call('GET', `${t.base}/${chat.id}/live`, undefined, { accept: 'application/json' })).text) as { cost: string }
    assert.equal(live.cost, '≈ 0.025 $ · 2 reponses')
    assert.doesNotMatch(html, /limite de tours atteinte/)
    await t.send(chat.id, 'Un gros travail LIMITE')
    await t.settle(chat.id)
    assert.match(await t.page(chat.id), /limite de tours atteinte/)
  } finally { await t.close() }
})

test('dossiers : creer, ranger un chat, renommer, supprimer (les chats retournent a la racine), refus des doublons et des chats d un autre projet', async () => {
  const t = await setup()
  try {
    const projectId = t.project.id
    const a = createChat(t.c.db, projectId, 'Alpha')
    const b = createChat(t.c.db, projectId, 'Beta')
    const csrf = csrfOf(await t.page(a.id))
    const post = (path: string, body: Record<string, string>) => t.c.call('POST', path, { csrf, ...body }, { accept: 'application/json' })
    const base = `/projects/${projectId}`

    const made = await post(`${base}/folders`, { name: 'Interface' })
    assert.equal(made.res.status, 200)
    const folderId = (JSON.parse(made.text) as { id: number }).id
    assert.equal(listFolders(t.c.db, projectId).length, 1)
    assert.equal((await post(`${base}/folders`, { name: 'interface' })).res.status, 400, 'meme nom (casse comprise) : refuse')
    assert.equal((await post(`${base}/folders`, { name: '  ' })).res.status, 400)
    assert.equal((await post(`${base}/folders`, { name: 'x'.repeat(41) })).res.status, 400)

    // ranger : seul le chat vise change, et son rang dans la liste aussi (updated_at intact)
    const before = getChat(t.c.db, projectId, a.id)!.updated_at
    assert.equal((await post(`${base}/chats/${a.id}/move`, { folder: String(folderId) })).res.status, 200)
    assert.equal(getChat(t.c.db, projectId, a.id)!.folder_id, folderId)
    assert.equal(getChat(t.c.db, projectId, b.id)!.folder_id, null)
    assert.equal(getChat(t.c.db, projectId, a.id)!.updated_at, before)
    assert.equal((await post(`${base}/chats/${a.id}/move`, { folder: '99999' })).res.status, 400, 'dossier inconnu')
    assert.equal((await post(`${base}/chats/${a.id}/move`, { folder: 'abc' })).res.status, 400)

    // la liste montre le dossier et son chat, puis les chats sans dossier a part
    const side = JSON.parse((await t.c.call('GET', `${base}/chats/sidebar`)).text) as { list: string }
    assert.match(side.list, new RegExp(String.raw`data-folder="${folderId}"[\s\S]*Alpha[\s\S]*Sans dossier[\s\S]*Beta`))

    // un dossier d'un autre projet ne peut pas recevoir mon chat, ni etre supprime d'ici
    const otherProject = createProject(t.c.db, t.userId, { name: 'Autre', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
    const foreign = createFolder(t.c.db, otherProject.id, 'Ailleurs')
    assert.ok(typeof foreign !== 'string')
    const foreignId = (foreign as { id: number }).id
    assert.equal((await post(`${base}/chats/${b.id}/move`, { folder: String(foreignId) })).res.status, 400)
    assert.equal(getChat(t.c.db, projectId, b.id)!.folder_id, null)
    assert.equal((await post(`${base}/folders/${foreignId}/delete`, {})).res.status, 404)
    assert.equal(listFolders(t.c.db, otherProject.id).length, 1)

    // creer un chat directement dans un dossier
    const inside = await post(`${base}/chats`, { folder: String(folderId) })
    assert.equal(getChat(t.c.db, projectId, (JSON.parse(inside.text) as { id: number }).id)!.folder_id, folderId)

    assert.equal((await post(`${base}/folders/${folderId}/rename`, { name: 'UI' })).res.status, 200)
    assert.equal(listFolders(t.c.db, projectId)[0].name, 'UI')

    // supprimer le dossier : ses chats ne sont PAS supprimes
    assert.equal((await post(`${base}/folders/${folderId}/delete`, {})).res.status, 200)
    assert.equal(listFolders(t.c.db, projectId).length, 0)
    assert.equal(getChat(t.c.db, projectId, a.id)!.folder_id, null)

    // volet seul : fragment HTML pour la page a volets, et pas de fuite vers un autre compte
    const pane = JSON.parse((await t.c.call('GET', `${base}/chats/${a.id}/pane`)).text) as { html: string }
    assert.match(pane.html, /^<section class="chat-pane" data-chat="\d+"/)
    assert.match(pane.html, /data-live="[^"]*\/live"/)
    const intruder = await createUser(t.c.db, 'autre2@example.com', 'correct horse battery')
    const theirs = createChat(t.c.db, createProject(t.c.db, intruder.id, { name: 'X', groupId: null, groupName: null, githubRepo: 'x/y', robloxAccountId: null }).id, 'Prive')
    assert.equal((await t.c.call('GET', `${base}/chats/${theirs.id}/pane`)).res.status, 404)
  } finally { await t.close() }
})

test('changer de chat : les plus recemment crees d abord, 20 au plus, filtre par mot-cle (titre ou messages), limite au projet', async () => {
  const t = await setup()
  try {
    const projectId = t.project.id
    const made = Array.from({ length: 25 }, (_, i) => createChat(t.c.db, projectId, `Chat ${i}`))
    const special = createChat(t.c.db, projectId, 'Boutique 100%')
    const other = createProject(t.c.db, t.userId, { name: 'Autre', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
    createChat(t.c.db, other.id, 'Chat etranger')
    t.c.db.prepare('UPDATE chats SET created_at = id WHERE project_id = ?').run(projectId) // ordre de creation sans egalite
    const get = async (q: string) => JSON.parse((await t.c.call('GET', `/projects/${projectId}/chats/search?q=${encodeURIComponent(q)}`)).text) as { chats: { id: number; title: string }[]; limit: number }

    const all = await get('')
    assert.equal(all.chats.length, 20)
    assert.equal(all.chats[0].id, special.id, 'le plus recent en premier')
    assert.ok(all.chats.every((c) => c.title !== 'Chat etranger'))
    assert.deepEqual((await get('chat 3')).chats.map((c) => c.title).sort(), ['Chat 13', 'Chat 23', 'Chat 3'])
    assert.deepEqual((await get('100%')).chats.map((c) => c.id), [special.id], '% est cherche tel quel')
    assert.equal((await get('inexistant')).chats.length, 0)
    t.c.db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, created_at) VALUES (?, 'user', 'parle moi du dragon', 'done', 1)").run(made[7].id)
    assert.deepEqual((await get('DRAGON')).chats.map((c) => c.id), [made[7].id], 'le texte des messages compte aussi')
  } finally { await t.close() }
})

test('mode : executant par defaut, choisi au premier message, puis seulement executant -> orchestrateur ; transmis au Worker avec la verification', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Modes')
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.agent_mode, 'executant', 'chats existants et nouveaux : executant')
    assert.match(await t.page(chat.id), /<select name="mode"[^>]*data-mode="executant"(?![^>]*disabled)/)

    await t.post(`/${chat.id}/messages`, { prompt: 'Premier', mode: 'orchestrateur' })
    await t.settle(chat.id)
    assert.equal(t.payloads[0].mode, 'orchestrateur')
    assert.equal(t.payloads[0].checkMode, true, 'premier message : verifie')
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.agent_mode, 'orchestrateur')
    // un orchestrateur qui a travaille le reste : la liste est figee et le Host ignore une autre valeur
    assert.match(await t.page(chat.id), /<select name="mode"[^>]*disabled/)
    await t.post(`/${chat.id}/messages`, { prompt: 'Deuxieme', mode: 'executant' })
    await t.settle(chat.id)
    assert.equal(t.payloads[1].mode, 'orchestrateur')
    assert.equal(t.payloads[1].checkMode, false, 'orchestrateur ensuite : plus de verification')

    // executant : verifie a chaque message, et peut passer en orchestrateur en cours de route
    const ex = createChat(t.c.db, t.project.id, 'Exec')
    await t.post(`/${ex.id}/messages`, { prompt: 'Un', mode: 'executant' })
    await t.settle(ex.id)
    await t.post(`/${ex.id}/messages`, { prompt: 'Deux' })
    await t.settle(ex.id)
    assert.deepEqual([t.payloads[2].checkMode, t.payloads[3].checkMode, t.payloads[3].mode], [true, true, 'executant'], 'mode absent : garde')
    await t.post(`/${ex.id}/messages`, { prompt: 'Trois', mode: 'orchestrateur' })
    await t.settle(ex.id)
    assert.equal(t.payloads[4].mode, 'orchestrateur')
    assert.match(await t.page(ex.id), /chip accent chat-mode[^>]*>Orchestrateur/)
  } finally { await t.close() }
})

test('mode : desaccord du classement -> question avec deux boutons ; le choix relance la meme demande sans verification, dans la meme reponse', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Boss')
    await t.post(`/${chat.id}/messages`, { prompt: 'Implemente le boss COMPLEXE', mode: 'executant' })
    await t.settle(chat.id)
    let msgs = listMessages(t.c.db, chat.id)
    assert.equal(msgs.length, 2)
    const ask = msgs[1]
    assert.deepEqual(ask.details?.modeCheck, { chosen: 'executant', suggested: 'orchestrateur', reason: 'Plusieurs <b>etapes</b>.' })
    const html = await t.page(chat.id)
    assert.match(html, /Passer en Orchestrateur et lancer/)
    assert.match(html, /Garder Executant et lancer/)
    assert.doesNotMatch(html, /<b>etapes/, 'raison echappee')
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.work_count, 0, 'la question ne compte pas comme du travail')

    // choix perime ou mode inconnu : refuse
    assert.equal((await t.post(`/${chat.id}/mode-choice`, { message: '999', mode: 'orchestrateur' })).res.status, 409)
    assert.equal((await t.post(`/${chat.id}/mode-choice`, { message: String(ask.id), mode: 'autre' })).res.status, 400)

    const r = await t.post(`/${chat.id}/mode-choice`, { message: String(ask.id), mode: 'orchestrateur' })
    assert.equal(r.res.status, 200)
    await t.settle(chat.id)
    msgs = listMessages(t.c.db, chat.id)
    assert.equal(msgs.length, 2, 'pas de nouveau message : la question devient la reponse')
    assert.equal(msgs[1].status, 'done')
    assert.match(msgs[1].content, /^Reponse 1/)
    const last = t.payloads[t.payloads.length - 1]
    assert.deepEqual([last.prompt, last.mode, last.checkMode], ['Implemente le boss COMPLEXE', 'orchestrateur', false])
    assert.equal(getChat(t.c.db, t.project.id, chat.id)!.agent_mode, 'orchestrateur')
    assert.equal((await t.post(`/${chat.id}/mode-choice`, { message: String(ask.id), mode: 'orchestrateur' })).res.status, 409, 'deja traite')

    // garder son mode : relance telle quelle
    const keep = createChat(t.c.db, t.project.id, 'Garde')
    await t.post(`/${keep.id}/messages`, { prompt: 'Encore COMPLEXE', mode: 'executant' })
    await t.settle(keep.id)
    const q = listMessages(t.c.db, keep.id)[1]
    assert.equal((await t.post(`/${keep.id}/mode-choice`, { message: String(q.id), mode: 'executant' })).res.status, 200)
    await t.settle(keep.id)
    assert.deepEqual([t.payloads[t.payloads.length - 1].mode, t.payloads[t.payloads.length - 1].checkMode], ['executant', false])
  } finally { await t.close() }
})

test('relais : taille du contexte affichee ; au-dela du seuil la conversation est oubliee et le resume part avec le message suivant, une seule fois', async () => {
  const t = await setup()
  try {
    const w = t.addWorker('PC')
    await t.online(w.id)
    const chat = createChat(t.c.db, t.project.id, 'Long')
    await t.send(chat.id, 'Tour CTX=42000')
    await t.settle(chat.id)
    let ch = getChat(t.c.db, t.project.id, chat.id)!
    assert.equal(ch.context_tokens, 42000)
    assert.ok(ch.session_id)
    assert.match(await t.page(chat.id), /Contexte 42k/)

    await t.send(chat.id, 'Gros tour CTX=210000')
    await t.settle(chat.id)
    ch = getChat(t.c.db, t.project.id, chat.id)!
    assert.deepEqual([ch.session_id, ch.relay_note, ch.context_tokens, ch.relay_count], [null, 'Resume du tour 2', null, 1])
    assert.equal(t.payloads[1].contextTokens, 42000)
    const html = await t.page(chat.id)
    assert.match(html, /Contexte relaye/)
    assert.match(html, /conversation relayee/)

    await t.send(chat.id, 'La suite')
    await t.settle(chat.id)
    assert.deepEqual([t.payloads[2].sessionId, t.payloads[2].relayNote], [null, 'Resume du tour 2'])
    ch = getChat(t.c.db, t.project.id, chat.id)!
    assert.equal(ch.relay_note, null, 'le resume a servi')
    assert.ok(ch.session_id)
    await t.send(chat.id, 'Encore')
    await t.settle(chat.id)
    assert.equal(t.payloads[3].relayNote, null)
  } finally { await t.close() }
})

/** Un chat avec son Worker ; `stop` : envoie un message et l'arrete pendant la reponse. */
async function interruptSetup(caps?: string[]) {
  const t = await setup()
  const w = t.addWorker('PC', caps)
  await t.online(w.id)
  const chat = createChat(t.c.db, t.project.id, 'Coupures')
  const last = () => t.payloads[t.payloads.length - 1]
  const get = () => getChat(t.c.db, t.project.id, chat.id)!
  const say = async (prompt: string, body: Record<string, string> = {}) => { await t.post(`/${chat.id}/messages`, { prompt, ...body }); await t.settle(chat.id) }
  const stop = async (prompt: string) => {
    const n = t.payloads.length
    await t.send(chat.id, prompt)
    const jobId = listMessages(t.c.db, chat.id).at(-1)!.job_id!
    await waitFor(() => t.payloads.length > n && t.c.db.prepare("SELECT 1 FROM job_events WHERE job_id = ? AND kind = 'text'").get(jobId) !== undefined, 'reponse commencee')
    await t.post(`/${chat.id}/cancel`)
    await t.settle(chat.id)
    assert.equal(listMessages(t.c.db, chat.id).at(-1)!.status, 'cancelled')
  }
  return { ...t, w, chat, last, get, say, stop }
}

test('reponse arretee pendant le premier message : la conversation commencee est reprise (et la branche ouverte retenue)', async () => {
  const t = await interruptSetup()
  try {
    await t.stop('Un donjon DEMARRE OUVRE SLOW')
    assert.deepEqual([t.get().session_id, t.get().worker_id, t.get().branch_open], ['cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee', t.w.id, true])
    await t.say('Reprend')
    assert.equal(t.last().sessionId, 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee')
    assert.equal(t.last().project!.open, true)
    assert.match(t.last().interrupted!, /^Ta reponse precedente a ete coupee avant la fin \(arretee par l'utilisateur\)\./)
    assert.doesNotMatch(t.last().interrupted!, /Un donjon/, 'deja dans la conversation : pas repete')
    await t.say('Suite')
    assert.equal(t.last().interrupted, null, 'une reponse terminee : plus rien a signaler')
  } finally { await t.close() }
})

test('reponse coupee avant que l IA ait annonce sa conversation : la demande et ce qui a ete dit et fait sont racontes au message suivant', async () => {
  const t = await interruptSetup()
  try {
    await t.say('Message 1')
    await t.stop('Message 2 SLOW')
    await t.say('Message 3 BOOM')
    await t.say('Reprend')
    const note = t.last().interrupted!
    assert.ok(t.last().sessionId, 'la conversation du message 1 continue')
    assert.match(note, /\[Utilisateur\]\nMessage 2 SLOW\n\n\[IA, reponse coupee avant la fin : arretee par l'utilisateur\]\n\(reflexion\) Je dois <b>reflechir<\/b> au probleme\n- Lecture de a\.txt\nJe commence par regarder\./)
    assert.match(note, /Message 2[\s\S]*Message 3 BOOM[\s\S]*Claude n'est pas connecte/, 'dans l ordre, avec la cause')
    assert.doesNotMatch(note, /Message 1|Reprend\b/, 'ni ce que la conversation contient deja, ni le message actuel')
    await t.say('Suite')
    assert.equal(t.last().interrupted, null)
  } finally { await t.close() }
})

test('reponse coupee tres longue : les paroles de l IA passent avant ses actions, les repetitions sont comptees', async () => {
  const t = await interruptSetup()
  try {
    await t.stop('Long SLOW')
    const jobId = listMessages(t.c.db, t.chat.id).at(-1)!.job_id!
    addJobEvent(t.c.db, jobId, 'info', 'Il reste la porte a poser.', 'text')
    for (let i = 0; i < 3; i++) addJobEvent(t.c.db, jobId, 'info', 'Capture', 'tool')
    for (let i = 0; i < 200; i++) addJobEvent(t.c.db, jobId, 'info', `Lecture de C:/Espace de travail/jeu/branches/ai+chat-1/src/fichier-${i}.ts`, 'tool')
    await t.say('Reprend')
    const note = t.last().interrupted!
    assert.ok(note.length < 7000, String(note.length))
    assert.match(note, /Je commence par regarder\.\nIl reste la porte a poser\.\n\[…\]\n- Lecture de src\/fichier-\d+\.ts/)
    assert.match(note, /fichier-199\.ts/, 'la fin est gardee')
    await t.stop('Court SLOW')
    const next = listMessages(t.c.db, t.chat.id).at(-1)!.job_id!
    for (let i = 0; i < 3; i++) addJobEvent(t.c.db, next, 'info', 'Capture', 'tool')
    await t.say('Reprend')
    assert.match(t.last().interrupted!, /- Capture \(x3\)/)
  } finally { await t.close() }
})

test('coupure juste apres un relais : le compte rendu et la reponse coupee partent tous les deux', async () => {
  const t = await interruptSetup()
  try {
    await t.say('Gros travail CTX=160000')
    await t.stop('La suite SLOW')
    await t.say('Reprend')
    assert.deepEqual([t.last().sessionId, t.last().relayNote], [null, 'Resume du tour 1'])
    assert.match(t.last().interrupted!, /La suite SLOW[\s\S]*Je commence par regarder/)
    assert.doesNotMatch(t.last().interrupted!, /Gros travail/, 'deja dans le compte rendu')
  } finally { await t.close() }
})

test('reponse coupee puis changement d IA : la nouvelle sait ce que l autre avait commence', async () => {
  const t = await interruptSetup(['git', 'claude', 'codex'])
  try {
    await t.say('Message 1')
    await t.stop('Message 2 DEMARRE SLOW')
    await t.say('Termine', { provider: 'codex' })
    assert.deepEqual([t.last().provider, t.last().sessionId, t.last().interrupted], ['codex', null, null])
    assert.match(t.last().relayNote!, /Claude -> Astra[\s\S]*Message 1[\s\S]*Reponse 1[\s\S]*Message 2[\s\S]*reponse coupee[\s\S]*Je commence par regarder/)
  } finally { await t.close() }
})

test('conversation effacee par le CLI : le message suivant repart des derniers echanges au lieu d echouer sans fin', async () => {
  const t = await interruptSetup()
  try {
    await t.say('Message 1')
    await t.say('PERDUE')
    assert.equal(t.get().session_id, null)
    await t.say('Et maintenant')
    assert.equal(t.last().sessionId, null)
    assert.match(t.last().relayNote!, /n'est plus disponible[\s\S]*Message 1[\s\S]*Reponse 1[\s\S]*PERDUE/)
  } finally { await t.close() }
})

test('choix du mode apres une coupure : la demande relancee n est pas prise pour un tour passe', async () => {
  const t = await interruptSetup()
  try {
    await t.stop('Message 1 SLOW')
    await t.say('Un systeme COMPLEXE')
    const question = listMessages(t.c.db, t.chat.id).at(-1)!
    await t.post(`/${t.chat.id}/mode-choice`, { message: String(question.id), mode: 'orchestrateur' })
    await t.settle(t.chat.id)
    assert.equal(t.last().prompt, 'Un systeme COMPLEXE')
    assert.match(t.last().interrupted!, /Message 1 SLOW/)
    assert.doesNotMatch(t.last().interrupted!, /COMPLEXE/)
  } finally { await t.close() }
})
