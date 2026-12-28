import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { accountCapabilities, accountHandlers, claudeUsage, codexAccountHome, codexUsage, forgetCodexAccount, type AiAccountApi, type Credential, type UsageReport } from '../src/ai-account.ts'
import { aiHandlers } from '../src/ai.ts'
import { codexArgs } from '../src/codex-chat.ts'
import { createGit } from '../src/git.ts'
import type { JobContext } from '../src/jobs.ts'

const CLAUDE = { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-claude.mjs')] }
const CODEX = { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-codex-chat.mjs')] }
const KEY = '0123456789abcdef'
const TOKEN = 'sk-ant-oat01-faux-jeton-de-test-0001'
const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-acc-'))
const saved = { ...process.env }
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved) })

function setup(credentials: Partial<Record<'claude' | 'codex', Credential>> = {}) {
  const log = join(tmp(), 'log.jsonl')
  Object.assign(process.env, { FAKE_CLAUDE_LOG: log, FAKE_CODEX_LOG: log, RPM_CODEX_ACCOUNTS_DIR: tmp(), CODEX_HOME: tmp() })
  const usage: [string, UsageReport][] = []
  const logins: string[][] = []
  const asked: string[] = []
  const hidden: string[] = []
  const events: string[] = []
  const api: AiAccountApi = {
    async credential(p) { asked.push(p); const c = credentials[p]; if (!c) throw new Error('Le compte a ete supprime.'); return c },
    async usage(p, r) { usage.push([p, r]) },
    async login(...a) { logins.push(a) },
  }
  const ctx = (payload: unknown): JobContext => ({ jobId: 1, payload, signal: new AbortController().signal, event: (_l, t) => { events.push(t) }, aiAccountApi: api, hide: (s) => { hidden.push(s) } })
  const ws = tmp()
  const h = aiHandlers({ git: createGit({ workspace: () => ws, allowUrl: () => true }), claude: CLAUDE, codex: CODEX, pluginDir: join(ws, 'absent') })
  const accounts = Object.fromEntries(Object.entries(credentials).map(([p, c]) => [p, { id: c.id, label: c.label }]))
  const chat = (over: Record<string, unknown>) => h['ai.chat'](ctx({ chatId: 1, prompt: 'Bonjour', sessionId: null, project: null, atelier: null, ...(Object.keys(accounts).length ? { accounts } : {}), ...over })) as Promise<Record<string, unknown>>
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>) : [])
  return { ctx, chat, calls, usage, logins, asked, hidden, events, accounts }
}

test('Claude : le compte du site remplace celui du PC, seulement dans l\'environnement du CLI', async () => {
  const t = setup({ claude: { id: 3, label: 'Perso', kind: 'oauth_token', secret: TOKEN } })
  process.env.ANTHROPIC_API_KEY = 'cle-du-pc'
  process.env.ANTHROPIC_AUTH_TOKEN = 'jeton-du-pc'
  await t.chat({ prompt: 'Bonjour USAGE=0.34,0.1' })
  const [call] = t.calls()
  assert.deepEqual(call.auth, { oauth: TOKEN, apiKey: null, bearer: null, scrub: '1' })
  assert.ok(!JSON.stringify([call.args, call.prompt]).includes(TOKEN), 'ni ligne de commande, ni prompt')
  assert.deepEqual(t.hidden, [TOKEN])
  assert.equal(process.env.ANTHROPIC_API_KEY, 'cle-du-pc', "l'environnement du Worker ne change pas")
  assert.deepEqual(t.usage, [['claude', { fiveHour: { percent: 34, resetsAt: 2_000_000_000_000 }, week: { percent: 10, resetsAt: 2_000_500_000_000 } }]])
})

test('Claude : compte du PC sans rien demander au Host ; cle API avec son cout ; compte supprime', async () => {
  const pc = setup()
  await pc.chat({ prompt: 'USAGE=0.5,0.2' })
  await pc.chat({ prompt: 'USAGE=0.5,0.2', accounts: { claude: { id: null, label: 'Compte du PC' } } })
  assert.deepEqual([pc.asked, pc.calls()[0].auth.oauth, pc.usage.length], [[], process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, 2])

  const key = setup({ claude: { id: 4, label: 'Cle', kind: 'api_key', secret: 'sk-ant-api03-faux' } })
  await key.chat({})
  assert.equal(key.calls()[0].auth.apiKey, 'sk-ant-api03-faux')
  assert.ok((key.usage[0][1].costUsd ?? 0) > 0)

  const gone = setup()
  await assert.rejects(gone.chat({ accounts: { claude: { id: 9, label: 'X' } } }), /a ete supprime/)
  assert.equal(gone.calls().length, 0, "jamais lance avec un autre compte")
})

test('Claude : jeton refuse, le message dit quel compte ; les pourcentages partent meme si la reponse echoue', async () => {
  const t = setup({ claude: { id: 3, label: 'Perso', kind: 'oauth_token', secret: TOKEN } })
  await assert.rejects(t.chat({ prompt: 'FUITE' }), /« Perso » : remplace son jeton/)
  process.env.FAKE_CLAUDE_USAGE = 'USAGE=1,0.9'
  await assert.rejects(t.chat({ prompt: 'CRASH' }))
  assert.equal(t.usage[0][1].fiveHour?.percent, 100)
})

