// Roblox Studio sur la machine du Worker, pour les places de test : l'ouvrir sur une place et ATTENDRE qu'il soit pret (reservation), le fermer d'office
// (liberation : ce n'est pas a l'IA de fermer Studio, et une place ouverte dans Studio ne peut pas etre publiee).
//
// Ouverture : le lien « roblox-studio:1+launchmode:edit+task:EditPlace+placeId:<id>+universeId:<id> », comme le site Roblox. Sous Windows on lance
// nous-memes le Studio associe au lien (cle roblox-studio du registre) avec le lien en argument, comme le ferait Windows : on connait ainsi son processus.
// (Verifie : « Start-Process <lien> » depuis un PowerShell detache n'ouvre rien, ou un Studio sans la place.) Studio ouvre la place avec le compte actif
// de la machine (voir bin/studio-account.sh).
// Pret : le MCP de Studio liste une NOUVELLE instance sur ce placeId, en mode Edit (le nom affiche n'est jamais utilise : il peut etre traduit).
// Fermeture : les processus lances pour cette place (repere a l'ouverture) et ceux dont la ligne de commande contient « placeId:<id> » ; puis on attend
// que l'instance disparaisse du MCP. Un Studio ouvert a la main (ligne de commande vide) n'est jamais touche.
import { execFile, spawn } from 'node:child_process'
import type { StudioMcp } from './studio-mcp.ts'

export interface StudioRunner {
  /** Lance la commande sans l'attendre (detachee) ; renvoie son processus. */
  launch(cmd: string, args: string[]): number | undefined
  /** Lance la commande et renvoie sa sortie. */
  run(cmd: string, args: string[]): Promise<string>
}

export interface Studio {
  /** Ouvre la place et attend que Studio soit pret ; renvoie l'instance (pour le MCP), ou null si ce Worker ne peut pas le verifier. */
  open(placeId: string, universeId: string, signal?: AbortSignal): Promise<{ instanceId: string | null; alsoOpen: number }>
  /** Ferme de force les Studio lances sur cette place ; renvoie le nombre de processus arretes. */
  close(placeId: string): Promise<number>
}

const ID = /^\d{1,20}$/

export const studioUrl = (placeId: string, universeId: string) => `roblox-studio:1+launchmode:edit+task:EditPlace+placeId:${placeId}+universeId:${universeId}`

const defaultRunner: StudioRunner = {
  launch(cmd, args) { const c = spawn(cmd, args, { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); return c.pid },
  run: (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, timeout: 30_000 }, (e, out) => (e ? reject(e) : resolve(String(out))))),
}

export interface StudioOptions {
  platform?: NodeJS.Platform
  runner?: StudioRunner
  /** MCP de Studio de cette machine : sans lui, on ne peut pas savoir quand Studio est pret. */
  mcp?: StudioMcp | null
  sleep?: (ms: number) => Promise<void>
  readyTimeoutMs?: number
  pollMs?: number
  closeTimeoutMs?: number
}

