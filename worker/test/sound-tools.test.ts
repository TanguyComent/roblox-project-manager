import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_PER_TURN, parseSound, soundTools, type SoundApi, type SoundInfo } from '../src/sound-tools.ts'
import { hostSoundApi } from '../src/upload.ts'

const id = (n: number) => n.toString(16).padStart(32, '0')
const sound = (n: number, o: Partial<SoundInfo> = {}): SoundInfo => ({ id: id(n), kind: 'effect', title: `Son ${n}`, prompt: 'p', duration: 1, loop: false, credits: 40, status: 'unpublished', reference: null, error: null, description: '', category: '', tags: '', library: false, foreign: false, ...o })
const signal = new AbortController().signal

function setup(api: Partial<SoundApi> = {}) {
  const asked: Parameters<SoundApi['generate']>[0][] = []
  const tools = soundTools({ ctx: { event: () => {} }, api: { generate: async (o) => { asked.push(o); return sound(asked.length, { kind: o.kind, title: o.title }) }, search: async () => ({ sounds: [], categories: [] }), publish: async () => [], ...api } })
  const run = async (name: string, args: Record<string, unknown>, s = signal) => { const r = await tools.find((t) => t.name === name)!.run(args, s); return { error: r.isError === true, text: (r.content[0] as { text: string }).text } }
  return { asked, run }
}

test('sound_generate : variantes l une apres l autre, l IA sait qu elle n a rien entendu', async () => {
  const t = setup()
  const r = await t.run('sound_generate', { kind: 'effect', title: 'Coup', prompt: 'hit', duration: 1, count: 3 })
  assert.equal(r.error, false)
  assert.deepEqual(t.asked.map((x) => x.title), ['Coup 1', 'Coup 2', 'Coup 3'])
  assert.deepEqual(t.asked[0], { kind: 'effect', title: 'Coup 1', prompt: 'hit', duration: 1 })
  assert.match(r.text, /3 son\(s\).*120 credits/)
  assert.match(r.text, /laisse l'utilisateur choisir/)
  assert.match((await t.run('sound_generate', { kind: 'music', title: 'Lobby', prompt: 'calm' })).text, /tu ne l'as pas entendu/)
})

test('sound_generate : refus locaux, limite par reponse, echec en cours de route', async () => {
  const t = setup()
  for (const bad of [{ kind: 'x' }, { title: '' }, { count: 5 }, { count: 0 }, { kind: 'music', count: 2 }, { kind: 'music', loop: true }]) assert.equal((await t.run('sound_generate', { kind: 'effect', title: 't', prompt: 'p', ...bad })).error, true, JSON.stringify(bad))
  assert.equal(t.asked.length, 0)
  for (let i = 0; i < MAX_PER_TURN.effect / 4; i++) await t.run('sound_generate', { kind: 'effect', title: 't', prompt: 'p', count: 4 })
  assert.match((await t.run('sound_generate', { kind: 'effect', title: 't', prompt: 'p' })).text, /Limite atteinte/)
  assert.equal(t.asked.length, MAX_PER_TURN.effect)

  let n = 0
  const half = setup({ generate: async () => { if (++n === 2) throw new Error('plus de credits'); return sound(n) } })
  const r = await half.run('sound_generate', { kind: 'effect', title: 't', prompt: 'p', count: 4 })
  assert.deepEqual([n, r.error], [2, false], 'on s arrete au premier echec, le son paye est garde')
  assert.match(r.text, /1 son\(s\)[\s\S]*La suite a echoue : plus de credits/)
  const none = setup({ generate: async () => { throw new Error("ElevenLabs n'est pas configure") } })
  assert.deepEqual(await none.run('sound_generate', { kind: 'effect', title: 't', prompt: 'p' }), { error: true, text: "ElevenLabs n'est pas configure" })
  const stop = new AbortController(); stop.abort()
  assert.equal((await setup().run('sound_generate', { kind: 'effect', title: 't', prompt: 'p' }, stop.signal)).error, true)
})

test('sound_search et sound_publish : etats et references', async () => {
  const list = [sound(1, { status: 'published', reference: 'rbxassetid://12' }), sound(2, { status: 'publishing' }), sound(3, { status: 'failed', error: 'refuse' }), sound(4, { status: 'needs-confirmation' }), sound(5, { category: 'combat', library: true, tags: 'epee,sword' }), sound(6, { status: 'published', reference: 'rbxassetid://13', foreign: true })]
  const t = setup({ search: async () => ({ sounds: list, categories: ['combat'] }), publish: async (ids) => list.filter((x) => ids.includes(x.id)) })
  assert.match((await t.run('sound_search', {})).text, /rbxassetid:\/\/12[\s\S]*moderation[\s\S]*refuse[\s\S]*bouton[\s\S]*combat, bibliotheque\), pas encore publie[\s\S]*epee, sword[\s\S]*rbxassetid:\/\/13 \(ATTENTION[\s\S]*Categories de la bibliotheque : combat/)
  assert.match((await setup().run('sound_search', { query: 'x' })).text, /Aucun son ne correspond/)
  assert.equal((await t.run('sound_publish', { ids: ['../x'] })).error, true)
  assert.equal((await t.run('sound_publish', {})).error, true)
  assert.equal((await t.run('sound_publish', { ids: [id(1), id(3)] })).error, false)
  assert.equal((await t.run('sound_publish', { ids: [id(3)] })).error, true)
})

test('liaison avec le Host : chemins, jobId, message d erreur transmis, reponses mal formees ignorees', async () => {
  const calls: { url: string; body: unknown }[] = []
  let res = () => Response.json(sound(1))
  const api = hostSoundApi('http://host:3000', 'jeton', 7, (async (url: URL, init: RequestInit) => { calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : null }); return res() }) as unknown as typeof fetch)
  assert.equal((await api.generate({ kind: 'effect', title: 't', prompt: 'p' })).id, id(1))
  res = () => Response.json({ sounds: [sound(1), { id: 'x' }, null], categories: ['nature', 3] })
  const found = await api.search({ query: 'pluie', category: 'nature' })
  assert.deepEqual([found.sounds.length, found.categories], [1, ['nature']])
  assert.equal((await api.publish([id(1)])).length, 1)
  assert.deepEqual(calls, [
    { url: 'http://host:3000/api/worker/sounds', body: { jobId: 7, kind: 'effect', title: 't', prompt: 'p' } },
    { url: 'http://host:3000/api/worker/sounds?jobId=7&q=pluie&category=nature', body: null },
    { url: 'http://host:3000/api/worker/sounds/publish', body: { jobId: 7, ids: [id(1)] } },
  ])
  res = () => Response.json({ error: 'plus de credits' }, { status: 409 })
  await assert.rejects(api.generate({ kind: 'effect', title: 't', prompt: 'p' }), /plus de credits/)
  assert.equal(parseSound({ ...sound(1), reference: 'javascript:x' })!.reference, null)
})
