import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAgent } from '../src/agent.ts'
import { readWorkspace } from '../src/config.ts'
import { createGit, gitHandlers } from '../src/git.ts'
import type { JobContext } from '../src/jobs.ts'

const DAY = 86_400_000
const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-git-'))
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const ctx = (payload: unknown, events: string[] = []): JobContext => ({ jobId: 1, payload, signal: new AbortController().signal, event: (_l, t) => { events.push(t) } })
const commit = (cwd: string, file: string, msg = 'c') => { writeFileSync(join(cwd, file), msg); git(cwd, 'add', '.'); git(cwd, 'commit', '-q', '-m', msg) }

// Depot « distant » local (un depot nu) avec un premier commit sur main.
function remote() {
  const seed = tmp()
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'a.txt', 'un')
  const bare = join(tmp(), 'remote.git')
  git(seed, 'clone', '-q', '--bare', '.', bare)
  return bare
}

// allowUrl permissif : les tests clonent depuis un dossier local. Le filtre par defaut est teste a part.
function setup(workspace: string | null = tmp()) {
  const clock = { t: 1_000_000_000_000 }
  const g = createGit({ workspace: () => workspace, allowUrl: () => true, now: () => clock.t })
  return { ws: workspace, g, h: g.handlers, clock, wt: (project: string, branch: string) => join(workspace!, project, 'branches', branch.replace(/\//g, '+')) }
}
const rejects = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => { assert.match(e.message, re); return true })
type Prepared = { project: string; path: string; cloned: boolean; created: boolean; newBranch: boolean; branch: string; head: string }

test('un depot clone une fois, un dossier de travail par branche, reutilise ensuite', async () => {
  const bare = remote()
  const { ws, h, wt } = setup()
  const events: string[] = []

  const a = await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: 'feature/ia' }, events)) as Prepared
  assert.deepEqual([a.cloned, a.created, a.newBranch], [true, true, true])
  assert.equal(a.path, 'jeu/branches/feature+ia')
  assert.equal(a.branch, 'feature/ia')
  assert.ok(existsSync(join(wt('jeu', 'feature/ia'), 'a.txt')))
  assert.equal(git(join(ws!, 'jeu', 'repo'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'clone principal en HEAD detache')

  commit(wt('jeu', 'feature/ia'), 'b.txt', 'deux')
  const pushed = await h['git.push'](ctx({ project: 'jeu', branch: 'feature/ia' })) as { pushed: string }
  assert.equal(pushed.pushed, 'feature/ia')
  assert.match(git(bare, 'branch', '--list'), /feature\/ia/)
  const st = await h['git.status'](ctx({ project: 'jeu', branch: 'feature/ia' })) as { ahead: number; dirtyFiles: number; behind: number }
  assert.deepEqual([st.ahead, st.behind, st.dirtyFiles], [0, 0, 0])

  // meme branche : on reutilise simplement le dossier (pas de nouveau clone ni de nouveau dossier)
  const again = await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: 'feature/ia' })) as Prepared
  assert.deepEqual([again.cloned, again.created, again.newBranch], [false, false, false])

  // autre branche : un 2e dossier, depuis le meme clone
  const other = await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: 'correctif' })) as Prepared
  assert.deepEqual([other.cloned, other.created, other.newBranch], [false, true, true])
  assert.ok(existsSync(wt('jeu', 'correctif')) && existsSync(wt('jeu', 'feature/ia')))
  assert.equal(git(join(ws!, 'jeu', 'repo'), 'worktree', 'list').split('\n').length, 3)
  assert.ok(!existsSync(join(wt('jeu', 'correctif'), 'b.txt')), 'chaque branche a son contenu')
  assert.ok(events.some((e) => e.startsWith('git clone')), 'la sortie de git est remontee en evenements')
})

