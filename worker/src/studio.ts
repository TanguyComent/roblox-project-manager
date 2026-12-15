// Roblox Studio sur la machine du Worker, pour les places de test : l'ouvrir sur une place et ATTENDRE qu'il soit pret (reservation), le fermer d'office
// (liberation : ce n'est pas a l'IA de fermer Studio, et une place ouverte dans Studio ne peut pas etre publiee).
//
// Ouverture (Windows) : on lance nous-memes le Studio associe aux liens roblox-studio: (cle du registre), ce qui donne son processus.
//   - avec un compte : « -task EditPlace -placeId <id> -universeId <id> -userid <compte> », la forme qu'utilise Studio lui-meme : la place s'ouvre avec CE
//     compte, sans changer le compte actif de la machine. Le compte doit avoir une session memorisee sur la machine (verifie avant, par le nom de l'entree
//     du Gestionnaire d'identifiants : aucun secret n'est lu) ;
//   - sans compte : le lien « roblox-studio:1+launchmode:edit+task:EditPlace+placeId:<id>+universeId:<id> » en argument (compte actif de la machine).
//   (Verifie : « Start-Process <lien> » depuis un PowerShell detache n'ouvre rien, ou un Studio sans la place.)
// Pret : le MCP de Studio liste une NOUVELLE instance sur ce placeId, en mode Edit (le nom affiche n'est jamais utilise : il peut etre traduit).
// Fermeture : seulement les Studio lances par le Worker. Ceux reperes a l'ouverture, et ceux qu'ils ont relances eux-memes : quand Studio se met a jour au
// lancement, l'installeur relance la nouvelle version avec « -launchIntentString {"placeid":"<id>"...} -parentPid <notre processus> » (vu le 2026-12-08).
// Les processus lances sont notes dans un fichier (stateFile) : une reservation suivante, meme apres un redemarrage du Worker, reconnait un Studio
// reste ouvert (orphelin) et le ferme. En secours, ceux dont la ligne de commande porte la place sans « -parentPid ». Quand l'utilisateur ouvre une place
// depuis l'accueil de Studio, Studio se relance avec « -placeId <id> -parentPid <son Studio> » : ce Studio-la n'est jamais touche (ni celui ouvert a la
// main, sans argument). Puis on VERIFIE la fermeture : l'instance disparait du MCP et les processus sont arretes ; sinon close le dit (stillOpen).
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureRojoPlugin, type RojoPluginPaths } from './rojo.ts'
import type { StudioMcp } from './studio-mcp.ts'

export interface StudioRunner {
  /** Lance la commande sans l'attendre (detachee) ; renvoie son processus. */
  launch(cmd: string, args: string[]): number | undefined
  /** Lance la commande et renvoie sa sortie. */
  run(cmd: string, args: string[]): Promise<string>
  /** Le fichier existe-t-il ? (absent : on fait confiance au registre) */
  exists?(path: string): boolean
  /** Les RobloxStudioBeta.exe installes, le plus recent d'abord (absent : aucun). */
  installed?(): string[]
}

export interface Studio {
  /**
   * Ouvre la place (avec le compte `userId` s'il est donne) et attend que Studio soit pret ; renvoie l'instance (pour le MCP), ou null si ce Worker ne
   * peut pas le verifier. Un Studio que le Worker avait lance sur cette place et qui est reste ouvert (orphelin) est ferme d'abord (`orphans`).
   */
  /** `exclusive` : refuser (sans rien lancer) si un autre Studio est deja ouvert sur la place (DEVELOP ouvert par l'utilisateur : sa sauvegarde ecraserait la notre). */
  open(placeId: string, universeId: string, o?: { signal?: AbortSignal; userId?: string | null; exclusive?: boolean }): Promise<{ instanceId: string | null; alsoOpen: number; orphans: number }>
  /** Ferme de force les Studio lances par le Worker sur cette place et verifie qu'ils le sont : processus arretes, et `stillOpen` s'il en reste. */
  close(placeId: string, extra?: number[]): Promise<{ killed: number; stillOpen: boolean }>
  /** Execute du Luau dans une instance (DataModel d'edition) via le MCP ; renvoie le texte du resultat. */
  luau(instanceId: string, code: string, timeoutMs?: number): Promise<string>
  /** Sauvegarde la place ouverte dans l'instance (comme Ctrl+S : une nouvelle version sur Roblox, jamais publiee). */
  save(instanceId: string, notes?: string): Promise<{ status: string; version: number | null; message: string }>
}

