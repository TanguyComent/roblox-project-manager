// Client GitHub minimal, construit avec le jeton d'UN utilisateur (jamais un jeton du serveur).
// Le jeton n'est jamais renvoye au navigateur ni journalise.

export interface RepoSummary { fullName: string; defaultBranch: string; isTemplate: boolean; isPrivate: boolean }
export interface CreatedRepo { fullName: string; url: string; warning?: string }
export interface CreateFromTemplateOptions {
  template: string
  /** Branche du template a utiliser (vide = branche par defaut du template). */
  branch?: string
  name: string
  owner?: string
  description?: string
  isPrivate: boolean
}
export interface GithubClient {
  /** Compte GitHub auquel appartient le jeton (valide aussi le jeton). */
  getViewer(): Promise<{ login: string }>
  /** Depots accessibles (les templates d'abord, puis par date de mise a jour). */
  listRepos(): Promise<RepoSummary[]>
  listBranches(fullName: string): Promise<string[]>
  getDefaultBranch(fullName: string): Promise<string>
  createFromTemplate(o: CreateFromTemplateOptions): Promise<CreatedRepo>
  /** Cherche pourquoi une creation depuis un template renvoie 404 (template invisible ? pas marque template ? droit de creation ?). */
  diagnoseTemplate(template: string, owner?: string): Promise<string | null>
  /** Contenu texte d'un fichier du depot (branche par defaut sans `ref`) ; null s'il n'existe pas. */
  getFile(fullName: string, path: string, ref?: string): Promise<string | null>
  /** Ce que `head` apporte par rapport a `base` (commits et fichiers), et son retard. */
  compare(fullName: string, base: string, head: string): Promise<Comparison>
  /** Dernier commit d'une branche ; null si elle n'existe pas. */
  branchHead(fullName: string, branch: string): Promise<string | null>
  createBranch(fullName: string, branch: string, sha: string): Promise<void>
  /** Tous les fichiers d'un commit, avec l'empreinte de leur contenu. */
  listTree(fullName: string, commit: string): Promise<{ path: string; sha: string }[]>
  readBlob(fullName: string, sha: string): Promise<string>
  /** Un commit qui remplace des fichiers, pose sur `branch` seulement si elle est toujours a `parent` (jamais force ; 422 sinon). Renvoie le commit. */
  commitFiles(fullName: string, o: { branch: string; parent: string; message: string; files: { path: string; content: string }[] }): Promise<string>
  /** Fusionne `head` dans la branche `base` (vraie fusion, faite par GitHub). null : `base` contient deja tout ; 409 : conflits, rien n'a change. */
  mergeBranch(fullName: string, o: { base: string; head: string; message: string }): Promise<string | null>
  /** Avance `branch` jusqu'a `sha`, seulement si elle y mene (jamais force ; 422 sinon). */
  forwardBranch(fullName: string, branch: string, sha: string): Promise<void>
  /** Commit de fusion pose sur `branch` (toujours a `into`, 422 sinon) dont le contenu est exactement celui de `from`. */
  commitMerge(fullName: string, o: { branch: string; into: string; from: string; message: string }): Promise<string>
  /** Pull request ouverte de `head` vers `base`, ou une nouvelle. */
  ensurePullRequest(fullName: string, o: { head: string; base: string; title: string; body: string }): Promise<PullRequest & { created: boolean }>
  /** Fusionne la PR, seulement si sa tete est toujours `sha` (GitHub repond 409 sinon) ; 405 : non fusionnable (protection, conflit, methode refusee). */
  mergePullRequest(fullName: string, n: number, o: { method: MergeMethod; sha: string; title?: string; message?: string }): Promise<{ sha: string }>
}
export type GithubFactory = (token: string) => GithubClient

export interface Comparison {
  /** Commits de `head` absents de `base`, et l'inverse. */
  aheadBy: number
  behindBy: number
  /** Dernier commit de `head` (null si la branche n'a rien de plus que `base`). */
  headSha: string | null
  commits: { sha: string; message: string }[]
  files: { name: string; status: string; additions: number; deletions: number }[]
}
export interface PullRequest { number: number; url: string }
export type MergeMethod = 'squash' | 'merge'

export class GithubError extends Error {
  status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}

type Fetch = typeof fetch
type Sleep = (ms: number) => Promise<void>