test('branche deja sur le depot : suivie ; pull en fast-forward ; branche non poussee : rien a tirer', async () => {
  const bare = remote()
  const { g, h, wt } = setup()
  const other = tmp()
  git(other, 'clone', '-q', bare, 'x')
  const x = join(other, 'x')
  commit(x, 'dist.txt', 'distant'); git(x, 'push', '-q', 'origin', 'HEAD:dev')

  const d = await h['git.prepare'](ctx({ project: 'p', url: bare, branch: 'dev' })) as Prepared
  assert.deepEqual([d.created, d.newBranch], [true, false])
  assert.ok(existsSync(join(wt('p', 'dev'), 'dist.txt')))
  assert.equal(git(wt('p', 'dev'), 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/dev')

  commit(x, 'dist2.txt', 'suite'); git(x, 'push', '-q', 'origin', 'HEAD:dev')
  await h['git.pull'](ctx({ project: 'p', branch: 'dev' }))
  assert.ok(existsSync(join(wt('p', 'dev'), 'dist2.txt')), 'le pull recupere les nouveaux commits')
  await h['git.prepare'](ctx({ project: 'p', url: bare, branch: 'nouvelle', base: 'dev' }))
  const pulled = await h['git.pull'](ctx({ project: 'p', branch: 'nouvelle' })) as { pulled: boolean }
  assert.equal(pulled.pulled, false)
  assert.ok(existsSync(join(wt('p', 'nouvelle'), 'dist.txt')), 'creee depuis la branche de depart demandee')
  assert.equal(g.registry()[0].branches.length, 2)
})

test('pull : fast-forward uniquement, aucun conflit laisse en plan', async () => {
  const bare = remote()
  const { h, wt } = setup()
  const other = tmp()
  git(other, 'clone', '-q', bare, 'x')
  const x = join(other, 'x')
  await h['git.prepare'](ctx({ project: 'r', url: bare, branch: 'feat' }))
  commit(wt('r', 'feat'), 'local.txt', 'l')
  await h['git.push'](ctx({ project: 'r', branch: 'feat' }))
  git(x, 'fetch', '-q'); git(x, 'checkout', '-q', 'feat'); commit(x, 'distant.txt', 'd'); git(x, 'push', '-q')
  commit(wt('r', 'feat'), 'local2.txt', 'l2') // divergence
  await rejects(h['git.pull'](ctx({ project: 'r', branch: 'feat' })), /git pull a echoue/)
  assert.equal(git(wt('r', 'feat'), 'status', '--porcelain'), '')
})

test('la branche principale est protegee ; un projet reste lie a son depot', async () => {
  const bare = remote()
  const { h } = setup()
  await rejects(h['git.prepare'](ctx({ project: 'p', url: bare, branch: 'main' })), /jamais directement/)
  await rejects(h['git.prepare'](ctx({ project: 'p2', url: bare, branch: 'master' })), /jamais directement/)
  await h['git.prepare'](ctx({ project: 'q', url: bare, branch: 'feat' }))
  await rejects(h['git.prepare'](ctx({ project: 'q', url: remote(), branch: 'feat2' })), /autre depot/)
  await rejects(h['git.prepare'](ctx({ project: 'q', url: bare, branch: 'x', base: 'inexistante' })), /depart introuvable/)
  await rejects(h['git.push'](ctx({ project: 'q', branch: 'main' })), /introuvable|refuse/)
  await rejects(h['git.status'](ctx({ project: 'q', branch: 'jamais-prepare' })), /git.prepare/)
  await rejects(h['git.prepare'](ctx({ project: 'z', url: join(tmp(), 'absent'), branch: 'b' })), /git clone a echoue/)
})

test('espace de travail : obligatoire, et jamais de sortie du dossier', async () => {
  const bare = remote()
  const none = setup(null)
  await rejects(none.h['git.prepare'](ctx({ project: 'a', url: bare, branch: 'b' })), /Espace de travail non configure/)

  const { ws, h } = setup()
  for (const project of ['../evil', 'a/b', '..', '.', '.hidden', 'a b', 'a\\b', '', 'x'.repeat(65), 'nom.', 'con', 'NUL.txt']) {
    await rejects(h['git.prepare'](ctx({ project, url: bare, branch: 'b' })), /Nom de projet invalide|manquant/)
    await rejects(h['git.status'](ctx({ project, branch: 'b' })), /Nom de projet invalide|manquant/)
  }
  assert.ok(!existsSync(join(ws!, '..', 'evil')))

  await h['git.prepare'](ctx({ project: 'ok', url: bare, branch: 'b' }))
  // un lien symbolique qui pointe hors de l'espace de travail est refuse (si le systeme autorise d'en creer)
  const outside = tmp(); git(outside, 'init', '-q')
  try {
    symlinkSync(outside, join(ws!, 'ok', 'branches', 'piege'), 'junction')
    await rejects(h['git.status'](ctx({ project: 'ok', branch: 'piege' })), /sort de l'espace|git.prepare/)
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e }
})

test('arguments hostiles : URL, branches, jetons', async () => {
  const strict = gitHandlers({ workspace: () => tmp() }) // filtre d'URL par defaut
  const url = (u: string) => strict['git.prepare'](ctx({ project: 'a', url: u, branch: 'b' }))
  for (const u of ['--upload-pack=calc', '-oProxyCommand=x', 'ext::sh -c touch pwned', 'file:///etc/passwd', '/tmp/depot', 'C:/depot', 'http://github.com/a/b', 'https://user:pass@github.com/a/b', 'https://github.com/a b', 'git://github.com/a/b', 'ftp://x/y']) {
    await rejects(url(u), /Adresse de depot refusee/)
  }
  const { h, wt } = setup()
  const bare = remote()
  await h['git.prepare'](ctx({ project: 'r', url: bare, branch: 'ok' }))
  for (const name of ['--help', '-x', 'a..b', 'a//b', 'fin/', 'x.lock', 'a b', 'a@{1}', 'a;rm', '$(id)', '`id`', 'a+b', '.cache/x', 'x'.repeat(101), 'con', 'a/nul']) {
    await rejects(h['git.prepare'](ctx({ project: 'r', url: bare, branch: name })), /Nom de branche invalide/)
    await rejects(h['git.pull'](ctx({ project: 'r', branch: name })), /Nom de branche invalide/)
  }
  await rejects(h['git.prepare'](ctx({ project: 'r', url: bare, branch: 'ok2', base: '--orphan' })), /Nom de branche invalide/)
  await rejects(h['git.push'](ctx({ project: 'r', branch: '--force' })), /Nom de branche invalide/)
  await rejects(h['git.pull'](ctx({ project: 'r', branch: 'ok', token: 'court' })), /Jeton invalide/)
  await rejects(h['git.pull'](ctx({ project: 'r', branch: 'ok', token: 'abc def ghi jkl' })), /Jeton invalide/)
  await rejects(h['git.pull'](ctx({ project: 'r', branch: 'ok', token: 42 })), /invalide/)
  assert.equal(git(wt('r', 'ok'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'ok', 'rien n\'a ete execute')
})

test('le jeton n\'apparait jamais dans les erreurs ni dans les evenements', async () => {
  const secret = 'ghp_SECRET1234567890abcdef'
  const ws = tmp()
  const h = gitHandlers({ workspace: () => ws }) // filtre par defaut : https
  const events: string[] = []
  try {
    await h['git.prepare'](ctx({ project: 'p', url: 'https://127.0.0.1:1/x/y', branch: 'b', token: secret }, events))
    assert.fail('doit echouer')
  } catch (e) {
    assert.ok(!(e as Error).message.includes(secret))
    assert.ok(!(e as Error).message.includes(Buffer.from(`x-access-token:${secret}`).toString('base64')))
  }
  assert.ok(!events.join('\n').includes(secret))
  const cfg = join(ws, 'p', 'repo', '.git', 'config')
  assert.ok(!existsSync(cfg) || !readFileSync(cfg, 'utf8').includes(secret))
})

test('annulation : la commande git est interrompue', async () => {
  const h = gitHandlers({ workspace: () => tmp(), allowUrl: () => true })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(h['git.prepare']({ jobId: 1, payload: { project: 'z', url: remote(), branch: 'b' }, signal: ac.signal, event: () => {} }), /annulee/)
})

test('nettoyage a 3 jours : supprime ce qui est propre et pousse, garde tout le reste', async () => {
  const bare = remote()
  const { ws, g, h, clock, wt } = setup()
  const T0 = clock.t
  for (const b of ['propre', 'modifie', 'nonpousse']) await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: b }))
  for (const b of ['propre', 'modifie', 'nonpousse']) { commit(wt('jeu', b), `${b}.txt`, b); await h['git.push'](ctx({ project: 'jeu', branch: b })) }
  writeFileSync(join(wt('jeu', 'modifie'), 'wip.txt'), 'travail en cours') // fichier non enregistre
  commit(wt('jeu', 'nonpousse'), 'encore.txt', 'local seulement') // commit non pousse
  assert.deepEqual((await g.sweep()), { removed: [], kept: [] }, 'rien d\'ancien : rien a faire')

  clock.t = T0 + 2 * DAY
  assert.deepEqual((await g.sweep()).removed, [], '2 jours : trop tot')

  clock.t = T0 + 4 * DAY
  const r = await g.sweep()
  assert.deepEqual(r.removed, ['jeu/propre'])
  assert.deepEqual(r.kept.map((k) => [k.item, k.reason]).sort(), [['jeu/modifie', 'modifications non enregistrees'], ['jeu/nonpousse', 'commits non pousses']])
  assert.ok(!existsSync(wt('jeu', 'propre')))
  assert.ok(existsSync(join(wt('jeu', 'modifie'), 'wip.txt')) && existsSync(wt('jeu', 'nonpousse')), 'rien n\'est perdu')
  assert.ok(existsSync(join(ws!, 'jeu', 'repo')), 'le clone principal reste tant qu\'il y a des dossiers de travail')

  // une fois le travail sauvegarde (commit + push), le nettoyage suivant peut tout retirer, clone principal compris
  git(wt('jeu', 'modifie'), 'add', '.'); git(wt('jeu', 'modifie'), 'commit', '-q', '-m', 'wip')
  await h['git.push'](ctx({ project: 'jeu', branch: 'modifie' }))
  await h['git.push'](ctx({ project: 'jeu', branch: 'nonpousse' }))
  clock.t = T0 + 8 * DAY
  const last = await g.sweep()
  assert.deepEqual(last.removed.sort(), ['jeu', 'jeu/modifie', 'jeu/nonpousse'])
  assert.ok(!existsSync(join(ws!, 'jeu')))
  assert.deepEqual(g.registry(), [])

  // et le tout se recree a la demande, avec le travail pousse
  const back = await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: 'nonpousse' })) as Prepared
  assert.deepEqual([back.cloned, back.created, back.newBranch], [true, true, false])
  assert.ok(existsSync(join(wt('jeu', 'nonpousse'), 'encore.txt')))
})