test('Codex : dossier propre au compte, cle API, compte non connecte', async () => {
  const key = setup({ codex: { id: 5, label: 'API', kind: 'api_key', key: KEY, secret: 'sk-faux-openai' } })
  await key.chat({ provider: 'codex' })
  assert.equal(key.calls()[0].apiKey, 'sk-faux-openai')
  assert.equal(key.calls()[0].home, join(process.env.RPM_CODEX_ACCOUNTS_DIR!, KEY))
  assert.deepEqual(key.usage, [], 'facture a l\'usage : pas de pourcentage')
  assert.ok(codexArgs({ cli: CODEX, cwd: '.', prompt: '' }).some((a) => a.includes('CODEX_API_KEY')), 'cle retiree des commandes de l\'IA')

  const plus = setup({ codex: { id: 6, label: 'Plus', kind: 'chatgpt', key: KEY, secret: null } })
  await assert.rejects(plus.chat({ provider: 'codex' }), /« Plus » n'est pas connecte/)
  writeFileSync(join(codexAccountHome(KEY), 'auth.json'), '{}')
  await plus.chat({ provider: 'codex' })
  assert.deepEqual(plus.usage, [['codex', { plan: 'plus', email: 'moi@exemple.fr', fiveHour: { percent: 12, resetsAt: 2_000_000_000_000 }, week: { percent: 40, resetsAt: 2_000_500_000_000 } }]])
})

test('Codex : connexion par code, refus, annonce au Host, puis oubli', async () => {
  const t = setup({ codex: { id: 6, label: 'Plus', kind: 'chatgpt', key: KEY, secret: null } })
  let changes = 0
  const h = accountHandlers({ claude: CLAUDE, codex: CODEX, onChange: () => { changes++ } })
  process.env.FAKE_CODEX_LOGIN = 'refuse'
  await assert.rejects(h['codex.login'](t.ctx({ accounts: t.accounts })), /code expire/)
  assert.deepEqual(accountCapabilities().map((c) => c.id), ['ai-accounts'])
  delete process.env.FAKE_CODEX_LOGIN
  await h['codex.login'](t.ctx({ accounts: t.accounts }))
  assert.deepEqual(t.logins.at(-1), ['https://auth.openai.com/codex/device', 'ABCD-1234'])
  assert.equal(t.usage[0][1].email, 'moi@exemple.fr')
  assert.deepEqual(accountCapabilities().map((c) => c.id), ['ai-accounts', `codex-acc-${KEY}`])
  await h['ai.usage'](t.ctx({ provider: 'codex', accounts: t.accounts }))
  assert.equal(t.usage.length, 2)
  await h['codex.forget'](t.ctx({ key: KEY }))
  assert.equal(accountCapabilities().length, 1)
  assert.equal(changes, 3)
  await assert.rejects(h['codex.forget'](t.ctx({ key: '../..' })), /invalide/)
})

test('oublier un compte Codex ne touche jamais au bac a sable du compte principal', () => {
  setup()
  const main = process.env.CODEX_HOME!
  for (const d of ['.sandbox', '.sandbox-bin', '.sandbox-secrets']) { mkdirSync(join(main, d)); writeFileSync(join(main, d, 'precieux.txt'), 'x') }
  writeFileSync(join(main, 'config.toml'), '[windows]\nsandbox = "elevated"\n')
  const home = codexAccountHome(KEY)
  // hors Windows, le partage n'a pas lieu : on pose un lien a la main pour verifier l'effacement
  if (process.platform === 'win32') assert.ok(existsSync(join(home, '.sandbox-secrets', 'precieux.txt')))
  else symlinkSync(join(main, '.sandbox'), join(home, '.sandbox'))
  forgetCodexAccount(KEY)
  assert.equal(existsSync(home), false)
  for (const d of ['.sandbox', '.sandbox-bin', '.sandbox-secrets']) assert.deepEqual(readdirSync(join(main, d)), ['precieux.txt'])
})

test('« Actualiser » un compte Claude : petit message Haiku ; sans pourcentages, on le dit', async () => {
  const t = setup({ claude: { id: 3, label: 'Perso', kind: 'oauth_token', secret: TOKEN } })
  const h = accountHandlers({ claude: CLAUDE, codex: CODEX })
  process.env.FAKE_CLAUDE_USAGE = 'USAGE=0.2,0.3'
  await h['ai.usage'](t.ctx({ provider: 'claude', accounts: t.accounts }))
  assert.equal(t.calls()[0].args[t.calls()[0].args.indexOf('--model') + 1], 'haiku')
  assert.equal(t.usage.length, 1)
  delete process.env.FAKE_CLAUDE_USAGE
  await assert.rejects(h['ai.usage'](t.ctx({ provider: 'claude', accounts: t.accounts })), /pas donne ses pourcentages/)
})

test('lecture des pourcentages : anciennes versions de Claude, ordre des fenetres de Codex, donnees absentes', () => {
  assert.deepEqual(claudeUsage({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.5, resetsAt: 10 } }), { fiveHour: null, week: { percent: 50, resetsAt: 10_000 } })
  for (const x of [null, {}, { type: 'result' }, { type: 'rate_limit_event' }, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }]) assert.equal(claudeUsage(x), null)
  assert.deepEqual(codexUsage({ rateLimits: { primary: { usedPercent: 7, windowDurationMins: 10_080, resetsAt: 5 }, secondary: null } }), { week: { percent: 7, resetsAt: 5000 } })
  assert.deepEqual(codexUsage(null), {})
})
