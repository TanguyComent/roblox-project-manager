import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStudio, launchedByWorker, opensPlace, studioUrl, type StudioRunner } from '../src/studio.ts'
import { createStudioMcp, parseStudios, type StudioInstance, type StudioMcp } from '../src/studio-mcp.ts'
import { studioTools, withoutStudioId } from '../src/studio-tools.ts'

const PLACE = '9100000003'
const EXE = 'C:\\Roblox\\Versions\\v1\\RobloxStudioBeta.exe'
const REG = `\r\nHKEY_CURRENT_USER\\Software\\Classes\\roblox-studio\\shell\\open\\command\r\n    (Default)    REG_SZ    "${EXE}" %1\r\n`

/** Une machine simulee : processus de Studio et instances vues par le MCP, qui changent a chaque attente. */
// update : Studio se met a jour au lancement ; l'installeur relance la nouvelle version (pid 300) avec -launchIntentString et -parentPid 200 (vu le 2026-12-08)
// unkillable : le Studio de l'agent survit a l'arret de ses processus
function machine(o: { readyAfter?: number; never?: boolean; sessions?: string[]; update?: boolean; unkillable?: boolean } = {}) {
  const procs = new Map<number, string>([
    [100, '"C:\\Roblox\\RobloxStudioBeta.exe" '], // le Studio ouvert a la main par l'utilisateur
    [101, `"C:\\Roblox\\RobloxStudioBeta.exe" -task EditPlace -universeId 1 -placeId ${PLACE} -userid 42 -parentPid 100 -parentSessionGuid X`], // il y a ouvert la meme place depuis l'accueil
  ])
  let studios: StudioInstance[] = [{ id: 'user-dev', placeId: '138877573600553', universeId: '1', mode: 'Edit' }]
  let ticks = 0
  let launchedAt = -1
  let agentPid = 200
  let updated = false
  const log: string[] = []
  const runner: StudioRunner = {
    launch(cmd, args) { log.push(`launch ${cmd} ${args.join(' ')}`); launchedAt = ticks; agentPid = 200; procs.set(200, `"${cmd}" ${args.join(' ')}`); return 200 },
    async run(cmd, args) {
      if (cmd === 'reg.exe') return REG
      if (cmd === 'cmdkey.exe') {
        const target = args[0].slice('/list:'.length)
        const found = (o.sessions ?? []).some((id) => target.endsWith(`oauth2RefreshToken${id}`))
        return `Informations d'identification actuellement stockees pour ${target} :\r\n${found ? `    Cible : ${target}\r\n` : '* AUCUN *\r\n'}`
      }
      const script = args.at(-1)!
      if (script.startsWith('Get-CimInstance')) return [...procs].map(([pid, c]) => `${pid}|${c}`).join('\r\n')
      const m = /^Stop-Process -Id ([\d,]+)/.exec(script) ?? (cmd === 'taskkill.exe' ? [null, args[1]] : null)
      if (m) for (const pid of m[1]!.split(',')) {
        log.push(`kill ${pid}`)
        if (o.unkillable) continue
        procs.delete(Number(pid)); studios = studios.filter((s) => !(Number(pid) === agentPid && s.id === 'agent'))
      }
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
    if (o.update && !updated && procs.has(200) && ticks > launchedAt) {
      procs.delete(200); agentPid = 300; updated = true
      procs.set(300, `C:\Roblox\Versions\v2\RobloxStudioBeta.exe -startEvent www.roblox.com/robloxQTStudioStartedEvent -launchIntentString {"task":"EditPlace","universeid":"1","placeid":"${PLACE}"} -parentPid 200 -parentSessionGuid 507F`)
      return
    }
    if (o.never || launchedAt < 0 || !procs.has(agentPid) || ticks - launchedAt < (o.readyAfter ?? 2)) return
    const mine = studios.find((s) => s.id === 'agent')
    if (!mine) studios = [...studios, { id: 'agent', placeId: PLACE, universeId: '1', mode: 'Play' }]
    else mine.mode = 'Edit'
  }
  return { runner, mcp, sleep, log, procs, studios: () => studios }
}

test("ouverture : attend une NOUVELLE instance sur la place, en mode Edit ; les Studio de l'utilisateur ne sont jamais touches", async () => {
  const m = machine({ readyAfter: 2 })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1 })
  const r = await studio.open(PLACE, '1')
  assert.deepEqual(r, { instanceId: 'agent', alsoOpen: 0, orphans: 0 })
  assert.equal(m.log[0], `launch ${EXE} ${studioUrl(PLACE, '1')}`, 'sans compte : le Studio du registre, lien en argument')
  assert.deepEqual(await studio.close(PLACE), { killed: 1, stillOpen: false })
  assert.deepEqual(m.log.slice(1), ['kill 200'], 'seul le Studio lance pour la place')
  assert.ok(m.procs.has(100) && m.procs.has(101), "les Studio de l'utilisateur restent, meme sur la meme place")
  assert.ok(!m.studios().some((s) => s.id === 'agent'))
})

