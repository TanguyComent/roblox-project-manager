// Routes Meshy : la cle d'API (page Compte), la validation d'un maillage par l'utilisateur (fenetre d'un modele), et les appels d'un Worker pendant un chat
// (lancer un maillage, lancer une texture, suivre une tache, recuperer le GLB). Voir meshy.ts.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { renderAccount } from './account-view.ts'
import { RateLimiter } from './auth.ts'
import type { Db } from './db.ts'
import { MeshyError, cleanMeshyKey, deleteMeshyKey, getMeshyTask, meshyTaskJson, readMeshyGlb, refreshTask, setMeshyApproved, setMeshyKey, startMesh, startRemesh, startTexture, type MeshyClient } from './meshy.ts'
import { isModelId } from './models.ts'
import type { RobloxClient } from './roblox.ts'
import type { WorkerHub } from './worker-hub.ts'
import { findWorkerByToken } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  roblox: RobloxClient
  meshy: MeshyClient
  hub: WorkerHub
  html: (c: Context, body: string, status?: 200 | 400 | 403) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

export function meshyRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, hub, roblox, meshy, html, form, csrfOk, requireFull } = ctx
  const polls = new RateLimiter(600, 60 * 60_000) // suivi des taches par utilisateur et par heure

  // --- page Compte ---
  const guard = async (c: Context) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return { res: c.text('Jeton invalide', 403) } as const
    return { a, f } as const
  }
  app.post('/account/meshy', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const key = cleanMeshyKey(g.f.s('apiKey'))
    if (typeof key !== 'string') return html(c, await renderAccount(db, hub, roblox, g.a, { meshyError: key.error }), 400)
    setMeshyKey(db, g.a.user.id, key)
    return c.redirect('/account?m=saved', 303)
  })
  app.post('/account/meshy/delete', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    deleteMeshyKey(db, g.a.user.id)
    return c.redirect('/account?m=deleted', 303)
  })

  // --- fenetre d'un modele : l'utilisateur valide le maillage (condition pour payer une texture) ---
  app.post('/models/:id{[0-9a-f]{32}}/meshy-approve', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    try { setMeshyApproved(db, a.user.id, c.req.param('id'), f.s('approved') !== '0') } catch (e) {
      if (e instanceof MeshyError) return c.json({ error: e.message }, e.status)
      throw e
    }
    return c.json({ ok: true })
  })

  // --- appels d'un Worker : seulement pendant une tache de chat EN COURS de ce Worker, pour un chat d'un projet de l'utilisateur du Worker ---
  const guardWorker = (c: Context, rawJob: unknown) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const worker = token ? findWorkerByToken(db, token) : undefined
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    const jobId = typeof rawJob === 'number' && Number.isInteger(rawJob) ? rawJob : typeof rawJob === 'string' && /^\d{1,12}$/.test(rawJob) ? Number(rawJob) : 0
    const row = jobId ? db.prepare("SELECT payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind = 'ai.chat'").get(jobId, worker.id, worker.user_id) as { payload_json: string } | undefined : undefined
    let chatId: unknown
    try { chatId = row ? (JSON.parse(row.payload_json) as { chatId?: unknown }).chatId : undefined } catch { chatId = undefined }
    if (typeof chatId !== 'number' || !db.prepare('SELECT 1 FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, worker.user_id)) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
    return { userId: worker.user_id, jobId, chatId }
  }
  const body = async (c: Context) => { try { const b = (await c.req.json()) as unknown; return b && typeof b === 'object' ? b as Record<string, unknown> : null } catch { return null } }
  const fail = (c: Context, e: unknown) => {
    if (e instanceof MeshyError) return c.json({ error: e.message, code: e.code }, e.status)
    throw e
  }

  app.post('/api/worker/meshy/mesh', async (c) => {
    const b = await body(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const g = guardWorker(c, b.jobId)
    if (g instanceof Response) return g
    if (typeof b.imageId !== 'string') return c.json({ error: 'imageId manquant.' }, 400)
    try { return c.json(meshyTaskJson(await startMesh(db, meshy, g.userId, { chatId: g.chatId, jobId: g.jobId, imageId: b.imageId, pose: b.pose }))) } catch (e) { return fail(c, e) }
  })

  app.post('/api/worker/meshy/texture', async (c) => {
    const b = await body(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const g = guardWorker(c, b.jobId)
    if (g instanceof Response) return g
    if (!isModelId(b.modelId)) return c.json({ error: 'modelId invalide.' }, 400)
    try { return c.json(meshyTaskJson(await startTexture(db, meshy, g.userId, { chatId: g.chatId, jobId: g.jobId, modelId: b.modelId, prompt: b.prompt }))) } catch (e) { return fail(c, e) }
  })

  app.post('/api/worker/meshy/remesh', async (c) => {
    const b = await body(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const g = guardWorker(c, b.jobId)
    if (g instanceof Response) return g
    if (!isModelId(b.modelId)) return c.json({ error: 'modelId invalide.' }, 400)
    try { return c.json(meshyTaskJson(await startRemesh(db, meshy, g.userId, { chatId: g.chatId, jobId: g.jobId, modelId: b.modelId, polycount: b.polycount }))) } catch (e) { return fail(c, e) }
  })

  app.get('/api/worker/meshy/tasks/:id{[0-9a-f]{32}}', async (c) => {
    const g = guardWorker(c, c.req.query('jobId'))
    if (g instanceof Response) return g
    if (!polls.hit(`u:${g.userId}`)) return c.json({ error: 'Trop de suivis de taches Meshy : attends quelques minutes.', code: 'busy' }, 429)
    try { return c.json(meshyTaskJson(await refreshTask(db, meshy, g.userId, c.req.param('id')))) } catch (e) { return fail(c, e) }
  })

  app.get('/api/worker/meshy/tasks/:id{[0-9a-f]{32}}/model', (c) => {
    const g = guardWorker(c, c.req.query('jobId'))
    if (g instanceof Response) return g
    const t = getMeshyTask(db, g.userId, c.req.param('id'))
    const data = t ? readMeshyGlb(t.id) : null
    if (!t || !data) return c.json({ error: 'Modele Meshy introuvable (tache pas encore terminee ?).' }, 404)
    return c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  })
}
