// Gestion de git par le Worker, dans l'ESPACE DE TRAVAIL (RPM_WORKSPACE_DIR). Organisation :
//
//   <espace>/<projet>/repo                  un seul clone du depot (HEAD detache : aucune branche n'y est « prise »)
//   <espace>/<projet>/branches/<branche>    un dossier de travail (git worktree) par branche, cree a la demande puis reutilise
//   <espace>/.rpm/registry.json             registre : ce que ce Worker possede et quand c'est utilise pour la derniere fois
//
// Les taches travaillent TOUJOURS sur une branche dediee, jamais sur la branche principale. Les dossiers inutilises depuis plus de 3 jours sont
// supprimes, mais seulement s'ils n'ont aucune modification en cours et que tout est deja pousse (rien n'est jamais perdu).
// Rien n'est lance via un shell, chaque argument est valide, aucun « force push ».
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { npmScript, runNpm } from './scripts.ts'
import { JobCancelled, type JobContext, type JobHandler } from './jobs.ts'

export interface GitOptions {
  /** Dossier de travail (relu a chaque tache) ; null = non configure. */
  workspace: () => string | null
  /** URL de depot acceptees (par defaut : https et ssh seulement). */
  allowUrl?: (url: string) => boolean
  gitPath?: string
  /** Horloge (injectable pour les tests). */
  now?: () => number
  /** Anciennete (jours) au-dela de laquelle un dossier inutilise est nettoye. */
  maxAgeDays?: number
}

export interface SweepResult { removed: string[]; kept: { item: string; reason: string }[] }
export interface RegistryView { project: string; url: string; lastUsed: number; branches: { name: string; lastUsed: number }[] }
export interface Git {
  handlers: Record<string, JobHandler>
  sweep(maxAgeDays?: number): Promise<SweepResult>
  registry(): RegistryView[]
  /** Dossier de travail (absolu) d'une branche deja preparee. */
  worktreePath(project: string, branch: string): string
  /** Lance une commande git dans le dossier d'une branche preparee (sortie renvoyee, rien n'est emis en evenement). `config` : reglages « cle=valeur » pour cette commande. */
  exec(project: string, branch: string, args: string[], ctx: Pick<JobContext, 'signal' | 'event'>, config?: string[]): Promise<string>
  /** Marque un projet « en cours d'utilisation » le temps de `fn` : le nettoyage ne le touche pas. */
  withProject<T>(project: string, fn: () => Promise<T>): Promise<T>
  /** Dossiers d'un projet (sans les creer) : clone principal et dossier de travail de la branche. */
  projectPaths(project: string, branch: string): { repo: string; worktree: string }
  /** Copie en lecture seule du projet (branche principale a jour, remise a zero a chaque appel). */
  reference(project: string, url: string, ctx: RunCtxLike, token?: string | null): Promise<{ path: string; defaultBranch: string; cloned: boolean }>
  /** Fin de tour : termine (commit) une fusion de la branche principale dont les conflits sont resolus, sinon l'annule. Jamais de marqueur commite. `config` : comme pour `exec`. */
  finishMerge(project: string, branch: string, ctx: RunCtxLike, config?: string[]): Promise<{ state: 'none' | 'committed' | 'aborted'; files: string[] }>
  /**
   * Comme `reference`, mais `fn` tourne pendant que le projet est VERROUILLE (aucune autre operation git du projet, ni remise a zero de la copie) :
   * pour construire la branche principale (compilation, rojo build) sans qu'un tour d'IA la change en cours de route. `commit` : sa revision.
   */
  withReference<T>(project: string, url: string, ctx: RunCtxLike, fn: (r: { path: string; defaultBranch: string; commit: string }) => Promise<T>, token?: string | null, branch?: string | null): Promise<T>
  /** Remet la copie de reference a zero ; renvoie le nombre de fichiers qui avaient ete touches. */
  cleanReference(project: string, ctx: RunCtxLike): Promise<number>
  atelierPath(chatId: number): string
  /** Atelier d'un chat : dossier libre (copie du kit de composants si `seed`, jamais pousse), cree au premier besoin. */
  ensureAtelier(chatId: number, seed: { url: string; base?: string | null } | null, ctx: RunCtxLike, token?: string | null): Promise<{ path: string; seeded: boolean }>
  sweepAteliers(days?: number): number[]
  withAtelier<T>(chatId: number, fn: () => Promise<T>): Promise<T>
}
type RunCtxLike = Pick<JobContext, 'signal' | 'event'>

const DAY = 86_400_000
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/
const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i
const SSH_URL = /^(?:ssh:\/\/)?git@[A-Za-z0-9.-]+[:/][A-Za-z0-9._~/-]+$/
const HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~/%-]+$/ // pas d'identifiants dans l'URL : le jeton passe par un autre canal

export const defaultAllowUrl = (url: string) => HTTPS_URL.test(url) || SSH_URL.test(url)

export class GitError extends Error {}
const fail = (m: string): never => { throw new GitError(m) }