test('nettoyage : l\'usage repousse l\'echeance, un dossier supprime a la main est oublie, tache dediee', async () => {
  const bare = remote()
  const { g, h, clock, wt } = setup()
  const T0 = clock.t
  await h['git.prepare'](ctx({ project: 'a', url: bare, branch: 'actif' }))
  await h['git.prepare'](ctx({ project: 'a', url: bare, branch: 'oublie' }))
  clock.t = T0 + 2.5 * DAY
  await h['git.status'](ctx({ project: 'a', branch: 'actif' })) // utilise : l'echeance repart
  clock.t = T0 + 4 * DAY
  assert.deepEqual((await g.sweep()).removed, ['a/oublie'], 'seule la branche inutilisee part, le projet reste')
  assert.ok(existsSync(wt('a', 'actif')))

  const { rmSync } = await import('node:fs')
  rmSync(wt('a', 'actif'), { recursive: true, force: true })
  const viaJob = await h['git.cleanup'](ctx({ maxAgeDays: 0 })) as { removed: string[]; kept: unknown[] }
  assert.deepEqual(viaJob.removed, ['a'], 'plus aucun dossier : le clone principal part aussi')
  assert.deepEqual(g.registry(), [])
})

test('espace de travail : reglage depuis l\'agent, ecrit dans .env sans toucher au reste', () => {
  const dir = tmp()
  const envPath = join(dir, '.env')
  writeFileSync(envPath, 'RPM_HOST_URL=http://x\nRPM_WORKER_TOKEN=rpmw_' + 'a'.repeat(43) + '\n')
  const agent = createAgent({ envPath, version: 't', info: {} })
  assert.equal(agent.snapshot().workspace, null)
  assert.equal(agent.setWorkspace('relatif/dossier').ok, false)
  assert.equal(agent.setWorkspace('C:/').ok, false)
  assert.equal(agent.setWorkspace('/').ok, false)
  const target = join(dir, 'espace')
  assert.equal(agent.setWorkspace(target).ok, true)
  assert.ok(existsSync(target), 'le dossier est cree')
  assert.equal(readWorkspace(envPath), target)
  assert.equal(agent.snapshot().workspace, target)
  assert.match(readFileSync(envPath, 'utf8'), /RPM_HOST_URL=http:\/\/x/)
  assert.equal(readFileSync(envPath, 'utf8').match(/RPM_WORKSPACE_DIR/g)!.length, 1)
  assert.equal(agent.setWorkspace(join(dir, 'autre')).ok, true)
  assert.equal(readFileSync(envPath, 'utf8').match(/RPM_WORKSPACE_DIR/g)!.length, 1, 'remplace, ne duplique pas')
  assert.equal(agent.setWorkspace('').ok, true)
  assert.equal(readWorkspace(envPath), null)
})

