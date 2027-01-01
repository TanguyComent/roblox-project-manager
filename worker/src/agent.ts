// L'« agent » : ce que l'interface locale pilote (configuration, connexion au Host, journal). Aucune dependance reseau ici hormis le Worker.
import { DEFAULT_ENV_PATH, readConfig, readWorkspace, workspaceProblem, writeConfig, writeWorkspace } from './config.ts'
import { accountCapabilities, accountHandlers } from './ai-account.ts'
import { aiHandlers } from './ai.ts'
import { artHandlers } from './art.ts'
import { sweepCompilers } from './compile.ts'
import { createStudioMcp, studioMcpCommand } from './studio-mcp.ts'
import { libraryHandlers } from './library.ts'
import { soundLibraryHandlers } from './sound-library.ts'
import { placeBuildHandlers } from './place-build.ts'
import { ToolServer } from './tools.ts'
import { createGit, type RegistryView, type SweepResult } from './git.ts'
import { detectCapabilities } from './capabilities.ts'
import { modelLister } from './ai-models.ts'
import { readPairingInput, type Capability } from './protocol.ts'
import { startWorker, type RunningWorker, type WorkerOptions, type WorkerState } from './worker.ts'

export type AgentState = 'unconfigured' | 'stopped' | WorkerState

export interface AgentSnapshot {
  state: AgentState
  hostUrl: string | null
  workerName: string | null
  detail: string
  logs: string[]
  startedAt: number
  capabilities: Capability[]
  scanning: boolean
  workspace: string | null
  repos: RegistryView[]
}

export interface Agent {
  snapshot(): AgentSnapshot
  start(): void
  stop(): Promise<void>
  pair(code: string): Promise<{ ok: true } | { ok: false; error: string }>
  forget(): Promise<void>
  log(message: string): void
  /** Relance la detection des outils et previent le Host. */
  rescan(): Promise<void>
  /** Nettoie les dossiers de travail inutilises (voir git.ts) et journalise le resultat. */
  cleanup(): Promise<SweepResult | null>
  /** Au lancement du Worker : arrete les compilateurs laisses par un Worker precedent (voir compile.ts). */
  cleanupCompilers(): Promise<void>
  setWorkspace(dir: string): { ok: true } | { ok: false; error: string }
}

const MAX_LOGS = 200

