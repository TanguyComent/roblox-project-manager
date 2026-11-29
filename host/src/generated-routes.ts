// Routes des images generees par une IA : depot et lecture par un Worker (pendant une tache de chat), et, pour l'utilisateur, le fichier (affichage en ligne),
// l'ajout a la bibliotheque, la validation comme image de reference, la suppression. Voir generated.ts.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import {
  GeneratedError, MAX_PER_CALL, addGenerated, addToLibrary, approvedOfChat, deleteGenerated, getGenerated, isGeneratedId, readGenerated, setApproved, type GeneratedRow,
} from './generated.ts'
import { LibraryError } from './library.ts'
import { findWorkerByToken } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

const b64 = (v: unknown) => (typeof v === 'string' && v.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? Buffer.from(v, 'base64') : null)

/** Ce que le navigateur sait d'une image (sans chemin ni donnees internes). */
export const generatedJson = (g: GeneratedRow) => ({ id: g.id, prompt: g.prompt, width: g.width, height: g.height, approved: g.approved === 1 || !!g.library_id, in_library: !!g.library_id })

export function generatedRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, form, csrfOk, requireFull } = ctx

  // --- appels d'un Worker : seulement pendant une tache de chat EN COURS de ce Worker, pour l'utilisateur du Worker ---
  const running = (workerId: number, userId: number, jobId: number) => {
    const row = db.prepare("SELECT payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind = 'ai.chat'").get(jobId, workerId, userId) as { payload_json: string } | undefined
    if (!row) return null
    let chatId: unknown
    try { chatId = (JSON.parse(row.payload_json) as { chatId?: unknown }).chatId } catch { return null }
    if (typeof chatId !== 'number' || !db.prepare('SELECT 1 FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, userId)) return null
    return { chatId }
  }
  const workerOf = (c: Context) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    return token ? findWorkerByToken(db, token) : undefined
  }
  const guardWorker = (c: Context, jobId: unknown) => {
    const worker = workerOf(c)
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    const id = typeof jobId === 'number' && Number.isInteger(jobId) ? jobId : typeof jobId === 'string' && /^\d{1,12}$/.test(jobId) ? Number(jobId) : 0
    const job = id ? running(worker.id, worker.user_id, id) : null
    if (!job) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
    return { worker, jobId: id, chatId: job.chatId }
  }
  const fail = (c: Context, e: unknown) => {
    if (e instanceof GeneratedError || e instanceof LibraryError) return c.json({ error: e.message }, e.status)
    throw e
  }

  // Depot d'images generees (1 a 4) : elles sont rattachees a la tache, donc affichees sous la reponse de ce tour.
  app.post('/api/worker/generated-images', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    if (!b || typeof b !== 'object') return c.json({ error: 'Corps JSON invalide.' }, 400)
    const g = guardWorker(c, b.jobId)
    if (g instanceof Response) return g
    const images = Array.isArray(b.images) ? b.images : []
    if (!images.length || images.length > MAX_PER_CALL) return c.json({ error: `Envoie 1 a ${MAX_PER_CALL} images.` }, 400)
    const buffers: Buffer[] = []
    for (const i of images) { const d = b64(i); if (!d) return c.json({ error: 'Image invalide.' }, 400); buffers.push(d) }
    const rows: GeneratedRow[] = []
    try { for (const data of buffers) rows.push(addGenerated(db, g.worker.user_id, { jobId: g.jobId, chatId: g.chatId, prompt: b.prompt, data })) } catch (e) { return fail(c, e) }
    return c.json({ images: rows.map((r) => ({ id: r.id, width: r.width, height: r.height })) })
  })

  // Les images que l'utilisateur a validees dans ce chat (references pour l'agent).
  app.get('/api/worker/generated-images', (c) => {
    const g = guardWorker(c, c.req.query('jobId'))
    if (g instanceof Response) return g
    return c.json({ images: approvedOfChat(db, g.worker.user_id, g.chatId).map((r) => ({ id: r.id, prompt: r.prompt, width: r.width, height: r.height, mime: r.mime })) })
  })

  // Un fichier : une image DE CE CHAT (generee ici), pour la donner en reference a l'agent.
  app.get('/api/worker/generated-images/:id{[0-9a-f]{32}}', (c) => {
    const g = guardWorker(c, c.req.query('jobId'))
    if (g instanceof Response) return g
    const row = getGenerated(db, g.worker.user_id, c.req.param('id'))
    const data = row && row.chat_id === g.chatId ? readGenerated(row.id) : null
    if (!row || !data) return c.json({ error: 'Image introuvable dans ce chat.' }, 404)
    return c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'X-Image-Mime': row.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  })

  // --- navigateur de l'utilisateur ---
  app.get('/generated/:id{[0-9a-f]{32}}/file', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const row = getGenerated(db, a.user.id, c.req.param('id'))
    const data = row ? readGenerated(row.id) : null
    if (!row || !data) return c.text('Introuvable', 404)
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': row.mime,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, max-age=86400, immutable',
    })
  })

  const post = async (c: Context) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return { res: c.json({ error: 'Session expiree : recharge la page.' }, 403) } as const
    return { a, f } as const
  }

  // Ajout a la bibliotheque d'images (en attente de tri) : une decision de l'utilisateur, jamais de l'agent.
  app.post('/generated/:id{[0-9a-f]{32}}/add', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    try { const r = addToLibrary(db, p.a.user.id, c.req.param('id')); return c.json({ ...generatedJson(r.row), library_id: r.image.id }) } catch (e) { return fail(c, e) }
  })

  // Validation comme image de reference (« approved » = 1 ou 0).
  app.post('/generated/:id{[0-9a-f]{32}}/approve', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    try { return c.json(generatedJson(setApproved(db, p.a.user.id, c.req.param('id'), p.f.s('approved') !== '0'))) } catch (e) { return fail(c, e) }
  })

  app.post('/generated/:id{[0-9a-f]{32}}/delete', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    const id = c.req.param('id')
    if (!isGeneratedId(id) || !deleteGenerated(db, p.a.user.id, id)) return c.json({ error: 'Image introuvable.' }, 404)
    return c.json({ ok: true })
  })
}
