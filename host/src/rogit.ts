// RoGit (https://github.com/TanguyComent/rogit, outil independant) : versionnage et fusion objet par objet de la 3D des places. Le Host le pilote en ligne
// de commande (--json) ; c'est lui, et non les places Roblox, qui fait foi : ce qui n'est pas commite est perdu, comme du code non commite.
//   - un depot par EMPLACEMENT de chaque projet (p<projet>-<emplacement>, ou p<projet> sans emplacements) ; sa branche « main » est la reference
//     (DEVELOP) ; elle n'avance que par les commits de l'utilisateur ;
//   - une branche par chat (chat-<id>), creee depuis main a la premiere reservation d'une place de test ;
//   - reservation : la branche du chat est exportee (rogit export, avec la place DEVELOP comme base pour tout ce qui n'est pas versionne : code,
//     services hors 3D) puis publiee sur la place de test ; liberation : la place, Studio ferme, est telechargee et commitee sur la branche.
// RoGit garde une branche COURANTE et au plus une fusion en cours par depot : chaque operation (checkout puis commit, fusion entiere) passe par une file
// par depot, et une fusion n'est jamais laissee en cours (resolutions fournies d'avance, sinon annulee).
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Codes de sortie de rogit. */
export const EXIT = { ok: 0, conflicts: 1, usage: 2, place: 3, locked: 4 } as const

export interface RogitOutput { code: number; json: Record<string, unknown> }
/** Lance rogit avec ces arguments (--json est ajoute) ; remplacable en test. */
export type RogitExec = (args: string[]) => Promise<RogitOutput>

export class RogitError extends Error {
  code: number
  constructor(message: string, code: number = EXIT.usage) { super(message); this.code = code }
}

export interface Summary { added: number; removed: number; moved: number; properties: number; tags: number }
export interface LogEntry { commit: string; message: string; author: string; time: number }
export interface Conflict { id: string; kind: string; path: string; class: string; field?: string; base: unknown; ours: unknown; theirs: unknown; note?: string }
export interface Resolution { pick?: 'ours' | 'theirs' | 'base'; value?: unknown }
export type MergeOutcome =
  | { status: 'up-to-date' | 'fast-forward' | 'merged'; commit: string; summary: Summary | null }
  /** Conflits non resolus : la fusion a ete ANNULEE (rien n'a change). `unknown` : resolutions qui ne correspondent a aucun conflit. */
  | { status: 'conflicts'; conflicts: Conflict[]; unknown: string[] }

export interface Rogit {
  /** Chemin de l'executable configure (null : RoGit n'est pas installe sur ce Host). */
  readonly bin: string | null
  repos(): Promise<string[]>
  /** Cree le depot, avec un premier commit sur main depuis ce fichier de place (les RoGitId manquants sont poses DANS le fichier). */
  init(repo: string, place: string): Promise<{ commit: string }>
  /** Supprime un depot (activation annulee : DEVELOP n'a pas pu etre republiee avec ses identifiants). */
  drop(repo: string): Promise<void>
  /** Ecrit les regles d'exclusion d'un depot (son .rogitignore), avant `init` : rogit init garde un .rogitignore deja present. */
  writeIgnore(repo: string, text: string): Promise<void>
  branches(repo: string): Promise<{ name: string; commit: string | null }[]>
  /** Cree la branche depuis `from` si elle n'existe pas. */
  ensureBranch(repo: string, branch: string, from: string): Promise<{ created: boolean }>
  exportPlace(repo: string, rev: string, out: string, base: string | null): Promise<{ commit: string; objects: number; warnings: string[] }>
  /** Commit de ce fichier de place sur `branch` (RoGitId manquants poses dans le fichier). `created: false` : rien n'avait change. */
  commit(repo: string, branch: string, place: string, message: string): Promise<{ commit: string; created: boolean; summary: Summary | null }>
  log(repo: string, rev: string, max?: number): Promise<LogEntry[]>
  diff(repo: string, a: string, b: string): Promise<Summary>
  /** Fusionne `from` dans `into`, en appliquant d'avance les resolutions donnees ; jamais de fusion laissee en cours. */
  merge(repo: string, into: string, from: string, resolutions: Record<string, Resolution>, message: string): Promise<MergeOutcome>
}

/** Depot d'un emplacement d'un projet (noms acceptes par rogit : lettres, chiffres, - et _). */
export const repoName = (projectId: number, slot: string | null) => (slot ? `p${projectId}-${slot}` : `p${projectId}`)
export const chatBranch = (chatId: number) => `chat-${chatId}`
export const MAIN = 'main'

