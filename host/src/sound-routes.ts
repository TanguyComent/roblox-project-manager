// Routes des sons (ElevenLabs) : la cle d'API (page Compte), les appels d'un Worker pendant un chat (creer, chercher, publier), et, pour l'utilisateur, l'ecoute et la
// publication sur Roblox depuis le chat. Voir elevenlabs.ts et sounds.ts.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { renderAccount } from './account-view.ts'
import type { Db } from './db.ts'
import { SoundError, cleanElevenKey, deleteElevenKey, setElevenKey, type ElevenLabsClient } from './elevenlabs.ts'
import { autoPublishOf, resolveTarget, targetForProject } from './library-publish.ts'
import type { PublishOpts } from './models-publish.ts'
import type { RobloxClient } from './roblox.ts'
import { createSound, getSound, publishSounds, readSound, type SoundRow } from './sounds.ts'
import { searchSounds, soundCategories } from './sound-library.ts'
import { soundKeptHtml, soundStateHtml } from './sound-views.ts'
import type { WorkerHub } from './worker-hub.ts'
import { findWorkerByToken } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  roblox: RobloxClient
  eleven: ElevenLabsClient
  hub: WorkerHub
  publishOpts?: PublishOpts
  html: (c: Context, body: string, status?: 200 | 400 | 403) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

/** Sons publies en un appel par une IA. */
const MAX_PUBLISH = 10

/** Ce que l'IA (le Worker) sait d'un son. `foreign` : publie par un autre compte ou groupe que celui du projet (`owner`), donc sans doute muet dans ce jeu. */
const soundJson = (s: SoundRow, owner?: string) => ({
  id: s.id, kind: s.kind, title: s.title, prompt: s.prompt, description: s.description, category: s.category, tags: s.tags, library: s.in_library === 1,
  foreign: !!owner && s.roblox_status === 'published' && !!s.roblox_owner && s.roblox_owner !== owner, duration: s.duration_ms / 1000, loop: s.looped === 1, credits: s.credits,
  status: s.roblox_status, reference: s.roblox_status === 'published' && s.roblox_asset_id ? `rbxassetid://${s.roblox_asset_id}` : null, error: s.roblox_error,
})

