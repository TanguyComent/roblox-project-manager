// Faux MCP de Roblox Studio (stdio, une ligne JSON par message) pour les tests de studio-mcp.ts.
import { createInterface } from 'node:readline'

const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
process.stdout.write('banniere non JSON\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return out({ id: m.id, result: { serverInfo: { name: 'RobloxStudio', version: '1.0.0' }, capabilities: {} } })
  if (m.method === 'tools/list') return out({ id: m.id, result: { tools: [
    { name: 'list_roblox_studios', description: 'liste', inputSchema: { type: 'object', properties: {} } },
    { name: 'execute_luau', description: 'Executes Luau', inputSchema: { type: 'object', properties: { code: { type: 'string' }, studio_id: { type: 'string' } }, required: ['code', 'studio_id'] } },
    { name: 'open_cloud_invoke', description: 'cloud', inputSchema: { type: 'object', properties: { studio_id: { type: 'string' } } } },
  ] } })
  if (m.method === 'tools/call' && m.params.name === 'list_roblox_studios') {
    return out({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ studios: [{ id: 'abc', mode: 'Edit', name: '[DEVELOP] Nom traduit', placeId: 138877573600553, universeId: 10775189231 }, { name: 'sans id' }] }) }] } })
  }
  if (m.method === 'tools/call' && m.params.name === 'execute_luau') return out({ id: m.id, result: { content: [{ type: 'text', text: `ok ${m.params.arguments.studio_id} ${m.params.arguments.code}` }] } })
  if (m.method === 'tools/call') return out({ id: m.id, error: { code: -32601, message: 'outil inconnu' } })
})
