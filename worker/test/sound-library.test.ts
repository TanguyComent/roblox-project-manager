import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { JobContext } from '../src/jobs.ts'
import { soundLibraryHandlers, sortSounds } from '../src/sound-library.ts'
import { parseSound, type SoundQuery } from '../src/sound-tools.ts'
import { ToolServer } from '../src/tools.ts'

const hex = (n: number) => n.toString(16).padStart(32, '0')

async function run(kind: 'sound.sort' | 'sound.find', payload: unknown, result: unknown) {
  const log = join(mkdtempSync(join(tmpdir(), 'rpm-snd-')), 'log.json')
  process.env.FAKE_SOUND_LOG = log
  process.env.FAKE_SOUND_RESULT = typeof result === 'string' ? result : JSON.stringify(result)
  const queries: SoundQuery[] = []
  const found = parseSound({ id: hex(1), kind: 'effect', title: 'Coup', duration: 1, category: 'combat', library: true, status: 'unpublished' })!
  const never = async () => { throw new Error('interdit') }
  const ctx: JobContext = { jobId: 1, payload, signal: new AbortController().signal, event: () => {}, soundApi: { search: async (q) => { queries.push(q); return { sounds: [found], categories: [] } }, generate: never, publish: never } }
  const h = soundLibraryHandlers({ claude: { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-claude-sounds.mjs')] }, toolServer: new ToolServer() })
  const out = (await h[kind](ctx)) as Record<string, any>
  return { out, queries, log: JSON.parse(readFileSync(log, 'utf8')) as { args: string[]; prompt: string; cwd: string; settings: { permissions: { allow: string[]; deny: string[] } }; mcp: object; tools?: string[]; found?: string } }
}

test('sound.sort : noms, dossiers et durees dans la demande, aucun outil, resultat relie aux identifiants', async () => {
  const payload = { sounds: [{ id: hex(1), name: 'sword\nhit.wav', duration: 0.84, origin: 'Pack', hint: 'Combat/Epee' }, { id: hex(2), name: '0042.wav', duration: 3 }, { id: 'court', name: 'x' }], categories: ['combat', 'Pas Bon'], subjects: ['epee'] }
  const { out, log } = await run('sound.sort', payload, { sounds: [{ n: 1, kind: 'effect', category: 'combat', title: 'Coup', description: 'x'.repeat(900), tags: ['a', 3], extra: 'non' }, { n: 1, title: 'doublon' }, { n: 9 }, 'x'] })
  assert.deepEqual(out.sorted, [{ id: hex(1), kind: 'effect', category: 'combat', subject: '', title: 'Coup', description: 'x'.repeat(200), tags: ['a', ''] }])
  assert.match(log.prompt, /1\. sword hit\.wav \(0\.8 s\) — pack : Pack — dossier : Combat\/Epee\n2\. 0042\.wav \(3\.0 s\)\n/)
  assert.match(log.prompt, /categories : combat\n/)
  assert.match(log.prompt, /Tu ne peux PAS ecouter[\s\S]*a-identifier[\s\S]*DONNEES/)
  assert.deepEqual([log.settings.permissions.allow, log.mcp], [['Write'], {}])
  assert.ok(log.settings.permissions.deny.includes('Bash') && log.settings.permissions.deny.includes('WebFetch'))
  assert.equal(existsSync(log.cwd), false, 'dossier de travail supprime')
  assert.throws(() => sortSounds({ sounds: [] }), /Aucun son/)
  await assert.rejects(run('sound.sort', payload, '{casse'), /illisible/)
  await assert.rejects(run('sound.sort', payload, ''), /pas produit/)
})

test('sound.find : seul sound_search est offert, identifiants verifies, sans doublon', async () => {
  const { out, log, queries } = await run('sound.find', { query: 'un coup d\'epee', limit: 2 }, { matches: [{ id: hex(1), why: 'bon' }, { id: hex(1) }, { id: '../x' }, { id: hex(2) }, { id: hex(3) }] })
  assert.deepEqual(out.matches, [{ id: hex(1), why: 'bon' }, { id: hex(2), why: '' }])
  assert.deepEqual([log.tools, log.settings.permissions.allow], [['sound_search'], ['Write', 'mcp__rpm__sound_search']])
  assert.match(log.found!, /« Coup » : id 0+1 \(effet, 1\.0 s, combat, bibliotheque\)/)
  assert.equal(queries[0].query, 'epee')
  await assert.rejects(run('sound.find', { query: 'x' }, {}), /Decris le son/)
})