export function createStudio(o: StudioOptions = {}): Studio {
  const platform = o.platform ?? process.platform
  const r = o.runner ?? defaultRunner
  const mcp = o.mcp ?? null
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)))
  const poll = o.pollMs ?? 2000
  /** Ce qu'on a lance, par place : processus et instance du MCP. */
  const launched = new Map<string, { pids: Set<number>; instanceId: string | null }>()

  /** Processus de Studio de la machine : identifiant et ligne de commande. */
  async function processes(): Promise<{ pid: number; cmd: string }[]> {
    if (platform !== 'win32') return []
    const out = await r.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='RobloxStudioBeta.exe'" | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`]).catch(() => '')
    return out.split(/\r?\n/).flatMap((l) => { const m = /^(\d+)\|(.*)$/.exec(l.trim()); return m ? [{ pid: Number(m[1]), cmd: m[2] }] : [] })
  }
  /** Le Studio associe aux liens roblox-studio: (celui que Windows lancerait). */
  async function studioExe(): Promise<string | null> {
    const out = await r.run('reg.exe', ['query', 'HKCU\\Software\\Classes\\roblox-studio\\shell\\open\\command', '/ve']).catch(() => '')
    return /"([^"]+\\RobloxStudioBeta\.exe)"/i.exec(out)?.[1] ?? null
  }
  const forPlace = (cmd: string, placeId: string) => new RegExp(`placeId:${placeId}(\\D|$)`).test(cmd)

  async function kill(pids: number[]) {
    if (!pids.length) return
    if (platform === 'win32') await r.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pids.join(',')} -Force -ErrorAction SilentlyContinue`]).catch(() => '')
    else for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch { /* deja ferme */ } }
  }

  const studio: Studio = {
    async open(placeId, universeId, signal) {
      if (!ID.test(placeId) || !ID.test(universeId)) throw new Error('Place invalide.')
      if (platform !== 'win32' && platform !== 'darwin') throw new Error("Roblox Studio n'existe pas sur ce systeme.")
      const before = mcp ? await mcp.listStudios().catch(() => []) : []
      const known = new Set(before.map((s) => s.id))
      const alsoOpen = before.filter((s) => s.placeId === placeId).length // par exemple l'utilisateur, qui teste la place
      const pidsBefore = new Set((await processes()).map((p) => p.pid))
      const url = studioUrl(placeId, universeId)
      const entry = { pids: new Set<number>(), instanceId: null as string | null }
      launched.set(placeId, entry)
      if (platform === 'win32') {
        const exe = await studioExe()
        const pid = exe ? r.launch(exe, [url]) : r.launch('rundll32.exe', ['url.dll,FileProtocolHandler', url]) // sans cle de registre : le gestionnaire de liens de Windows
        if (exe && pid) entry.pids.add(pid)
      } else r.launch('open', [url])
      const remember = async () => {
        for (const p of await processes()) if (!pidsBefore.has(p.pid) && (forPlace(p.cmd, placeId) || !/placeId:\d/.test(p.cmd))) entry.pids.add(p.pid)
      }
      if (!mcp) { await sleep(poll); await remember(); return { instanceId: null, alsoOpen } }

      const deadline = Date.now() + (o.readyTimeoutMs ?? 180_000)
      while (Date.now() < deadline) {
        if (signal?.aborted) break
        await sleep(poll)
        const found = (await mcp.listStudios().catch(() => [])).find((s) => !known.has(s.id) && s.placeId === placeId && s.mode === 'Edit')
        if (found) { entry.instanceId = found.id; await remember(); return { instanceId: found.id, alsoOpen } }
      }
      await remember()
      await studio.close(placeId)
      throw new Error(signal?.aborted ? 'Ouverture de Studio annulee.' : `Studio n'est pas pret apres ${Math.round((o.readyTimeoutMs ?? 180_000) / 1000)} s sur la place ${placeId} (compte sans acces a la place ? MCP de Studio desactive ?) : il a ete ferme.`)
    },

    async close(placeId) {
      if (!ID.test(placeId)) throw new Error('Place invalide.')
      const entry = launched.get(placeId)
      launched.delete(placeId)
      const running = await processes()
      const alive = new Set(running.map((p) => p.pid))
      const pids = [...new Set([...(entry?.pids ?? []), ...running.filter((p) => forPlace(p.cmd, placeId)).map((p) => p.pid)])].filter((p) => alive.has(p))
      if (platform === 'darwin') {
        const out = await r.run('pgrep', ['-f', `placeId:${placeId}([^0-9]|$)`]).catch(() => '')
        for (const x of out.split(/\s+/)) if (/^\d+$/.test(x)) pids.push(Number(x))
      }
      await kill(pids)
      // Roblox doit voir la session terminee avant qu'on publie : on attend que l'instance disparaisse du MCP
      if (mcp && entry?.instanceId) {
        const deadline = Date.now() + (o.closeTimeoutMs ?? 30_000)
        while (Date.now() < deadline && (await mcp.listStudios().catch(() => [])).some((s) => s.id === entry.instanceId)) await sleep(poll)
      }
      return pids.length
    },
  }
  return studio
}
