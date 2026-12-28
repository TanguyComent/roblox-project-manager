// Reponse d'un chat par Codex (CLI d'OpenAI) a la place de Claude Code : `codex exec --json` dans l'atelier du chat, reprise par `codex exec resume <fil>`.
// ai.ts prepare tout (atelier, branche, outils) et choisit l'un ou l'autre ; ici : la ligne de commande, la lecture du flux et les consignes propres a Codex.
//
// Securite, a l'image de ce que Claude recoit :
//  - bac a sable `workspace-write` : ecriture dans l'atelier et la branche de travail seulement (pas le dossier temporaire), aucun reseau, .git protege ;
//  - la configuration personnelle (~/.codex/config.toml : serveurs MCP, modele...) est ignoree, et les applications connectees a ChatGPT, les plugins, le
//    navigateur et le generateur d'images integre sont coupes : l'IA n'a que NOS outils (les images passent par image_generate, qui les montre a l'utilisateur) ;
//  - le jeton des outils passe par une variable d'environnement, retiree de celles que voient les commandes de l'IA ; le prompt passe par l'entree standard.
import { spawn } from 'node:child_process'
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { codexDefaultModel } from './ai-catalog.ts'
import { codexHome, killTree, quote, spawnOpts, type CodexCli } from './codex.ts'
import { GitError } from './git.ts'
import { JobCancelled, type JobContext } from './jobs.ts'

const TOKEN_ENV = 'RPM_TOOLS_TOKEN'
const OFF = ['apps', 'plugins', 'image_generation', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'hooks']
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/

export interface CodexRun {
  cli: CodexCli
  cwd: string
  prompt: string
  model?: string | null
  effort?: string | null
  /** Fil a reprendre. */
  resume?: string | null
  /** Dossiers inscriptibles en plus de `cwd`. */
  writable?: string[]
  /** Dossiers git que l'IA doit pouvoir consulter (sous Windows, le bac a sable tourne sous un autre compte : git les refuserait). */
  gitDirs?: string[]
  /** Serveur d'outils du Worker, et les outils autorises. */
  tools?: { url: string; token: string; names: string[] } | null
  /** Question sans outil ni trace : lecture seule, fil non conserve. */
  oneShot?: boolean
  timeoutMs?: number
  /** Compte choisi sur le site (voir ai-account.ts) ; par defaut celui de cette machine. */
  account?: { label: string | null; home: string; env: NodeJS.ProcessEnv }
  onEvent?: (obj: unknown) => void
}
export interface CodexReply { text: string; sessionId: string | null; durationMs: number; contextTokens: number | null }

// Chaines TOML litterales ('...') : pas d'echappement des « \ » de Windows, et rien a perdre si la commande passe par un shell (les guillemets y sont retires).
const toml = (s: string) => (s.includes("'") ? JSON.stringify(s) : `'${s}'`)
const tomlList = (l: string[]) => `[${l.map(toml).join(',')}]`