export function soundRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, hub, roblox, eleven, html, form, csrfOk, requireFull } = ctx

  // --- page Compte ---
  const guard = async (c: Context) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return { res: c.text('Jeton invalide', 403) } as const
    return { a, f } as const
  }
  app.post('/account/elevenlabs', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const key = cleanElevenKey(g.f.s('apiKey'))
    if (typeof key !== 'string') return html(c, await renderAccount(db, hub, roblox, g.a, { elevenError: key.error }), 400)
    setElevenKey(db, g.a.user.id, key)
    return c.redirect('/account?e=saved', 303)
  })
  app.post('/account/elevenlabs/delete', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    deleteElevenKey(db, g.a.user.id)
    return c.redirect('/account?e=deleted', 303)
  })

  // --- appels d'un Worker : seulement pendant une tache de chat EN COURS de ce Worker, pour un chat d'un projet de l'utilisateur du Worker ---
  const workerJob = (c: Context, rawJob: unknown) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const worker = token ? findWorkerByToken(db, token) : undefined
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    const jobId = typeof rawJob === 'number' && Number.isInteger(rawJob) ? rawJob : typeof rawJob === 'string' && /^\d{1,12}$/.test(rawJob) ? Number(rawJob) : 0
    const row = jobId ? db.prepare("SELECT kind, payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind IN ('ai.chat', 'sound.find')").get(jobId, worker.id, worker.user_id) as { kind: string; payload_json: string } | undefined : undefined
    return { userId: worker.user_id, jobId, row }
  }
  const guardWorker = (c: Context, rawJob: unknown) => {
    const w = workerJob(c, rawJob)
    if (w instanceof Response) return w
    const row = w.row?.kind === 'ai.chat' ? w.row : undefined
    let chatId: unknown
    try { chatId = row ? (JSON.parse(row.payload_json) as { chatId?: unknown }).chatId : undefined } catch { chatId = undefined }
    const chat = typeof chatId === 'number' ? db.prepare('SELECT c.id, c.project_id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, w.userId) as { id: number; project_id: number } | undefined : undefined
    if (!chat) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
    return { userId: w.userId, jobId: w.jobId, chatId: chat.id, projectId: chat.project_id }
  }
  const body = async (c: Context) => { try { const b = (await c.req.json()) as unknown; return b && typeof b === 'object' ? b as Record<string, unknown> : null } catch { return null } }

  app.post('/api/worker/sounds', async (c) => {
    const b = await body(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const g = guardWorker(c, b.jobId)
    if (g instanceof Response) return g
    try {
      return c.json(soundJson(await createSound(db, eleven, g.userId, { projectId: g.projectId, chatId: g.chatId, jobId: g.jobId, kind: b.kind, title: b.title, prompt: b.prompt, duration: b.duration, loop: b.loop, vocals: b.vocals, category: b.category, tags: b.tags })))
    } catch (e) {
      if (e instanceof SoundError) return c.json({ error: e.message, code: e.code }, e.status)
      throw e
    }
  })

  app.get('/api/worker/sounds', (c) => {
    // la bibliotheque de l'utilisateur, plus, pendant un chat, les sons deja crees dans le projet ; une recherche par description (sound.find) n'a pas de projet
    const w = workerJob(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const g = w.row?.kind === 'sound.find' ? { userId: w.userId, projectId: null } : guardWorker(c, c.req.query('jobId'))
    if (g instanceof Response) return g
    const target = g.projectId === null ? null : targetForProject(db, g.userId, g.projectId)
    const owner = target && !('error' in target) ? target.owner : undefined
    const list = searchSounds(db, g.userId, { query: (c.req.query('q') ?? '').slice(0, 200), kind: c.req.query('kind'), category: c.req.query('category')?.slice(0, 40), projectId: g.projectId })
    return c.json({ sounds: list.map((s) => soundJson(s, owner)), categories: soundCategories(db, g.userId) })
  })

  // Publication demandee par l'IA. Comme pour les images et les modeles : le compte et le proprietaire sont ceux du projet, et le reglage « publication automatique » doit etre actif
  // (sinon l'utilisateur publie lui-meme avec le bouton du chat).
  app.post('/api/worker/sounds/publish', async (c) => {
    const b = await body(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const g = guardWorker(c, b.jobId)
    if (g instanceof Response) return g
    const ids = [...new Set(Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string') : [])]
    if (!ids.length || ids.length > MAX_PUBLISH) return c.json({ error: `Donne 1 a ${MAX_PUBLISH} identifiants de sons.` }, 400)
    const sounds = ids.map((id) => getSound(db, g.userId, id))
    const missing = ids.filter((_, i) => !sounds[i] || (sounds[i].project_id !== g.projectId && !sounds[i].in_library))
    if (missing.length) return c.json({ error: `Son introuvable dans la bibliotheque et dans ce projet : ${missing.map((x) => x.slice(0, 40)).join(', ')}.` }, 404)
    const target = targetForProject(db, g.userId, g.projectId)
    if ('error' in target) return c.json({ error: target.error }, 409)
    const rows = sounds as SoundRow[]
    if (!autoPublishOf(db, g.userId)) return c.json({ sounds: rows.map((s) => ({ ...soundJson(s, target.owner), ...(s.roblox_status === 'published' ? {} : { status: 'needs-confirmation' }) })) })
    await publishSounds(db, roblox, rows, g.userId, target, `chat ${g.chatId}`, ctx.publishOpts)
    return c.json({ sounds: ids.map((id) => soundJson(getSound(db, g.userId, id)!, target.owner)) })
  })

  // --- navigateur de l'utilisateur ---
  // Lecture partielle (Range) : Safari et iOS refusent de lire un son sans elle, et elle permet d'avancer dans une musique.
  app.get('/sounds/:id{[0-9a-f]{32}}/file', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const s = getSound(db, a.user.id, c.req.param('id'))
    const data = s ? readSound(s.id) : null
    if (!data) return c.text('Introuvable', 404)
    const headers = { 'Content-Type': s!.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400, immutable' }
    const m = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '')
    if (!m || (!m[1] && !m[2])) return c.body(new Uint8Array(data), 200, headers)
    const start = m[1] ? Number(m[1]) : Math.max(0, data.length - Number(m[2]))
    const end = m[1] && m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1
    if (start > end) return c.body(null, 416, { 'Content-Range': `bytes */${data.length}` })
    return c.body(new Uint8Array(data.subarray(start, end + 1)), 206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${data.length}` })
  })

  // Publie un son (ou suit sa moderation) : la decision de l'utilisateur, apres ecoute. Depuis un chat, sur le compte Roblox du projet ; depuis la bibliotheque, la ou il le demande.
  app.post('/sounds/:id{[0-9a-f]{32}}/publish', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    const s = getSound(db, a.user.id, c.req.param('id'))
    if (!s) return c.json({ error: 'Son introuvable.' }, 404)
    const target = f.s('target') || s.project_id === null ? resolveTarget(db, a.user.id, f.s('target')) : targetForProject(db, a.user.id, s.project_id)
    if ('error' in target) return c.json({ error: target.error }, 409)
    await publishSounds(db, roblox, [s], a.user.id, target, 'utilisateur', ctx.publishOpts)
    const after = getSound(db, a.user.id, s.id)!
    return c.json({ html: soundStateHtml(after), kept: soundKeptHtml(after) })
  })
}