/** Fichier du Worker ou sont notes les Studio qu'il a lances (voir stateFile). */
export const STUDIO_STATE_FILE = '.studio-launched.json'

const ID = /^\d{1,20}$/

export const studioUrl = (placeId: string, universeId: string) => `roblox-studio:1+launchmode:edit+task:EditPlace+placeId:${placeId}+universeId:${universeId}`
/** Arguments d'ouverture d'une place avec un compte donne. */
export const studioArgs = (placeId: string, universeId: string, userId: string) => ['-task', 'EditPlace', '-placeId', placeId, '-universeId', universeId, '-userid', userId]

/** La ligne de commande ouvre-t-elle cette place ? (lien roblox-studio:, « -placeId <id> », ou « -launchIntentString {"placeid":"<id>"} » d'une relance) */
export function opensPlace(cmd: string, placeId: string): boolean {
  return new RegExp(`placeid(?::|\\s+"?|\\\\?"\\s*:\\s*\\\\?")${placeId}(\\D|$)`, 'i').test(cmd)
}
/** Le processus parent annonce par « -parentPid », s'il y en a un. */
export const parentPidOf = (cmd: string): number | null => { const m = /-parentPid\s+"?(\d+)/i.exec(cmd); return m ? Number(m[1]) : null }

/**
 * Ligne de commande d'un Studio lance par le Worker pour cette place : sans « -parentPid » (pas un Studio que l'utilisateur a ouvert depuis l'accueil),
 * ou relance par un processus du Worker (`ours` : mise a jour de Studio au lancement).
 */
export function launchedByWorker(cmd: string, placeId: string, ours: ReadonlySet<number> = new Set()): boolean {
  if (!opensPlace(cmd, placeId)) return false
  const parent = parentPidOf(cmd)
  return parent === null || ours.has(parent)
}

const defaultRunner: StudioRunner = {
  launch(cmd, args) { const c = spawn(cmd, args, { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); return c.pid },
  run: (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, timeout: 30_000 }, (e, out) => (e ? reject(e) : resolve(String(out))))),
  exists: (path) => existsSync(path),
  installed() {
    const root = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Roblox', 'Versions') : null
    if (!root || !existsSync(root)) return []
    const found: { exe: string; at: number }[] = []
    for (const d of readdirSync(root)) {
      const exe = join(root, d, 'RobloxStudioBeta.exe')
      try { found.push({ exe, at: statSync(exe).mtimeMs }) } catch { /* pas de Studio dans ce dossier (il n'y reste parfois que StudioMCP.exe) */ }
    }
    return found.sort((a, b) => b.at - a.at).map((f) => f.exe)
  },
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
  /** Fichier ou noter les processus lances, par place (orphelins reconnus au tour suivant ou apres un redemarrage) ; absent : en memoire seulement. */
  stateFile?: string | null
  /** Plugin Rojo patche a installer avant d'ouvrir Studio (voir rojo.ts) ; null : on n'y touche pas. */
  rojoPlugin?: RojoPluginPaths | null
  log?: (text: string) => void
}

