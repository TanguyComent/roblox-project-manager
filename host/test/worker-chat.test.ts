import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_TITLE, aiTitle, createChat, getChat, renameChat, titleFromFirstMessage, wantsAiTitle } from '../src/chats.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, registerAndEnable } from './helpers.ts'

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const chat = createChat(c.db, project.id, 'Test')
  const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  markJobRunning(c.db, job, w.id)
  const wpost = (path: string, body: Record<string, unknown>) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, ...body }) })
  return { c, project, wpost, chat }
}

test('nom du chat choisi par l IA : remplace le titre provisoire et la branche ; jamais apres un renommage ni une branche ouverte', async () => {
  const t = await setup()
  const db = t.c.db
  // la tache du setup porte sur t.chat : on le remet a l etat « nouveau chat »
  db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(DEFAULT_TITLE, t.chat.id)
  titleFromFirstMessage(db, getChat(db, t.project.id, t.chat.id)!, 'Est-ce que tu peux ajouter un systeme de combos au combat ?')
  assert.equal(wantsAiTitle(db, t.chat.id), true)
  const r = (await (await t.wpost('/api/worker/chat-title', { title: '  Systeme de combos\n' })).json()) as { title: string; branch: string; renamed: boolean }
  assert.deepEqual(r, { title: 'Systeme de combos', branch: `ai/chat-${t.chat.id}-systeme-de-combos`, renamed: true })
  const after = getChat(db, t.project.id, t.chat.id)!
  assert.deepEqual([after.title, after.branch], ['Systeme de combos', `ai/chat-${t.chat.id}-systeme-de-combos`])
  assert.equal(wantsAiTitle(db, t.chat.id), false, 'une seule fois')
  assert.equal(aiTitle(db, t.chat.id, 'Autre nom')!.renamed, false)
  // renomme par l utilisateur avant la reponse de l IA : son titre reste
  const c2 = createChat(db, t.project.id)
  titleFromFirstMessage(db, c2, 'Une palette pour le lobby')
  renameChat(db, t.project.id, c2.id, 'Mon titre')
  assert.equal(wantsAiTitle(db, c2.id), false)
  assert.deepEqual(aiTitle(db, c2.id, 'Palette du lobby'), { title: 'Mon titre', branch: getChat(db, t.project.id, c2.id)!.branch, renamed: false })
  // branche deja ouverte : le nom ne change plus
  const c3 = createChat(db, t.project.id)
  titleFromFirstMessage(db, c3, 'Une boutique')
  db.prepare('UPDATE chats SET branch_open = 1 WHERE id = ?').run(c3.id)
  assert.equal(aiTitle(db, c3.id, 'Boutique')!.renamed, false)
  // garde-fous : jeton
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/chat-title`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
})