// --- ateliers, copie en lecture seule, protections imbriquees ----------------------------------------------------------------------

test('projectPaths : noms valides avant tout chemin (rien n\'est cree hors de l\'espace de travail)', () => {
  const { ws, g } = setup()
  const parent = join(ws!, '..')
  for (const [project, branch] of [['../evil', 'b'], ['a/b', 'b'], ['..', 'b'], ['ok', '--force'], ['ok', 'a..b'], ['ok', '../x'], ['', 'b'], ['con', 'b']]) {
    assert.throws(() => g.projectPaths(project, branch), /invalide|manquant/, `${project} ${branch}`)
  }
  assert.ok(!existsSync(join(parent, 'evil')))
  const p = g.projectPaths('jeu', 'ai/chat-3')
  assert.equal(p.repo, join(realpathSync(ws!), 'jeu', 'repo'))
  assert.equal(p.worktree, join(realpathSync(ws!), 'jeu', 'branches', 'ai+chat-3'))
})

test('atelier : identifiant de chat verifie, depot de maquette filtre comme les autres URL, nettoyage par anciennete', async () => {
  const ws = tmp()
  const clock = { t: 1_000_000_000_000 }
  const g = createGit({ workspace: () => ws, now: () => clock.t }) // filtre d'URL PAR DEFAUT (https / ssh)
  const c = ctx({})
  for (const bad of [0, -1, 1.5, NaN, 1e12, '1' as unknown as number]) assert.throws(() => g.atelierPath(bad), /chat invalide/)
  await rejects(g.ensureAtelier(1, { url: 'file:///etc/passwd' }, c), /Adresse du depot de maquette refusee/)
  await rejects(g.ensureAtelier(1, { url: '--upload-pack=x' }, c), /refusee/)
  await rejects(g.ensureAtelier(1, { url: 'https://github.com/a/b', base: '--orphan' }, c), /Nom de branche invalide/)
  assert.ok(!existsSync(g.atelierPath(1)) || readdirSync(g.atelierPath(1)).length === 0, 'un refus ne laisse pas de dossier rempli')

  // ateliers vides (sans kit) : conserves 30 jours, puis nettoyes ; l'usage repousse l'echeance
  await g.ensureAtelier(1, null, c)
  await g.ensureAtelier(2, null, c)
  clock.t += 20 * 86_400_000
  await g.ensureAtelier(2, null, c) // reutilise : touche
  clock.t += 15 * 86_400_000
  assert.deepEqual(g.sweepAteliers(), [1], '35 jours sans usage : nettoye ; 15 jours : conserve')
  assert.ok(!existsSync(g.atelierPath(1)) && existsSync(g.atelierPath(2)))
  assert.deepEqual(g.sweepAteliers(), [], 'rien de plus')
  await g.withAtelier(2, async () => { assert.deepEqual(g.sweepAteliers(-1), [], 'un atelier en cours d\'utilisation n\'est jamais nettoye') })
  assert.deepEqual(g.sweepAteliers(-1), [2])
})

