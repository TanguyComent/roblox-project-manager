import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { codexDefaultModel, codexHelperModel, effortOk, rememberModels } from '../src/ai-catalog.ts'
import { modelLister } from '../src/ai-models.ts'
import type { Capability } from '../src/protocol.ts'

const fake = (name: string) => ({ cmd: process.execPath, args: [fileURLToPath(new URL(name, import.meta.url))] })
after(() => { rememberModels('claude', []); rememberModels('codex', []); delete process.env.FAKE_CLAUDE_OPUS })

test('modeles : demandes aux CLI, gardes en memoire, relus quand le CLI change de version ou apres une heure', async () => {
  let time = 0
  const list = modelLister({ claude: fake('./fake-claude.mjs'), codex: fake('./fake-codex-chat.mjs'), now: () => time })
  const caps = (version: string): Capability[] => [{ id: 'git', label: 'Git', version: '2.0' }, { id: 'claude', label: 'Claude Code', version }, { id: 'codex', label: 'Codex', version: '9.9.9' }]
  const opus = async (version: string) => (await list(caps(version)))[1].models?.find((m) => m.id === 'opus')?.label

  assert.deepEqual([codexDefaultModel(), codexHelperModel(), effortOk('codex', 'hyper')], ['gpt-6.3-astra', 'gpt-6-luna', false], 'avant toute reponse : valeurs de secours')
  process.env.FAKE_CLAUDE_OPUS = 'panne'
  assert.equal((await list(caps('1')))[1].models, undefined, 'un CLI en panne n empeche rien')

  process.env.FAKE_CLAUDE_OPUS = '5.5'
  const [git, claude, codex] = await list(caps('1'))
  assert.deepEqual(git, { id: 'git', label: 'Git', version: '2.0' })
  assert.deepEqual(claude.models, [{ id: 'opus', label: 'Opus 5.5', efforts: ['low', 'high'] }, { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] }], 'ni « default », ni un identifiant que le Worker refuserait')
  const efforts = ['low', 'ultra', 'hyper']
  assert.deepEqual(codex.models, [{ id: 'gpt-8-astra', label: 'GPT-8 Astra', efforts, default: true }, { id: 'gpt-8-luna', label: 'GPT-8 Luna', efforts }, { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts }])
  assert.deepEqual([codexDefaultModel(), codexHelperModel()], ['gpt-8-astra', 'gpt-8-luna'])
  assert.deepEqual([effortOk('codex', 'hyper'), effortOk('claude', 'hyper'), effortOk('codex', '--x'), effortOk('claude', 42)], [true, false, false, false])

  process.env.FAKE_CLAUDE_OPUS = '5.6'
  assert.equal(await opus('1'), 'Opus 5.6', 'la premiere reponse d une version est reconfirmee')
  process.env.FAKE_CLAUDE_OPUS = '5.6.1'
  assert.equal(await opus('1'), 'Opus 5.6', 'ensuite, meme version : pas redemande')
  assert.equal(await opus('2'), 'Opus 5.6.1', 'CLI mis a jour')
  assert.equal(await opus('2'), 'Opus 5.6.1')
  process.env.FAKE_CLAUDE_OPUS = '5.7'
  time = 61 * 60_000
  assert.equal(await opus('2'), 'Opus 5.7', 'une heure apres')
  process.env.FAKE_CLAUDE_OPUS = 'panne'
  assert.equal(await opus('3'), 'Opus 5.7', 'en panne : la derniere liste connue')
})
