// Compilation d'un emplacement (template multi-places roblox-ts) pour le sync d'une place de test : « npm run dev -- <emplacement> » dans le dossier de
// la branche (le script du template lance « rbxtsc -w -p ./places/<emplacement> »). On attend la fin de la premiere compilation (« Found N errors.
// Watching for file changes. ») ; les erreurs reviennent a l'IA. Le compilateur continue de tourner (chaque modification est recompilee, puis synchronisee
// par rojo serve) jusqu'a la liberation de la place.
// Dependances : installees une fois par dossier si node_modules manque (sans les scripts d'installation des paquets).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { JobContext } from './jobs.ts'
import { killTree, npmScript, runNpm, runTool, spawnNpm } from './scripts.ts'

export interface Compiler { errors: string[]; stop(): Promise<void> }

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g

/** Installe les dependances du projet si node_modules manque. */
export async function ensureDependencies(dir: string, ctx: Pick<JobContext, 'signal' | 'event'>) {
  if (existsSync(join(dir, 'node_modules'))) return
  ctx.event('info', 'Installation des dependances du projet (premiere fois pour cette branche)…')
  if (existsSync(join(dir, 'package-lock.json'))) await runNpm(dir, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], ctx, 900_000)
  else if (existsSync(join(dir, 'yarn.lock'))) await runTool('yarn', dir, ['install', '--frozen-lockfile', '--ignore-scripts', '--non-interactive'], ctx, 900_000)
  else await runNpm(dir, ['install', '--ignore-scripts', '--no-audit', '--no-fund'], ctx, 900_000)
}

/** Lance le compilateur de l'emplacement et attend sa premiere compilation. */
export async function startCompiler(dir: string, slot: string, ctx: Pick<JobContext, 'signal' | 'event'>, o: { timeoutMs?: number } = {}): Promise<Compiler> {
  if (!npmScript(dir, 'dev')) throw new Error("le depot n'a pas de script npm « dev » (compilation d'un emplacement)")
  await ensureDependencies(dir, ctx)
  const child = await spawnNpm(dir, ['run', 'dev', '--', slot])
  let buffer = ''
  let output = ''
  const errors: string[] = []
  let first: ((v: { found: number } | { exit: string }) => void) | null = null
  const done = new Promise<{ found: number } | { exit: string }>((res) => { first = res })
  const onData = (d: Buffer) => {
    const text = String(d).replace(ANSI, '')
    output = (output + text).slice(-3000)
    buffer += text
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim()
      buffer = buffer.slice(i + 1)
      const found = /Found (\d+) errors?\. Watching for file changes/i.exec(line)
      if (found) { first?.({ found: Number(found[1]) }); first = null }
      else if (/error/i.test(line) && !/^\[?Flamework/i.test(line) && errors.length < 30) errors.push(line.slice(0, 300))
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.on('exit', (code) => { first?.({ exit: `code ${code}` }); first = null })
  child.on('error', (e) => { first?.({ exit: e.message }); first = null })
  const stop = async () => { if (child.exitCode === null && child.pid) await killTree(child.pid) }

  const timer = new Promise<{ timeout: true }>((res) => setTimeout(() => res({ timeout: true }), o.timeoutMs ?? 300_000))
  const r = await Promise.race([done, timer])
  if ('exit' in r) throw new Error(`la compilation de ${slot} s'est arretee (${r.exit}) : ${output.trim().slice(-500) || 'aucune sortie'}`)
  if ('timeout' in r) { await stop(); throw new Error(`la compilation de ${slot} n'a pas fini apres ${Math.round((o.timeoutMs ?? 300_000) / 1000)} s : ${output.trim().slice(-400) || 'aucune sortie'}`) }
  // une compilation reussie ne liste aucune erreur ; sinon on garde les lignes d'erreur vues
  return { errors: r.found ? errors : [], stop }
}