test('ouverture avec le compte du projet : -userid si sa session existe sur la machine, erreur claire sinon', async () => {
  const m = machine({ sessions: ['900853998'] })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1 })
  assert.equal((await studio.open(PLACE, '1', { userId: '900853998' })).instanceId, 'agent')
  assert.equal(m.log[0], `launch ${EXE} -task EditPlace -placeId ${PLACE} -universeId 1 -userid 900853998`)
  await studio.close(PLACE)
  assert.deepEqual(m.log.slice(1), ['kill 200'])
  assert.ok(m.procs.has(101))

  const n = machine({ sessions: ['1'] })
  const other = createStudio({ platform: 'win32', runner: n.runner, mcp: n.mcp, sleep: n.sleep, pollMs: 1 })
  await assert.rejects(other.open(PLACE, '1', { userId: '900853998' }), /compte Roblox 900853998 .* pas de session Studio sur cette machine/)
  assert.deepEqual(n.log, [], "rien n'est lance")
  await assert.rejects(other.open(PLACE, '1', { userId: '9; calc' }), /Place invalide/)
})

test('reperage des Studio lances par le Worker', () => {
  assert.ok(launchedByWorker(`"x.exe" ${studioUrl(PLACE, '1')}`, PLACE))
  assert.ok(launchedByWorker(`"x.exe" -task EditPlace -placeId ${PLACE} -universeId 1 -userid 2`, PLACE))
  assert.ok(!launchedByWorker(`"x.exe" -task EditPlace -placeId ${PLACE} -userid 2 -parentPid 4`, PLACE), "ouvert par l'utilisateur depuis l'accueil")
  assert.ok(!launchedByWorker(`"x.exe" -task EditPlace -placeId ${PLACE}5 -userid 2`, PLACE), 'une autre place')
  assert.ok(!launchedByWorker('"x.exe" ', PLACE))
  // relance par l'installeur apres une mise a jour : la place est dans -launchIntentString, le parent est notre processus
  const relaunch = `"x.exe" -startEvent e -launchIntentString {"task":"EditPlace","universeid":"1","placeid":"${PLACE}"} -parentPid 200 -parentSessionGuid G`
  assert.ok(opensPlace(relaunch, PLACE))
  assert.ok(opensPlace(`"x.exe" -launchIntentString "{\\"placeid\\":\\"${PLACE}\\"}"`, PLACE), 'guillemets echappes')
  assert.ok(!opensPlace(relaunch.replace(PLACE, `${PLACE}5`), PLACE))
  assert.ok(launchedByWorker(relaunch, PLACE, new Set([200])))
  assert.ok(!launchedByWorker(relaunch, PLACE, new Set([999])), "relance d'un autre processus (l'utilisateur)")
})

test("mise a jour de Studio au lancement : la relance par l'installeur est reconnue et fermee ; celles de l'utilisateur jamais (incident du 2026-12-08)", async () => {
  const m = machine({ update: true, sessions: ['900853998'] })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1 })
  assert.equal((await studio.open(PLACE, '1', { userId: '900853998' })).instanceId, 'agent')
  assert.ok(!m.procs.has(200) && m.procs.has(300), 'le lanceur a laisse place a la version mise a jour')
  assert.deepEqual(await studio.close(PLACE), { killed: 1, stillOpen: false })
  assert.deepEqual(m.log.slice(1), ['kill 300'])
  assert.ok(!m.studios().some((s) => s.id === 'agent'))
  assert.ok(m.procs.has(100) && m.procs.has(101))
})

test('fermeture verifiee : un Studio qui survit est tue une seconde fois puis signale (stillOpen)', async () => {
  const m = machine({ unkillable: true })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: async () => { await m.sleep(); await new Promise((r) => setTimeout(r, 2)) }, pollMs: 1, closeTimeoutMs: 40 })
  await studio.open(PLACE, '1')
  assert.deepEqual(await studio.close(PLACE), { killed: 1, stillOpen: true })
  assert.deepEqual(m.log.slice(1), ['kill 200', 'kill 200'], 'arret force, puis taskkill de son arbre')
})

test("orphelin : un Studio lance lors d'un tour precedent (note dans le fichier) est ferme a la reservation suivante, meme apres une mise a jour", async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const stateFile = join(mkdtempSync(join(tmpdir(), 'rpm-studio-')), 'launched.json')
  const m = machine({ update: true })
  const first = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1, stateFile })
  await first.open(PLACE, '1') // tour 1 : jamais ferme (le Worker a ete interrompu)
  assert.ok(m.procs.has(300))
  // tour suivant (autre objet Studio, comme un nouveau tour ou un Worker redemarre)
  const next = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1, stateFile, closeTimeoutMs: 50 })
  const relaunch = next.open(PLACE, '1')
  const r = await relaunch
  assert.equal(r.orphans, 1)
  assert.ok(m.log.includes('kill 300'), "l'orphelin est ferme")
  assert.ok(m.procs.has(100) && m.procs.has(101), "les Studio de l'utilisateur ne sont pas des orphelins")
})

