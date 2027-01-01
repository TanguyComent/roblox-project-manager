// Routes de l'atelier de visuels (voir art.ts) : la page et ses appels JSON (public/art.js, jeton CSRF dans X-CSRF), ses images, et les appels du Worker pendant
// une tache art.* d'un lot (jeton du Worker + jobId).
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { ArtError, ArtStudio, addAsset, gameElements, getBatch, readArtFile, readElement, removeAsset, uploadAsset, type Batch } from './art.ts'
import { artPage } from './art-views.ts'
import type { Db } from './db.ts'
import { LibraryError, addImage } from './library.ts'
import { getProject, type Project } from './projects.ts'
import type { Charts } from './roblox-charts.ts'
import type { WorkerHub } from './worker-hub.ts'
import { findWorkerByToken } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>
interface Ctx {
  db: Db
  hub: WorkerHub
  charts: Charts
  html: (c: Context, body: string) => Response
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}
type Body = Record<string, unknown>

const mimeOf = (b: Buffer) => (b[0] === 0x89 ? 'image/png' : b[0] === 0xff ? 'image/jpeg' : b[0] === 0x47 ? 'image/gif' : 'image/webp')

export function artRoutes(app: Hono<Env>, { db, hub, charts, html, csrfOk, requireFull }: Ctx): ArtStudio {
  const studio = new ArtStudio(db, hub, charts)
  const at = '/projects/:id{[0-9]+}/art'
  const open = (c: Context): { a: Auth; project: Project } | Response => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const project = getProject(db, a.user.id, Number(c.req.param('id')))
    return project ? { a, project } : c.text('Projet introuvable', 404)
  }
  const fail = (c: Context, e: unknown) => {
    if (e instanceof ArtError || e instanceof LibraryError) return c.json({ error: e.message }, e.status)
    throw e
  }
  const call = async (c: Context, kind: 'get' | 'json' | 'raw', run: (g: { a: Auth; project: Project }, body: Body) => object | void | Promise<object | void>) => {
    const g = open(c)
    if (g instanceof Response) return g
    if (kind !== 'get' && !csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    let body: Body = {}
    if (kind === 'json') { try { const b = (await c.req.json()) as unknown; if (b && typeof b === 'object') body = b as Body } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) } }
    c.header('Cache-Control', 'no-store')
    try { return c.json((await run(g, body)) ?? { ok: true }) } catch (e) { return fail(c, e) }
  }
  const file = (c: Context, f: { mime: string; data: Buffer } | undefined) => (f ? c.body(new Uint8Array(f.data), 200, {
    'Content-Type': f.mime, 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, max-age=86400, immutable',
  }) : c.text('Image introuvable', 404))
  const batchId = (c: Context) => Number(c.req.param('bid'))
  const param = (c: Context, name: string) => c.req.param(name) ?? ''

  app.get(at, (c) => {
    const g = open(c)
    return g instanceof Response ? g : html(c, artPage({ email: g.a.user.email, csrf: g.a.session.csrf, project: g.project }))
  })
  app.get(`${at}/batches`, (c) => call(c, 'get', ({ project }) => ({ batches: studio.summary(project.id) })))
  app.post(`${at}/batches`, (c) => call(c, 'json', ({ project }, b) => ({ id: studio.create(project, { kind: b.kind, genre: b.genre, count: b.count, note: b.note, links: b.links }) })))
  app.get(`${at}/batches/:bid{[0-9]+}`, (c) => call(c, 'get', ({ project }) => studio.detail(project.id, batchId(c))))
  app.post(`${at}/batches/:bid{[0-9]+}/resume`, (c) => call(c, 'json', ({ project }) => studio.resume(project.id, batchId(c))))
  app.post(`${at}/batches/:bid{[0-9]+}/cancel`, (c) => call(c, 'json', ({ project }) => studio.cancel(project.id, batchId(c))))
  app.post(`${at}/batches/:bid{[0-9]+}/delete`, (c) => call(c, 'json', ({ project }) => studio.remove(project.id, batchId(c))))

  app.post(`${at}/images/:iid{[0-9a-f]{32}}/mark`, (c) => call(c, 'json', ({ project }, b) => studio.mark(project.id, param(c, 'iid'), b)))
  app.post(`${at}/images/:iid{[0-9a-f]{32}}/more`, (c) => call(c, 'json', ({ project }, b) => ({ id: studio.more(project, param(c, 'iid'), b.count, b.note) })))
  app.post(`${at}/images/:iid{[0-9a-f]{32}}/library`, (c) => call(c, 'json', ({ a, project }, b) => {
    const f = readArtFile(db, project.id, param(c, 'iid'))
    if (!f) throw new ArtError('Image introuvable.', 404)
    addImage(db, a.user.id, typeof b.name === 'string' && b.name ? b.name : 'visuel.png', f.data, 'generated', project.name)
  }))
  app.get(`${at}/files/:fid{[0-9a-f]{32}}`, (c) => {
    const g = open(c)
    return g instanceof Response ? g : file(c, readArtFile(db, g.project.id, param(c, 'fid')))
  })

  // elements du jeu
  app.get(`${at}/elements`, (c) => call(c, 'get', ({ project }) => ({ elements: gameElements(db, project) })))
  app.get(`${at}/elements/:source{[a-z]+}/:ref{[0-9a-f]{32}}`, (c) => {
    const g = open(c)
    if (g instanceof Response) return g
    const data = readElement(db, g.project, `${param(c, 'source')}:${param(c, 'ref')}`)
    return file(c, data ? { mime: mimeOf(data), data } : undefined)
  })
  app.post(`${at}/assets/upload`, (c) => call(c, 'raw', async ({ project }) => uploadAsset(db, project.id, (c.req.query('name') ?? '').slice(0, 200), Buffer.from(await c.req.arrayBuffer()))))
  app.post(`${at}/assets`, (c) => call(c, 'json', ({ project }, b) => addAsset(db, project, b.source, b.ref)))
  app.post(`${at}/assets/:aid{[0-9a-f]{32}}/delete`, (c) => call(c, 'json', ({ project }) => removeAsset(db, project.id, param(c, 'aid'))))

  // --- Worker : seulement la tache EN COURS de ce Worker, et seulement le lot qu'elle traite -----------------------------------------------------------------
  const worker = (c: Context): { batch: Batch; kind: string } | Response => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const w = token ? findWorkerByToken(db, token) : undefined
    if (!w) return c.json({ error: 'Jeton invalide.' }, 403)
    const jobId = Number(/^\d{1,12}$/.exec(c.req.query('jobId') ?? '')?.[0] ?? 0)
    const job = db.prepare("SELECT kind FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind IN ('art.plan', 'art.render', 'art.review')").get(jobId, w.id, w.user_id) as { kind: string } | undefined
    const row = job && db.prepare('SELECT id, project_id FROM art_batches WHERE job_id = ? AND user_id = ?').get(jobId, w.user_id) as { id: number; project_id: number } | undefined
    const batch = row && getBatch(db, row.project_id, row.id)
    return job && batch ? { batch, kind: job.kind } : c.json({ error: "Aucun lot d'images en cours sur ce Worker." }, 403)
  }
  app.get('/api/worker/art', (c) => {
    const w = worker(c)
    return w instanceof Response ? w : c.json(studio.input(w.batch, w.kind))
  })
  app.get('/api/worker/art-file', (c) => {
    const w = worker(c)
    if (w instanceof Response) return w
    const data = studio.file(w.batch, (c.req.query('key') ?? '').slice(0, 80))
    return data ? c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }) : c.json({ error: 'Fichier introuvable.' }, 404)
  })
  /** Une image du lot : ses octets, ou `?error=…` si sa generation a echoue. */
  app.post('/api/worker/art-image', async (c) => {
    const w = worker(c)
    if (w instanceof Response) return w
    if (w.kind !== 'art.render') return c.json({ error: 'Cette tache ne genere pas d\'images.' }, 403)
    const id = (c.req.query('id') ?? '').slice(0, 40), error = c.req.query('error')
    try {
      if (error !== undefined) studio.failImage(w.batch, id, error)
      else studio.saveImage(w.batch, id, Buffer.from(await c.req.arrayBuffer()))
      return c.json({ ok: true })
    } catch (e) { return fail(c, e) }
  })
  return studio
}
