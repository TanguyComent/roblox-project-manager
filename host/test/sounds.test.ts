import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addExchange, createChat } from '../src/chats.ts'
import { config } from '../src/config.ts'
import { SoundError, cleanElevenKey, createElevenLabsClient, elevenFailure, type ElevenLabsClient, type SoundRequest } from '../src/elevenlabs.ts'
import { setAutoPublish } from '../src/library-publish.ts'
import { createProject } from '../src/projects.ts'
import type { AssetOperation, AssetUpload } from '../src/roblox.ts'
import { MAX_PER_DAY, getSound } from '../src/sounds.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { fakeRoblox } from './fake-roblox.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'
import { connectRoblox } from './roblox-helpers.ts'

config.dataDir = mkdtempSync(join(tmpdir(), 'rpm-sounds-data-'))

/** MP3 44,1 kHz 128 kbit/s de n trames (26,12 ms chacune), precede d'un en-tete ID3 comme les vrais fichiers. */
const mp3 = (n = 40) => {
  const frame = Buffer.alloc(417)
  Buffer.from([0xff, 0xfb, 0x90, 0x00]).copy(frame)
  const id3 = Buffer.alloc(10 + 35); id3.write('ID3\x04', 0, 'latin1'); id3[9] = 35
  return Buffer.concat([id3, ...Array.from({ length: n }, () => frame)])
}
const KEY = 'sk_secretkey1234567890abcd'
const file = (id: string) => join(config.dataDir, 'sounds', id)

async function setup(o: { roblox?: boolean } = {}) {
  const asked: (SoundRequest & { key: string })[] = []
  let answer: () => { data: Buffer; credits: number | null } = () => ({ data: mp3(), credits: 40 })
  const eleven: ElevenLabsClient = { async generate(key, r) { asked.push({ key, ...r }); return answer() } }
  const uploads: AssetUpload[] = []
  let op: AssetOperation = { done: true, assetId: '777', moderation: 'approved', error: null }
  const base = fakeRoblox().client
  const roblox = { ...base, createAsset: async (_k: string, up: AssetUpload) => { uploads.push(up); return { operationId: `op${uploads.length}` } }, getAssetOperation: async () => op } as typeof base
  const c = client({ eleven, roblox, publishSleep: async () => {} })
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users').get() as { id: number }).id
  const account = o.roblox === false ? undefined : (await connectRoblox(c)).accountId
  c.db.prepare("UPDATE roblox_accounts SET scopes_json = ?").run(JSON.stringify([{ name: "asset", operations: ["write"], userIds: [], groupIds: [], universeIds: [] }])) // la cle factice ne sait pas envoyer d'assets
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: account ?? null })
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const open = (projectId: number) => {
    const chat = createChat(c.db, projectId, 'Test')
    const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
    addExchange(c.db, chat.id, 'Un son', job)
    markJobRunning(c.db, job, w.id)
    const auth = { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }
    const post = async (path: string, body: Record<string, unknown>) => { const r = await c.app.request(`${ORIGIN}/api/worker/sounds${path}`, { method: 'POST', headers: auth, body: JSON.stringify({ jobId: job, ...body }) }); return { status: r.status, j: (await r.json()) as Record<string, any> } }
    const search = async (q = '') => ((await (await c.app.request(`${ORIGIN}/api/worker/sounds?jobId=${job}&q=${encodeURIComponent(q)}`, { headers: auth })).json()) as { sounds: Record<string, any>[] }).sounds
    return { chat, job, post, search, make: (x: Record<string, unknown> = {}) => post('', { kind: 'effect', title: 'Coup d\'epee', prompt: 'sword slash', ...x }) }
  }
  return { c, csrf, userId, project, asked, uploads, open, ...open(project.id), answer: (f: typeof answer) => { answer = f }, op: (x: AssetOperation) => { op = x }, key: () => c.call('POST', '/account/elevenlabs', { csrf, apiKey: KEY }) }
}

test('cle ElevenLabs : forme, enregistrement chiffre, page Compte, retrait ; sans cle, erreur calme et aucun appel', async () => {
  assert.equal(cleanElevenKey(`  ${KEY} `), KEY)
  for (const bad of ['', 'court', 'sk_ avec des espaces dedans 1234']) assert.ok(typeof cleanElevenKey(bad) !== 'string', bad)
  const t = await setup({ roblox: false })
  const none = await t.make()
  assert.deepEqual([none.status, none.j.code], [409, 'not_configured'])
  assert.match(none.j.error, /ne reessaie pas/)
  assert.equal(t.asked.length, 0)
  assert.equal((await t.c.call('POST', '/account/elevenlabs', { csrf: 'faux', apiKey: KEY })).res.status, 403)
  assert.equal((await t.key()).res.headers.get('location'), '/account?e=saved')
  assert.ok(!(t.c.db.prepare('SELECT key_enc FROM elevenlabs_keys').get() as { key_enc: string }).key_enc.includes('secretkey'))
  const page = (await t.c.call('GET', '/account?e=saved')).text
  assert.match(page, /ElevenLabs \(sons\)[\s\S]*Cle ElevenLabs enregistree[\s\S]*…abcd/)
  assert.ok(!page.includes(KEY))
  await t.c.call('POST', '/account/elevenlabs/delete', { csrf: t.csrf })
  assert.equal((await t.make()).j.code, 'not_configured')
})

