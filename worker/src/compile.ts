// Compilation d'un emplacement (template multi-places roblox-ts) pour le sync d'une place de test : « npm run dev -- <emplacement> » dans le dossier de
// la branche (le script du template lance « rbxtsc -w -p ./places/<emplacement> »). On attend la fin de la premiere compilation (« Found N errors.
// Watching for file changes. ») ; les erreurs reviennent a l'IA. Le compilateur continue de tourner (chaque modification est recompilee, puis synchronisee
// par rojo serve) jusqu'a la liberation de la place.
// Arret : sous Windows, le sh de Git passe par un processus intermediaire qui se termine aussitot ; le vrai compilateur n'a plus de lien de parente avec
// npm et « taskkill /T » ne le voit pas (vu le 2026-12-29 : 34 compilateurs oublies). On le retrouve donc par sa ligne de commande (dossier, emplacement).
// Dependances : installees une fois par dossier si node_modules manque (sans les scripts d'installation des paquets).
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { JobCancelled, type JobContext } from './jobs.ts'
import { killTree, npmScript, runNpm, runTool, spawnNpm } from './scripts.ts'

export interface Compiler { errors: string[]; stop(): Promise<void> }

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g

export interface CompilerProcess { pid: number; startedAt: number; dir: string; slot: string }

/** Dossier et emplacement d'un « rbxtsc -w » d'apres sa ligne de commande (node, ou le sh qui le lance) ; null si ce n'en est pas un. */
export function parseCompiler(cmd: string): { dir: string; slot: string } | null {
  const m = /[\s"]((?:[a-z]:)?\/[^"]*?)\/node_modules\/(?:\.bin\/rbxtsc|(?:\.bin\/\.\.\/)?roblox-ts\/out\/CLI\/cli\.js)"?\s+-w\s+-p\s+"?\.\/places\/([\w-]+)"?\s*$/i.exec(cmd.replaceAll('\\', '/').replace(/^\s*"[^"]*"/, ''))
  return m ? { dir: m[1].replace(/^\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`), slot: m[2] } : null
}

const powershell = (script: string) => new Promise<string>((res, rej) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(String(out)))))

/** Compilateurs « rbxtsc -w » qui tournent sur la machine (Windows seulement : ailleurs, l'arret du groupe de processus suffit). */
export async function compilerProcesses(): Promise<CompilerProcess[]> {
  if (process.platform !== 'win32') return []
  const out = await powershell(`[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='sh.exe'" | Where-Object { $_.CommandLine } | ForEach-Object { "$($_.ProcessId)|$(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())|$($_.CommandLine)" }`)
  return out.split(/\r?\n/).flatMap((l) => {
    const m = /^(\d+)\|(\d+)\|(.*)$/.exec(l)
    const c = m && parseCompiler(m[3])
    return m && c ? [{ pid: Number(m[1]), startedAt: Number(m[2]), ...c }] : []
  })
}

const samePath = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()

/** Arrete les compilateurs retenus par `match`. */
async function killCompilers(match: (p: CompilerProcess) => boolean): Promise<void> {
  const found = (await compilerProcesses()).filter(match)
  await Promise.all(found.map((p) => killTree(p.pid)))
}

/**
 * Au demarrage du Worker : arrete les compilateurs qu'un Worker precedent a laisses dans ses dossiers de branches (<espace>/<projet>/branches/<branche>).
 * `before` : heure de demarrage du Worker ; ceux lances depuis sont en service. Renvoie le nombre de compilateurs arretes.
 */
export async function sweepCompilers(workspace: string, before: number): Promise<number> {
  const root = `${samePath(workspace)}/`
  const seen = new Set<string>()
  await killCompilers((p) => {
    const dir = samePath(p.dir)
    const ours = dir.startsWith(root) && /^[^/]+\/branches\/[^/]+$/.test(dir.slice(root.length)) && p.startedAt < before
    if (ours) seen.add(`${dir}|${p.slot}`)
    return ours
  })
  return seen.size
}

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
  const stop = async () => {
    if (child.exitCode === null && child.pid) await killTree(child.pid)
    // le vrai compilateur, que l'arret de l'arbre de npm ne voit pas ; un dossier de branche n'appartient qu'a un chat
    await killCompilers((p) => p.slot === slot && samePath(p.dir) === samePath(dir))
  }

  let clock: NodeJS.Timeout | undefined
  let onAbort = () => {}
  const timer = new Promise<{ timeout: true }>((res) => { clock = setTimeout(() => res({ timeout: true }), o.timeoutMs ?? 300_000) })
  const aborted = new Promise<{ aborted: true }>((res) => { onAbort = () => res({ aborted: true }); ctx.signal.addEventListener('abort', onAbort, { once: true }); if (ctx.signal.aborted) onAbort() })
  const r = await Promise.race([done, timer, aborted])
  clearTimeout(clock)
  ctx.signal.removeEventListener('abort', onAbort)
  if ('aborted' in r) { await stop().catch(() => {}); throw new JobCancelled() }
  if ('exit' in r) throw new Error(`la compilation de ${slot} s'est arretee (${r.exit}) : ${output.trim().slice(-500) || 'aucune sortie'}`)
  if ('timeout' in r) { await stop().catch(() => {}); throw new Error(`la compilation de ${slot} n'a pas fini apres ${Math.round((o.timeoutMs ?? 300_000) / 1000)} s : ${output.trim().slice(-400) || 'aucune sortie'}`) }
  // une compilation reussie ne liste aucune erreur ; sinon on garde les lignes d'erreur vues
  return { errors: r.found ? errors : [], stop }
}