test('la protection « en cours d\'utilisation » s\'imbrique (git.prepare dans une tache deja protegee)', async () => {
  const bare = remote()
  const { g, h } = setup()
  await h['git.prepare'](ctx({ project: 'p', url: bare, branch: 'b' }))
  const state = { stillBusy: false, removed: [] as string[] }
  await g.withProject('p', async () => {
    await h['git.status'](ctx({ project: 'p', branch: 'b' })) // appelle withProject('p') a son tour, puis le libere
    state.removed = (await g.sweep(0)).removed // encore dans la tache externe : rien ne doit etre nettoye
  })
  assert.deepEqual(state.removed, [])
  assert.deepEqual((await g.sweep(0)).removed.sort(), ['p', 'p/b'], 'une fois la tache finie, le nettoyage a de nouveau la main')
})

test('copie de reference verrouillee (construction de DEVELOP) : main a jour et sa revision ; aucune autre operation du projet pendant `fn`', async () => {
  const bare = remote()
  const { g } = setup()
  const c = ctx({})
  const order: string[] = []
  let release!: () => void
  const held = new Promise<void>((r) => { release = r })
  const build = g.withReference('jeu', bare, c, async (r) => {
    order.push(`build ${r.defaultBranch} ${r.commit.length}`)
    assert.equal(readFileSync(join(r.path, 'a.txt'), 'utf8'), 'un')
    await held
    order.push('build fini')
    return r.commit
  })
  await new Promise((r) => setTimeout(r, 300)) // la construction tient le verrou
  const other = g.reference('jeu', bare, c).then(() => { order.push('reference') })
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(order, ['build main 40'], 'la copie de reference attend la fin de la construction')
  release()
  assert.match(await build, /^[0-9a-f]{40}$/)
  await other
  assert.deepEqual(order, ['build main 40', 'build fini', 'reference'])
})

