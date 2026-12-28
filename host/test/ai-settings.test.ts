import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Db } from '../src/db.ts'
import { aiCatalog, aiDefaultOf, createChat, getChat } from '../src/chats.ts'
import { createProject } from '../src/projects.ts'
import { createWorker, setWorkerModels } from '../src/workers.ts'
import { client, csrfOf, registerAndEnable } from './helpers.ts'

const ULTRA = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const CODEX = { id: 'codex', models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ULTRA, default: true }, { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ULTRA }, { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ULTRA.slice(0, 5) }] }
/** Un Worker de l'utilisateur, avec les modeles que ses CLI ont annonces. */
function announce(db: Db, userId: number, name: string, caps: unknown, seen = 1) {
  const w = createWorker(db, userId, name, null)
  assert.ok(w.ok)
  db.prepare('UPDATE workers SET last_seen_at = ? WHERE id = ?').run(seen, w.id)
  setWorkerModels(db, w.id, caps)
  return w.id
}

test('modeles : ceux annonces par les CLI du Worker, sinon une liste de secours sans version', async () => {
  const c = client()
  await registerAndEnable(c)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const list = (p: string) => aiCatalog(c.db, userId).find((x) => x.value === p)!.models.map((m) => [m.value, m.label])
  assert.deepEqual(list('claude'), [['', 'Modele par defaut'], ['fable', 'Fable'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']])
  assert.deepEqual(list('codex'), [['', 'Modele par defaut']])

  const claude = (label: string) => ({ id: 'claude', models: [{ id: 'opus', label, efforts: ['low', 'turbo'] }, { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] }] })
  const id = announce(c.db, userId, 'PC', [claude('Opus 5.5'), CODEX], 10)
  assert.deepEqual(list('claude'), [['', 'Modele par defaut'], ['opus', 'Opus 5.5'], ['claude-haiku-4-5', 'Haiku 4.5']])
  assert.deepEqual(list('codex')[0], ['', 'Modele par defaut (GPT-6.3 Astra)'])
  const models = aiCatalog(c.db, userId)[0].models
  assert.deepEqual(models[1].efforts.map((e) => e.label), ['Effort par defaut', 'Faible', 'turbo'], 'un effort inconnu reste utilisable')
  assert.deepEqual(models[2].efforts.map((e) => e.value), [''], 'modele sans effort reglable')

  // CLI mis a jour ; puis reconnexion, avant que le Worker ait reinterroge ses CLI : rien ne se perd
  setWorkerModels(c.db, id, [claude('Opus 5.6')])
  setWorkerModels(c.db, id, [{ id: 'claude', label: 'Claude Code', version: '2.1.358' }])
  assert.deepEqual([list('claude')[1][1], list('codex').length], ['Opus 5.6', 4])

  // un autre Worker, vu moins recemment, ne passe pas devant
  announce(c.db, userId, 'Vieux', [claude('Opus 4')], 5)
  assert.equal(list('claude')[1][1], 'Opus 5.6')

  // un Worker n'injecte rien : identifiants, doublons et longueurs verifies ; une liste vide apres tri est ignoree
  setWorkerModels(c.db, id, [{ id: 'claude', models: [{ id: '--danger' }, { id: 'a b' }, null, { id: 'ok', label: 'L'.repeat(500), efforts: ['--x', 'high', 'high', 3] }, { id: 'ok' }] }, { id: 'codex', models: [{ id: '../x' }] }, { id: 'git', models: [{ id: 'x' }] }])
  const [safe] = aiCatalog(c.db, userId)
  assert.deepEqual([safe.models.length, safe.models[1].value, safe.models[1].label.length, safe.models[1].efforts.map((e) => e.value)], [2, 'ok', 60, ['', 'high']])
  assert.equal(list('codex').length, 4)
})

test('Default model : regle sur la page Compte, applique aux nouveaux chats seulement', async () => {
  const c = client()
  await registerAndEnable(c)
  const page = (await c.call('GET', '/account')).text
  const csrf = csrfOf(page)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const pid = createProject(c.db, userId, { name: 'Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null }).id
  announce(c.db, userId, 'PC', [CODEX])
  const save = (o: Record<string, string>) => c.call('POST', '/account/ai', { csrf, ...o })
  const choice = (id: number) => { const x = getChat(c.db, pid, id)!; return [x.provider, x.model, x.effort] }

  assert.match(page, /Default model[\s\S]*<option value="claude" selected>[\s\S]*<option value="opus">Opus/)
  const old = createChat(c.db, pid, 'Avant')
  assert.deepEqual(choice(old.id), ['claude', null, null], 'sans reglage : comme avant')

  assert.equal((await save({ csrf: 'faux', provider: 'codex', model: '', effort: '' })).res.status, 403)
  for (const bad of [{ provider: 'gemini' }, { provider: 'claude', model: 'gpt-6-luna' }, { provider: 'claude', model: 'opus', effort: 'ultra' }, { provider: 'codex', model: 'opus' }, {}]) {
    assert.equal((await save({ model: '', effort: '', ...bad } as Record<string, string>)).res.status, 400, JSON.stringify(bad))
  }
  const r = await save({ provider: 'claude', model: 'opus', effort: 'high' })
  assert.deepEqual([r.res.status, r.res.headers.get('location')], [303, '/account?i=saved#ai'])
  assert.deepEqual(choice(createChat(c.db, pid).id), ['claude', 'opus', 'high'])

  await save({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' })
  assert.match((await c.call('GET', '/account?i=saved')).text, /Reglage enregistre[\s\S]*value="codex" selected[\s\S]*value="gpt-6.2-sol" selected[\s\S]*value="ultra" selected/)
  const made = await c.call('POST', `/projects/${pid}/chats`, { csrf })
  const html = (await c.call('GET', made.res.headers.get('location')!)).text
  assert.match(html, /value="codex" selected[\s\S]*value="gpt-6.2-sol" selected[\s\S]*value="ultra" selected/, 'le composeur du nouveau chat')
  assert.deepEqual(choice(old.id), ['claude', null, null], 'un chat existant ne bouge pas')

  // un modele ou un effort retire du catalogue ne bloque pas les nouveaux chats
  c.db.prepare("UPDATE ai_settings SET model = 'gpt-5-vieux'").run()
  assert.deepEqual(aiDefaultOf(c.db, userId), { provider: 'codex', model: null, effort: null })
  c.db.prepare("UPDATE ai_settings SET model = 'gpt-6-luna'").run()
  assert.deepEqual(aiDefaultOf(c.db, userId), { provider: 'codex', model: 'gpt-6-luna', effort: null })
})