test('ouverture : Studio jamais pret, il est ferme et la reservation echoue ; identifiants verifies', async () => {
  const m = machine({ never: true })
  const studio = createStudio({ platform: 'win32', runner: m.runner, mcp: m.mcp, sleep: async () => { await m.sleep(); await new Promise((r) => setTimeout(r, 2)) }, pollMs: 1, readyTimeoutMs: 30 })
  await assert.rejects(studio.open(PLACE, '1'), /pas pret apres 0 s sur la place 9100000003/)
  assert.ok(m.log.includes('kill 200'))
  assert.ok(m.procs.has(101))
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

test('bridge Rojo : code Luau appele via execute_luau, lecture de la reponse', async () => {
  const { bridgeCode, parseBridge, findRojoProject, ensureRojoPlugin, PLUGIN_FILE, BACKUP_SUFFIX } = await import('../src/rojo.ts')
  assert.match(bridgeCode('connect', 34872), /WaitForChild\("RpmRojoBridge", 20\)[\s\S]*pcall\(bridge\.Invoke, bridge, "connect", 34872\)/)
  assert.throws(() => bridgeCode('connect', 0), /Port invalide/)
  assert.deepEqual(parseBridge('{"status":"Connected","port":"34872","projectName":"slay"}'), { status: 'Connected', port: '34872', projectName: 'slay', error: null })
  assert.throws(() => parseBridge('ERR:bridge'), /pas RpmBridge/)
  assert.throws(() => parseBridge('ERR:connect : port invalide'), /plugin Rojo : connect : port invalide/)

  const { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'rpm-rojo-'))
  writeFileSync(join(root, 'a.project.json'), '{}')
  assert.equal(findRojoProject(root), 'a.project.json')
  writeFileSync(join(root, 'default.project.json'), '{}')
  assert.equal(findRojoProject(root), 'default.project.json')

  // installation du plugin : l'original est garde une fois, puis le patche est en place ; rien a faire ensuite
  const bundledDir = join(root, 'bundled'); const pluginsDir = join(root, 'Plugins')
  mkdirSync(bundledDir); mkdirSync(pluginsDir)
  writeFileSync(join(bundledDir, 'RojoRPM-7.7.1.rbxm'), 'patche')
  writeFileSync(join(pluginsDir, PLUGIN_FILE), 'original')
  assert.deepEqual(ensureRojoPlugin({ bundledDir, pluginsDir }), { status: 'installed', version: '7.7.1' })
  assert.equal(readFileSync(join(pluginsDir, PLUGIN_FILE), 'utf8'), 'patche')
  assert.equal(readFileSync(join(pluginsDir, PLUGIN_FILE + BACKUP_SUFFIX), 'utf8'), 'original')
  assert.deepEqual(ensureRojoPlugin({ bundledDir, pluginsDir }), { status: 'up-to-date', version: '7.7.1' })
  writeFileSync(join(pluginsDir, PLUGIN_FILE), 'rojo plugin install') // l'utilisateur a reinstalle le plugin officiel
  assert.equal(ensureRojoPlugin({ bundledDir, pluginsDir }).status, 'installed')
  assert.equal(readFileSync(join(pluginsDir, PLUGIN_FILE + BACKUP_SUFFIX), 'utf8'), 'original', 'la sauvegarde d\'origine n\'est pas ecrasee')
  assert.equal(ensureRojoPlugin({ bundledDir: join(root, 'rien'), pluginsDir }).status, 'missing')
  assert.ok(existsSync(join(pluginsDir, PLUGIN_FILE)))
})

test("ouverture : le registre pointe vers un Studio supprime par une mise a jour -> le Studio installe le plus recent est lance", async () => {
  const m = machine({ readyAfter: 2 })
  const NEW = 'C:\\Roblox\\Versions\\v9\\RobloxStudioBeta.exe'
  const runner: StudioRunner = { ...m.runner, exists: (p) => p !== EXE, installed: () => [NEW] }
  const logs: string[] = []
  const studio = createStudio({ platform: 'win32', runner, mcp: m.mcp, sleep: m.sleep, pollMs: 1, log: (t) => logs.push(t) })
  const r = await studio.open(PLACE, '1')
  assert.equal(r.instanceId, 'agent')
  assert.equal(m.log[0], `launch ${NEW} ${studioUrl(PLACE, '1')}`)
  assert.ok(logs.some((l) => l.includes('Studio supprime')), 'le Worker le signale')
})

test("ouverture : un lancement sans processus (exe introuvable) echoue tout de suite au lieu d'attendre", async () => {
  const m = machine({ readyAfter: 2 })
  let slept = 0
  const runner: StudioRunner = { ...m.runner, launch: () => undefined }
  const studio = createStudio({ platform: 'win32', runner, mcp: m.mcp, sleep: async () => { slept++ }, pollMs: 1 })
  await assert.rejects(studio.open(PLACE, '1'), /n'a pas pu etre lance/)
  assert.equal(slept, 0)
})
