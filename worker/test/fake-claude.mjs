// Faux CLI « claude » pour les tests : lit le prompt sur stdin, se connecte au serveur d'outils du Worker (--mcp-config, comme le vrai) et execute les consignes
// « @@... » du message de l'utilisateur, puis affiche un flux d'evenements JSON comme `claude -p --output-format stream-json`.
//
//   @@open                       appelle l'outil project(open_branch)
//   @@read                       appelle l'outil project(read)
//   @@shot <story> [root]        appelle l'outil ui_preview
//   @@write <ou> <chemin> <txt>  ecrit un fichier (ou : atelier | branch | ref | <dossier absolu>)
//   @@commit                     git add / git commit dans le dossier de la branche
//   @@show <story> [root]        ajoute un bloc rpm-ui a la reponse
//   @@tool <nom> <json>          appelle n'importe quel outil du Worker avec ces arguments
// PLEIN : limite de l'abonnement des le depart ; COUPE : l'IA travaille (les consignes @@ sont executees) puis s'arrete sur cette limite ; BLOQUE : elle travaille puis ne finit jamais.
// Mots-cles : CRASH, SLOW, GARBAGE, ERROR (comme avant), MODIFIE (contenu du fichier d'essai), CTX=<n> (taille du contexte de l'agent principal ;
// un sous-agent, plus gros, est ignore). Un prompt « [Relais automatique] » recoit un compte rendu de relais.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
const args = process.argv.slice(2)
// demande `initialize` du mode stream-json (liste des modeles, voir ai-models.ts) ; FAKE_CLAUDE_OPUS : la version que l'alias designe
if (prompt.startsWith('{"type":"control_request"')) {
  if (process.env.FAKE_CLAUDE_OPUS === 'panne') process.exit(1)
  const supportedEffortLevels = ['low', 'high']
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'models', response: { models: [
    { value: 'default', displayName: 'Default (recommended)', supportedEffortLevels }, { value: 'opus', displayName: `Opus ${process.env.FAKE_CLAUDE_OPUS}`, supportedEffortLevels },
    { value: 'opus[1m]', displayName: 'Opus 1M' }, { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' }] } } }))
  process.exit(0)
}
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const flags = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []))
const settingsPath = flag('--settings')
const mcpPath = flag('--mcp-config')
const mcp = mcpPath ? JSON.parse(readFileSync(mcpPath, 'utf8')).mcpServers?.rpm : null
const entry = { args, prompt, cwd: process.cwd(), addDirs: flags('--add-dir'), settings: settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null, mcp: mcp ? { url: mcp.url, auth: !!mcp.headers?.Authorization } : null, tools: [], events: [] }
const flush = () => { if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(entry) + '\n') }

entry.bgWait = process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ?? null
entry.auth = { oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, apiKey: process.env.ANTHROPIC_API_KEY ?? null, bearer: process.env.ANTHROPIC_AUTH_TOKEN ?? null, scrub: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB ?? null }
// FUITE : le CLI ecrit son secret dans son erreur ; USAGE=<5 h>,<7 jours> : pourcentages de l'abonnement
if (prompt.includes('FUITE')) { flush(); process.stderr.write(`401 invalid token ${process.env.CLAUDE_CODE_OAUTH_TOKEN}`); process.exit(1) }
const usage = /USAGE=([\d.]+),([\d.]+)/.exec(process.env.FAKE_CLAUDE_USAGE ?? prompt)
if (usage) console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: Number(usage[1]), resetsAt: 2_000_000_000 }, seven_day: { utilization: Number(usage[2]), resetsAt: 2_000_500_000 } } } }))

const emit = (o) => console.log(JSON.stringify(o))
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=ia', '-c', 'user.email=ia@x', ...a], { encoding: 'utf8' })