/** Bac a sable Windows choisi par l'utilisateur a l'installation de Codex : le seul reglage repris de sa configuration (« elevated » demande une preparation). */
export function windowsSandbox(home: string): string {
  try {
    const section = /^\s*\[windows\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(readFileSync(join(home, 'config.toml'), 'utf8'))?.[1] ?? ''
    return /^\s*sandbox\s*=\s*["']elevated["']/m.test(section) ? 'elevated' : 'unelevated'
  } catch { return 'unelevated' }
}

export function codexArgs(o: CodexRun, platform: NodeJS.Platform = process.platform): string[] {
  const args = ['exec', ...(o.resume ? ['resume'] : []), '--json', '--skip-git-repo-check', '--ignore-user-config', '-m', o.model || codexDefaultModel()] // modele toujours explicite : la configuration de l'utilisateur est ignoree
  if (o.oneShot) args.push('--ephemeral')
  for (const f of OFF) args.push('--disable', f)
  const set = (k: string, v: string) => args.push('-c', `${k}=${v}`)
  set('approval_policy', toml('never'))
  set('web_search', toml('disabled'))
  set('sandbox_mode', toml(o.oneShot ? 'read-only' : 'workspace-write'))
  if (!o.oneShot) {
    set('sandbox_workspace_write.writable_roots', tomlList(o.writable ?? []))
    set('sandbox_workspace_write.network_access', 'false')
    set('sandbox_workspace_write.exclude_tmpdir_env_var', 'true')
    set('sandbox_workspace_write.exclude_slash_tmp', 'true')
  }
  if (platform === 'win32') set('windows.sandbox', toml(windowsSandbox(o.account?.home ?? codexHome())))
  set('shell_environment_policy.exclude', tomlList(['RPM_*', 'CODEX_API_KEY', 'OPENAI_API_KEY']))
  if (o.effort) set('model_reasoning_effort', toml(o.effort))
  if (o.tools) {
    set('mcp_servers.rpm.url', toml(o.tools.url))
    set('mcp_servers.rpm.bearer_token_env_var', toml(TOKEN_ENV))
    set('mcp_servers.rpm.required', 'true')
    set('mcp_servers.rpm.enabled_tools', tomlList(o.tools.names))
    set('mcp_servers.rpm.default_tools_approval_mode', toml('approve')) // personne n'est la pour repondre ; les outils font leurs propres controles
    set('mcp_servers.rpm.tool_timeout_sec', '660') // nos outils se bornent eux-memes a 10 min
  }
  if (o.resume) args.push(o.resume)
  args.push('-')
  return args
}

function codexEnv(o: CodexRun): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(o.account?.env ?? process.env), ...(o.tools ? { [TOKEN_ENV]: o.tools.token } : {}) }
  const dirs = o.gitDirs ?? []
  if (dirs.length) {
    env.GIT_CONFIG_COUNT = String(dirs.length)
    dirs.forEach((d, i) => { env[`GIT_CONFIG_KEY_${i}`] = 'safe.directory'; env[`GIT_CONFIG_VALUE_${i}`] = d.replace(/\\/g, '/') })
  }
  return env
}

/** Taille du contexte a la derniere etape d'un fil : le flux --json ne donne que des cumuls, le journal de session de Codex a le detail. null si introuvable. */
export function codexContextTokens(threadId: string, home = codexHome()): number | null {
  try {
    const root = join(home, 'sessions')
    const file = (readdirSync(root, { recursive: true }) as string[]).find((f) => f.endsWith(`${threadId}.jsonl`))
    if (!file) return null
    const fd = openSync(join(root, file), 'r')
    try {
      const size = fstatSync(fd).size
      const buf = Buffer.alloc(Math.min(size, 1024 * 1024)) // la fin suffit : la mesure suit chaque etape
      readSync(fd, buf, 0, buf.length, size - buf.length)
      for (const line of buf.toString('utf8').split('\n').reverse()) {
        if (!line.includes('"token_count"')) continue
        try {
          const n = (JSON.parse(line) as { payload?: { info?: { last_token_usage?: { input_tokens?: unknown } } } }).payload?.info?.last_token_usage?.input_tokens
          if (typeof n === 'number' && n > 0) return n
        } catch { /* ligne coupee */ }
      }
    } finally { closeSync(fd) }
  } catch { /* journal absent ou illisible */ }
  return null
}