const hint = (status: number) =>
  status === 401 ? 'jeton GitHub invalide ou expire'
  : status === 403 ? 'jeton sans droit suffisant'
  : status === 404 ? 'depot introuvable, ou jeton sans acces'
  : status === 409 ? 'depot pas encore pret'
  : status === 422 ? 'nom deja utilise ou invalide'
  : 'erreur GitHub'

async function failure(res: Response): Promise<GithubError> {
  let detail = ''
  try { detail = ((await res.json()) as { message?: string }).message ?? '' } catch { /* corps non JSON */ }
  // GitHub indique, pour un jeton « fine-grained », les permissions que la route accepte
  const accepted = res.headers?.get?.('x-accepted-github-permissions')
  return new GithubError(`${hint(res.status)}${detail ? ` (${detail})` : ''}${accepted && res.status !== 422 ? ` — permissions acceptees par GitHub pour cette operation : ${accepted}` : ''}`, res.status)
}

const FULL_NAME = /^[\w.-]+\/[\w.-]+$/
const BRANCH = /^[\w./-]{1,200}$/
const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/')
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createGithubClient(token: string, fetchImpl: Fetch = fetch, sleep: Sleep = realSleep): GithubClient {
  const call = (path: string, init: RequestInit = {}) =>
    fetchImpl(`https://api.github.com${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'roblox-project-manager-host',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    })
  const json = async <T>(res: Response): Promise<T> => { if (!res.ok) throw await failure(res); return (await res.json()) as T }
  const checkRepo = (fullName: string) => { if (!FULL_NAME.test(fullName)) throw new GithubError('Depot invalide (attendu : proprietaire/depot).', 400) }
  const checkSha = (sha: string) => { if (!/^[0-9a-f]{40}$/.test(sha)) throw new GithubError('Commit invalide.', 400) }

  const listBranches = async (fullName: string) => {
    checkRepo(fullName)
    const out: string[] = []
    for (let page = 1; page <= 3; page++) {
      const items = await json<{ name: string }[]>(await call(`/repos/${fullName}/branches?per_page=100&page=${page}`))
      out.push(...items.map((b) => b.name))
      if (items.length < 100) break
    }
    return out
  }
  const getDefaultBranch = async (fullName: string) => {
    checkRepo(fullName)
    return (await json<{ default_branch: string }>(await call(`/repos/${fullName}`))).default_branch
  }

  const forwardBranch = async (fullName: string, branch: string, sha: string) => {
    checkRepo(fullName)
    if (!BRANCH.test(branch)) throw new GithubError('Nom de branche invalide.', 400)
    checkSha(sha)
    await json(await call(`/repos/${fullName}/git/refs/heads/${enc(branch)}`, { method: 'PATCH', body: JSON.stringify({ sha, force: false }) }))
  }

  return {
    async getViewer() {
      return { login: (await json<{ login: string }>(await call('/user'))).login }
    },

    async listRepos() {
      const out: RepoSummary[] = []
      for (let page = 1; page <= 3; page++) {
        const items = await json<{ full_name: string; default_branch: string; is_template?: boolean; private: boolean }[]>(
          await call(`/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`),
        )
        out.push(...items.map((r) => ({ fullName: r.full_name, defaultBranch: r.default_branch, isTemplate: !!r.is_template, isPrivate: r.private })))
        if (items.length < 100) break
      }
      return out.sort((a, b) => Number(b.isTemplate) - Number(a.isTemplate)) // tri stable : les templates d'abord
    },

    listBranches,
    getDefaultBranch,

    async getFile(fullName, path, ref) {
      checkRepo(fullName)
      if (ref !== undefined && !BRANCH.test(ref)) throw new GithubError('Nom de branche invalide.', 400)
      const res = await call(`/repos/${fullName}/contents/${enc(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`)
      if (res.status === 404) return null
      const j = await json<{ type?: string; encoding?: string; content?: string }>(res)
      if (j.type !== 'file' || j.encoding !== 'base64' || typeof j.content !== 'string') return null
      return Buffer.from(j.content, 'base64').toString('utf8')
    },

    async compare(fullName, base, head) {
      checkRepo(fullName)
      if (!BRANCH.test(base) || !BRANCH.test(head)) throw new GithubError('Nom de branche invalide.', 400)
      const r = await json<{
        ahead_by: number; behind_by: number
        commits: { sha: string; commit: { message: string } }[]
        files?: { filename: string; status: string; additions: number; deletions: number }[]
      }>(await call(`/repos/${fullName}/compare/${enc(base)}...${enc(head)}?per_page=100`))
      return {
        aheadBy: r.ahead_by, behindBy: r.behind_by,
        headSha: r.commits.length ? r.commits[r.commits.length - 1].sha : null,
        commits: r.commits.map((c) => ({ sha: c.sha, message: c.commit.message })),
        files: (r.files ?? []).map((f) => ({ name: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
      }
    },

    async branchHead(fullName, branch) {
      checkRepo(fullName)
      if (!BRANCH.test(branch)) throw new GithubError('Nom de branche invalide.', 400)
      const res = await call(`/repos/${fullName}/git/ref/heads/${enc(branch)}`)
      if (res.status === 404) { await getDefaultBranch(fullName); return null } // 404 aussi quand le depot est inaccessible : cet appel leve alors l'erreur
      return (await json<{ object: { sha: string } }>(res)).object.sha
    },

    async createBranch(fullName, branch, sha) {
      checkRepo(fullName)
      if (!BRANCH.test(branch)) throw new GithubError('Nom de branche invalide.', 400)
      await json(await call(`/repos/${fullName}/git/refs`, { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }) }))
    },

    async listTree(fullName, commit) {
      checkRepo(fullName)
      checkSha(commit)
      const r = await json<{ tree: { path: string; type: string; sha: string }[]; truncated?: boolean }>(await call(`/repos/${fullName}/git/trees/${commit}?recursive=1`))
      if (r.truncated) throw new GithubError('le depot contient trop de fichiers pour etre liste', 413)
      return r.tree.filter((f) => f.type === 'blob').map((f) => ({ path: f.path, sha: f.sha }))
    },

    async readBlob(fullName, sha) {
      checkRepo(fullName)
      checkSha(sha)
      return Buffer.from((await json<{ content: string }>(await call(`/repos/${fullName}/git/blobs/${sha}`))).content, 'base64').toString('utf8')
    },

    async commitFiles(fullName, { branch, parent, message, files }) {
      checkRepo(fullName)
      if (!BRANCH.test(branch)) throw new GithubError('Nom de branche invalide.', 400)
      checkSha(parent)
      const git = `/repos/${fullName}/git`
      const post = async <T>(path: string, body: unknown) => json<T>(await call(`${git}/${path}`, { method: 'POST', body: JSON.stringify(body) }))
      const base = (await json<{ tree: { sha: string } }>(await call(`${git}/commits/${parent}`))).tree.sha
      const tree = await post<{ sha: string }>('trees', { base_tree: base, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) })
      const commit = await post<{ sha: string }>('commits', { message, tree: tree.sha, parents: [parent] })
      await forwardBranch(fullName, branch, commit.sha)
      return commit.sha
    },

    async mergeBranch(fullName, { base, head, message }) {
      checkRepo(fullName)
      if (!BRANCH.test(base) || !BRANCH.test(head)) throw new GithubError('Nom de branche invalide.', 400)
      const res = await call(`/repos/${fullName}/merges`, { method: 'POST', body: JSON.stringify({ base, head, commit_message: message }) })
      return res.status === 204 ? null : (await json<{ sha: string }>(res)).sha
    },

    forwardBranch,

    async commitMerge(fullName, { branch, into, from, message }) {
      checkRepo(fullName)
      checkSha(into)
      checkSha(from)
      const git = `/repos/${fullName}/git`
      const tree = (await json<{ tree: { sha: string } }>(await call(`${git}/commits/${from}`))).tree.sha
      const commit = await json<{ sha: string }>(await call(`${git}/commits`, { method: 'POST', body: JSON.stringify({ message, tree, parents: [into, from] }) }))
      await forwardBranch(fullName, branch, commit.sha)
      return commit.sha
    },

    async ensurePullRequest(fullName, { head, base, title, body }) {
      checkRepo(fullName)
      if (!BRANCH.test(base) || !BRANCH.test(head)) throw new GithubError('Nom de branche invalide.', 400)
      const owner = fullName.split('/')[0]
      const q = new URLSearchParams({ state: 'open', head: `${owner}:${head}`, base })
      const open = await json<{ number: number; html_url: string }[]>(await call(`/repos/${fullName}/pulls?${q}`))
      if (open.length) return { number: open[0].number, url: open[0].html_url, created: false }
      const pr = await json<{ number: number; html_url: string }>(await call(`/repos/${fullName}/pulls`, { method: 'POST', body: JSON.stringify({ title, head, base, body }) }))
      return { number: pr.number, url: pr.html_url, created: true }
    },

    async mergePullRequest(fullName, n, { method, sha, title, message }) {
      checkRepo(fullName)
      if (!Number.isInteger(n) || n < 1) throw new GithubError('Pull request invalide.', 400)
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new GithubError('Commit invalide.', 400)
      const r = await json<{ sha: string }>(await call(`/repos/${fullName}/pulls/${n}/merge`, {
        method: 'PUT',
        body: JSON.stringify({ merge_method: method, sha, ...(title ? { commit_title: title } : {}), ...(message !== undefined ? { commit_message: message } : {}) }),
      }))
      return { sha: r.sha }
    },

    // Explique un « 404 Not Found » : GitHub repond pareil quand le template est invisible pour le jeton, quand il n'est pas marque
    // « template », ou quand le jeton n'a pas le droit de creer un depot chez ce proprietaire.
    async diagnoseTemplate(template, owner) {
      checkRepo(template)
      const res = await call(`/repos/${template}`)
      if (res.status === 404 || res.status === 403 || res.status === 401) {
        return `Le depot template « ${template} » n'est pas visible avec ce jeton : verifie son nom, et que le jeton y a acces (Repository access : ce depot ou « All repositories », permission Contents en lecture).`
      }
      if (!res.ok) return null
      const info = (await res.json()) as { is_template?: boolean; private?: boolean }
      if (info.is_template === false) {
        return `Le depot « ${template} » est lisible mais n'est PAS marque comme template : sur GitHub, ouvre ses Settings et coche « Template repository ».`
      }
      return `Le template « ${template} » est bien lisible et marque comme template : c'est la creation du nouveau depot${owner ? ` chez « ${owner} »` : ''} que GitHub refuse. Le jeton doit pouvoir creer des depots pour ce proprietaire : `
        + `jeton « fine-grained » → « Resource owner » = ${owner ? `« ${owner} »` : 'ton compte'} et permission Administration en ecriture ; si ca ne suffit pas, utilise un jeton classique (portee « repo »).`
    },

    async createFromTemplate({ template, branch, name, owner, description, isPrivate }) {
      checkRepo(template)
      if (branch && !BRANCH.test(branch)) throw new GithubError('Nom de branche invalide.', 400)
      // GitHub ne copie que la branche par defaut du template. Pour une autre branche : on copie toutes les branches,
      // on rend la branche voulue "par defaut" dans le NOUVEAU depot, puis on retire les autres branches de ce depot.
      const wanted = branch && branch !== (await getDefaultBranch(template)) ? branch : undefined
      const created = await json<{ full_name: string; html_url: string }>(await call(`/repos/${template}/generate`, {
        method: 'POST',
        body: JSON.stringify({ ...(owner ? { owner } : {}), name, description: description ?? '', private: isPrivate, include_all_branches: !!wanted }),
      }))
      const repo: CreatedRepo = { fullName: created.full_name, url: created.html_url }
      if (!wanted) return repo

      try {
        // Le depot est rempli de facon asynchrone : on attend que la branche existe.
        let branches: string[] = []
        for (let i = 0; i < 8; i++) {
          try { branches = await listBranches(repo.fullName) } catch { branches = [] }
          if (branches.includes(wanted)) break
          await sleep(1000)
        }
        if (!branches.includes(wanted)) throw new GithubError(`la branche « ${wanted} » n'existe pas dans le template`, 404)
        const patch = await call(`/repos/${repo.fullName}`, { method: 'PATCH', body: JSON.stringify({ default_branch: wanted }) })
        if (!patch.ok) throw await failure(patch)
        for (const other of branches.filter((b) => b !== wanted)) {
          await call(`/repos/${repo.fullName}/git/refs/heads/${enc(other)}`, { method: 'DELETE' }) // echec d'une suppression : sans gravite
        }
      } catch (e) {
        repo.warning = `Depot cree, mais la branche « ${wanted} » n'a pas pu devenir la branche principale : ${e instanceof GithubError ? e.message : 'erreur GitHub'}.`
      }
      return repo
    },
  }
}