export function createStudio(o: StudioOptions = {}): Studio {
  const platform = o.platform ?? process.platform
  const r = o.runner ?? defaultRunner
  const mcp = o.mcp ?? null
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)))
  const poll = o.pollMs ?? 2000
  /** Ce qu'on a lance, par place : processus et instance du MCP. */
  const launched = new Map<string, { pids: Set<number>; instanceId: string | null }>()
  /** Processus lances lors des tours precedents (fichier) : ce qui est encore ouvert sur la place est orphelin. */
  const saved = (): Record<string, number[]> => {
    if (!o.stateFile || !existsSync(o.stateFile)) return {}
    try { const j = JSON.parse(readFileSync(o.stateFile, 'utf8')) as unknown; return j && typeof j === 'object' ? (j as Record<string, number[]>) : {} } catch { return {} }
  }
  const save = (placeId: string, pids: Iterable<number>) => {
    if (!o.stateFile) return
    const all = saved()
    const list = [...pids].filter((p) => Number.isInteger(p))
    if (list.length) all[placeId] = list; else delete all[placeId]
    try { writeFileSync(o.stateFile, JSON.stringify(all)) } catch { /* pas grave : le secours par la ligne de commande reste */ }
  }
  /** Processus du Worker pour la place : ceux notes, plus tous ceux qu'ils ont relances (de proche en proche), parmi ceux qui tournent. */
  // `remembered` (fichier, tours precedents) ne compte que si le processus ouvre toujours cette place : un numero de processus peut avoir ete reutilise.
  const ownedProcesses = (placeId: string, known: Iterable<number>, running: { pid: number; cmd: string }[], remembered: Iterable<number> = []) => {
    const ours = new Set(known)
    // un numero arrete reste valable comme parent (« -parentPid » d'une relance) ; un numero vivant doit toujours ouvrir la place
    const byPid = new Map(running.map((p) => [p.pid, p.cmd]))
    for (const pid of remembered) { const cmd = byPid.get(pid); if (cmd === undefined || opensPlace(cmd, placeId)) ours.add(pid) }
    for (let changed = true; changed;) {
      changed = false
      for (const p of running) if (!ours.has(p.pid) && launchedByWorker(p.cmd, placeId, ours)) { ours.add(p.pid); changed = true }
    }
    const alive = new Set(running.map((p) => p.pid))
    return [...ours].filter((p) => alive.has(p))
  }

  /** Processus de Studio de la machine : identifiant et ligne de commande. */
  async function processes(): Promise<{ pid: number; cmd: string }[]> {
    if (platform !== 'win32') return []
    const out = await r.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='RobloxStudioBeta.exe'" | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`]).catch(() => '')
    return out.split(/\r?\n/).flatMap((l) => { const m = /^(\d+)\|(.*)$/.exec(l.trim()); return m ? [{ pid: Number(m[1]), cmd: m[2] }] : [] })
  }
  /**
   * Le Studio associe aux liens roblox-studio: (celui que Windows lancerait). La cle peut pointer vers une version supprimee par une mise a jour
   * (vu le 2026-12-11 : le dossier de l'ancienne version ne contenait plus que StudioMCP.exe) : on prend alors le Studio installe le plus recent.
   */
  async function studioExe(): Promise<string | null> {
    const out = await r.run('reg.exe', ['query', 'HKCU\\Software\\Classes\\roblox-studio\\shell\\open\\command', '/ve']).catch(() => '')
    const exe = /"([^"]+\\RobloxStudioBeta\.exe)"/i.exec(out)?.[1] ?? null
    if (exe && (!r.exists || r.exists(exe))) return exe
    const other = r.installed?.()[0] ?? null
    if (exe) o.log?.(other ? `Le registre pointe vers un Studio supprime (${exe}) : lancement de ${other}.` : `Le registre pointe vers un Studio supprime (${exe}) et aucun autre n'est installe.`)
    return other
  }
  /** Le compte a-t-il une session Studio memorisee sur cette machine ? (le nom de l'entree seulement, jamais son contenu) */
  async function hasSession(userId: string): Promise<boolean> {
    const target = `https://www.roblox.com:RobloxStudioAuthoauth2RefreshToken${userId}`
    const out = await r.run('cmdkey.exe', [`/list:${target}`]).catch(() => '')
    return out.split(target).length > 2 // l'en-tete cite la cible ; une entree trouvee la cite une seconde fois (quelle que soit la langue)
  }

  async function kill(pids: number[]) {
    if (!pids.length) return
    if (platform === 'win32') await r.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pids.join(',')} -Force -ErrorAction SilentlyContinue`]).catch(() => '')
    else for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch { /* deja ferme */ } }
  }

  const studio: Studio = {
    async open(placeId, universeId, opts = {}) {
      const { signal, userId, exclusive } = opts
      if (!ID.test(placeId) || !ID.test(universeId) || (userId && !ID.test(userId))) throw new Error('Place invalide.')
      if (platform !== 'win32' && platform !== 'darwin') throw new Error("Roblox Studio n'existe pas sur ce systeme.")
      if (platform === 'win32' && userId && !(await hasSession(userId))) {
        throw new Error(`le compte Roblox ${userId} (celui du projet) n'a pas de session Studio sur cette machine : connecte-toi une fois a ce compte dans Studio (Ajouter un compte), puis reessaie.`)
      }
      // le plugin Rojo patche doit etre en place AVANT le lancement : Studio charge ses plugins au demarrage
      if (o.rojoPlugin) {
        try { const p = ensureRojoPlugin(o.rojoPlugin); if (p.status === 'installed') o.log?.(`Plugin Rojo ${p.version} (RpmBridge) installe dans Studio.`) }
        catch (e) { o.log?.(`Installation du plugin Rojo impossible : ${e instanceof Error ? e.message.slice(0, 200) : 'erreur'}`) }
      }
      // un Studio lance par le Worker sur cette place lors d'une reservation precedente et reste ouvert : la place est reservee a ce chat, il est orphelin
      let orphans = 0
      const stale = ownedProcesses(placeId, launched.get(placeId)?.pids ?? [], await processes(), saved()[placeId] ?? [])
      if (stale.length) {
        o.log?.(`Studio orphelin sur la place ${placeId} (reservation precedente) : fermeture de ${stale.length} processus.`)
        const r = await studio.close(placeId, stale)
        orphans = r.killed
        if (r.stillOpen) throw new Error(`un Studio lance lors d'une reservation precedente reste ouvert sur la place ${placeId} malgre l'arret de ses processus : ferme-le a la main.`)
      }
      const before = mcp ? await mcp.listStudios().catch(() => []) : []
      const known = new Set(before.map((s) => s.id))
      const alsoOpen = before.filter((s) => s.placeId === placeId).length // par exemple l'utilisateur, qui teste la place
      if (exclusive && alsoOpen) throw new Error(`la place ${placeId} est deja ouverte dans un autre Studio de cette machine (sans doute l'utilisateur) : il doit la fermer d'abord (sa prochaine sauvegarde ecraserait la modification). Rien n'a ete lance.`)
      const pidsBefore = new Set((await processes()).map((p) => p.pid))
      const url = studioUrl(placeId, universeId)
      const entry = { pids: new Set<number>(), instanceId: null as string | null }
      launched.set(placeId, entry)
      if (platform === 'win32') {
        const exe = await studioExe()
        // sans cle de registre : le gestionnaire de liens de Windows (compte actif de la machine)
        const pid = exe ? r.launch(exe, userId ? studioArgs(placeId, universeId, userId) : [url]) : r.launch('rundll32.exe', ['url.dll,FileProtocolHandler', url])
        // un lancement qui echoue (exe introuvable...) n'a pas de processus : le dire tout de suite plutot que d'attendre un Studio qui ne viendra pas
        if (exe && !pid) { launched.delete(placeId); throw new Error(`Roblox Studio n'a pas pu etre lance (${exe}) : verifie qu'il est installe (ouvre-le une fois a la main pour qu'il se mette a jour).`) }
        if (exe && pid) entry.pids.add(pid)
      } else r.launch('open', [url])
      save(placeId, entry.pids)
      // processus apparus depuis le lancement : celui de la place, ses relances (mise a jour : -parentPid d'un des notres), ou un Studio sans argument
      // (relance de Studio par lui-meme) ; jamais un -parentPid d'un autre processus (l'utilisateur, depuis l'accueil)
      const remember = async () => {
        const fresh = (await processes()).filter((p) => !pidsBefore.has(p.pid))
        for (const pid of ownedProcesses(placeId, entry.pids, fresh)) entry.pids.add(pid)
        for (const p of fresh) if (!/placeid/i.test(p.cmd) && parentPidOf(p.cmd) === null) entry.pids.add(p.pid)
        save(placeId, entry.pids)
      }
      if (!mcp) { await sleep(poll); await remember(); return { instanceId: null, alsoOpen, orphans } }

      const deadline = Date.now() + (o.readyTimeoutMs ?? 180_000)
      while (Date.now() < deadline) {
        if (signal?.aborted) break
        await sleep(poll)
        const found = (await mcp.listStudios().catch(() => [])).find((s) => !known.has(s.id) && s.placeId === placeId && s.mode === 'Edit')
        if (found) { entry.instanceId = found.id; await remember(); return { instanceId: found.id, alsoOpen, orphans } }
      }
      await remember()
      const closed = await studio.close(placeId)
      if (closed.stillOpen) o.log?.(`Studio ne s'est pas ferme sur la place ${placeId} : ferme-le a la main.`)
      throw new Error(signal?.aborted ? 'Ouverture de Studio annulee.' : `Studio n'est pas pret apres ${Math.round((o.readyTimeoutMs ?? 180_000) / 1000)} s sur la place ${placeId} (compte sans acces a la place ? MCP de Studio desactive ? fenetre de Studio qui attend une reponse ?) : il a ete ferme.`)
    },

    async close(placeId, extra: number[] = []) {
      if (!ID.test(placeId)) throw new Error('Place invalide.')
      const entry = launched.get(placeId)
      const known = [...(entry?.pids ?? []), ...extra]
      const remembered = saved()[placeId] ?? []
      const instances = new Set([entry?.instanceId].filter((x): x is string => !!x))
      const target = async () => {
        const running = await processes()
        const pids = ownedProcesses(placeId, known, running, remembered)
        if (platform === 'darwin') {
          const out = await r.run('pgrep', ['-f', `placeId:${placeId}([^0-9]|$)`]).catch(() => '')
          for (const x of out.split(/\s+/)) if (/^\d+$/.test(x) && !pids.includes(Number(x))) pids.push(Number(x))
        }
        return pids
      }
      const pids = await target()
      for (const p of pids) known.push(p)
      await kill(pids)
      // Roblox doit voir la session terminee avant qu'on publie : on attend que l'instance disparaisse du MCP et que les processus soient arretes ;
      // un processus qui resiste est tue une seconde fois (avec ses enfants) a mi-parcours
      const deadline = Date.now() + (o.closeTimeoutMs ?? 30_000)
      const half = Date.now() + (o.closeTimeoutMs ?? 30_000) / 2
      let retried = false
      const open = async () => {
        if ((await target()).length) return true
        return mcp && instances.size ? (await mcp.listStudios().catch(() => [])).some((s) => instances.has(s.id)) : false
      }
      let stillOpen = await open()
      while (stillOpen && Date.now() < deadline) {
        if (!retried && Date.now() >= half) {
          retried = true
          const left = await target()
          if (platform === 'win32') for (const p of left) await r.run('taskkill.exe', ['/PID', String(p), '/T', '/F']).catch(() => '')
          else await kill(left)
        }
        await sleep(poll)
        stillOpen = await open()
      }
      if (!stillOpen) { launched.delete(placeId); save(placeId, []) }
      return { killed: pids.length, stillOpen }
    },

    async luau(instanceId, code, timeoutMs = 120_000) {
      if (!mcp) throw new Error("le MCP de Studio n'est pas disponible sur ce Worker")
      const r = await mcp.callTool('execute_luau', { code, datamodel_type: 'Edit', studio_id: instanceId }, timeoutMs)
      const text = r.content.filter((c) => typeof c.text === 'string').map((c) => c.text).join('\n')
      if (r.isError) throw new Error(text.slice(0, 300) || 'execute_luau a echoue')
      return text
    },

    async save(instanceId, notes) {
      if (!mcp) throw new Error("le MCP de Studio n'est pas disponible sur ce Worker")
      const r = await mcp.callTool('save_place', { studio_id: instanceId, ...(notes ? { notes } : {}) }, 180_000)
      const text = r.content.filter((c) => typeof c.text === 'string').map((c) => c.text).join('\n')
      return parseSave(text, r.isError)
    },
  }
  return studio
}

/** Lit le resultat de save_place (JSON : status Saved / NotNeeded / NeedsUserAction / Busy / Failed, version, message). */
export function parseSave(text: string, isError = false): { status: string; version: number | null; message: string } {
  let j: Record<string, unknown> | null = null
  try { const v = JSON.parse(text) as unknown; j = v && typeof v === 'object' ? (v as Record<string, unknown>) : null } catch { /* texte libre */ }
  if (!j) return { status: isError ? 'Failed' : /\bsaved\b/i.test(text) ? 'Saved' : 'Failed', version: null, message: text.slice(0, 300) }
  const version = typeof j.version === 'number' && Number.isSafeInteger(j.version) ? j.version : typeof j.version === 'string' && /^\d{1,12}$/.test(j.version) ? Number(j.version) : null
  return { status: isError ? 'Failed' : typeof j.status === 'string' ? j.status : 'Failed', version, message: typeof j.message === 'string' ? j.message.slice(0, 300) : '' }
}
