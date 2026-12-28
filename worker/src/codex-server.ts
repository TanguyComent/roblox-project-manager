// `codex app-server` : le CLI Codex pilote par JSON-RPC (une ligne par message, entree et sortie standard). Sert a deux choses que `codex exec` ne sait pas faire :
// lire les pourcentages d'utilisation de l'abonnement (gratuit : aucun message envoye au modele) et connecter un compte ChatGPT par lien et code.
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { killTree, quote, spawnOpts, type CodexCli } from './codex.ts'
import { GitError } from './git.ts'
import { JobCancelled } from './jobs.ts'

export interface CodexServer {
  call(method: string, params?: unknown): Promise<Record<string, unknown>>
  /** Attend la premiere notification `method` acceptee par `match` (a demander AVANT ce qui la declenche). */
  next(method: string, match?: (params: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>
}

export function withCodexServer<T>(o: { cli: CodexCli; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number }, work: (s: CodexServer) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (o.signal.aborted) return reject(new JobCancelled())
    const { viaShell, opts } = spawnOpts(o.cli, tmpdir(), o.env)
    const child = spawn(o.cli.cmd, [...o.cli.args, 'app-server'].map((a) => quote(a, viaShell)), opts)
    const calls = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
    const waits: { method: string; match: (p: Record<string, unknown>) => boolean; resolve: (v: Record<string, unknown>) => void }[] = []
    let id = 0
    let pending = ''
    let err = ''
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      o.signal.removeEventListener('abort', onAbort)
      killTree(child.pid)
      fn()
    }
    const onAbort = () => finish(() => reject(new JobCancelled()))
    const timer = setTimeout(() => finish(() => reject(new GitError('Codex n\'a pas repondu a temps.'))), o.timeoutMs)
    o.signal.addEventListener('abort', onAbort, { once: true })
    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n')
    const line = (l: string) => {
      let j: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown } }
      try { j = JSON.parse(l) } catch { return }
      if (typeof j.method === 'string') {
        const params = (j.params ?? {}) as Record<string, unknown>
        const i = waits.findIndex((w) => w.method === j.method && w.match(params))
        if (i >= 0) waits.splice(i, 1)[0].resolve(params)
      } else if (typeof j.id === 'number') {
        const c = calls.get(j.id)
        calls.delete(j.id)
        if (j.error) c?.reject(new GitError(`Codex : ${String(j.error.message ?? 'erreur').slice(0, 300)}`))
        else c?.resolve((j.result ?? {}) as Record<string, unknown>)
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => { pending += d; const ls = pending.split('\n'); pending = ls.pop() ?? ''; for (const l of ls) line(l) })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => { if (err.length < 4000) err += d })
    child.stdin.on('error', () => { /* le processus s'est deja arrete : « close » le dira */ })
    child.on('error', (e) => finish(() => reject(new GitError(`Impossible de lancer Codex : ${e.message}`))))
    child.on('close', () => finish(() => reject(new GitError(`Codex s'est arrete : ${err.trim().slice(0, 300) || 'sans explication'}`))))
    const server: CodexServer = {
      call: (method, params) => new Promise((res, rej) => { calls.set(++id, { resolve: res, reject: rej }); send({ id, method, ...(params === undefined ? {} : { params }) }) }),
      next: (method, match = () => true) => new Promise((res) => { waits.push({ method, match, resolve: res }) }),
    }
    void (async () => {
      await server.call('initialize', { clientInfo: { name: 'rpm-worker', title: 'RPM Worker', version: '1.0.0' } })
      send({ method: 'initialized' })
      return work(server)
    })().then((v) => finish(() => resolve(v)), (e: unknown) => finish(() => reject(e)))
  })
}
