import { createHash } from 'node:crypto'
import { createGithubClient } from '../src/github.ts'

export interface FakeRepo { full_name: string; default_branch: string; is_template?: boolean; private?: boolean; branches: string[] }

const DEFAULT_REPOS: FakeRepo[] = [
  { full_name: 'acme/notes', default_branch: 'main', branches: ['main'] },
  { full_name: 'acme/roblox-template', default_branch: 'main', is_template: true, branches: ['main', 'v2', 'legacy'] },
  { full_name: 'acme/old-template', default_branch: 'master', is_template: true, private: true, branches: ['master'] },
]

// Faux GitHub avec un petit etat (depots, branches) : /user, /user/repos, branches, generate, PATCH, DELETE de branche.
export function fakeGithub(o: {
  login?: string
  userStatus?: number
  repos?: FakeRepo[]
  generate?: () => Response
  patchStatus?: number
  /** Nombre de listes de branches qui renvoient un depot encore vide apres generate (depot « pas pret »). */
  notReadyListings?: number
  /** Comparaisons base...tete (cle « depot base...tete »), pour l'apercu de fusion. */
  compare?: Record<string, { ahead_by: number; behind_by: number; commits: { sha: string; commit: { message: string } }[]; files: { filename: string; status: string; additions: number; deletions: number }[] }>
  /** Reponse forcee de la fusion d'une PR (405 : protegee...). */
  mergeStatus?: number
  /** Fichiers des depots, cle « depot:chemin ». */
  files?: Record<string, string>
  /** Donnees git d'un depot (cle « depot ») : le contenu de sa branche par defaut. Active les routes git (branches, arbres, blobs, commits). */
  git?: Record<string, Record<string, string>>
  /** Branches protegees (cle « depot:branche ») : GitHub refuse de les avancer. */
  protect?: string[]
} = {}) {
  const calls: { method: string; url: string; init: RequestInit }[] = []
  const repos = new Map<string, FakeRepo>((o.repos ?? DEFAULT_REPOS).map((r) => [r.full_name, { ...r, branches: [...r.branches] }]))
  let notReady = 0
  const pulls: { repo: string; number: number; url: string; open: boolean; head: string; base: string; title: string; body: string; merge: null | Record<string, unknown> }[] = []
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  // git minimal : un commit = une liste de fichiers ; les empreintes sont celles du contenu
  const sha = (s: string) => createHash('sha1').update(s).digest('hex')
  const blobs = new Map<string, string>()
  const trees = new Map<string, Record<string, string>>() // empreinte (arbre ou commit) -> chemin -> contenu
  const commits: { sha: string; message: string; parent: string | null; parents: string[] }[] = []
  const heads = new Map<string, string>() // « depot:branche » -> commit
  const addTree = (files: Record<string, string>) => { const id = sha(JSON.stringify(files)); trees.set(id, files); for (const f of Object.values(files)) blobs.set(sha(f), f); return id }
  const addCommit = (files: Record<string, string>, message: string, ...parents: string[]) => { const id = sha(`${commits.length}${message}`); addTree(files); trees.set(id, files); commits.push({ sha: id, message, parent: parents[0] ?? null, parents }); return id }
  for (const [repo, files] of Object.entries(o.git ?? {})) heads.set(`${repo}:${repos.get(repo)!.default_branch}`, addCommit(files, 'depart'))
  /** Un commit et tous ses ancetres. */
  const history = (id: string) => { const out = new Set<string>(), todo = [id]; for (let c = todo.pop(); c; c = todo.pop()) if (!out.has(c)) { out.add(c); todo.push(...commits.find((x) => x.sha === c)!.parents) } return out }
  const resolve = (repo: string, ref: string) => heads.get(`${repo}:${ref}`) ?? (commits.some((c) => c.sha === ref) ? ref : null)
  const only = (a: string, b: string) => { const skip = history(b), mine = history(a); return commits.filter((c) => mine.has(c.sha) && !skip.has(c.sha)) } // du plus ancien au plus recent
  const mergeBase = (a: string, b: string) => { const other = history(b), mine = history(a); return commits.filter((c) => mine.has(c.sha) && other.has(c.sha)).at(-1)!.sha }
  const changed = (from: Record<string, string>, to: Record<string, string>) => [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((p) => from[p] !== to[p])
  /** Comparaison calculee depuis les commits (depots declares dans `git`). */
  const gitCompare = (repo: string, spec: string) => {
    const [a, b] = spec.split('...').map((r) => resolve(repo, r))
    if (!a || !b) return null
    const ahead = only(b, a)
    return { ahead_by: ahead.length, behind_by: only(a, b).length, commits: ahead.map((c) => ({ sha: c.sha, commit: { message: c.message } })), files: changed(trees.get(mergeBase(a, b))!, trees.get(b)!).map((filename) => ({ filename, status: 'modified', additions: 1, deletions: 1 })) }
  }
  /** POST /merges : fusion fichier par fichier ; un fichier change des deux cotes est un conflit. */
  const gitMerge = (repo: string, body: { base: string; head: string; commit_message: string }) => {
    const base = heads.get(`${repo}:${body.base}`), head = resolve(repo, body.head)
    if (!base || !head) return json({ message: 'Not Found' }, 404)
    if (!only(head, base).length) return new Response(null, { status: 204 })
    const from = trees.get(mergeBase(base, head))!, ours = trees.get(base)!, theirs = trees.get(head)!, out = { ...ours }
    for (const p of changed(from, theirs)) {
      if (ours[p] !== from[p] && ours[p] !== theirs[p]) return json({ message: 'Merge conflict' }, 409)
      if (theirs[p] === undefined) delete out[p]; else out[p] = theirs[p]
    }
    const id = addCommit(out, body.commit_message, base, head)
    heads.set(`${repo}:${body.base}`, id)
    return json({ sha: id }, 201)
  }
  const gitRoute = (repo: string, rest: string, method: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : {}
    let g = /^ref\/heads\/(.+)$/.exec(rest)
    if (g) { const h = heads.get(`${repo}:${decodeURIComponent(g[1])}`); return h ? json({ object: { sha: h } }) : json({ message: 'Not Found' }, 404) }
    if (rest === 'refs' && method === 'POST') { heads.set(`${repo}:${body.ref.replace('refs/heads/', '')}`, body.sha); return json({}, 201) }
    g = /^refs\/heads\/(.+)$/.exec(rest)
    if (g && method === 'PATCH') {
      const key = `${repo}:${decodeURIComponent(g[1])}`
      if (o.protect?.includes(key)) return json({ message: 'Protected branch update failed for refs/heads/main.' }, 422)
      if (!history(body.sha).has(heads.get(key)!)) return json({ message: 'Update is not a fast forward' }, 422)
      heads.set(key, body.sha)
      return json({ object: { sha: body.sha } })
    }
    g = /^trees\/(\w+)$/.exec(rest)
    if (g) return json({ tree: Object.entries(trees.get(g[1])!).map(([path, text]) => ({ path, type: 'blob', sha: sha(text) })) })
    if (rest === 'trees') return json({ sha: addTree({ ...trees.get(body.base_tree), ...Object.fromEntries(body.tree.map((f: { path: string; content: string }) => [f.path, f.content])) }) }, 201)
    g = /^blobs\/(\w+)$/.exec(rest)
    if (g) return json({ content: Buffer.from(blobs.get(g[1])!).toString('base64') })
    g = /^commits\/(\w+)$/.exec(rest)
    if (g) return json({ tree: { sha: addTree(trees.get(g[1])!) } })
    if (rest === 'commits') return json({ sha: addCommit(trees.get(body.tree)!, body.message, ...body.parents) }, 201)
    return null
  }

  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    calls.push({ method, url, init })
    const u = new URL(url)
    const path = u.pathname

    if (path === '/user') return o.userStatus && o.userStatus !== 200 ? json({ message: 'Bad credentials' }, o.userStatus) : json({ login: o.login ?? 'acme' })
    if (path === '/user/repos') {
      if (u.searchParams.get('page') !== '1') return json([])
      return json([...repos.values()].map((r) => ({ full_name: r.full_name, default_branch: r.default_branch, is_template: !!r.is_template, private: !!r.private })))
    }
    let m = /^\/repos\/([^/]+\/[^/]+)\/compare\/(.+)$/.exec(path)
    if (m) {
      const spec = decodeURIComponent(m[2])
      const cmp = o.compare?.[`${m[1]} ${spec}`] ?? (o.git?.[m[1]] ? gitCompare(m[1], spec) : null)
      return cmp ? json(cmp) : json({ message: 'Not Found' }, 404)
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/merges$/.exec(path)
    if (m && o.git?.[m[1]]) return gitMerge(m[1], JSON.parse(init.body as string))
    m = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(path)
    if (m && method === 'GET') return json(pulls.filter((p) => p.repo === m![1] && p.open && `${m![1].split('/')[0]}:${p.head}` === u.searchParams.get('head') && p.base === u.searchParams.get('base')).map((p) => ({ number: p.number, html_url: p.url })))
    if (m && method === 'POST') {
      const body = JSON.parse(init.body as string) as { head: string; base: string; title: string; body: string }
      const pr = { repo: m[1], number: pulls.length + 1, url: `https://github.com/${m[1]}/pull/${pulls.length + 1}`, open: true, ...body, merge: null as null | Record<string, unknown> }
      pulls.push(pr)
      return json({ number: pr.number, html_url: pr.url }, 201)
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/.exec(path)
    if (m && method === 'PUT') {
      const pr = pulls.find((p) => p.repo === m![1] && p.number === Number(m![2]))
      if (!pr) return json({ message: 'Not Found' }, 404)
      if (o.mergeStatus && o.mergeStatus !== 200) return json({ message: 'Base branch was modified. Review and try the merge again.' }, o.mergeStatus)
      pr.merge = JSON.parse(init.body as string)
      pr.open = false
      return json({ merged: true, sha: 'f'.repeat(40) })
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/generate$/.exec(path)
    if (m && method === 'POST') {
      if (o.generate) return o.generate()
      const tpl = repos.get(m[1])
      if (!tpl) return json({ message: 'Not Found' }, 404)
      const body = JSON.parse(init.body as string)
      const full = `${body.owner ?? o.login ?? 'acme'}/${body.name}`
      repos.set(full, { full_name: full, default_branch: tpl.default_branch, private: body.private, branches: body.include_all_branches ? [...tpl.branches] : [tpl.default_branch] })
      notReady = o.notReadyListings ?? 0
      return json({ full_name: full, html_url: `https://github.com/${full}` }, 201)
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(path)
    if (m) {
      const f = o.files?.[`${m[1]}:${decodeURIComponent(m[2])}`]
      return f === undefined ? json({ message: 'Not Found' }, 404) : json({ type: 'file', encoding: 'base64', content: Buffer.from(f).toString('base64') })
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/branches$/.exec(path)
    if (m) {
      const r = repos.get(m[1])
      if (!r) return json({ message: 'Not Found' }, 404)
      if (notReady > 0) { notReady--; return json([]) }
      return json(r.branches.map((name) => ({ name })))
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/git\/(.+)$/.exec(path)
    const viaGit = m && o.git?.[m[1]] ? gitRoute(m[1], m[2], method, init) : null
    if (viaGit) return viaGit
    m = /^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/(.+)$/.exec(path)
    if (m && method === 'DELETE') {
      const r = repos.get(m[1])
      if (!r) return json({ message: 'Not Found' }, 404)
      r.branches = r.branches.filter((b) => b !== decodeURIComponent(m![2]))
      return new Response(null, { status: 204 })
    }
    m = /^\/repos\/([^/]+\/[^/]+)$/.exec(path)
    if (m) {
      const r = repos.get(m[1])
      if (!r) return json({ message: 'Not Found' }, 404)
      if (method === 'PATCH') {
        if (o.patchStatus && o.patchStatus !== 200) return json({ message: 'Resource not accessible by personal access token' }, o.patchStatus)
        r.default_branch = JSON.parse(init.body as string).default_branch
        return json({ default_branch: r.default_branch, is_template: !!r.is_template })
      }
      return json({ default_branch: r.default_branch, is_template: !!r.is_template })
    }
    return json({ message: 'Not Found' }, 404)
  }) as unknown as typeof fetch

  return {
    calls,
    repos,
    pulls,
    commits,
    /** Fichiers d'une branche (depots declares dans `git`) ; `push` y ajoute un commit, comme le ferait quelqu'un d'autre. */
    branch: (repo: string, name: string) => (heads.has(`${repo}:${name}`) ? trees.get(heads.get(`${repo}:${name}`)!)! : null),
    head: (repo: string, name: string) => heads.get(`${repo}:${name}`) ?? null,
    /** Nouvelle branche au niveau d'une autre, et fusion forcee (contenu `files` pose par-dessus) : ce que fait un agent dans la sienne. */
    fork: (repo: string, name: string, from: string) => { heads.set(`${repo}:${name}`, heads.get(`${repo}:${from}`)!) },
    mergeInto: (repo: string, name: string, from: string, files: Record<string, string>) => { const a = heads.get(`${repo}:${name}`)!, b = heads.get(`${repo}:${from}`)!; heads.set(`${repo}:${name}`, addCommit({ ...trees.get(a), ...trees.get(b), ...files }, `Merge ${from}`, a, b)) },
    push: (repo: string, name: string, files: Record<string, string>) => { const key = `${repo}:${name}`; heads.set(key, addCommit({ ...trees.get(heads.get(key)!), ...files }, 'autre', heads.get(key)!)) },
    githubFor: (token: string) => createGithubClient(token, fetchImpl, async () => {}),
    generateBody: () => JSON.parse(calls.find((c) => c.url.endsWith('/generate'))!.init.body as string) as Record<string, unknown>,
  }
}
