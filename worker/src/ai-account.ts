// Compte IA d'une tache : le Host dit quel compte utiliser (page Compte du site), le Worker lance Claude ou Codex avec lui, puis rapporte les pourcentages d'utilisation.
//   - Sans compte choisi (« Compte du PC ») : rien ne change, l'IA tourne avec le compte connecte sur cette machine.
//   - Claude, ou cle API : le secret vient du Host au debut de la tache. Il reste en memoire et ne passe QUE par l'environnement du CLI lance ; jamais sur le disque,
//     et worker.ts le masque dans tout ce qui repart au Host ou dans le journal (ctx.hide).
//   - Codex par abonnement ChatGPT : la session vit ici, dans un CODEX_HOME par compte (voir codexAccountHome), connectee une fois depuis le site (tache `codex.login`).
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseClaudeOutput, runClaude, type Provider } from './ai.ts'
import { codexHome, resolveCodex, type CodexCli } from './codex.ts'
import { codexHelperModel } from './ai-catalog.ts'
import { runCodex, windowsSandbox } from './codex-chat.ts'
import { withCodexServer, type CodexServer } from './codex-server.ts'
import { WORKER_DIR } from './config.ts'
import { GitError } from './git.ts'
import { JobCancelled, type JobContext, type JobHandler } from './jobs.ts'
import type { Capability } from './protocol.ts'