test('copie de reference : branche principale a jour, remise a zero, dossier reserve d\'avance accepte', async () => {
  const bare = remote()
  const { ws, g } = setup()
  const c = ctx({})
  const paths = g.projectPaths('jeu', 'ai/chat-1')
  mkdirSync(paths.repo, { recursive: true }) // reserve d'avance (l'IA doit pouvoir y lire des l'ouverture)
  const ref = await g.reference('jeu', bare, c)
  assert.equal(ref.path, paths.repo)
  assert.equal(ref.cloned, true)
  assert.equal(ref.defaultBranch, 'main')
  assert.equal(readFileSync(join(ref.path, 'a.txt'), 'utf8'), 'un')

  // quelqu'un pousse sur main : le prochain appel recupere
  const other = tmp()
  git(other, 'clone', '-q', bare, 'x')
  commit(join(other, 'x'), 'b.txt', 'deux'); git(join(other, 'x'), 'push', '-q')
  const again = await g.reference('jeu', bare, c)
  assert.equal(again.cloned, false)
  assert.ok(existsSync(join(ref.path, 'b.txt')), 'a jour')

  // modifications de l'IA : detectees puis restaurees
  writeFileSync(join(ref.path, 'a.txt'), 'modifie'); writeFileSync(join(ref.path, 'intrus.txt'), 'x')
  assert.equal(await g.cleanReference('jeu', c), 2)
  assert.equal(readFileSync(join(ref.path, 'a.txt'), 'utf8'), 'un')
  assert.ok(!existsSync(join(ref.path, 'intrus.txt')))
  assert.equal(await g.cleanReference('jeu', c), 0)
  assert.equal(await g.cleanReference('inconnu', c), 0, 'pas de clone : rien a restaurer')
  void ws
})