test('creation : bornes, son garde et affiche dans le chat, recherche limitee au projet, garde-fou par jour', async () => {
  const t = await setup({ roblox: false })
  await t.key()
  for (const bad of [{ kind: 'bruit' }, { title: ' ' }, { prompt: '' }, { duration: 31 }, { duration: 0.1 }, { duration: '5' }, { prompt: 'x'.repeat(451) }, { kind: 'music', duration: 241 }]) assert.equal((await t.make(bad)).status, 400, JSON.stringify(bad))
  assert.equal(t.asked.length, 0, 'rien n\'est paye pour une demande invalide')

  const r = await t.make({ title: 'Coup <b>', duration: 1, loop: true, vocals: true })
  assert.equal(r.status, 200)
  assert.deepEqual([r.j.duration, r.j.loop, r.j.credits, r.j.status, r.j.reference], [1.045, true, 40, 'unpublished', null])
  assert.deepEqual(t.asked[0], { key: KEY, kind: 'effect', prompt: 'sword slash', duration: 1, loop: true, vocals: true })
  assert.equal((await t.make({ kind: 'music', title: 'Lobby', prompt: 'calm', loop: true })).j.loop, false, 'pas de boucle pour une musique')
  assert.equal(t.asked[1].duration, null)

  const page = await t.c.call('GET', `/projects/${t.project.id}/chats/${t.chat.id}`)
  assert.match(page.text, new RegExp(`<audio controls preload="none" loop src="/sounds/${r.j.id}/file"`))
  assert.ok(page.text.includes('Coup &lt;b&gt;') && !page.text.includes('Coup <b>'))
  assert.match(page.text, /Effet en boucle · 1 s · 40 credits/)
  assert.match(page.res.headers.get('content-security-policy')!, /media-src 'self'/)

  assert.equal((await t.open(t.project.id).search('SLASH coup')).length, 1, 'un autre chat du projet retrouve le son')
  const other = t.open(createProject(t.c.db, t.userId, { name: 'Autre', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null }).id)
  assert.equal((await other.search()).length, 0)
  assert.equal((await other.post('/publish', { ids: [r.j.id] })).status, 404)

  t.answer(() => ({ data: Buffer.from('<html>pas un son</html>'), credits: null }))
  assert.equal((await t.make()).j.code, 'rejected')
  const add = t.c.db.prepare("INSERT INTO sounds (id, user_id, project_id, source, kind, title, prompt, duration_ms, size, created_at) VALUES (?, ?, ?, 'generated', 'effect', 't', 'p', 1, 1, ?)")
  for (let i = 0; i < MAX_PER_DAY.effect; i++) add.run(i.toString(16).padStart(32, '0'), t.userId, t.project.id, Date.now())
  assert.deepEqual([(await t.make()).j.code, t.asked.length], ['limit', 3])
})

test('ecoute : fichier entier, morceaux (Range), acces refuse sans session', async () => {
  const t = await setup({ roblox: false })
  await t.key()
  const { j } = await t.make()
  const get = (range?: string, cookie = t.c.getCookie()) => t.c.app.request(`${ORIGIN}/sounds/${j.id}/file`, { headers: { cookie, ...(range ? { range } : {}) }, redirect: 'manual' })
  const all = await get()
  assert.deepEqual([all.status, all.headers.get('content-type'), all.headers.get('accept-ranges')], [200, 'audio/mpeg', 'bytes'])
  const size = mp3().length
  assert.equal((await all.arrayBuffer()).byteLength, size)
  for (const [range, expected, n] of [['bytes=0-1', `bytes 0-1/${size}`, 2], ['bytes=100-', `bytes 100-${size - 1}/${size}`, size - 100], ['bytes=-5', `bytes ${size - 5}-${size - 1}/${size}`, 5], ['bytes=0-99999999', `bytes 0-${size - 1}/${size}`, size]] as const) {
    const r = await get(range)
    assert.deepEqual([r.status, r.headers.get('content-range'), (await r.arrayBuffer()).byteLength], [206, expected, n])
  }
  assert.equal((await get(`bytes=${size}-`)).status, 416)
  assert.equal((await get(undefined, '')).status, 302)
})

