import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { aiHandlers } from '../src/ai.ts'
import { codexArgs, describeCodexEvent, shellCommand, windowsSandbox } from '../src/codex-chat.ts'
import { quote } from '../src/codex.ts'
import { createGit } from '../src/git.ts'
import type { JobContext } from '../src/jobs.ts'
import { ToolServer } from '../src/tools.ts'

const CODEX = { cmd: process.execPath, args: [join(import.meta.dirname, 'fake-codex-chat.mjs')] }
const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-cx-'))
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()

function remote() {
  const seed = tmp()
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, 'a.txt'), 'un')
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'init')
  const bare = join(tmp(), 'remote.git')
  git(seed, 'clone', '-q', '--bare', '.', bare)
  return bare
}
interface Call { args: string[]; conf: Record<string, string>; prompt: string; cwd: string; resume: string | null; safe: string[]; toolNames?: string[]; tools: { isError?: boolean }[] }

function setup(extra: Partial<Parameters<typeof aiHandlers>[0]> = {}) {
  const log = join(tmp(), 'codex.jsonl')
  process.env.FAKE_CODEX_LOG = log
  process.env.CODEX_HOME = tmp()
  const g = createGit({ workspace: tmpWorkspace(), allowUrl: () => true })
  // un « claude » qui n'existe pas : un chat Codex ne doit jamais en avoir besoin
  const h = aiHandlers({ git: g, claude: { cmd: join(tmpdir(), 'absent-claude.exe'), args: [] }, codex: CODEX, toolServer: new ToolServer(), ...extra })
  const events: { text: string; kind?: string; level: string }[] = []
  const run = (payload: Record<string, unknown>, over: Partial<JobContext> = {}) => h['ai.chat']({
    jobId: 1, signal: new AbortController().signal, event: (level, text, kind) => { events.push({ level, text, kind }) },
    payload: { chatId: 1, prompt: 'Bonjour', sessionId: null, push: true, atelier: null, project: null, provider: 'codex', ...payload }, ...over,
  }) as Promise<Record<string, any>>
  return { g, run, events, calls: () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) as Call[] }
}
const tmpWorkspace = () => { const ws = tmp(); return () => ws }

test('un chat Codex : bac a sable, nos outils seulement, etapes visibles, travail commite et pousse par le Worker', async () => {
  const bare = remote()
  const t = setup()
  const project = { slug: 'jeu', url: bare, branch: 'ai/chat-1', base: null, open: false }
  const r = await t.run({ prompt: 'OUVRE la porte', project, model: 'gpt-6.2-sol', effort: 'ultra' })
  assert.deepEqual([r.text, r.provider, r.sessionId, r.costUsd], ['Fait par Codex.', 'codex', '01a2a7c2-75e7-76d0-a0ca-674d44b17d20', null])
  assert.deepEqual([r.branchOpened, r.pushed, r.commits.length], [true, true, 1])
  assert.equal(git(bare, 'show', 'ai/chat-1:codex.txt'), 'porte')
  assert.match(r.commits[0], / OUVRE la porte$/)

  const [c] = t.calls()
  assert.equal(norm(c.cwd), norm(t.g.atelierPath(1)))
  assert.equal(c.args[c.args.indexOf('-m') + 1], 'gpt-6.2-sol')
  assert.equal(c.conf.model_reasoning_effort, 'ultra')
  assert.equal(c.conf.sandbox_mode, 'workspace-write')
  assert.equal(c.conf['sandbox_workspace_write.network_access'], 'false')
  const paths = t.g.projectPaths('jeu', 'ai/chat-1')
  assert.equal(norm(c.conf['sandbox_workspace_write.writable_roots']), norm(`['${paths.worktree}']`), 'la copie de reference n est pas inscriptible')
  assert.deepEqual(c.safe.map(norm).sort(), [t.g.atelierPath(1), paths.worktree, paths.repo].map(norm).sort())
  assert.ok(c.args.includes('--ignore-user-config'), 'les serveurs MCP personnels ne sont pas charges')
  for (const f of ['apps', 'plugins', 'image_generation']) assert.equal(c.args[c.args.indexOf(f) - 1], '--disable', f)
  assert.ok(!c.args.some((a) => a.includes('porte') || a.includes('Bearer')), 'ni prompt ni jeton dans la ligne de commande')
  assert.match(c.conf['mcp_servers.rpm.enabled_tools'], /'project'/)
  assert.ok(c.toolNames!.includes('project') && !c.tools[0].isError)
  assert.match(c.prompt, /TU TOURNES AVEC CODEX[\s\S]*rpm-ui[\s\S]*\[Demande\]\nOUVRE/)

  const steps = t.events.filter((e) => e.kind && e.kind !== 'info').map((e) => [e.kind, e.text])
  assert.deepEqual(steps, [['thinking', 'Je reflechis.'], ['tool', 'Commande : rg porte'], ['tool', 'Ouverture de la branche de travail du projet'], ['tool', 'Ecriture de note.md'], ['text', 'Fait par Codex.']])
  assert.ok(t.events.some((e) => e.text === 'Codex demarre…'))
})

test('Codex commite lui-meme par l outil git ; un oubli est commite en fin de tour ; sans projet, pas d outil git', async () => {
  const bare = remote()
  const t = setup()
  const r = await t.run({ prompt: 'OUVRE la porte et COMMITE', project: { slug: 'jeu', url: bare, branch: 'ai/chat-1', base: null, open: false } })
  assert.deepEqual(r.commits.map((c: string) => c.replace(/^\w+ /, '')), ['OUVRE la porte et COMMITE', 'Ajoute la porte'])
  assert.deepEqual([r.pushed, r.leftoverFiles], [true, 0])
  assert.equal(git(bare, 'show', 'ai/chat-1:oubli.txt'), 'oubli')
  assert.ok(t.events.some((e) => e.kind === 'tool' && e.text === 'Commande : git commit -m "Ajoute la porte"'))
  const [c] = t.calls()
  assert.ok(c.tools.every((x) => !x.isError), JSON.stringify(c.tools))
  assert.match(c.conf['mcp_servers.rpm.enabled_tools'], /'git'/)
  assert.match(c.prompt, /COMMITE TOI-MEME/)
  await t.run({ prompt: 'Bonjour' })
  assert.ok(!t.calls()[1].toolNames!.includes('git'))
})

