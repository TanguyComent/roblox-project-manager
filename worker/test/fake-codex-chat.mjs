// Faux CLI `codex` pour les chats : `exec [resume] --json -c ... [fil] -` (prompt sur stdin). Se connecte au serveur d'outils du Worker comme le vrai (adresse dans
// -c mcp_servers.rpm.url, jeton dans la variable d'environnement nommee par bearer_token_env_var) et ecrit le flux d'evenements de `codex exec --json`.
// Mots-cles de la demande : OUVRE (outil project open_branch, puis un fichier dans la branche), COMMITE (commit de ce fichier par l'outil git, puis un oubli), PANNE (tour en echec), RESEAU (erreur passagere), CTX=<n> (contexte).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0) }
// `app-server` : pourcentages de l'abonnement et connexion par code (reussie des que le code est donne, sauf FAKE_CODEX_LOGIN=refuse)
if (args[0] === 'app-server') {
  const { createInterface } = await import('node:readline')
  const say = (o) => console.log(JSON.stringify(o))
  const auth = join(process.env.CODEX_HOME ?? '.', 'auth.json')
  for await (const l of createInterface({ input: process.stdin })) {
    const m = JSON.parse(l)
    if (m.method === 'initialize') say({ id: m.id, result: {} })
    else if (m.method === 'model/list') {
      const supportedReasoningEfforts = ['low', 'ultra', 'hyper'].map((reasoningEffort) => ({ reasoningEffort }))
      say({ id: m.id, result: { data: [{ model: 'gpt-8-astra', displayName: 'GPT-8-Astra', supportedReasoningEfforts, isDefault: true }, { model: 'gpt-8-luna', displayName: 'GPT-8-Luna', supportedReasoningEfforts }, { model: 'gpt-reserve', displayName: 'Reserve', hidden: true }, { model: 'gpt-6-luna', displayName: 'GPT-6-Luna', supportedReasoningEfforts }] } })
    } else if (m.method === 'account/read') say({ id: m.id, result: { account: { type: 'chatgpt', email: 'moi@exemple.fr', planType: 'plus' } } })
    else if (m.method === 'account/rateLimits/read') say({ id: m.id, result: { rateLimits: { planType: 'plus', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 2_000_000_000 }, secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 2_000_500_000 } } } })
    else if (m.method === 'account/login/start') {
      say({ id: m.id, result: { type: 'chatgptDeviceCode', loginId: 'l1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } })
      const ok = process.env.FAKE_CODEX_LOGIN !== 'refuse'
      setTimeout(() => { if (ok) writeFileSync(auth, '{}'); say({ method: 'account/login/completed', params: { loginId: 'l1', success: ok, error: ok ? null : 'code expire' } }) }, 50)
    }
  }
  process.exit(0)
}
let prompt = ''
process.stdin.setEncoding('utf8')
for await (const c of process.stdin) prompt += c
const conf = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-c' ? [[a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1).replace(/^'(.*)'$/, '$1')]] : [])))
const resume = args[1] === 'resume' ? args[args.length - 2] : null
const thread = resume ?? '01a2a7c2-75e7-76d0-a0ca-674d44b17d20'
const url = conf['mcp_servers.rpm.url']
const token = process.env[conf['mcp_servers.rpm.bearer_token_env_var']]
const entry = { args, conf, prompt, cwd: process.cwd(), resume, home: process.env.CODEX_HOME, apiKey: process.env.CODEX_API_KEY ?? null, safe: Object.keys(process.env).filter((k) => /^GIT_CONFIG_VALUE_/.test(k)).map((k) => process.env[k]), tools: [] }
const flush = () => appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(entry) + '\n')
const emit = (o) => console.log(JSON.stringify(o))
const answer = (text) => { emit({ type: 'item.completed', item: { id: 'i9', type: 'agent_message', text } }); emit({ type: 'turn.completed', usage: { input_tokens: 999_999 } }) }

const user = prompt.split('[Demande]\n').pop()
emit({ type: 'thread.started', thread_id: thread })
emit({ type: 'turn.started' })
if (user.includes('PANNE')) { flush(); emit({ type: 'turn.failed', error: { message: '401 Unauthorized' } }); process.exit(1) }
if (user.includes('RESEAU')) emit({ type: 'error', message: 'Reconnecting... 1/5' })
if (!url) { flush(); answer(prompt.includes('titre de cette conversation') ? 'Porte du donjon' : '{"complexite": "simple", "raison": "x"}'); process.exit(0) }

const rpc = async (method, params) => (await (await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result
entry.toolNames = (await rpc('tools/list', {})).tools.map((t) => t.name)
emit({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'Je reflechis.' } })
emit({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: '"C:\\WINDOWS\\powershell.exe" -NoProfile -Command \'rg porte\'' } })
if (user.includes('OUVRE')) {
  emit({ type: 'item.started', item: { id: 'i2', type: 'mcp_tool_call', server: 'rpm', tool: 'project', arguments: { action: 'open_branch' } } })
  const r = await rpc('tools/call', { name: 'project', arguments: { action: 'open_branch' } })
  const dir = JSON.parse(conf['sandbox_workspace_write.writable_roots'].replace(/\\/g, '/').replace(/'/g, '"'))[0]
  entry.tools.push(r)
  writeFileSync(join(dir, 'codex.txt'), 'porte')
  if (user.includes('COMMITE')) {
    for (const a of [['add', '-A'], ['commit', '-m', 'Ajoute la porte']]) {
      emit({ type: 'item.started', item: { id: 'i4', type: 'mcp_tool_call', server: 'rpm', tool: 'git', arguments: { args: a } } })
      entry.tools.push(await rpc('tools/call', { name: 'git', arguments: { args: a } }))
    }
    writeFileSync(join(dir, 'oubli.txt'), 'oubli')
  }
  emit({ type: 'item.completed', item: { id: 'i3', type: 'file_change', changes: [{ path: join(process.cwd(), 'note.md'), kind: 'add' }], status: 'completed' } })
}
const size = /CTX=(\d+)/.exec(user)
if (size) {
  const dir = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '24')
  mkdirSync(dir, { recursive: true })
  const count = (n) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 999_999 }, last_token_usage: { input_tokens: n } } } }) + '\n'
  writeFileSync(join(dir, `rollout-2026-12-24T12-00-00-${thread}.jsonl`), count(5) + count(Number(size[1])) + JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n')
}
flush()
answer(prompt.startsWith('[Relais automatique]') ? 'Compte rendu : porte faite.' : 'Fait par Codex.')