const field = (p: unknown, key: string): unknown => (p && typeof p === 'object' ? (p as Record<string, unknown>)[key] : undefined)
const str = (p: unknown, key: string, required = true): string | undefined => {
  const v = field(p, key)
  if (v === undefined || v === null || v === '') { if (required) fail(`Champ « ${key} » manquant.`); return undefined }
  if (typeof v !== 'string') return fail(`Champ « ${key} » invalide.`)
  return v
}
const projectName = (p: unknown) => {
  const d = str(p, 'project')!
  return PROJECT.test(d) && !d.endsWith('.') && !WIN_RESERVED.test(d) ? d : fail('Nom de projet invalide (lettres, chiffres, point, tiret, souligne ; 64 max).')
}
const branchName = (p: unknown, key: string, required = true) => {
  const b = str(p, key, required)
  if (b === undefined) return undefined
  const bad = !BRANCH.test(b) || b.includes('..') || b.includes('//') || b.endsWith('/') || b.endsWith('.') || b.endsWith('.lock') || b.includes('@{')
    || b.split('/').some((s) => s.startsWith('.') || s.endsWith('.lock') || WIN_RESERVED.test(s))
  if (bad) fail(`Nom de branche invalide : ${b.slice(0, 60)}`)
  return b
}
// « / » -> « + » : injectif (« + » est interdit dans un nom de branche ici), et valable dans un nom de dossier.
const encodeBranch = (b: string) => b.replace(/\//g, '+')
const optToken = (p: unknown) => { const t = str(p, 'token', false); return t && /^[\w.-]{8,255}$/.test(t) ? t : t ? fail('Jeton invalide.') : null }

// --- registre --------------------------------------------------------------------------------------------------------------------
interface Registry { projects: Record<string, { url: string; lastUsed: number; branches: Record<string, { lastUsed: number }> }> }
const registryFile = (ws: string) => join(ws, '.rpm', 'registry.json')
function loadRegistry(ws: string): Registry {
  try {
    const r = JSON.parse(readFileSync(registryFile(ws), 'utf8')) as Registry
    return r && typeof r === 'object' && r.projects && typeof r.projects === 'object' ? r : { projects: {} }
  } catch { return { projects: {} } }
}
function saveRegistry(ws: string, r: Registry) {
  mkdirSync(join(ws, '.rpm'), { recursive: true })
  const tmp = `${registryFile(ws)}.tmp`
  writeFileSync(tmp, JSON.stringify(r, null, 2))
  renameSync(tmp, registryFile(ws))
}

type RunCtx = Pick<JobContext, 'signal' | 'event'>
const noCtx = (): RunCtx => ({ signal: new AbortController().signal, event: () => {} })

export function createGit(o: GitOptions): Git {
  const now = o.now ?? Date.now
  const allow = o.allowUrl ?? defaultAllowUrl
  // projets (et ateliers) en cours d'utilisation : jamais nettoyes pendant une tache. Un COMPTEUR : les appels s'imbriquent (une tache de chat
  // protege son projet, puis appelle git.prepare qui le protege a son tour) et la protection ne tombe qu'a la fin du dernier.
  const busy = new Map<string, number>()

  function workspaceOf(): string {
    const ws = o.workspace()
    if (!ws) return fail('Espace de travail non configure : choisis un dossier dans la page locale du Worker (ou RPM_WORKSPACE_DIR dans .env).')
    if (!existsSync(ws)) mkdirSync(ws, { recursive: true })
    return realpathSync(ws)
  }

  function run(args: string[], r: { cwd: string; ctx: RunCtx; token?: string | null; timeoutMs?: number; quiet?: boolean; config?: string[] }): Promise<string> {
    const secret = r.token ? [r.token, Buffer.from(`x-access-token:${r.token}`).toString('base64')] : []
    const scrub = (s: string) => secret.reduce((t, x) => t.split(x).join('***'), s)
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
    if (!o.allowUrl) env.GIT_ALLOW_PROTOCOL = 'https:ssh' // (les tests, qui clonent depuis un dossier local, fournissent leur propre filtre d'URL)
    const full = ['-c', 'protocol.ext.allow=never', '-c', 'core.fsmonitor=false']
    if (r.token) {
      // Jeton GitHub : transmis par variables d'environnement (jamais dans la ligne de commande ni dans .git/config), limite a github.com.
      env.GIT_CONFIG_COUNT = '1'
      env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraHeader'
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${secret[1]}`
      full.push('-c', 'credential.helper=')
    }
    for (const c of r.config ?? []) full.push('-c', c)
    full.push(...args)
    return new Promise((resolve, reject) => {
      execFile(o.gitPath ?? 'git', full, { cwd: r.cwd, env, signal: r.ctx.signal, timeout: r.timeoutMs ?? 300_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        const out = scrub(String(stdout))
        const errText = scrub(String(stderr))
        const tail = (errText || out).trim().split(/\r?\n/).slice(-12).join('\n')
        if (err) {
          if (r.ctx.signal.aborted) return reject(new JobCancelled())
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new GitError('git est introuvable sur cette machine.'))
          return reject(new GitError(`git ${args[0]} a echoue : ${tail || err.message}`.slice(0, 1500)))
        }
        if (tail && !r.quiet) r.ctx.event('info', `git ${args[0]} : ${tail}`.slice(0, 1500))
        resolve(out)
      })
    })
  }
  const ok = (args: string[], cwd: string, ctx: RunCtx) => run(args, { cwd, ctx }).then(() => true, () => false)

  async function defaultBranch(repo: string, ctx: RunCtx): Promise<string> {
    const ref = (await run(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: repo, ctx }).catch(() => '')).trim()
    if (ref.startsWith('origin/')) return ref.slice(7)
    for (const b of ['main', 'master']) if (await ok(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`], repo, ctx)) return b
    return fail('Branche principale du depot introuvable.')
  }
  const isProtected = (b: string, def: string) => b === def || b === 'main' || b === 'master'

  const touch = (ws: string, project: string, branch?: string) => {
    const reg = loadRegistry(ws)
    const p = reg.projects[project]
    if (!p) return
    p.lastUsed = now()
    if (branch && p.branches[branch]) p.branches[branch].lastUsed = now()
    saveRegistry(ws, reg)
  }

  // Dossier de travail d'une branche, qui doit exister, rester dans l'espace de travail et etre un worktree.
  function worktree(ws: string, project: string, branch: string): string {
    const path = join(ws, project, 'branches', encodeBranch(branch))
    if (!existsSync(path) || !statSync(path).isDirectory() || !existsSync(join(path, '.git'))) {
      return fail(`Aucun dossier de travail pour ${project} / ${branch} : lance d'abord « git.prepare ».`)
    }
    if (!realpathSync(path).startsWith(ws + sep)) fail("Ce dossier sort de l'espace de travail.")
    return path
  }

  // Exclusion mutuelle par projet : plusieurs taches d'un meme Worker tournent en parallele, mais les operations qui modifient le clone principal
  // (fetch, worktree add, checkout de la reference, pull/push) ne doivent jamais se chevaucher. Differente de `withProject`, qui s'imbrique.
  const locks = new Map<string, Promise<unknown>>()
  const exclusive = <T>(project: string, fn: () => Promise<T>): Promise<T> => {
    const run = (locks.get(project) ?? Promise.resolve()).catch(() => {}).then(fn)
    const tail = run.catch(() => {})
    locks.set(project, tail)
    void tail.then(() => { if (locks.get(project) === tail) locks.delete(project) })
    return run
  }

  const withProject = async <T>(project: string, fn: () => Promise<T>): Promise<T> => {
    busy.set(project, (busy.get(project) ?? 0) + 1)
    try { return await fn() } finally {
      const left = (busy.get(project) ?? 1) - 1
      if (left > 0) busy.set(project, left); else busy.delete(project)
    }
  }

  const summary = async (cwd: string, ctx: RunCtx) => ({
    branch: (await run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, ctx })).trim(),
    head: (await run(['rev-parse', '--short', 'HEAD'], { cwd, ctx }).catch(() => '')).trim() || null,
  })

  // Fusion en cours dans un dossier de travail : null si aucune, sinon les fichiers encore marques « en conflit » par git (vide : tous resolus et
  // indexes, il ne manque que le commit).
  async function mergeConflicts(cwd: string, ctx: RunCtx): Promise<string[] | null> {
    if (!(await run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd, ctx, quiet: true }).then(() => true, () => false))) return null
    return (await run(['diff', '--name-only', '--diff-filter=U'], { cwd, ctx, quiet: true })).split('\n').map((x) => x.trim()).filter(Boolean)
  }
  const CONFLICT_MARKER = /^(<{7}|>{7}) /m
  // Fin de tour : une fusion laissee en cours est terminee si plus aucun fichier ne contient de marqueur de conflit (commit de fusion), sinon annulee :
  // un conflit non resolu n'est JAMAIS commite.
  async function finishMerge(project: string, branch: string, ctx: RunCtx, config?: string[]): Promise<{ state: 'none' | 'committed' | 'aborted'; files: string[] }> {
    const ws = workspaceOf()
    const cwd = worktree(ws, project, branch)
    const conflicts = await mergeConflicts(cwd, ctx)
    if (!conflicts) return { state: 'none', files: [] }
    const unresolved = conflicts.filter((f) => {
      const p = join(cwd, f)
      try { return !existsSync(p) ? false : CONFLICT_MARKER.test(readFileSync(p, 'utf8')) } catch { return true }
    })
    if (unresolved.length) {
      await run(['merge', '--abort'], { cwd, ctx })
      return { state: 'aborted', files: unresolved }
    }
    const identity = (await run(['config', 'user.email'], { cwd, ctx }).catch(() => '')).trim() ? [] : ['-c', 'user.name=RPM Worker', '-c', 'user.email=worker@rpm.local']
    await run(['add', '-A'], { cwd, ctx })
    await run([...identity, 'commit', '-q', '--no-edit'], { cwd, ctx, config })
    return { state: 'committed', files: conflicts }
  }

  // Clone principal d'un projet (cree a la demande, mis a jour sinon) : un seul par projet, en HEAD detache. Sert de base aux dossiers de travail
  // des branches ET de copie en lecture seule du projet (reference).
  async function ensureRepo(project: string, url: string, ctx: RunCtx, token: string | null) {
    const ws = workspaceOf()
    const known = loadRegistry(ws).projects[project]
    if (known && known.url !== url) fail('Ce projet est deja associe a un autre depot sur ce Worker.')
    const pdir = join(ws, project)
    const repo = join(pdir, 'repo')
    let cloned = false
    if (!existsSync(join(repo, '.git'))) {
      if (existsSync(repo)) rmSync(repo, { recursive: true, force: true }) // reste d'un clonage interrompu, ou dossier vide reserve par l'appelant
      mkdirSync(pdir, { recursive: true })
      await run(['clone', '--', url, repo], { cwd: pdir, ctx, token, timeoutMs: 1_800_000 })
      await run(['checkout', '--detach'], { cwd: repo, ctx }) // aucune branche n'est « prise » dans le clone principal
      cloned = true
    } else {
      await run(['fetch', '--prune', 'origin'], { cwd: repo, ctx, token, timeoutMs: 600_000 })
    }
    return { ws, pdir, repo, cloned }
  }

  const registerProject = (ws: string, project: string, url: string) => {
    const reg = loadRegistry(ws)
    const p = (reg.projects[project] ??= { url, lastUsed: now(), branches: {} })
    p.url = url
    p.lastUsed = now()
    saveRegistry(ws, reg)
  }

  // --- ateliers : un dossier libre par chat (jamais pousse), copie du kit de composants quand il y en a un ---------------------------------------
  const atelierDir = (ws: string, chatId: number) => join(ws, '_atelier', String(chatId))
  const ateliersFile = (ws: string) => join(ws, '.rpm', 'ateliers.json')
  const loadAteliers = (ws: string): Record<string, { lastUsed: number }> => {
    try { const r = JSON.parse(readFileSync(ateliersFile(ws), 'utf8')) as { ateliers?: Record<string, { lastUsed: number }> }; return r.ateliers && typeof r.ateliers === 'object' ? r.ateliers : {} } catch { return {} }
  }
  const saveAteliers = (ws: string, a: Record<string, { lastUsed: number }>) => {
    mkdirSync(join(ws, '.rpm'), { recursive: true })
    const tmp = `${ateliersFile(ws)}.tmp`
    writeFileSync(tmp, JSON.stringify({ ateliers: a }, null, 2))
    renameSync(tmp, ateliersFile(ws))
  }
  const chatIdOf = (id: unknown) => (typeof id === 'number' && Number.isInteger(id) && id > 0 && id < 1e12 ? id : fail('Identifiant de chat invalide.'))

  const handlers: Record<string, JobHandler> = {
    // Prepare le dossier de travail d'une branche : clone le depot si besoin, sinon le met a jour ; cree le dossier de la branche s'il n'existe pas,
    // sinon s'y place simplement. Une branche inconnue est creee a partir de `base` (par defaut la branche principale).
    async 'git.prepare'(ctx) {
      const project = projectName(ctx.payload)
      const url = str(ctx.payload, 'url')!
      if (url.startsWith('-') || !allow(url)) fail("Adresse de depot refusee (https ou ssh uniquement, sans identifiants dans l'URL).")
      const branch = branchName(ctx.payload, 'branch')!
      const base = branchName(ctx.payload, 'base', false)
      const token = optToken(ctx.payload)
      return withProject(project, () => exclusive(project, async () => {
        const { ws, pdir, repo, cloned } = await ensureRepo(project, url, ctx, token)
        const def = await defaultBranch(repo, ctx)
        if (isProtected(branch, def)) fail(`Les taches ne travaillent jamais directement sur « ${branch} » (branche principale) : utilise une branche dediee.`)

        const path = join(pdir, 'branches', encodeBranch(branch))
        let created = false
        let newBranch = false
        // un dossier VIDE (reserve d'avance pour que l'IA puisse y ecrire des l'ouverture de la branche) n'est pas un dossier existant : git y ajoute le worktree
        const reserved = existsSync(path) && statSync(path).isDirectory() && readdirSync(path).length === 0
        if (existsSync(path) && !reserved) {
          if (!existsSync(join(path, '.git'))) fail(`Dossier inattendu, a supprimer a la main : ${project}/branches/${encodeBranch(branch)}`)
          const current = (await run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: path, ctx })).trim()
          if (current !== branch) fail(`Le dossier de travail est sur « ${current} » et non « ${branch} ».`)
        } else {
          await run(['worktree', 'prune'], { cwd: repo, ctx }) // oublie les dossiers supprimes a la main
          mkdirSync(join(pdir, 'branches'), { recursive: true })
          if (await ok(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo, ctx)) {
            await run(['worktree', 'add', path, branch], { cwd: repo, ctx })
          } else if (await ok(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], repo, ctx)) {
            await run(['worktree', 'add', '--track', '-b', branch, path, `origin/${branch}`], { cwd: repo, ctx })
          } else {
            const from = base ?? def
            if (!(await ok(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${from}`], repo, ctx))) fail(`Branche de depart introuvable : ${from}`)
            await run(['worktree', 'add', '--no-track', '-b', branch, path, `origin/${from}`], { cwd: repo, ctx })
            newBranch = true
          }
          created = true
        }
        const after = loadRegistry(ws)
        const p = (after.projects[project] ??= { url, lastUsed: now(), branches: {} })
        p.url = url
        p.lastUsed = now()
        p.branches[branch] = { lastUsed: now() }
        saveRegistry(ws, after)
        return { project, path: `${project}/branches/${encodeBranch(branch)}`, cloned, created, newBranch, ...(await summary(path, ctx)) }
      }))
    },

    async 'git.pull'(ctx) { // fast-forward uniquement : jamais de fusion automatique ni de conflit laisse en plan
      const project = projectName(ctx.payload)
      const branch = branchName(ctx.payload, 'branch')!
      const token = optToken(ctx.payload)
      return withProject(project, () => exclusive(project, async () => {
        const ws = workspaceOf()
        const cwd = worktree(ws, project, branch)
        let pulled = true
        if (await ok(['rev-parse', '--abbrev-ref', '@{u}'], cwd, ctx)) await run(['pull', '--ff-only'], { cwd, ctx, token, timeoutMs: 600_000 })
        else pulled = false // branche pas encore poussee : rien a recuperer
        touch(ws, project, branch)
        return { project, pulled, ...(await summary(cwd, ctx)) }
      }))
    },

    async 'git.push'(ctx) { // jamais de push force, jamais sur la branche principale
      const project = projectName(ctx.payload)
      const branch = branchName(ctx.payload, 'branch')!
      const token = optToken(ctx.payload)
      if (branch === 'main' || branch === 'master') fail(`Push refuse sur la branche principale (« ${branch} ») : passe par une branche dediee.`)
      return withProject(project, () => exclusive(project, async () => {
        const ws = workspaceOf()
        const cwd = worktree(ws, project, branch)
        const def = await defaultBranch(join(ws, project, 'repo'), ctx)
        if (isProtected(branch, def)) fail(`Push refuse sur la branche principale (« ${branch} ») : passe par une branche dediee.`)
        await run(['push', '--set-upstream', 'origin', branch], { cwd, ctx, token, timeoutMs: 600_000 })
        touch(ws, project, branch)
        return { project, pushed: branch, ...(await summary(cwd, ctx)) }
      }))
    },

    // Fusionne la branche principale (a jour) dans la branche de travail, pour resoudre les conflits AVANT que l'utilisateur ne la fusionne dans main.
    // Jamais l'inverse : la branche principale n'est jamais modifiee ici. En cas de conflits, la fusion reste en cours dans le dossier de la branche
    // (l'IA les resout puis commite) ; `finishTurn` l'annule si elle est laissee en plan.
    async 'git.syncMain'(ctx) {
      const project = projectName(ctx.payload)
      const branch = branchName(ctx.payload, 'branch')!
      const token = optToken(ctx.payload)
      return withProject(project, () => exclusive(project, async () => {
        const ws = workspaceOf()
        const repo = join(ws, project, 'repo')
        const cwd = worktree(ws, project, branch)
        const pending = await mergeConflicts(cwd, ctx)
        if (pending) return { project, base: null, upToDate: false, merged: false, conflicts: pending, inProgress: true, ...(await summary(cwd, ctx)) }
        if ((await run(['status', '--porcelain'], { cwd, ctx })).trim()) fail('Des modifications ne sont pas commitees : commite-les avant de synchroniser avec la branche principale.')
        await run(['fetch', '--prune', 'origin'], { cwd: repo, ctx, token, timeoutMs: 600_000 })
        const def = await defaultBranch(repo, ctx)
        const behind = Number((await run(['rev-list', '--count', `HEAD..origin/${def}`], { cwd, ctx })).trim()) || 0
        touch(ws, project, branch)
        if (!behind) return { project, base: def, upToDate: true, merged: false, conflicts: [], inProgress: false, ...(await summary(cwd, ctx)) }
        const identity = (await run(['config', 'user.email'], { cwd, ctx }).catch(() => '')).trim() ? [] : ['-c', 'user.name=RPM Worker', '-c', 'user.email=worker@rpm.local']
        try {
          await run([...identity, 'merge', '--no-ff', '--no-edit', '-m', `Merge ${def} into ${branch}`, `origin/${def}`], { cwd, ctx })
        } catch (e) {
          const conflicts = await mergeConflicts(cwd, ctx)
          if (!conflicts) throw e
          return { project, base: def, upToDate: false, merged: false, conflicts, inProgress: true, behind, ...(await summary(cwd, ctx)) }
        }
        return { project, base: def, upToDate: false, merged: true, conflicts: [], inProgress: false, behind, ...(await summary(cwd, ctx)) }
      }))
    },

    async 'git.status'(ctx) {
      const project = projectName(ctx.payload)
      const branch = branchName(ctx.payload, 'branch')!
      return withProject(project, async () => {
        const ws = workspaceOf()
        const cwd = worktree(ws, project, branch)
        const dirty = (await run(['status', '--porcelain'], { cwd, ctx })).split('\n').filter(Boolean).length
        let ahead: number | null = null
        let behind: number | null = null
        try {
          const [a, b] = (await run(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { cwd, ctx })).trim().split(/\s+/).map(Number)
          ahead = a; behind = b
        } catch { /* pas de branche distante suivie */ }
        touch(ws, project, branch)
        return { project, ...(await summary(cwd, ctx)), dirtyFiles: dirty, ahead, behind }
      })
    },

    // Emplacement du jeu (template multi-places) : cree places/<nom> avec le script du template (« npm run createPlace -- <nom> <port> ») ou le supprime,
    // puis commite et pousse sur la BRANCHE PRINCIPALE (demande explicite de l'utilisateur, depuis la page du projet). Travaille dans le clone principal,
    // remis a l'etat de origin/<principale> avant ; jamais de push force : si la branche a bouge entre-temps, le push echoue et rien n'est perdu.
    async 'git.slot'(ctx) {
      const project = projectName(ctx.payload)
      const url = str(ctx.payload, 'url')!
      if (url.startsWith('-') || !allow(url)) fail("Adresse de depot refusee (https ou ssh uniquement, sans identifiants dans l'URL).")
      const action = str(ctx.payload, 'action')
      if (action !== 'add' && action !== 'remove') fail('Action inconnue (add ou remove).')
      const name = str(ctx.payload, 'name')!
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name) || /^(common|place_name)$/i.test(name)) fail("Nom d'emplacement invalide.")
      const port = field(ctx.payload, 'port')
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) fail('Port Rojo invalide.')
      const token = optToken(ctx.payload)
      return withProject(project, () => exclusive(project, async () => {
        const { ws, repo } = await ensureRepo(project, url, ctx, token)
        const def = await defaultBranch(repo, ctx)
        await run(['checkout', '-f', '--detach', `origin/${def}`], { cwd: repo, ctx })
        await run(['clean', '-fdq'], { cwd: repo, ctx })
        registerProject(ws, project, url)
        const rel = `places/${name}`
        const dir = join(repo, 'places', name)
        let message: string
        if (action === 'add') {
          if (existsSync(dir)) fail(`${rel} existe deja dans le depot.`)
          if (!npmScript(repo, 'createPlace')) fail("Le depot n'a pas de script npm « createPlace » (template multi-places).")
          ctx.event('info', `Creation de ${rel} (npm run createPlace -- ${name} ${port})…`)
          await runNpm(repo, ['run', 'createPlace', '--', name, String(port)], ctx, 300_000)
          if (!existsSync(dir)) fail(`Le script createPlace n'a pas cree ${rel}.`)
          await run(['add', '-A', '--', rel], { cwd: repo, ctx })
          message = `feat(${name}): Added place ${name} to the project`
        } else {
          if (!existsSync(dir)) return { branch: def, commit: null, note: `${rel} n'existe deja plus dans le depot.` }
          await run(['rm', '-r', '-q', '--', rel], { cwd: repo, ctx })
          if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }) // fichiers ignores par git restes dans le dossier
          message = `feat(${name}): Removed place ${name} from the project`
        }
        // identite de commit : celle de la machine si elle est configuree, sinon celle du Worker
        const identity = (await run(['config', 'user.email'], { cwd: repo, ctx }).catch(() => '')).trim() ? [] : ['-c', 'user.name=RPM Worker', '-c', 'user.email=worker@rpm.local']
        await run([...identity, 'commit', '-q', '-m', message], { cwd: repo, ctx })
        ctx.event('info', `Push de « ${message} » sur ${def}…`)
        await run(['push', 'origin', `HEAD:refs/heads/${def}`], { cwd: repo, ctx, token, timeoutMs: 600_000 })
        await run(['fetch', 'origin'], { cwd: repo, ctx, token, timeoutMs: 600_000 }).catch(() => '')
        return { branch: def, commit: (await run(['rev-parse', '--short', 'HEAD'], { cwd: repo, ctx })).trim(), message }
      }))
    },

    async 'git.cleanup'(ctx) {
      const raw = field(ctx.payload, 'maxAgeDays')
      const days = typeof raw === 'number' && raw >= 0 && raw <= 365 ? raw : undefined
      return sweep(days)
    },
  }

  // --- nettoyage ------------------------------------------------------------------------------------------------------------------
  // Un dossier est « sur » a supprimer s'il n'a aucune modification en cours ET que son travail existe deja sur le depot distant.
  async function unsafeReason(cwd: string, ctx: RunCtx): Promise<string | null> {
    try {
      if ((await run(['status', '--porcelain'], { cwd, ctx })).trim()) return 'modifications non enregistrees'
      if (!(await run(['branch', '-r', '--contains', 'HEAD'], { cwd, ctx })).trim()) return 'commits non pousses'
      return null
    } catch (e) { return `verification impossible (${e instanceof Error ? e.message.slice(0, 80) : 'erreur'})` }
  }
  async function repoUnsafeReason(repo: string, ctx: RunCtx): Promise<string | null> {
    try {
      if ((await run(['status', '--porcelain'], { cwd: repo, ctx })).trim()) return 'modifications non enregistrees'
      for (const sha of (await run(['for-each-ref', 'refs/heads', '--format=%(objectname)'], { cwd: repo, ctx })).split('\n').filter(Boolean)) {
        if (!(await run(['branch', '-r', '--contains', sha], { cwd: repo, ctx })).trim()) return 'branche locale non poussee'
      }
      return null
    } catch (e) { return `verification impossible (${e instanceof Error ? e.message.slice(0, 80) : 'erreur'})` }
  }

  async function sweep(days = o.maxAgeDays ?? 3): Promise<SweepResult> {
    const result: SweepResult = { removed: [], kept: [] }
    if (!o.workspace()) return result
    const ws = workspaceOf()
    const limit = now() - days * DAY
    const reg = loadRegistry(ws)
    const ctx = noCtx()
    for (const [project, p] of Object.entries(reg.projects)) {
      if (busy.has(project)) continue
      const repo = join(ws, project, 'repo')
      for (const [branch, b] of Object.entries(p.branches)) {
        const path = join(ws, project, 'branches', encodeBranch(branch))
        if (!existsSync(path)) { delete p.branches[branch]; continue } // supprime a la main : on l'oublie
        if (b.lastUsed > limit) continue
        const reason = await unsafeReason(path, ctx)
        if (reason) { result.kept.push({ item: `${project}/${branch}`, reason }); continue }
        try {
          await run(['worktree', 'remove', path], { cwd: repo, ctx })
          delete p.branches[branch]
          result.removed.push(`${project}/${branch}`)
        } catch (e) { result.kept.push({ item: `${project}/${branch}`, reason: e instanceof Error ? e.message.slice(0, 120) : 'erreur' }) }
      }
      // Plus aucun dossier de travail et projet inutilise : on supprime aussi le clone principal.
      if (Object.keys(p.branches).length === 0 && p.lastUsed <= limit) {
        const reason = existsSync(join(repo, '.git')) ? await repoUnsafeReason(repo, ctx) : null
        if (reason) { result.kept.push({ item: project, reason }); continue }
        rmSync(join(ws, project), { recursive: true, force: true })
        delete reg.projects[project]
        result.removed.push(project)
      }
    }
    saveRegistry(ws, reg)
    return result
  }

  return {
    finishMerge,
    /** Dossiers d'un projet (sans les creer) : clone principal et dossier de travail de la branche. */
    projectPaths(project: string, branch: string) {
      projectName({ project }) // valides AVANT de construire un chemin : un nom comme « ../x » ne doit jamais atteindre le disque
      branchName({ branch }, 'branch')
      const ws = workspaceOf()
      return { repo: join(ws, project, 'repo'), worktree: join(ws, project, 'branches', encodeBranch(branch)) }
    },

    /**
     * Copie en LECTURE SEULE du projet (branche principale a jour). Elle est remise a zero (modifications et fichiers ajoutes) a chaque appel :
     * l'IA y lit le code existant sans jamais pouvoir le modifier durablement.
     */
    async reference(project, url, ctx, token = null) {
      if (url.startsWith('-') || !allow(url)) fail("Adresse de depot refusee (https ou ssh uniquement, sans identifiants dans l'URL).")
      return withProject(project, () => exclusive(project, async () => {
        const { ws, repo, cloned } = await ensureRepo(project, url, ctx, token)
        const def = await defaultBranch(repo, ctx)
        await run(['checkout', '-f', '--detach', `origin/${def}`], { cwd: repo, ctx })
        await run(['clean', '-fdq'], { cwd: repo, ctx })
        registerProject(ws, project, url)
        return { path: repo, defaultBranch: def, cloned }
      }))
    },

    // `branch` : une autre branche distante que la principale, le temps de `fn` ; la copie revient ensuite sur la branche principale.
    async withReference(project, url, ctx, fn, token = null, branch = null) {
      if (url.startsWith('-') || !allow(url)) fail("Adresse de depot refusee (https ou ssh uniquement, sans identifiants dans l'URL).")
      if (branch) branchName({ branch }, 'branch')
      return withProject(project, () => exclusive(project, async () => {
        const { ws, repo } = await ensureRepo(project, url, ctx, token)
        const def = await defaultBranch(repo, ctx)
        if (branch) await run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: repo, ctx, quiet: true }).catch(() => { if (ctx.signal.aborted) throw new JobCancelled(); fail(`La branche « ${branch} » n'existe pas dans le depot.`) })
        await run(['checkout', '-f', '--detach', `origin/${branch ?? def}`], { cwd: repo, ctx })
        await run(['clean', '-fdq'], { cwd: repo, ctx }) // les fichiers ignores (node_modules, sorties de compilation) restent : compilations suivantes plus rapides
        registerProject(ws, project, url)
        const commit = (await run(['rev-parse', 'HEAD'], { cwd: repo, ctx, quiet: true })).trim()
        try { return await fn({ path: repo, defaultBranch: def, commit }) } finally {
          // meme apres une annulation (signal deja declenche) : les agents lisent cette copie comme la branche principale
          if (branch) await run(['checkout', '-f', '--detach', `origin/${def}`], { cwd: repo, ctx: { ...ctx, signal: new AbortController().signal } }).catch(() => {})
        }
      }))
    },

    /** Remet la copie de reference dans son etat d'origine (apres un tour de l'IA) ; renvoie le nombre de fichiers qui avaient ete touches. */
    async cleanReference(project, ctx) {
      const repo = join(workspaceOf(), project, 'repo')
      if (!existsSync(join(repo, '.git'))) return 0
      const dirty = (await run(['status', '--porcelain'], { cwd: repo, ctx })).split('\n').filter(Boolean).length
      if (dirty) { await run(['reset', '--hard'], { cwd: repo, ctx }); await run(['clean', '-fdq'], { cwd: repo, ctx }) }
      return dirty
    },

    atelierPath(chatId) { return atelierDir(workspaceOf(), chatIdOf(chatId)) },

    /**
     * Atelier d'un chat : dossier libre, cree au premier besoin. Avec un depot de maquette (`seed`) c'est une copie superficielle de son kit de composants
     * dont le lien vers GitHub est RETIRE (rien ne peut en partir) ; sans, un dossier vide avec un tsconfig minimal. Les modifications restent locales.
     */
    async ensureAtelier(chatId, seed, ctx, token = null) {
      const id = chatIdOf(chatId)
      const ws = workspaceOf()
      const dir = atelierDir(ws, id)
      let seeded = false
      if (!existsSync(dir)) {
        mkdirSync(join(ws, '_atelier'), { recursive: true })
        if (seed) {
          if (seed.url.startsWith('-') || !allow(seed.url)) fail("Adresse du depot de maquette refusee (https ou ssh uniquement, sans identifiants dans l'URL).")
          if (seed.base) branchName({ b: seed.base }, 'b')
          try {
            await run(['clone', '--depth', '1', ...(seed.base ? ['--branch', seed.base] : []), '--', seed.url, dir], { cwd: join(ws, '_atelier'), ctx, token, timeoutMs: 600_000 })
            await run(['remote', 'remove', 'origin'], { cwd: dir, ctx, quiet: true })
            seeded = true
          } catch (e) {
            rmSync(dir, { recursive: true, force: true })
            throw e
          }
        } else {
          mkdirSync(dir, { recursive: true })
          await run(['init', '-q'], { cwd: dir, ctx, quiet: true })
          writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'react', strict: true } }, null, 2))
        }
      }
      const a = loadAteliers(ws)
      a[String(id)] = { lastUsed: now() }
      saveAteliers(ws, a)
      return { path: dir, seeded }
    },

    /** Ateliers inutilises depuis plus de `days` jours (30 par defaut) : supprimes, sauf ceux d'un chat en cours de reponse. */
    sweepAteliers(days = 30) {
      const removed: number[] = []
      if (!o.workspace()) return removed
      const ws = workspaceOf()
      const a = loadAteliers(ws)
      const limit = now() - days * DAY
      for (const [id, v] of Object.entries(a)) {
        if (busy.has(`atelier:${id}`)) continue
        const dir = atelierDir(ws, Number(id))
        if (!existsSync(dir)) { delete a[id]; continue }
        if (v.lastUsed > limit) continue
        try { rmSync(dir, { recursive: true, force: true }) } catch { continue } // dossier verrouille (processus encore en train de se terminer) : au prochain passage
        delete a[id]
        removed.push(Number(id))
      }
      saveAteliers(ws, a)
      return removed
    },

    withAtelier<T>(chatId: number, fn: () => Promise<T>): Promise<T> { return withProject(`atelier:${chatIdOf(chatId)}`, fn) },

    handlers,
    sweep,
    withProject,
    worktreePath: (project, branch) => worktree(workspaceOf(), project, branch),
    exec: (project, branch, args, ctx, config) => run(args, { cwd: worktree(workspaceOf(), project, branch), ctx, quiet: true, config }),
    registry() {
      const ws = o.workspace()
      if (!ws || !existsSync(ws)) return []
      return Object.entries(loadRegistry(realpathSync(ws)).projects).map(([project, p]) => ({
        project, url: p.url, lastUsed: p.lastUsed, branches: Object.entries(p.branches).map(([name, b]) => ({ name, lastUsed: b.lastUsed })),
      }))
    },
  }
}

export const gitHandlers = (o: GitOptions) => createGit(o).handlers