/** Lance Codex et attend sa reponse. Leve GitError (message pour l'utilisateur) ou JobCancelled. */
export function runCodex(o: CodexRun, ctx: Pick<JobContext, 'signal'>): Promise<CodexReply> {
  return new Promise((resolve, reject) => {
    if (ctx.signal.aborted) return reject(new JobCancelled())
    const started = Date.now()
    const { viaShell, opts } = spawnOpts(o.cli, o.cwd, codexEnv(o))
    const child = spawn(o.cli.cmd, [...o.cli.args, ...codexArgs(o)].map((a) => quote(a, viaShell)), opts)
    let threadId: string | null = null
    let text = ''
    let failure = ''
    let completed = false
    let err = ''
    let done = false
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); ctx.signal.removeEventListener('abort', onAbort); fn() }
    const onAbort = () => { killTree(child.pid); finish(() => reject(new JobCancelled())) }
    const limit = o.timeoutMs ?? 0
    const timer = limit > 0 ? setTimeout(() => { killTree(child.pid); finish(() => reject(new GitError(`Codex n'a pas termine en ${Math.round(limit / 60000)} min : interrompu.`))) }, limit) : undefined
    ctx.signal.addEventListener('abort', onAbort, { once: true })

    const line = (l: string) => {
      const t = l.trim()
      if (!t.startsWith('{') || done) return
      let j: { type?: string; thread_id?: unknown; item?: { type?: string; text?: unknown }; message?: unknown; error?: { message?: unknown } }
      try { j = JSON.parse(t) } catch { return }
      if (j.type === 'thread.started' && typeof j.thread_id === 'string' && THREAD_ID.test(j.thread_id)) threadId = j.thread_id
      else if (j.type === 'item.completed' && j.item?.type === 'agent_message' && typeof j.item.text === 'string') text = j.item.text
      else if (j.type === 'turn.completed') completed = true
      // « error » peut n'etre qu'une reconnexion : ce n'est un echec que si le tour ne se termine pas
      else if (j.type === 'turn.failed' || j.type === 'error') failure = String(j.error?.message ?? j.message ?? '') || failure
      o.onEvent?.(j)
    }
    // Les resultats d'outils contiennent des images : une ligne peut peser plusieurs Mo, on ne la recolle qu'une fois complete.
    let parts: string[] = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      const ls = d.split('\n')
      for (let i = 0; i < ls.length - 1; i++) { parts.push(ls[i]); line(parts.join('')); parts = [] }
      parts.push(ls[ls.length - 1])
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => { if (err.length < 20_000) err += d })
    child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new GitError(e.code === 'ENOENT' ? 'Le CLI « codex » est introuvable sur cette machine.' : `Impossible de lancer Codex : ${e.message}`))))
    child.on('close', (code) => {
      line(parts.join(''))
      finish(() => {
        if (code === 0 && completed) return resolve({ text, sessionId: threadId, durationMs: Date.now() - started, contextTokens: threadId && !o.oneShot ? codexContextTokens(threadId, o.account?.home) : null })
        const detail = (failure || err.trim() || 'aucune reponse').slice(0, 600)
        const hint = /401|unauthori[sz]ed|not logged in|login/i.test(detail) ? (o.account?.label ? ` Compte « ${o.account.label} » : reconnecte-le, ou remplace sa cle, sur la page Compte du site.` : ' Connecte Codex sur la machine du Worker avec « codex login ».') : ''
        reject(new GitError(`Codex s'est arrete${code ? ` avec le code ${code}` : ''} : ${detail}${hint}`))
      })
    })
    child.stdin.on('error', () => { /* le processus a pu se terminer avant d'avoir tout lu */ })
    child.stdin.end(o.prompt)
  })
}

export type CodexStep = { kind: 'thinking' | 'tool' | 'text'; text: string }

/**
 * La commande telle que l'IA l'a ecrite. Codex affiche la ligne complete, chaque argument cite comme dans un shell POSIX, meme sous Windows
 * (« "C:\\...\\powershell.exe" -NoProfile -Command 'git status' ») : on la redecoupe et on garde le script donne au shell.
 */
export function shellCommand(raw: string): string {
  const words: string[] = []
  for (const w of raw.match(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g) ?? []) {
    words.push(w.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g, (_, single?: string, double?: string, char?: string) => single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? char ?? ''))
  }
  const at = words.findIndex((w) => /^-(command|l?c)$/i.test(w))
  return /(powershell|pwsh|bash|zsh|sh)(\.exe)?$/i.test(words[0] ?? '') && at > 0 && at === words.length - 2 ? words[at + 1] : raw
}

