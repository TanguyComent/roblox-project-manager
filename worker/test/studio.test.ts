import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStudio, studioUrl, type StudioRunner } from '../src/studio.ts'
import { createStudioMcp, parseStudios, type StudioInstance, type StudioMcp } from '../src/studio-mcp.ts'
import { studioTools, withoutStudioId } from '../src/studio-tools.ts'

const PLACE = '9100000003'

/** Une machine simulee : processus de Studio et instances vues par le MCP, qui changent a chaque attente. */
function machine(o: { readyAfter?: number; never?: boolean } = {}) {
  const procs = new Map<number, string>([[100, '"C:\\Roblox\\RobloxStudioBeta.exe" ']]) // le Studio ouvert a la main par l'utilisateur
  let studios: StudioInstance[] = [{ id: 'user-dev', placeId: '138877573600553', universeId: '1', mode: 'Edit' }]
  let ticks = 0
  let launchedAt = -1
  const log: string[] = []
  const runner: StudioRunner = {
    launch(cmd, args) { log.push(`launch ${cmd} ${args.at(-1)}`); launchedAt = ticks; procs.set(200, `"${cmd}" ${studioUrl(PLACE, '1')}`); return 200 },
    async run(cmd, args) {
      if (cmd === 'reg.exe') return '\r\nHKEY_CURRENT_USER\\Software\\Classes\\roblox-studio\\shell\\open\\command\r\n    (Default)    REG_SZ    "C:\\Roblox\\Versions\\v1\\RobloxStudioBeta.exe" %1\r\n'
      const script = args.at(-1)!
      if (script.startsWith('Get-CimInstance')) return [...procs].map(([pid, c]) => `${pid}|${c}`).join('\r\n')
      const m = /^Stop-Process -Id ([\d,]+)/.exec(script)
      if (m) for (const pid of m[1].split(',')) { log.push(`kill ${pid}`); procs.delete(Number(pid)); studios = studios.filter((s) => !(pid === '200' && s.id === 'agent')) }
      return ''
    },
  }
  const mcp: StudioMcp = {
    async listStudios() { return studios },
    async listTools() { return [] }, async callTool() { return { content: [], isError: false } }, close() {},
  }
  // l'instance apparait d'abord en chargement (mode Play), puis passe en Edit a l'attente suivante
  const sleep = async () => {
    ticks++
    if (o.never || launchedAt < 0 || !procs.has(200) || ticks - launchedAt < (o.readyAfter ?? 2)) return
    const mine = studios.find((s) => s.id === 'agent')
    if (!mine) studios = [...studios, { id: 'agent', placeId: PLACE, universeId: '1', mode: 'Play' }]
    else mine.mode = 'Edit'
  }
  return { runner, mcp, sleep, log, procs, studios: () => studios }
}

test('ouverture : attend une NOUVELLE instance sur la place, en mode Edit ; le Studio de l\'utilisateur n\'est jamais touche', async () => {
  const m = machine({ readyAfter: 2 })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1 })
  const r = await studio.open(PLACE, '1')
  assert.deepEqual(r, { instanceId: 'agent', alsoOpen: 0 })
  assert.equal(m.log[0], 'launch C:\\Roblox\\Versions\\v1\\RobloxStudioBeta.exe roblox-studio:1+launchmode:edit+task:EditPlace+placeId:9100000003+universeId:1', 'le Studio du registre, lien en argument')
  assert.equal(await studio.close(PLACE), 1)
  assert.deepEqual(m.log.slice(1), ['kill 200'], 'seul le Studio lance pour la place')
  assert.ok(m.procs.has(100))
  assert.ok(!m.studios().some((s) => s.id === 'agent'))
})

test('ouverture : Studio jamais pret, il est ferme et la reservation echoue ; identifiants verifies', async () => {
  const m = machine({ never: true })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: async () => { await m.sleep(); await new Promise((r) => setTimeout(r, 2)) }, pollMs: 1, readyTimeoutMs: 30 })
  await assert.rejects(studio.open(PLACE, '1'), /pas pret apres 0 s sur la place 9100000003/)
  assert.ok(m.log.includes('kill 200'))
  await assert.rejects(studio.open('12; calc', '1'), /Place invalide/)
  await assert.rejects(studio.close('1 -or 1'), /Place invalide/)
})

test('MCP : lecture de list_roblox_studios (identifiants, jamais le nom)', () => {
  assert.deepEqual(parseStudios(JSON.stringify({ studios: [{ id: 'x', mode: 'Edit', name: 'Nom traduit', placeId: 138877573600553, universeId: 10775189231 }, { placeId: 1 }] })), [{ id: 'x', placeId: '138877573600553', universeId: '10775189231', mode: 'Edit' }])
  assert.deepEqual(parseStudios('pas du json'), [])
})

test('MCP : client stdio (banniere ignoree, liste des studios, outils), puis outils relayes vers la seule instance reservee', async () => {
  const mcp = createStudioMcp({ cmd: process.execPath, args: [join(import.meta.dirname, 'fake-studio-mcp.mjs')] })
  try {
    assert.deepEqual(await mcp.listStudios(), [{ id: 'abc', placeId: '138877573600553', universeId: '10775189231', mode: 'Edit' }])
    let instance: string | null = null
    const tools = await studioTools({ mcp, instance: () => instance })
    assert.deepEqual(tools.map((t) => t.name), ['studio_execute_luau'], 'seuls les outils autorises, renommes')
    assert.deepEqual(tools[0].inputSchema, { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] })
    const run = async (args: Record<string, unknown>) => { const r = await tools[0].run(args, new AbortController().signal); return { text: (r.content[0] as { text: string }).text, error: !!r.isError } }
    assert.deepEqual(await run({ code: 'print(1)' }), { text: "Aucun Studio pret pour ce chat : reserve d'abord une place de test avec test_place(action=\"lease\").", error: true })
    instance = 'mon-studio'
    assert.equal((await run({ code: 'print(1)', studio_id: 'user-dev' })).text, 'ok mon-studio print(1)', 'studio_id impose par le Worker')
    await assert.rejects(mcp.callTool('inconnu', {}), /outil inconnu/)
  } finally { mcp.close() }
})

test('schema : studio_id retire', () => {
  assert.deepEqual(withoutStudioId({ type: 'object', properties: { studio_id: {}, a: {} }, required: ['studio_id'] }), { type: 'object', properties: { a: {} }, required: [] })
})
