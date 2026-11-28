// Routes des modeles 3D : page de la bibliotheque, depot, fichiers, visionneuse, modification, et depot par un Worker (modele construit par une IA).
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { ModelError, type ModelRow, addModel, addToLibrary, addUpload, deleteModel, editModel, getModel, isModelId, listModels, readModel, readThumb } from './models.ts'
import { modelEmbedHtml, modelInfoHtml, modelsPage } from './models-views.ts'
import { findWorkerByToken } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  html: (c: Context, body: string, status?: 200 | 400 | 403 | 404 | 409) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

const wantsJson = (c: Context) => (c.req.header('accept') ?? '').includes('application/json')
const asciiName = (n: string) => n.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
const pageOf = (c: Context) => Math.max(1, Math.min(100000, Number.parseInt(c.req.query('p') ?? '1', 10) || 1))

// Politique de la page de la visionneuse : seul le script du site, rien d'externe ; peut etre affichee dans un cadre de CE site (chat, fenetre d'un modele).
const EMBED_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"

export function modelsRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, html, form, csrfOk, requireFull } = ctx
  const viewer = (a: Auth) => ({ email: a.user.email, csrf: a.session.csrf })

  app.get('/models', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    return html(c, modelsPage({ ...viewer(a), models: listModels(db, a.user.id), q: (c.req.query('q') ?? '').slice(0, 100), page: pageOf(c) }))
  })

  // Depot d'un .glb : corps brut, nom dans X-File-Name, jeton CSRF dans X-CSRF.
  app.post('/models/upload', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    if (!csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    let name = ''
    try { name = decodeURIComponent(c.req.header('x-file-name') ?? '') } catch { return c.json({ error: 'Nom de fichier invalide.' }, 400) }
    try {
      const m = addUpload(db, a.user.id, name, Buffer.from(await c.req.arrayBuffer()))
      return c.json({ id: m.id, title: m.title })
    } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
  })

  const owned = (c: Context): Response | { a: Auth; m: ModelRow } => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const m = getModel(db, a.user.id, c.req.param('id') ?? '')
    return m ? { a, m } : c.text('Introuvable', 404)
  }

  // Le fichier : proprietaire seulement ; jamais interprete comme une page.
  app.get('/models/:id{[0-9a-f]{32}}/file', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    const data = readModel(o.m.id)
    if (!data) return c.text('Introuvable', 404)
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': 'model/gltf-binary',
      'Content-Disposition': `${c.req.query('download') ? 'attachment' : 'inline'}; filename="${asciiName(o.m.title) || 'modele'}.glb"`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, max-age=86400, immutable',
    })
  })

  app.get('/models/:id{[0-9a-f]{32}}/thumb', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    const data = readThumb(o.m.id)
    if (!data) return c.text('Introuvable', 404)
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': 'image/png', 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, max-age=86400, immutable',
    })
  })

  // La visionneuse 3D (page a part, affichee dans un cadre).
  app.get('/models/:id{[0-9a-f]{32}}/embed', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    return c.html(modelEmbedHtml(o.m, c.req.query('controls') === '1'), 200, {
      'Content-Security-Policy': EMBED_CSP, 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    })
  })

  app.get('/models/:id{[0-9a-f]{32}}/info', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    c.header('Cache-Control', 'no-store')
    return c.json({ html: modelInfoHtml(o.m, o.a.session.csrf) })
  })

  const post = async (c: Context) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return { res: wantsJson(c) ? c.json({ error: 'Session expiree : recharge la page.' }, 403) : c.text('Jeton invalide', 403) } as const
    return { a, f } as const
  }

  app.post('/models/:id{[0-9a-f]{32}}/edit', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    try { editModel(db, p.a.user.id, c.req.param('id'), { title: p.f.s('title'), description: p.f.s('description'), tags: p.f.s('tags') }) } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect('/models', 303)
  })

  // L'utilisateur valide un modele montre dans un chat : il entre dans sa bibliotheque.
  app.post('/models/:id{[0-9a-f]{32}}/add', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    try { addToLibrary(db, p.a.user.id, c.req.param('id')) } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect('/models', 303)
  })

  app.post('/models/:id{[0-9a-f]{32}}/delete', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    if (!deleteModel(db, p.a.user.id, c.req.param('id'))) return c.json({ error: 'Modele introuvable.' }, 404)
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect('/models', 303)
  })

  // Depot par un Worker : un modele construit par l'IA d'un chat. Jeton du Worker (Authorization: Bearer), tache EN COURS de ce Worker, meme utilisateur.
  app.post('/api/worker/models', async (c) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const worker = token ? findWorkerByToken(db, token) : undefined
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    if (!b || typeof b !== 'object') return c.json({ error: 'Corps JSON invalide.' }, 400)
    const jobId = typeof b.jobId === 'number' && Number.isInteger(b.jobId) ? b.jobId : 0
    const job = db.prepare("SELECT 1 FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running'").get(jobId, worker.id, worker.user_id)
    if (!job) return c.json({ error: 'Aucune tache en cours de ce Worker.' }, 403)
    const n = typeof b.n === 'number' && Number.isInteger(b.n) && b.n >= 0 && b.n < 100 ? b.n : null
    if (n === null || typeof b.glb !== 'string') return c.json({ error: 'Modele invalide.' }, 400)
    const b64 = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? Buffer.from(v, 'base64') : null)
    const glb = b64(b.glb)
    if (!glb) return c.json({ error: 'Fichier GLB invalide.' }, 400)
    const thumb = b.thumb === null || b.thumb === undefined ? null : b64(b.thumb)
    if (b.thumb && !thumb) return c.json({ error: 'Vignette invalide.' }, 400)
    try {
      const m = addModel(db, worker.user_id, {
        title: b.title, description: b.description, tags: b.tags, glb, thumb, source: 'ai', blender: b.blender, jobId, n, stats: b.stats && typeof b.stats === 'object' ? (b.stats as Record<string, unknown>) : null,
      })
      return c.json({ id: m.id })
    } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
  })

  void isModelId
}