/** Execution reelle : l'executable rogit, avec son dossier de depots et l'auteur des commits dans l'environnement. */
export function cliExec(bin: string, workdir: string, author = 'roblox-project-manager'): RogitExec {
  mkdirSync(workdir, { recursive: true })
  return (args) => new Promise((resolve, reject) => {
    execFile(bin, [...args, '--json'], { env: { ...process.env, ROGIT_WORKDIR: workdir, ROGIT_AUTHOR: author }, maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000, windowsHide: true }, (err, stdout, stderr) => {
      const line = stdout.split(/\r?\n/).reverse().find((l) => l.startsWith('{'))
      if (!line) return reject(new RogitError(`rogit n'a rien renvoye${err ? ` (${err.message.slice(0, 200)})` : ''}${stderr ? ` : ${stderr.trim().slice(0, 300)}` : ''}`, EXIT.usage))
      let json: Record<string, unknown>
      try { json = JSON.parse(line) as Record<string, unknown> } catch { return reject(new RogitError(`Sortie de rogit illisible : ${line.slice(0, 200)}`)) }
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : EXIT.usage) : 0
      resolve({ code, json })
    })
  })
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const summaryOf = (v: unknown): Summary | null => {
  if (!v || typeof v !== 'object') return null
  const s = v as Record<string, unknown>
  return { added: num(s.added), removed: num(s.removed), moved: num(s.moved), properties: num(s.properties), tags: num(s.tags) }
}
const conflictsOf = (v: unknown): Conflict[] => (Array.isArray(v) ? v.filter((c) => c && typeof c === 'object').map((c) => {
  const o = c as Record<string, unknown>
  return { id: str(o.id), kind: str(o.kind), path: str(o.path), class: str(o.class), ...(typeof o.field === 'string' ? { field: o.field } : {}), base: o.base ?? null, ours: o.ours ?? null, theirs: o.theirs ?? null, ...(typeof o.note === 'string' ? { note: o.note } : {}), resolved: !!o.resolution }
}).filter((c) => !c.resolved).map(({ resolved: _, ...c }) => c) : [])