test('publication : asset Audio au nom du projet, jamais envoye deux fois, moderation suivie, bouton de l utilisateur', async () => {
  const t = await setup()
  await t.key()
  const a = (await t.make()).j.id as string
  const b = (await t.make({ title: 'Pluie' })).j.id as string
  let r = await t.post('/publish', { ids: [a] })
  assert.deepEqual([r.status, r.j.sounds[0].status, r.j.sounds[0].reference], [200, 'published', 'rbxassetid://777'])
  assert.deepEqual([t.uploads[0].type, t.uploads[0].contentType, t.uploads[0].name, t.uploads[0].data.equals(mp3())], ['Audio', 'audio/mpeg', 'Coup d\'epee', true])
  assert.equal((await t.post('/publish', { ids: [a] })).j.sounds[0].reference, 'rbxassetid://777')
  assert.equal(t.uploads.length, 1)

  t.op({ done: true, assetId: '888', moderation: 'reviewing', error: null })
  r = await t.post('/publish', { ids: [b] })
  assert.deepEqual([r.j.sounds[0].status, r.j.sounds[0].reference], ['publishing', null])
  t.op({ done: true, assetId: '888', moderation: 'approved', error: null })
  assert.equal((await t.c.call('POST', `/sounds/${b}/publish`, { csrf: 'faux' })).res.status, 403)
  assert.match((await t.c.call('POST', `/sounds/${b}/publish`, { csrf: t.csrf })).text, /rbxassetid:\/\/888/)
  assert.equal(t.uploads.length, 2, 'un son en cours est suivi, pas renvoye')

  setAutoPublish(t.c.db, t.userId, false)
  const c = (await t.make({ title: 'Vent' })).j.id as string
  r = await t.post('/publish', { ids: [a, c] })
  assert.deepEqual(r.j.sounds.map((s: { status: string }) => s.status), ['published', 'needs-confirmation'])
  t.op({ done: true, assetId: null, moderation: 'rejected', error: null })
  assert.match((await t.c.call('POST', `/sounds/${c}/publish`, { csrf: t.csrf })).text, /Son refuse par la moderation[\s\S]*Reessayer/)

  // suppression du chat puis du projet : seuls les sons publies restent, dans la bibliotheque du compte
  await t.c.call('POST', `/projects/${t.project.id}/chats/${t.chat.id}/delete`, { csrf: t.csrf })
  assert.deepEqual([getSound(t.c.db, t.userId, a)?.chat_id, getSound(t.c.db, t.userId, c), existsSync(file(a)), existsSync(file(c))], [null, undefined, true, false])
  await t.c.call('POST', `/projects/${t.project.id}/delete`, { csrf: t.csrf, confirm: 'Mon Jeu' })
  assert.deepEqual([getSound(t.c.db, t.userId, a)?.project_id, getSound(t.c.db, t.userId, a)?.in_library, existsSync(file(a)), existsSync(file(b))], [null, 1, true, true])
})

test('client ElevenLabs : demandes envoyees, attente quand le compte est sature, erreurs traduites', async () => {
  const sent: { url: string; key: string | null; body: Record<string, unknown> }[] = []
  let busy = 2
  const waits: number[] = []
  const api = createElevenLabsClient({
    sleep: async (ms) => { waits.push(ms) },
    fetchImpl: (async (url: URL, init: RequestInit) => {
      if (busy-- > 0) return Response.json({ detail: { type: 'rate_limit_error', code: 'concurrent_limit_exceeded', message: 'x' } }, { status: 429 })
      sent.push({ url: String(url), key: new Headers(init.headers).get('xi-api-key'), body: JSON.parse(String(init.body)) })
      return new Response(new Uint8Array(mp3()), { headers: { 'character-cost': '80' } })
    }) as unknown as typeof fetch,
  })
  const r = await api.generate(KEY, { kind: 'effect', prompt: 'rain', duration: 2, loop: true, vocals: false })
  assert.deepEqual([r.credits, waits], [80, [3000, 6000]])
  await api.generate(KEY, { kind: 'music', prompt: 'lofi', duration: 30, loop: false, vocals: false })
  assert.deepEqual(sent, [
    { url: 'https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128', key: KEY, body: { text: 'rain', model_id: 'eleven_text_to_sound_v3', loop: true, duration_seconds: 2 } },
    { url: 'https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128', key: KEY, body: { prompt: 'lofi', model_id: 'music_v2_5', force_instrumental: true, music_length_ms: 30000 } },
  ])
  const down = createElevenLabsClient({ fetchImpl: (async () => { throw new Error('reseau') }) as unknown as typeof fetch })
  await assert.rejects(down.generate(KEY, { kind: 'effect', prompt: 'x', duration: null, loop: false, vocals: false }), (e) => e instanceof SoundError && e.code === 'unavailable')

  const code = (status: number, detail: unknown) => elevenFailure(status, { detail }).code
  assert.equal(code(401, { code: 'invalid_api_key' }), 'key_invalid')
  assert.equal(code(402, { code: 'insufficient_credits' }), 'no_credits')
  assert.equal(code(401, { status: 'quota_exceeded', message: 'x' }), 'no_credits', 'ancien format')
  assert.equal(code(401, { status: 'missing_permissions' }), 'forbidden')
  assert.equal(code(403, { code: 'subscription_required' }), 'plan')
  assert.equal(code(429, { code: 'daily_generation_limit_reached' }), 'limit')
  assert.equal(code(400, { status: 'bad_prompt', message: 'artist' }), 'moderation')
  assert.equal(code(500, 'oups'), 'unavailable')
  assert.match(elevenFailure(422, { detail: [{ loc: ['body'], msg: 'too long', type: 'x' }] }).message, /too long/)
  assert.equal(elevenFailure(400, null).code, 'rejected')
})