test('reprise du fil, contexte non renvoye, relais selon la taille lue dans le journal de session', async () => {
  const t = setup({ relayTokens: 1000 })
  const first = await t.run({ prompt: 'Un CTX=900' })
  assert.deepEqual([first.contextTokens, first.relay], [900, null], 'la derniere etape, pas le cumul')
  const second = await t.run({ prompt: 'Deux RESEAU CTX=1200', sessionId: first.sessionId, contextHash: first.contextHash, contextAge: 0 })
  assert.equal(second.text, 'Fait par Codex.', 'une reconnexion n est pas un echec')
  assert.deepEqual([second.contextSent, second.relay], [false, 'Compte rendu : porte faite.'])
  const [a, b, c] = t.calls()
  assert.deepEqual([a.resume, b.resume, c.resume], [null, first.sessionId, first.sessionId])
  assert.equal(b.prompt, '[Demande]\nDeux RESEAU CTX=1200')
  assert.equal(a.args[a.args.indexOf('-m') + 1], 'gpt-6.3-astra', 'sans choix : Astra, pas le modele de la configuration personnelle')
  assert.equal(a.conf.model_reasoning_effort, undefined)
})

test('nom du chat et classement demandes a Codex (jamais a Claude), en lecture seule et sans outil', async () => {
  const t = setup()
  const names: string[] = []
  await t.run({ prompt: 'Fais une grande porte de donjon qui grince quand on l ouvre', nameChat: true, checkMode: true }, { chatTitleApi: async (n) => { names.push(n); return { title: n, branch: 'ai/x' } } })
  assert.deepEqual(names, ['Porte du donjon'])
  assert.ok(!t.events.some((e) => e.level === 'warn'), JSON.stringify(t.events))
  const small = t.calls().filter((c) => c.args.includes('--ephemeral'))
  assert.equal(small.length, 2)
  for (const c of small) assert.deepEqual([c.conf.sandbox_mode, c.conf['mcp_servers.rpm.url'], c.args[c.args.indexOf('-m') + 1]], ['read-only', undefined, 'gpt-6-luna'])
})

test('erreurs : IA inconnue, effort propre a une IA, Codex absent ou deconnecte', async () => {
  const t = setup()
  await assert.rejects(t.run({ provider: 'gemini' }), /IA inconnue/)
  await assert.rejects(t.run({ provider: 'claude', effort: 'ultra' }), /effort invalide/)
  await assert.rejects(t.run({ prompt: 'PANNE' }), /401 Unauthorized.*codex login/)
  await assert.rejects(setup({ codex: false }).run({}), /« codex » ne repond pas/)
})

test('ligne de commande : lisible par cmd.exe, bac a sable Windows repris de la configuration', () => {
  const home = tmp()
  assert.equal(windowsSandbox(home), 'unelevated')
  writeFileSync(join(home, 'config.toml'), 'model = "x"\n[windows]\nsandbox = "elevated"\n[tui]\na = 1\n')
  assert.equal(windowsSandbox(home), 'elevated')
  const args = codexArgs({ cli: CODEX, cwd: 'C:\\a', prompt: '', writable: ['C:\\Mes jeux\\b'], account: { label: null, home, env: {} } }, 'win32')
  assert.ok(args.includes("windows.sandbox='elevated'"))
  assert.ok(args.map((a) => quote(a, true)).includes(`"sandbox_workspace_write.writable_roots=['C:\\Mes jeux\\b']"`))
  assert.ok(!args.some((a) => a.includes('"')), 'aucun guillemet : le shell de Windows les retirerait')
  assert.equal(args.at(-1), '-')
})

test('evenements : enveloppe du shell retiree, evenements inconnus ignores', () => {
  assert.equal(shellCommand('/bin/bash -lc "git status"'), 'git status')
  assert.equal(shellCommand('git status'), 'git status')
  assert.equal(shellCommand(String.raw`"C:\\W\\powershell.exe" -NoProfile -Command '$p = '"'C:\\a b\\x.txt'; Get-Content "'$p'`), String.raw`$p = 'C:\a b\x.txt'; Get-Content $p`)
  const sum = (n: string) => n
  assert.deepEqual(describeCodexEvent({ type: 'item.started', item: { type: 'collab_tool_call', tool: 'spawn_agent', prompt: 'x' } }, sum), [{ kind: 'tool', text: 'Agent' }])
  for (const x of [null, {}, { type: 'item.completed' }, { type: 'item.completed', item: { type: 'autre' } }, { type: 'turn.completed', usage: {} }]) assert.deepEqual(describeCodexEvent(x, sum), [])
})

test('Codex : le fil est annonce au Host des que l IA travaille, pas si elle refuse de demarrer', async () => {
  const t = setup()
  const seen: unknown[] = []
  const session = (s: { provider: string; sessionId: string }) => { seen.push([s.provider, s.sessionId]) }
  await assert.rejects(t.run({ prompt: 'PANNE' }, { session }))
  assert.deepEqual(seen, [])
  await t.run({ prompt: 'Bonjour' }, { session })
  assert.deepEqual(seen, [['codex', '01a2a7c2-75e7-76d0-a0ca-674d44b17d20']])
})