/** Phrase lisible d'un resume de diff. */
export function describeSummary(s: Summary | null): string {
  if (!s) return 'aucun changement'
  const parts = [[s.added, 'ajout', 'ajouts'], [s.removed, 'suppression', 'suppressions'], [s.moved, 'deplacement', 'deplacements'], [s.properties, 'propriete modifiee', 'proprietes modifiees'], [s.tags, 'changement de tags', 'changements de tags']] as const
  const out = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n > 1 ? many : one}`)
  return out.length ? out.join(', ') : 'aucun changement'
}

export function createRogit(exec: RogitExec | null, bin: string | null = null, workdir: string | null = null): Rogit {
  // une file par depot : les operations d'un meme depot ne se chevauchent jamais (branche courante, fusion en cours)
  const queues = new Map<string, Promise<unknown>>()
  const serial = <T>(repo: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(repo) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    queues.set(repo, next.catch(() => {}))
    return next
  }
  const run = async (args: string[], ok: readonly number[] = [EXIT.ok]): Promise<RogitOutput> => {
    if (!exec) throw new RogitError("RoGit n'est pas installe sur le Host (ROGIT_BIN).")
    const r = await exec(args)
    if (!ok.includes(r.code)) throw new RogitError(str(r.json.message) || `rogit a echoue (code ${r.code})`, r.code)
    return r
  }
  const inRepo = (repo: string, ...args: string[]) => ['--repo', repo, '--wait', '30', ...args]
  /** Annule une fusion restee en cours (Host arrete en pleine operation) : sans erreur s'il n'y en a pas. */
  const abortLeftover = async (repo: string) => { if (exec) await exec(inRepo(repo, 'merge', '--abort')).catch(() => null) }

  const api: Rogit = {
    bin,
    async repos() {
      const r = await run(['repos'])
      return Array.isArray(r.json.repos) ? r.json.repos.filter((x): x is string => typeof x === 'string') : []
    },
    init: (repo, place) => serial(repo, async () => {
      const r = await run(['init', repo, '--from', place, '--stamp'])
      return { commit: str(r.json.commit) }
    }),
    writeIgnore: (repo, text) => serial(repo, async () => {
      if (!workdir || !/^[A-Za-z0-9_-]+$/.test(repo)) throw new RogitError(`Ecriture des exclusions du depot ${repo} impossible.`)
      mkdirSync(join(workdir, repo), { recursive: true })
      writeFileSync(join(workdir, repo, '.rogitignore'), text)
    }),
    drop: (repo) => serial(repo, async () => {
      // un depot = un sous-dossier de ROGIT_WORKDIR (README de RoGit) ; rogit n'a pas de commande pour en supprimer un
      if (!workdir || !/^[A-Za-z0-9_-]+$/.test(repo)) throw new RogitError(`Suppression du depot ${repo} impossible.`)
      const dir = join(workdir, repo)
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }),
    async branches(repo) {
      const r = await run(inRepo(repo, 'branch'))
      return Array.isArray(r.json.branches) ? r.json.branches.map((b) => b as Record<string, unknown>).map((b) => ({ name: str(b.name), commit: typeof b.commit === 'string' ? b.commit : null })) : []
    },
    ensureBranch: (repo, branch, from) => serial(repo, async () => {
      if ((await api.branches(repo)).some((b) => b.name === branch)) return { created: false }
      await run(inRepo(repo, 'branch', branch, '--from', from))
      return { created: true }
    }),
    async exportPlace(repo, rev, out, base) {
      const r = await run(inRepo(repo, 'export', rev, '-o', out, ...(base ? ['--base', base] : [])))
      return { commit: str(r.json.commit), objects: num(r.json.objects), warnings: Array.isArray(r.json.warnings) ? r.json.warnings.map(String).slice(0, 20) : [] }
    },
    commit: (repo, branch, place, message) => serial(repo, async () => {
      await abortLeftover(repo)
      await run(inRepo(repo, 'checkout', branch))
      // diff de la place avec la branche d'abord (rogit status) : une place inchangee ne fait pas de commit. RoGit en creerait un, vide, des que
      // le fichier differe octet par octet (une place exportee puis resauvegardee par Studio, par exemple)
      const st = await run(inRepo(repo, 'status', place))
      const sum = summaryOf(st.json.summary)
      const dup = Array.isArray(st.json.duplicates) ? st.json.duplicates.length : num(st.json.duplicates)
      if (sum && Object.values(sum).every((n) => n === 0) && num(st.json.unstamped) === 0 && dup === 0) {
        const head = (await api.branches(repo)).find((b) => b.name === branch)?.commit ?? ''
        return { commit: head, created: false, summary: null }
      }
      const r = await run(inRepo(repo, 'commit', place, '-m', message, '--stamp'))
      return { commit: str(r.json.commit), created: r.json.created === true, summary: summaryOf(r.json.summary) }
    }),
    async log(repo, rev, max = 10) {
      const r = await run(inRepo(repo, 'log', rev, '-n', String(max)))
      return Array.isArray(r.json.commits) ? r.json.commits.map((c) => c as Record<string, unknown>).map((c) => ({ commit: str(c.commit), message: str(c.message), author: str(c.author), time: num(c.time) })) : []
    },
    async diff(repo, a, b) {
      const r = await run(inRepo(repo, 'diff', a, b))
      return summaryOf(r.json.summary) ?? { added: 0, removed: 0, moved: 0, properties: 0, tags: 0 }
    },
    merge: (repo, into, from, resolutions, message) => serial(repo, async () => {
      await abortLeftover(repo)
      await run(inRepo(repo, 'checkout', into))
      const first = await run(inRepo(repo, 'merge', from, '-m', message), [EXIT.ok, EXIT.conflicts])
      if (first.code === EXIT.ok) return { status: (str(first.json.status) || 'merged') as 'merged', commit: str(first.json.commit), summary: summaryOf(first.json.summary) }
      try {
        const known = new Set(conflictsOf(first.json.conflicts).map((c) => c.id))
        const unknown: string[] = []
        for (const [id, res] of Object.entries(resolutions)) {
          if (!known.has(id)) { unknown.push(id); continue }
          const how = res.pick ? ['--pick', res.pick] : ['--value', JSON.stringify(res.value ?? null)]
          await run(inRepo(repo, 'resolve', id, ...how), [EXIT.ok, EXIT.conflicts])
        }
        const done = await run(inRepo(repo, 'merge', '--continue', '-m', message), [EXIT.ok, EXIT.conflicts])
        if (done.code === EXIT.ok) return { status: 'merged', commit: str(done.json.commit), summary: summaryOf(done.json.summary) }
        await run(inRepo(repo, 'merge', '--abort'))
        return { status: 'conflicts', conflicts: conflictsOf(done.json.conflicts), unknown }
      } catch (e) {
        await abortLeftover(repo)
        throw e
      }
    }),
  }
  return api
}

/** Dossier temporaire pour des fichiers de place (supprime par `done`). */
export function tempPlaces() {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-rogit-'))
  return {
    path: (name: string) => join(dir, name),
    write: (name: string, data: Buffer) => { const p = join(dir, name); writeFileSync(p, data); return p },
    read: (name: string) => readFileSync(join(dir, name)),
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}
