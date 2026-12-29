import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compilerProcesses, parseCompiler, startCompiler, sweepCompilers } from '../src/compile.ts'
import { JobCancelled } from '../src/jobs.ts'

const ctx = (signal = new AbortController().signal) => ({ signal, event: () => {} })
const windows = process.platform === 'win32' ? false : 'propre a Windows (sh de Git)'

/** Un projet comme le template : « npm run dev » → sh ./bin/startCompiler.sh → lanceur npm de rbxtsc → node .../cli.js -w. */
function project(cli = `console.log('Found 0 errors. Watching for file changes.'); setInterval(() => {}, 1000)`) {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'rpm-compile-')))
  const dir = join(ws, 'jeu', 'branches', 'ai+chat-1-essai')
  for (const d of ['bin', 'places/game', 'places/lobby', 'node_modules/.bin', 'node_modules/roblox-ts/out/CLI']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'essai', scripts: { dev: 'sh ./bin/startCompiler.sh' } }))
  writeFileSync(join(dir, 'bin/startCompiler.sh'), 'rbxtsc -w -p "./places/$1"\n')
  writeFileSync(join(dir, 'node_modules/.bin/rbxtsc'), `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
case \`uname\` in
    *CYGWIN*|*MINGW*|*MSYS*) basedir=\`cygpath -w "$basedir"\` ;;
esac
exec node  "$basedir/../roblox-ts/out/CLI/cli.js" "$@"
`, { mode: 0o755 })
  writeFileSync(join(dir, 'node_modules/roblox-ts/out/CLI/cli.js'), cli)
  return { ws, dir, clean: async () => {
    await sweepCompilers(ws, Infinity) // un test en echec ne doit pas laisser de compilateur (il bloquerait aussi la fin des tests)
    rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } }
}

const running = async (dir: string) => (await compilerProcesses()).filter((p) => p.dir.toLowerCase() === dir.replaceAll('\\', '/').toLowerCase())

test('lignes de commande du compilateur : dossier et emplacement reconnus, le reste ignore', () => {
  const node = String.raw`"C:\Program Files\nodejs\node.exe" C:\Users\x\W\jeu\branches\ai+chat-47-bots\node_modules\.bin/../roblox-ts/out/CLI/cli.js -w -p ./places/game`
  const sh = `"C:\\Program Files\\Git\\usr\\bin\\sh.exe" /c/Users/x/W/jeu/branches/ai+chat-47-bots/node_modules/.bin/rbxtsc -w -p ./places/game`
  const want = { dir: 'C:/Users/x/W/jeu/branches/ai+chat-47-bots', slot: 'game' }
  assert.deepEqual(parseCompiler(node), want)
  assert.deepEqual(parseCompiler(sh), want)
  assert.deepEqual(parseCompiler(String.raw`node  "C:\Mes jeux\W\node_modules\.bin\..\roblox-ts\out\CLI\cli.js" -w -p "./places/lobby"`), { dir: 'C:/Mes jeux/W', slot: 'lobby' }, 'chemin avec espace, entre guillemets')
  assert.equal(parseCompiler(node.replace(' -w', '')), null, 'une compilation unique (npm run build) n est pas un compilateur a arreter')
  assert.equal(parseCompiler('node C:/x/autre.js -w -p ./places/game'), null)
})

test('arret : le vrai compilateur s arrete, pas celui d un autre emplacement', { skip: windows, timeout: 120_000 }, async () => {
  const p = project()
  try {
    const game = await startCompiler(p.dir, 'game', ctx())
    const lobby = await startCompiler(p.dir, 'lobby', ctx())
    assert.deepEqual([...new Set((await running(p.dir)).map((c) => c.slot))].sort(), ['game', 'lobby'])
    await game.stop()
    assert.deepEqual([...new Set((await running(p.dir)).map((c) => c.slot))], ['lobby'])
    await lobby.stop()
    assert.deepEqual(await running(p.dir), [])
  } finally { await p.clean() }
})

test('tache annulee pendant la premiere compilation : le compilateur est arrete', { skip: windows, timeout: 120_000 }, async () => {
  const p = project('setInterval(() => {}, 1000)') // ne finit jamais sa premiere compilation
  try {
    const abort = new AbortController()
    const started = startCompiler(p.dir, 'game', ctx(abort.signal))
    started.catch(() => {})
    while (!(await running(p.dir)).length) await new Promise((r) => setTimeout(r, 200))
    abort.abort()
    await assert.rejects(started, JobCancelled)
    assert.deepEqual(await running(p.dir), [])
  } finally { await p.clean() }
})

test('demarrage du Worker : seuls les compilateurs d avant, dans ses dossiers de branches, sont arretes', { skip: windows, timeout: 120_000 }, async () => {
  const p = project()
  try {
    const c = await startCompiler(p.dir, 'game', ctx())
    assert.equal(await sweepCompilers(p.ws, Date.now() - 3600_000), 0, 'lance apres le demarrage : garde')
    assert.equal(await sweepCompilers(join(p.ws, 'autre'), Date.now()), 0, 'hors de l espace de travail : garde')
    assert.ok((await running(p.dir)).length)
    assert.equal(await sweepCompilers(p.ws, Date.now()), 1)
    assert.deepEqual(await running(p.dir), [])
    await c.stop()
  } finally { await p.clean() }
})
