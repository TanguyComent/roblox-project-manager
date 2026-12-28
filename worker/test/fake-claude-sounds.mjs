// Faux CLI `claude` pour la bibliotheque de sons : note ce qu'il a recu, appelle sound_search si l'outil existe (protocole MCP, comme le vrai), puis ecrit FAKE_SOUND_RESULT dans result.json.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const flag = (n) => readFileSync(args[args.indexOf(n) + 1], 'utf8')
const log = { args, prompt: Buffer.concat(chunks).toString('utf8'), cwd: process.cwd(), settings: JSON.parse(flag('--settings')), mcp: JSON.parse(flag('--mcp-config')).mcpServers }
if (log.mcp.rpm) {
  const rpc = async (id, method, params) => (await fetch(log.mcp.rpm.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: log.mcp.rpm.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json()
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } })
  log.tools = (await rpc(2, 'tools/list', {})).result.tools.map((t) => t.name)
  log.found = (await rpc(3, 'tools/call', { name: 'sound_search', arguments: { query: 'epee' } })).result.content[0].text
}
writeFileSync(process.env.FAKE_SOUND_LOG, JSON.stringify(log))
if (process.env.FAKE_SOUND_RESULT && !existsSync('result.json')) writeFileSync(join(process.cwd(), 'result.json'), process.env.FAKE_SOUND_RESULT)
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fini.', session_id: '11111111-2222-3333-4444-555555555555', total_cost_usd: 0.01, duration_ms: 5, num_turns: 2 }))