test('emplacement : createPlace du template sur la branche principale, commit et push ; puis suppression', async () => {
  // depot « template » : un script createPlace (ici en Node, sans sh) qui copie places/PLACE_NAME en places/<nom>
  const seed = tmp()
  git(seed, 'init', '-q', '-b', 'main')
  mkdirSync(join(seed, 'places', 'PLACE_NAME'), { recursive: true })
  writeFileSync(join(seed, 'places', 'PLACE_NAME', 'PLACE_NAME.project.json'), '{"name":"PLACE_NAME","servePort":-9999}')
  writeFileSync(join(seed, 'create.js'), `const fs = require('fs'); const [n, port] = process.argv.slice(2); fs.mkdirSync('places/' + n, { recursive: true });
fs.writeFileSync('places/' + n + '/' + n + '.project.json', fs.readFileSync('places/PLACE_NAME/PLACE_NAME.project.json', 'utf8').replace(/PLACE_NAME/g, n).replace('-9999', port))`)
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 't', scripts: { createPlace: 'node create.js' } }))
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'template')
  const bare = join(tmp(), 'remote.git')
  git(seed, 'clone', '-q', '--bare', '.', bare)
  const { h } = setup()
  const events: string[] = []

  const added = await h['git.slot'](ctx({ project: 'jeu', url: bare, action: 'add', name: 'lobby', port: 8100 }, events)) as { branch: string; message: string }
  assert.deepEqual([added.branch, added.message], ['main', 'feat(lobby): Added place lobby to the project'])
  assert.equal(git(bare, 'log', '-1', '--format=%s', 'main'), 'feat(lobby): Added place lobby to the project')
  assert.equal(git(bare, 'show', 'main:places/lobby/lobby.project.json'), '{"name":"lobby","servePort":8100}', 'le script du template, avec le nom et le port')
  await rejects(h['git.slot'](ctx({ project: 'jeu', url: bare, action: 'add', name: 'lobby', port: 8101 })), /places\/lobby existe deja/)

  const removed = await h['git.slot'](ctx({ project: 'jeu', url: bare, action: 'remove', name: 'lobby', port: 8100 })) as { message: string }
  assert.equal(removed.message, 'feat(lobby): Removed place lobby from the project')
  assert.equal(git(bare, 'log', '-1', '--format=%s', 'main'), 'feat(lobby): Removed place lobby from the project')
  assert.throws(() => git(bare, 'show', 'main:places/lobby/lobby.project.json'))
  await rejects(h['git.slot'](ctx({ project: 'jeu', url: bare, action: 'add', name: 'common', port: 8100 })), /Nom d'emplacement invalide/)
  await rejects(h['git.slot'](ctx({ project: 'jeu', url: bare, action: 'add', name: 'a b', port: 8100 })), /Nom d'emplacement invalide/)
})

// Fait avancer main sur le depot distant (comme un autre chat fusionne) : clone temporaire, commit, push.
function advanceMain(bare: string, file: string, content: string) {
  const c = tmp()
  git(c, 'clone', '-q', bare, '.')
  commit(c, file, content)
  git(c, 'push', '-q', 'origin', 'main')
}
type Synced = { base: string | null; upToDate: boolean; merged: boolean; conflicts: string[]; inProgress: boolean; behind?: number }

test('syncMain : branche a jour, puis fusion de main sans conflit ; main n\'est jamais modifiee', async () => {
  const bare = remote()
  const { h, wt } = setup()
  await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: 'ai/x' }))
  const dir = wt('jeu', 'ai/x')
  commit(dir, 'b.txt', 'branche')
  const same = await h['git.syncMain'](ctx({ project: 'jeu', branch: 'ai/x' })) as Synced
  assert.deepEqual([same.upToDate, same.merged, same.inProgress, same.base], [true, false, false, 'main'])

  advanceMain(bare, 'c.txt', 'main')
  const mainBefore = git(bare, 'rev-parse', 'main')
  const r = await h['git.syncMain'](ctx({ project: 'jeu', branch: 'ai/x' })) as Synced
  assert.deepEqual([r.upToDate, r.merged, r.inProgress, r.behind], [false, true, false, 1])
  assert.ok(existsSync(join(dir, 'c.txt')) && existsSync(join(dir, 'b.txt')))
  assert.match(git(dir, 'log', '-1', '--format=%s'), /^Merge main into ai\/x$/)
  assert.equal(git(bare, 'rev-parse', 'main'), mainBefore, 'main intacte')
})