export function createAgent(o: { envPath?: string; version: string; info: Record<string, unknown>; launch?: (opts: WorkerOptions) => RunningWorker; backoff?: WorkerOptions['backoff']; echo?: (line: string) => void; detect?: () => Promise<Capability[]>; git?: Partial<Parameters<typeof createGit>[0]>; ai?: Partial<Parameters<typeof aiHandlers>[0]> }): Agent {
  const envPath = o.envPath ?? DEFAULT_ENV_PATH
  const launch = o.launch ?? startWorker
  const logs: string[] = []
  const startedAt = Date.now()
  let state: AgentState = readConfig(envPath) ? 'stopped' : 'unconfigured'
  let detail = ''
  let workerName: string | null = null
  let hostUrl: string | null = null
  let current: RunningWorker | null = null
  const gitInstance = createGit({ workspace: () => readWorkspace(envPath), ...o.git })
  const toolServer = o.ai?.toolServer ?? new ToolServer() // un seul serveur d'outils pour les chats et la recherche dans la bibliotheque
  // MCP de Studio : un seul pour le Worker (demarre au premier besoin). Jamais pendant les tests (node --test), qui ne doivent pas lancer Studio.
  const mcpCmd = o.ai && 'studioMcp' in o.ai ? null : process.env.NODE_TEST_CONTEXT ? null : studioMcpCommand()
  const studioMcp = o.ai && 'studioMcp' in o.ai ? o.ai.studioMcp ?? null : mcpCmd ? createStudioMcp(mcpCmd) : null
  const aiInstance = aiHandlers({ git: gitInstance, ...o.ai, toolServer, studioMcp })
  let caps: Capability[] = []
  /** Outils detectes, et comptes IA que ce Worker sait utiliser (le Host s'en sert pour choisir a qui confier une tache). */
  const announced = () => [...caps, ...accountCapabilities()]
  let scanning = false
  const withModels = modelLister({ claude: o.ai?.claude, codex: o.ai?.codex || undefined })
  const detect = o.detect ?? (async () => withModels(await detectCapabilities()))
  let generation = 0 // change a chaque (re)demarrage et a chaque arret : les evenements d'une connexion perimee sont ignores

  const log = (message: string) => {
    const line = `${new Date().toLocaleTimeString('fr-FR')}  ${message}`
    logs.push(line)
    if (logs.length > MAX_LOGS) logs.shift()
    o.echo?.(line)
  }

  function start() {
    if (current) return
    const cfg = readConfig(envPath)
    if (!cfg) { state = 'unconfigured'; detail = ''; hostUrl = null; return }
    hostUrl = cfg.hostUrl
    workerName = null
    const gen = ++generation
    current = launch({
      hostUrl: cfg.hostUrl, token: cfg.token, version: o.version, info: o.info, backoff: o.backoff, log, getCapabilities: announced, handlers: { ...gitInstance.handlers, ...aiInstance, ...accountHandlers({ claude: o.ai?.claude, codex: o.ai?.codex || undefined, onChange: () => current?.setCapabilities(announced()) }), ...placeBuildHandlers({ git: gitInstance }), ...libraryHandlers({ claude: o.ai?.claude, timeoutMs: o.ai?.timeoutMs, toolServer }), ...soundLibraryHandlers({ claude: o.ai?.claude, timeoutMs: o.ai?.timeoutMs, toolServer }), ...artHandlers({ claude: o.ai?.claude, codex: o.ai?.codex || undefined, git: gitInstance, timeoutMs: o.ai?.timeoutMs }) },
      onState: (s, d) => {
        if (gen !== generation) return // evenement d'une ancienne connexion
        state = s
        detail = d ?? ''
        if (s === 'connected') workerName = d ?? null
        if (s === 'rejected') current = null
      },
    })
    if (gen === generation && state !== 'rejected') { state = 'connecting'; detail = '' }
  }

  async function stop() {
    const w = current
    current = null
    generation++
    if (w) await w.stop()
    state = readConfig(envPath) ? 'stopped' : 'unconfigured'
    detail = ''
    workerName = null
  }

  return {
    // Un .env cree ou modifie a la main apres le lancement est pris en compte des que la page est rechargee.
    snapshot: () => {
      if (state === 'unconfigured' && !current && readConfig(envPath)) start()
      return { state, hostUrl, workerName, detail, logs: [...logs], startedAt, capabilities: caps, scanning, workspace: readWorkspace(envPath), repos: gitInstance.registry() }
    },
    start, stop, log,
    async cleanup() {
      try {
        const r = await gitInstance.sweep()
        if (r.removed.length) log(`nettoyage : supprime ${r.removed.join(', ')}`)
        for (const k of r.kept) log(`nettoyage : ${k.item} conserve (${k.reason})`)
        return r
      } catch (e) { log(`nettoyage impossible : ${e instanceof Error ? e.message : String(e)}`); return null }
    },
    async cleanupCompilers() {
      const ws = readWorkspace(envPath)
      if (!ws) return
      try {
        const n = await sweepCompilers(ws, Date.now() - process.uptime() * 1000)
        if (n) log(`nettoyage : ${n} compilateur(s) oublie(s) par un lancement precedent arrete(s)`)
      } catch (e) { log(`nettoyage des compilateurs impossible : ${e instanceof Error ? e.message : String(e)}`) }
    },
    setWorkspace(dir) {
      const value = dir.trim()
      const problem = workspaceProblem(value)
      if (problem) return { ok: false, error: problem }
      try { writeWorkspace(value || null, envPath) } catch (e) { return { ok: false, error: `Impossible de creer ce dossier : ${e instanceof Error ? e.message : String(e)}` } }
      log(value ? `espace de travail : ${value}` : 'espace de travail retire')
      return { ok: true }
    },
    async rescan() {
      if (scanning) return
      scanning = true
      try {
        const next = await detect()
        const changed = JSON.stringify(next) !== JSON.stringify(caps)
        caps = next
        if (changed) log(`outils detectes : ${next.length ? next.map((c) => c.label + (c.version ? ` ${c.version}` : '')).join(', ') : 'aucun'}`)
        current?.setCapabilities(announced()) // le Host est tenu a jour sans reconnexion
      } catch (e) { log(`detection des outils impossible : ${e instanceof Error ? e.message : String(e)}`) }
      finally { scanning = false }
    },
    async pair(code) {
      const parsed = readPairingInput(code)
      if (!parsed.ok) return { ok: false, error: parsed.reason }
      writeConfig({ hostUrl: parsed.hostUrl, token: parsed.token }, envPath)
      log(`jumele avec ${parsed.hostUrl}`)
      await stop()
      start()
      return { ok: true }
    },
    async forget() {
      await stop()
      writeConfig(null, envPath)
      hostUrl = null
      state = 'unconfigured'
      log('jumelage supprime')
    },
  }
}