/** Etapes visibles d'un evenement de `codex exec --json` (memes sortes que pour Claude). `summary` : le libelle d'un appel d'outil (voir ai.ts). */
export function describeCodexEvent(obj: unknown, summary: (name: string, input: Record<string, unknown>) => string): CodexStep[] {
  const j = obj as { type?: string; item?: Record<string, unknown> }
  const it = j?.item
  if (!it || typeof it !== 'object') return []
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
  const tool = (t: string): CodexStep[] => [{ kind: 'tool', text: clip(t, 300) }]
  if (j.type === 'item.started') {
    if (it.type === 'command_execution') return tool(summary('Bash', { command: shellCommand(String(it.command ?? '')) }))
    if (it.type === 'mcp_tool_call') return tool(summary(`mcp__${String(it.server ?? '')}__${String(it.tool ?? '')}`, (it.arguments && typeof it.arguments === 'object' ? it.arguments : {}) as Record<string, unknown>))
    if (it.type === 'collab_tool_call' && it.tool === 'spawn_agent') return tool(summary('Agent', { description: clip(String(it.prompt ?? '').replace(/\s+/g, ' '), 160) }))
    if (it.type === 'todo_list') return tool(summary('TodoWrite', {}))
  } else if (j.type === 'item.completed') {
    if (it.type === 'agent_message' && typeof it.text === 'string' && it.text.trim()) return [{ kind: 'text', text: clip(it.text.trim(), 6000) }]
    if (it.type === 'reasoning' && typeof it.text === 'string' && it.text.trim()) return [{ kind: 'thinking', text: clip(it.text.trim(), 8000) }]
    if (it.type === 'file_change' && it.status !== 'failed' && Array.isArray(it.changes)) {
      return (it.changes as { path?: unknown; kind?: unknown }[]).flatMap((c) => tool(summary(c.kind === 'add' ? 'Write' : c.kind === 'delete' ? 'Delete' : 'Edit', { file_path: c.path })))
    }
  }
  return []
}

/** Consignes ajoutees au contexte du chat : les regles communes parlent des outils de Claude Code, voici leur equivalent. */
export const codexContext = (skillsDir: string) => `TU TOURNES AVEC CODEX : les regles de ce contexte nomment les outils d'un autre agent. Voici l'equivalent, qui PRIME sur elles :
- Read / Glob / Grep : ton shell (rg, git grep ; sous PowerShell, Get-Content -Encoding UTF8). Pour VOIR une image : view_image. Write / Edit : apply_patch, jamais une redirection du shell (elle abime les accents).
- Tu as donc un shell, dans un bac a sable : pas de reseau, ecriture seulement dans l'atelier et dans la branche de travail ; la copie de la branche principale est en lecture seule.
- git : ton shell ne peut que LIRE (status, diff, log, show). Pour ecrire (add, commit, restore, revert, reset...), l'outil git du serveur « rpm », sans -C ni chemin de dossier : git(args=["add", "-A"]) puis git(args=["commit", "-m", "..."]). Partout ou ces regles disent git -C "<dossier>" add / commit, c'est lui.
- COMMITE TOI-MEME, au fil du travail : un commit par etape coherente, avec un message court qui dit ce qui change. Apres sync_main, conflits resolus : add -A puis commit --no-edit. Ne pousse jamais : le Worker pousse a la fin du tour (et commite ce que tu aurais oublie).
- project, git, ui_preview, model_build, library_search, etc. sont les outils du serveur MCP « rpm ». L'outil Agent (sous-agents) : spawn_agent.
- Les skills sont des fichiers a lire AVANT de commencer : interface, ${join(skillsDir, 'rpm-ui', 'SKILL.md')} ; modele 3D ou animation, ${join(skillsDir, 'rpm-3d', 'SKILL.md')}.
`