test('syncMain : conflit laisse en cours ; finishMerge commite s\'il est resolu, annule sinon (jamais de marqueur commite)', async () => {
  const bare = remote()
  const { h, g, wt } = setup()
  await h['git.prepare'](ctx({ project: 'jeu', url: bare, branch: 'ai/y' }))
  const dir = wt('jeu', 'ai/y')
  commit(dir, 'a.txt', 'version branche')
  advanceMain(bare, 'a.txt', 'version main')

  // modifications non commitees : refus
  writeFileSync(join(dir, 'tmp.txt'), 'x')
  await rejects(h['git.syncMain'](ctx({ project: 'jeu', branch: 'ai/y' })), /commitees/)
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'tmp')

  const r = await h['git.syncMain'](ctx({ project: 'jeu', branch: 'ai/y' })) as Synced
  assert.deepEqual([r.inProgress, r.merged, r.conflicts], [true, false, ['a.txt']])
  assert.match(readFileSync(join(dir, 'a.txt'), 'utf8'), /<<<<<<< /)
  // un second appel ne relance rien : il redit ce qui reste a resoudre
  assert.deepEqual((await h['git.syncMain'](ctx({ project: 'jeu', branch: 'ai/y' })) as Synced).conflicts, ['a.txt'])

  // fin de tour sans resolution : annulee, la branche revient a son etat
  const head = git(dir, 'rev-parse', 'HEAD')
  assert.deepEqual(await g.finishMerge('jeu', 'ai/y', { signal: new AbortController().signal, event: () => {} }), { state: 'aborted', files: ['a.txt'] })
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'version branche')

  // nouvelle tentative, conflit resolu (sans « git add ») : la fin de tour termine la fusion
  await h['git.syncMain'](ctx({ project: 'jeu', branch: 'ai/y' }))
  writeFileSync(join(dir, 'a.txt'), 'version branche + main')
  assert.deepEqual(await g.finishMerge('jeu', 'ai/y', { signal: new AbortController().signal, event: () => {} }), { state: 'committed', files: ['a.txt'] })
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD..origin/main'), '0', 'main est contenue dans la branche')
  assert.equal(git(dir, 'status', '--porcelain'), '')
  assert.deepEqual(await g.finishMerge('jeu', 'ai/y', { signal: new AbortController().signal, event: () => {} }), { state: 'none', files: [] })
})

test('copie de reference sur une autre branche (publication du balancing) : le temps de `fn`, puis retour sur main ; branche absente refusee', async () => {
  const bare = remote()
  const { g } = setup()
  const c = ctx({})
  const other = join(tmp(), 'autre')
  git(bare, 'clone', '-q', '.', other)
  git(other, 'checkout', '-q', '-b', 'balancing')
  commit(other, 'a.txt', 'regle')
  git(other, 'push', '-q', bare, 'balancing')
  const read = (r: { path: string; defaultBranch: string }) => Promise.resolve(`${r.defaultBranch} ${readFileSync(join(r.path, 'a.txt'), 'utf8')}`)
  assert.equal(await g.withReference('jeu', bare, c, read, null, 'balancing'), 'main regle')
  assert.equal(readFileSync(join(g.projectPaths('jeu', 'x').repo, 'a.txt'), 'utf8'), 'un', 'les agents retrouvent la branche principale')
  await assert.rejects(g.withReference('jeu', bare, c, () => Promise.reject(new Error('compilation')), null, 'balancing'), /compilation/)
  assert.equal(readFileSync(join(g.projectPaths('jeu', 'x').repo, 'a.txt'), 'utf8'), 'un', 'meme apres un echec')
  await assert.rejects(g.withReference('jeu', bare, c, read, null, 'absente'), /La branche « absente » n'existe pas dans le depot/)
  await assert.rejects(g.withReference('jeu', bare, c, read, null, '--force'), /Nom de branche invalide/)
})

test('conflits du balancing : la branche du chat part de balancing, la branche principale y est fusionnee, le resultat contient les deux', async () => {
  const bare = remote()
  const { g, h, wt } = setup()
  const c = ctx({})
  const other = join(tmp(), 'autre')
  git(bare, 'clone', '-q', '.', other)
  git(other, 'checkout', '-q', '-b', 'balancing')
  commit(other, 'a.txt', 'regle')
  git(other, 'push', '-q', bare, 'balancing')
  git(other, 'checkout', '-q', 'main')
  commit(other, 'a.txt', 'structure')
  git(other, 'push', '-q', bare, 'main')
  const p = { project: 'jeu', url: bare, branch: 'ai/chat-1', base: 'balancing' }
  await h['git.prepare']({ ...c, payload: p })
  const dir = wt('jeu', 'ai/chat-1')
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'regle')
  const r = await h['git.syncMain']({ ...c, payload: p }) as { conflicts: string[] }
  assert.deepEqual(r.conflicts, ['a.txt'])
  commit(dir, 'a.txt', 'structure reglee')
  await h['git.push']({ ...c, payload: p })
  for (const b of ['balancing', 'main']) assert.equal(git(bare, 'rev-list', '--count', `ai/chat-1..${b}`), '0', `contient tout ${b}`)
  assert.ok(g)
})
