// Appels d'un Worker pendant une tache de chat (jeton du Worker + jobId) : a qui est la tache, et le nom du chat choisi par l'IA.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { aiTitle } from './chats.ts'
import type { Db } from './db.ts'
import { findWorkerByToken } from './workers.ts'

const int = (v: unknown) => (typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)

/** Appel du Worker pour une tache de chat EN COURS de ce Worker (jeton du Worker) : l'utilisateur, le projet et le chat de la tache, ou la reponse de refus. */
export function workerChatOf(db: Db, c: Context, rawJob: unknown): Response | { userId: number; projectId: number; chatId: number } {
  const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
  const worker = token ? findWorkerByToken(db, token) : undefined
  if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
  const jobId = int(rawJob)
  const job = jobId === null ? undefined : db.prepare("SELECT payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind = 'ai.chat'").get(jobId, worker.id, worker.user_id) as { payload_json: string } | undefined
  if (!job) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
  let chatId: unknown
  try { chatId = (JSON.parse(job.payload_json) as { chatId?: unknown }).chatId } catch { chatId = null }
  const chat = typeof chatId === 'number' ? db.prepare('SELECT c.id, c.project_id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, worker.user_id) as { id: number; project_id: number } | undefined : undefined
  if (!chat) return c.json({ error: 'Conversation introuvable.' }, 403)
  return { userId: worker.user_id, projectId: chat.project_id, chatId: chat.id }
}

export function workerChatRoutes(app: Hono<Env>, ctx: { db: Db }) {
  const { db } = ctx
  // Premier message d'un chat : le nom choisi par l'IA (titre du chat, et nom de sa branche tant qu'elle n'est pas ouverte). Le Worker utilise la branche renvoyee.
  app.post('/api/worker/chat-title', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChatOf(db, c, b?.jobId)
    if (w instanceof Response) return w
    const r = aiTitle(db, w.chatId, b.title)
    return r ? c.json(r) : c.json({ error: 'Conversation introuvable.' }, 404)
  })
}