export interface Credential { id: number | null; label: string; kind?: 'oauth_token' | 'api_key' | 'chatgpt'; key?: string; secret?: string | null }
export interface UsageWindow { percent: number; resetsAt: number | null }
export interface UsageReport { fiveHour?: UsageWindow | null; week?: UsageWindow | null; costUsd?: number; email?: string; plan?: string }
export interface AiAccountApi {
  credential(provider: Provider): Promise<Credential>
  usage(provider: Provider, report: UsageReport): Promise<void>
  /** Lien et code a montrer a l'utilisateur (connexion d'un compte Codex). */
  login(url: string, code: string): Promise<void>
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const KEY = /^[0-9a-f]{16}$/
/** Reglages qui passeraient avant le compte choisi, ou l'enverraient ailleurs que chez Anthropic. */
const CLAUDE_OVERRIDES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']

/** Le compte demande par la tache. Le Host n'est interroge que si ce n'est pas celui du PC. */
async function credentialOf(ctx: JobContext, provider: Provider): Promise<Credential | null> {
  const wanted = isObj(ctx.payload) && isObj(ctx.payload.accounts) ? ctx.payload.accounts[provider] : null
  if (!isObj(wanted) || wanted.id === null || wanted.id === undefined) return null
  if (!ctx.aiAccountApi) throw new GitError('Ce Worker ne sait pas changer de compte IA.')
  let c: Credential
  try { c = await ctx.aiAccountApi.credential(provider) } catch (e) { throw new GitError(`Compte IA indisponible : ${e instanceof Error ? e.message.slice(0, 300) : 'erreur'}`) }
  if (c.id !== wanted.id) throw new GitError('Compte IA indisponible : reponse inattendue du Host.')
  if (c.secret) ctx.hide?.(c.secret)
  return c
}

// --- Claude ------------------------------------------------------------------------------------------------------------------------------------
export interface ClaudeAccount {
  /** null : le compte du PC. */
  label: string | null
  env: NodeJS.ProcessEnv
  /** A appeler pour chaque evenement du CLI : pourcentages et cout. */
  seen(obj: unknown): void
  /** Envoie au Host ce qui a ete releve (sans jamais echouer). */
  report(): Promise<boolean>
}

const percentWindow = (v: unknown): UsageWindow | null =>
  (isObj(v) && typeof v.utilization === 'number' ? { percent: v.utilization * 100, resetsAt: typeof v.resetsAt === 'number' ? v.resetsAt * 1000 : null } : null)

/** Pourcentages d'un evenement `rate_limit_event` de Claude Code (null : autre evenement). */
export function claudeUsage(obj: unknown): UsageReport | null {
  const info = isObj(obj) && obj.type === 'rate_limit_event' && isObj(obj.rate_limit_info) ? obj.rate_limit_info : null
  if (!info) return null
  const all = isObj(info.unifiedWindows) ? info.unifiedWindows : { [String(info.rateLimitType)]: info } // anciennes versions : une seule fenetre
  const fiveHour = percentWindow(all.five_hour)
  const week = percentWindow(all.seven_day)
  return fiveHour || week ? { fiveHour, week } : null
}

export async function openClaude(ctx: JobContext): Promise<ClaudeAccount> {
  const c = await credentialOf(ctx, 'claude')
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (c) {
    if (!c.secret) throw new GitError(`Le compte Claude « ${c.label} » n'a pas de jeton : remplace-le sur la page Compte du site.`)
    for (const k of CLAUDE_OVERRIDES) delete env[k]
    env[c.kind === 'api_key' ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'] = c.secret
    env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1' // les commandes lancees par l'IA ne voient pas le secret
  }
  let usage: UsageReport = {}
  let cost = 0
  return {
    label: c?.label ?? null, env,
    seen(obj) {
      const u = claudeUsage(obj)
      if (u) usage = { fiveHour: u.fiveHour ?? usage.fiveHour, week: u.week ?? usage.week }
      if (c?.kind === 'api_key' && isObj(obj) && obj.type === 'result' && typeof obj.total_cost_usd === 'number') cost += obj.total_cost_usd
    },
    async report() {
      const found = !!(usage.fiveHour || usage.week)
      if (ctx.aiAccountApi && (found || cost > 0)) await ctx.aiAccountApi.usage('claude', { ...usage, ...(cost > 0 ? { costUsd: cost } : {}) }).catch(() => {}) // tache annulee, Host coupe : tant pis
      return found
    },
  }
}

// --- Codex -------------------------------------------------------------------------------------------------------------------------------------
export interface CodexAccount {
  label: string | null
  home: string
  env: NodeJS.ProcessEnv
  /** Cle API : facturee a l'usage, pas de pourcentages. */
  metered: boolean
}

export const CODEX_ACCOUNTS_DIR = join(WORKER_DIR, '.codex-accounts')
const SANDBOX_LINKS = ['.sandbox', '.sandbox-bin', '.sandbox-secrets']
const accountsDir = () => process.env.RPM_CODEX_ACCOUNTS_DIR || CODEX_ACCOUNTS_DIR

/**
 * Le CODEX_HOME d'un compte (cree au besoin). Sous Windows, le bac a sable « elevated » de Codex se prepare une fois en administrateur, dans le CODEX_HOME principal :
 * on le partage par des jonctions, sinon ce compte tournerait avec la protection reduite (qui laisse passer les connexions reseau directes).
 */
export function codexAccountHome(key: string, main = codexHome()): string {
  if (!KEY.test(key)) throw new GitError('Compte Codex invalide.')
  const home = join(accountsDir(), key)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const strong = process.platform === 'win32' && windowsSandbox(main) === 'elevated'
  if (strong) {
    for (const d of SANDBOX_LINKS) if (existsSync(join(main, d)) && !existsSync(join(home, d))) symlinkSync(join(main, d), join(home, d), 'junction')
    if (existsSync(join(main, 'cap_sid')) && !existsSync(join(home, 'cap_sid'))) copyFileSync(join(main, 'cap_sid'), join(home, 'cap_sid'))
  }
  // `file` : la session reste dans ce dossier, jamais dans le trousseau du systeme (commun a tous les comptes)
  writeFileSync(join(home, 'config.toml'), `cli_auth_credentials_store = "file"\n${strong ? '\n[windows]\nsandbox = "elevated"\n' : ''}`)
  return home
}

/** Efface un compte Codex de cette machine. Les jonctions sont retirees d'abord : le bac a sable qu'elles visent est celui du compte principal. */
export function forgetCodexAccount(key: string) {
  if (!KEY.test(key)) throw new GitError('Compte Codex invalide.')
  const home = join(accountsDir(), key)
  if (!existsSync(home)) return
  for (const d of readdirSync(home)) if (lstatSync(join(home, d)).isSymbolicLink()) unlinkSync(join(home, d))
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

const connected = (home: string) => existsSync(join(home, 'auth.json'))
/** Annonces au Host : ce Worker sait changer de compte, et les comptes Codex connectes ici. */
export function accountCapabilities(): Capability[] {
  let keys: string[] = []
  try { keys = readdirSync(accountsDir()).filter((k) => KEY.test(k) && connected(join(accountsDir(), k))) } catch { /* aucun compte */ }
  return [{ id: 'ai-accounts', label: 'Comptes IA', version: null }, ...keys.slice(0, 15).map((k) => ({ id: `codex-acc-${k}`, label: 'Compte Codex', version: null }))]
}

const codexEnvOf = (home: string, apiKey?: string | null): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home }
  delete env.OPENAI_API_KEY; delete env.CODEX_API_KEY; delete env.OPENAI_BASE_URL
  if (apiKey) env.CODEX_API_KEY = apiKey
  return env
}

export async function openCodex(ctx: JobContext): Promise<CodexAccount> {
  const c = await credentialOf(ctx, 'codex')
  if (!c) return { label: null, home: codexHome(), env: { ...process.env }, metered: false }
  const home = codexAccountHome(c.key ?? '')
  if (c.kind === 'chatgpt' ? !connected(home) : !c.secret) throw new GitError(`Le compte Codex « ${c.label} » n'est pas connecte sur ce Worker : page Compte du site, « Connecter ».`)
  return { label: c.label, home, env: codexEnvOf(home, c.secret), metered: c.kind === 'api_key' }
}

const codexWindow = (v: unknown): UsageWindow | null =>
  (isObj(v) && typeof v.usedPercent === 'number' ? { percent: v.usedPercent, resetsAt: typeof v.resetsAt === 'number' ? v.resetsAt * 1000 : null } : null)
/** Reponse de `account/rateLimits/read`. Les fenetres sont reconnues a leur duree : leur ordre depend de l'abonnement. */
export function codexUsage(result: unknown): UsageReport {
  const l = isObj(result) && isObj(result.rateLimits) ? result.rateLimits : {}
  const out: UsageReport = {}
  for (const w of [l.primary, l.secondary]) {
    if (!isObj(w)) continue
    if (w.windowDurationMins === 300) out.fiveHour = codexWindow(w)
    else if (w.windowDurationMins === 10_080) out.week = codexWindow(w)
  }
  if (typeof l.planType === 'string') out.plan = l.planType
  return out
}

async function readCodex(s: CodexServer): Promise<UsageReport> {
  const who = await s.call('account/read', {})
  const account = isObj(who.account) ? who.account : null
  if (!account) throw new GitError('Codex n\'est pas connecte avec ce compte.')
  return { ...codexUsage(await s.call('account/rateLimits/read')), ...(typeof account.email === 'string' ? { email: account.email } : {}) }
}

/** Fin d'une tache qui s'est servie de Codex : releve gratuit des pourcentages (sans jamais echouer ni retarder longtemps la reponse). */
export async function reportCodex(ctx: JobContext, account: CodexAccount, cli: CodexCli) {
  if (!ctx.aiAccountApi || account.metered || ctx.signal.aborted) return
  try { await ctx.aiAccountApi.usage('codex', await withCodexServer({ cli, env: account.env, signal: ctx.signal, timeoutMs: 10_000 }, readCodex)) } catch { /* un simple releve */ }
}

// --- taches de la page Compte ------------------------------------------------------------------------------------------------------------------
export interface AccountHandlersOptions {
  claude?: { cmd: string; args: string[] }
  codex?: CodexCli
  /** Un compte Codex vient d'etre connecte ou efface ici : le Host doit l'apprendre. */
  onChange?: () => void
  loginTimeoutMs?: number
}

export function accountHandlers(o: AccountHandlersOptions = {}): Record<string, JobHandler> {
  const claude = o.claude ?? { cmd: 'claude', args: [] }
  const cliOf = async () => {
    const found = await resolveCodex(o.codex ?? { cmd: 'codex', args: [] })
    if (!found) throw new GitError('Le CLI « codex » ne repond pas sur ce Worker.')
    return found.cli
  }
  return {
    /** « Actualiser » : verifie le compte et releve ses pourcentages. Claude ne les donne qu'avec une reponse : on lui envoie un tout petit message (Haiku). */
    async 'ai.usage'(ctx) {
      const dir = mkdtempSync(join(tmpdir(), 'rpm-usage-'))
      try {
        if (isObj(ctx.payload) && ctx.payload.provider === 'codex') {
          const cli = await cliOf()
          const account = await openCodex(ctx)
          if (account.metered) await runCodex({ cli, cwd: dir, prompt: 'Reponds seulement : ok', model: codexHelperModel(), effort: 'low', oneShot: true, timeoutMs: 90_000, account }, ctx)
          else await ctx.aiAccountApi?.usage('codex', await withCodexServer({ cli, env: account.env, signal: ctx.signal, timeoutMs: 30_000 }, readCodex))
          return { ok: true }
        }
        const account = await openClaude(ctx)
        const args = [...claude.args, '-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--max-turns', '1', '--strict-mcp-config']
        let found = false
        try { parseClaudeOutput(await runClaude(claude.cmd, args, dir, 'Reponds seulement : ok', ctx, 90_000, undefined, account)) } finally { found = await account.report() }
        const metered = account.env.ANTHROPIC_API_KEY !== undefined
        if (!found && !metered) throw new GitError('Le compte repond, mais Claude n\'a pas donne ses pourcentages d\'utilisation.')
        return { ok: true }
      } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
    },

    /** Connexion d'un abonnement ChatGPT : le lien et le code s'affichent sur le site, l'utilisateur les saisit dans son navigateur. */
    async 'codex.login'(ctx) {
      const cli = await cliOf()
      const c = await credentialOf(ctx, 'codex')
      const api = ctx.aiAccountApi
      if (!api || c?.kind !== 'chatgpt') throw new GitError('Compte Codex invalide.')
      const home = codexAccountHome(c.key ?? '')
      try {
        const report = await withCodexServer({ cli, env: codexEnvOf(home), signal: ctx.signal, timeoutMs: o.loginTimeoutMs ?? 15 * 60_000 }, async (s) => {
          const completed = s.next('account/login/completed')
          const start = await s.call('account/login/start', { type: 'chatgptDeviceCode' })
          await api.login(String(start.verificationUrl), String(start.userCode))
          const end = await completed
          if (end.success !== true) throw new GitError(`Connexion refusee : ${String(end.error ?? 'recommence').slice(0, 300)}`)
          return readCodex(s).catch((e: unknown) => { if (e instanceof JobCancelled) throw e; return {} as UsageReport }) // connecte : les pourcentages viendront plus tard
        })
        if (!connected(home)) throw new GitError('Codex n\'a pas enregistre la connexion : recommence.')
        await api.usage('codex', report).catch(() => {})
        return { ok: true }
      } finally { o.onChange?.() }
    },

    async 'codex.forget'(ctx) {
      forgetCodexAccount(isObj(ctx.payload) ? String(ctx.payload.key) : '')
      o.onChange?.()
      return { ok: true }
    },
  }
}