const user = prompt.split('[Demande]\n').pop() ?? ''
if (user.includes('CRASH')) { flush(); process.stderr.write('boom: pas connecte'); process.exit(3) }
if (user.includes('SLOW')) await new Promise((r) => setTimeout(r, 60_000))
// comme le vrai CLI : un message « <synthetic> », un resultat en erreur, et sur stderr un avertissement sans rapport
const limitHit = () => {
  const text = "You've hit your 5-hour limit"
  flush()
  process.stderr.write('⚠ Permission mode forced to default\n')
  console.log(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text }))
  process.exit(1)
}
if (user.includes('GARBAGE')) { flush(); console.log('pas du json'); process.exit(0) }
if (user.includes('ERROR')) { flush(); console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Not logged in' })); process.exit(0) }

emit({ type: 'system', subtype: 'init', session_id: flag('--resume') ?? '11111111-2222-3333-4444-555555555555' })
if (user.includes('PLEIN')) limitHit()
emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Je dois d abord lire le fichier.' }] } })
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: process.cwd() + '/a.txt' } }] } })
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'un' }] } })
emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Je vais ajouter un fichier.' }] } })
const ctxSize = /CTX=(\d+)/.exec(user)
if (ctxSize) {
  emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Etape.' }], usage: { input_tokens: 10, cache_read_input_tokens: Number(ctxSize[1]) - 30, cache_creation_input_tokens: 20 } } })
  emit({ type: 'assistant', parent_tool_use_id: 'agent1', message: { content: [{ type: 'text', text: 'Sous-agent.' }], usage: { input_tokens: 5, cache_read_input_tokens: 999_999 } } })
}
for (const [kw, subtype, msg] of [['MAXTURNS', 'error_max_turns', 'Reached maximum number of turns'], ['MAXBUDGET', 'error_max_budget_usd', 'Reached maximum budget']]) {
  if (user.includes(kw)) { flush(); console.log(JSON.stringify({ type: 'result', subtype, is_error: true, session_id: flag('--resume') ?? '11111111-2222-3333-4444-555555555555', total_cost_usd: 0.3, duration_ms: 10, num_turns: 3, errors: [msg] })); process.exit(user.includes('EXIT1') ? 1 : 0) }
}

// --- les outils du Worker, par le protocole MCP (HTTP) ---------------------------------------------------------------------------------------
let rid = 0
const rpc = async (method, params) => {
  const res = await fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: mcp.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }) })
  return res.json()
}
const call = async (name, a) => {
  const r = (await rpc('tools/call', { name, arguments: a })).result
  entry.tools.push({ name, args: a, isError: !!r.isError, text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), images: r.content.filter((c) => c.type === 'image').map((c) => ({ mime: c.mimeType, bytes: Buffer.from(c.data, 'base64').length })) })
  return entry.tools.at(-1)
}
if (mcp) {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '1' } })
  entry.toolNames = (await rpc('tools/list', {})).result.tools.map((t) => t.name)
}

const dirs = { atelier: process.cwd(), branch: /DEJA ouverte : (.+)/.exec(prompt)?.[1]?.trim() ?? null, ref: null }
const blocks = []
const show = (file, root = 'project') => '\n\n```rpm-ui\n' + JSON.stringify({ file, root, viewport: 'Telephone', title: 'Essai' }) + '\n```'
for (const raw of user.split('\n')) {
  const m = /^@@(\w+)\s*(.*)$/.exec(raw.trim())
  if (!m) continue
  const [, cmd, rest] = m
  const parts = rest.split(' ')
  if (cmd === 'open') { const t = await call('project', { action: 'open_branch' }); dirs.branch = /: (.+)\n/.exec(t.text + '\n')?.[1]?.trim() ?? dirs.branch }
  else if (cmd === 'read') { const t = await call('project', { action: 'read' }); dirs.ref = /: (.+)\n/.exec(t.text)?.[1]?.trim() ?? null }
  else if (cmd === 'shot') await call('ui_preview', { file: parts[0], ...(parts[1] ? { root: parts[1] } : {}) })
  else if (cmd === 'write') {
    const base = parts[0] === 'atelier' ? dirs.atelier : parts[0] === 'branch' ? dirs.branch : parts[0] === 'ref' ? dirs.ref : parts[0]
    const target = isAbsolute(parts[1]) ? parts[1] : join(base, parts[1])
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, parts.slice(2).join(' ') || 'contenu')
  } else if (cmd === 'commit') { git(dirs.branch, 'add', '-A'); git(dirs.branch, 'commit', '-q', '-m', 'Travail de l\'IA') }
  else if (cmd === 'show') blocks.push(show(parts[0], parts[1]))
  else if (cmd === 'tool') await call(parts[0], JSON.parse(parts.slice(1).join(' ')))
}
entry.dirs = dirs
if (user.includes('COUPE')) limitHit()
if (user.includes('BLOQUE')) { flush(); await new Promise((r) => setTimeout(r, 60_000)) }

// Retour automatique : une story qui marche.
let text = 'Fait : un fichier ajoute.'
if (prompt.includes('[Retour automatique]')) text = 'Corrige.' + show('src/ok.story.tsx', 'sandbox')
else if (prompt.includes('[Relais automatique]')) text = 'Compte rendu : combat du boss fait, reste les animations.'
else text += blocks.join('')
if (user.includes('MODIFIE')) text += ' (v2)'
flush()
emit({
  type: 'result', subtype: 'success', is_error: false, result: text,
  session_id: flag('--resume') ?? '11111111-2222-3333-4444-555555555555', total_cost_usd: 0.012, duration_ms: 42, num_turns: 3,
})
emit({ type: 'system', subtype: 'task_summary', detail: null })
