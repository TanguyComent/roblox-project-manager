// Client du MCP de Roblox Studio (StudioMCP.exe, lance par %LOCALAPPDATA%\Roblox\mcp.bat) : un serveur MCP en stdio, une copie par client.
// Le Worker a la sienne, pour :
//   - savoir quand le Studio ouvert sur une place de test est pret (list_roblox_studios : placeId et mode, jamais le nom, qui peut etre traduit) ;
//   - relayer les outils Studio de l'IA d'un chat vers SON instance (voir studio-tools.ts).
// Demarre au premier besoin ; redemarre si le processus s'arrete.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export interface StudioInstance { id: string; placeId: string; universeId: string; mode: string }
export interface McpTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface McpContent { type: string; text?: string; data?: string; mimeType?: string }

export interface StudioMcp {
  listStudios(): Promise<StudioInstance[]>
  listTools(): Promise<McpTool[]>
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<{ content: McpContent[]; isError: boolean }>
  close(): void
}

/** Le lanceur du MCP Studio sur cette machine ; null si Studio (ou son MCP) n'est pas installe. */
export function studioMcpCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { cmd: string; args: string[] } | null {
  if (platform !== 'win32' || !env.LOCALAPPDATA) return null
  const bat = join(env.LOCALAPPDATA, 'Roblox', 'mcp.bat')
  return existsSync(bat) ? { cmd: 'cmd.exe', args: ['/d', '/c', bat] } : null
}

/** Lit la reponse de list_roblox_studios (texte JSON) : seules les instances bien formees sont gardees. */
export function parseStudios(text: string): StudioInstance[] {
  let j: unknown
  try { j = JSON.parse(text) } catch { return [] }
  const list = j && typeof j === 'object' && Array.isArray((j as { studios?: unknown }).studios) ? (j as { studios: unknown[] }).studios : []
  const out: StudioInstance[] = []
  for (const s of list) {
    if (!s || typeof s !== 'object') continue
    const o = s as Record<string, unknown>
    if (typeof o.id !== 'string' || !o.id) continue
    const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' && /^\d{1,20}$/.test(v) ? v : '')
    out.push({ id: o.id.slice(0, 100), placeId: num(o.placeId), universeId: num(o.universeId), mode: typeof o.mode === 'string' ? o.mode : '' })
  }
  return out
}

export function createStudioMcp(command: { cmd: string; args: string[] }, o: { log?: (t: string) => void } = {}): StudioMcp {
  let child: ChildProcessWithoutNullStreams | null = null
  let ready: Promise<void> | null = null
  let next = 0
  let buf = ''
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>()
  let tools: McpTool[] | null = null

  const failAll = (e: Error) => { for (const w of waiting.values()) w.reject(e); waiting.clear() }
  const send = (m: Record<string, unknown>) => child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  const request = (method: string, params: unknown, timeoutMs = 30_000) => new Promise<unknown>((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`MCP Studio : pas de reponse a ${method}`)) }, timeoutMs)
    waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
    send({ id, method, params })
  })

  function start(): Promise<void> {
    if (ready) return ready
    ready = (async () => {
      const c = spawn(command.cmd, command.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      child = c
      buf = ''
      c.stdout.setEncoding('utf8')
      c.stdout.on('data', (d: string) => {
        buf += d
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim()
          buf = buf.slice(i + 1)
          if (!line.startsWith('{')) continue
          let m: { id?: number; result?: unknown; error?: { message?: string } }
          try { m = JSON.parse(line) } catch { continue }
          const w = typeof m.id === 'number' ? waiting.get(m.id) : undefined
          if (!w) continue
          waiting.delete(m.id!)
          if (m.error) w.reject(new Error(`MCP Studio : ${String(m.error.message ?? 'erreur').slice(0, 300)}`))
          else w.resolve(m.result)
        }
      })
      c.stderr.on('data', () => {}) // journal du MCP : ignore
      const gone = () => { if (child === c) { child = null; ready = null }; failAll(new Error("Le MCP de Studio s'est arrete.")) }
      c.on('exit', gone)
      c.on('error', (e) => { o.log?.(`MCP Studio : ${e.message}`); gone() })
      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rpm-worker', version: '1' } })
      send({ method: 'notifications/initialized' })
    })()
    ready.catch(() => { ready = null })
    return ready
  }

  const call = async (name: string, args: Record<string, unknown>, timeoutMs?: number) => {
    await start()
    const r = (await request('tools/call', { name, arguments: args }, timeoutMs ?? 120_000)) as { content?: McpContent[]; isError?: boolean }
    return { content: Array.isArray(r?.content) ? r.content : [], isError: r?.isError === true }
  }

  return {
    async listStudios() {
      const r = await call('list_roblox_studios', {}, 30_000)
      return parseStudios(r.content.find((x) => x.type === 'text')?.text ?? '')
    },
    async listTools() {
      if (tools) return tools
      await start()
      const r = (await request('tools/list', {})) as { tools?: unknown[] }
      tools = (Array.isArray(r?.tools) ? r.tools : []).flatMap((t) => {
        const x = t as Record<string, unknown>
        return typeof x?.name === 'string' && x.inputSchema && typeof x.inputSchema === 'object'
          ? [{ name: x.name, description: typeof x.description === 'string' ? x.description : '', inputSchema: x.inputSchema as Record<string, unknown> }] : []
      })
      return tools
    },
    callTool: call,
    close() {
      const c = child
      child = null; ready = null
      failAll(new Error('MCP Studio ferme.'))
      if (!c) return
      // cmd.exe lance StudioMCP.exe : sous Windows on arrete tout l'arbre, sinon StudioMCP.exe resterait
      if (process.platform === 'win32' && c.pid) spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
      else c.kill()
    },
  }
}
