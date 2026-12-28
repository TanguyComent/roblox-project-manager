// Routes du tableur de balancing (voir balancing.ts) : la page, et les appels JSON de public/balancing.js (jeton CSRF dans X-CSRF).
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { BALANCING_BRANCH, createBalancingBranch, openSheet, saveSheet } from './balancing.ts'
import { BalancingError, readEdits } from './balancing-edit.ts'
import { lastPublish, publishPayload, publishTargets, type PublishReply } from './balancing-publish.ts'
import { applyResolution, checkOf, checkPayload, lastLine, pullMain, pushMain, resolvePrompt, syncState } from './balancing-sync.ts'
import { balancingPage } from './balancing-views.ts'
import type { StartChat } from './chat-routes.ts'
import type { Db } from './db.ts'
import { getToken } from './github-connection.ts'
import type { GithubClient, GithubFactory } from './github.ts'
import { buildableSlots, buildPayload } from './place-build.ts'
import { getProject, type Project } from './projects.ts'
import type { WorkerHub } from './worker-hub.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>
interface Ctx {
  db: Db
  hub: WorkerHub
  startChat: StartChat
  html: (c: Context, body: string) => Response
  csrfOk: (c: Context, given: string) => boolean
  githubFor: GithubFactory
  requireFull: (c: Context) => Auth | Response
}

export function balancingRoutes(app: Hono<Env>, { db, hub, startChat, html, csrfOk, githubFor, requireFull }: Ctx) {
  const open = (c: Context): { a: Auth; project: Project } | Response => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const project = getProject(db, a.user.id, Number(c.req.param('id')))
    return project ? { a, project } : c.text('Projet introuvable', 404)
  }
  const at = '/projects/:id{[0-9]+}/balancing'

  app.get(at, (c) => {
    const g = open(c)
    return g instanceof Response ? g : html(c, balancingPage({ email: g.a.user.email, csrf: g.a.session.csrf, project: g.project }))
  })

  const json = async (c: Context, post: boolean, run: (g: { a: Auth; project: Project }, body: Record<string, unknown>) => object | Promise<object>) => {
    const g = open(c)
    if (g instanceof Response) return g
    if (post && !csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    c.header('Cache-Control', 'no-store')
    let body: Record<string, unknown> = {}
    if (post) { try { const b = (await c.req.json()) as unknown; if (b && typeof b === 'object') body = b as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) } }
    try { return c.json(await run(g, body)) } catch (e) {
      if (e instanceof BalancingError) return c.json({ error: e.message }, e.status)
      throw e
    }
  }

  const call = (c: Context, post: boolean, run: (gh: GithubClient, repo: string, body: Record<string, unknown>, g: { a: Auth; project: Project }) => Promise<object>) => json(c, post, ({ a, project }, body) => {
    if (!project.github_repo) throw new BalancingError("Ce projet n'a pas de depot GitHub : le tableur lit et modifie le code du jeu.", 400)
    const token = getToken(db, a.user.id)
    if (!token) throw new BalancingError('Connecte ton compte GitHub (page Compte) pour ouvrir le tableur.', 400)
    return run(githubFor(token), project.github_repo, body, { a, project })
  })

  app.get(`${at}/sheet`, (c) => call(c, false, openSheet))
  app.post(`${at}/branch`, (c) => call(c, true, async (gh, repo) => { await createBalancingBranch(gh, repo); return openSheet(gh, repo) }))
  // { edits, message? } ; { recalc: true } sans modification : seulement recalculer les formules
  app.post(`${at}/save`, (c) => call(c, true, (gh, repo, b) =>
    saveSheet(gh, repo, b.recalc === true && !(Array.isArray(b.edits) && b.edits.length) ? [] : readEdits(b.edits), typeof b.message === 'string' ? b.message : '')))

  // echanges avec la branche principale (balancing-sync.ts)
  const sync = (gh: GithubClient, repo: string, { a, project }: { a: Auth; project: Project }) => syncState(db, gh, repo, a.user.id, project)
  app.get(`${at}/sync`, (c) => call(c, false, (gh, repo, _b, g) => sync(gh, repo, g)))
  app.post(`${at}/pull`, (c) => call(c, true, (gh, repo) => pullMain(gh, repo)))
  // les conflits confies a un agent : un chat dont la branche part de balancing ; { chatId } a /resolve/apply pour poser son resultat
  app.post(`${at}/resolve`, (c) => call(c, true, async (gh, repo, _b, { a, project }) => {
    const s = await sync(gh, repo, { a, project })
    if (s.resolve) return { chatId: s.resolve.chatId }
    if (!s.behind) throw new BalancingError(`Rien a recuperer de ${s.base}.`, 409)
    return { chatId: startChat(a, project, { title: `Balancing : conflits avec ${s.base}`, prompt: resolvePrompt(s.base), base: BALANCING_BRANCH }) }
  }))
  app.post(`${at}/resolve/apply`, (c) => call(c, true, (gh, repo, b, { a, project }) => applyResolution(db, gh, repo, a.user.id, project, b.chatId)))
  // verification avant publication : { head } lance la compilation de ce commit (ou retrouve celle en cours) ; le GET la suit
  const check = (a: Auth, project: Project, head: string) => { const k = checkOf(db, a.user.id, project.id, head); return { check: k, line: k ? lastLine(db, k.id) : null, worker: hub.hasCapable(a.user.id, ['git']) } }
  const headOf = (v: unknown) => { if (typeof v !== 'string' || !/^[0-9a-f]{40}$/.test(v)) throw new BalancingError('Commit invalide : recharge la page.', 400); return v }
  app.get(`${at}/check`, (c) => json(c, false, ({ a, project }) => check(a, project, headOf(c.req.query('head')))))
  app.post(`${at}/check`, (c) => json(c, true, ({ a, project }, b) => {
    if (!project.github_repo) throw new BalancingError("Ce projet n'a pas de depot GitHub.", 400)
    const head = headOf(b.head)
    const k = checkOf(db, a.user.id, project.id, head)
    if (!k || k.status === 'failed' || k.status === 'cancelled') hub.enqueue(a.user.id, 'place.build', checkPayload(db, project, head), { requires: ['git'] })
    return check(a, project, head)
  }))
  app.post(`${at}/push`, (c) => call(c, true, async (gh, repo, b, { a, project }) => {
    const r = await pushMain(db, gh, repo, a.user.id, project, { head: b.head, force: b.force === true })
    // comme apres une fusion de chat : ce qui arrive sur la branche principale arrive aussi dans DEVELOP
    const { slots } = buildableSlots(db, project)
    const jobId = slots.length ? hub.enqueue(a.user.id, 'place.build', buildPayload(project, slots, 'Apres la publication du balancing'), { requires: ['git'] }) : null
    return { ...r, build: jobId }
  }))

  // publication de la branche sur une place choisie (balancing-publish.ts) : { experienceId, slots, confirm? } ; le GET sert aussi au suivi
  const state = (a: Auth, project: Project): PublishReply & { worker: boolean } => ({ targets: publishTargets(db, project), job: lastPublish(db, a.user.id, project.id), worker: hub.hasCapable(a.user.id, ['git']) })
  app.get(`${at}/publish`, (c) => json(c, false, ({ a, project }) => state(a, project)))
  app.post(`${at}/publish`, (c) => json(c, true, ({ a, project }, b) => {
    hub.enqueue(a.user.id, 'place.build', publishPayload(db, project, b), { requires: ['git'] })
    return state(a, project)
  }))
}
