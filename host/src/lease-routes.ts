// Places de test : ce que l'IA d'un chat demande au Host (jeton du Worker ; une conversation EN COURS de ce Worker, designee par jobId).
//   POST /api/worker/place-lease     reserver une place (working). Le corps : le Template.rbxl de la branche, ou vide. Une place disponible recoit ce fichier
//                                    ou la derniere sauvegarde de DEVELOP ; la place « testing » de ce chat est reprise telle quelle.
//   GET  /api/worker/place-snapshot  derniere sauvegarde de la place, pour un chat « Modifications 3D » (204 sinon) : le Worker l'ecrit dans Template.rbxl
//   POST /api/worker/place-release   liberer : state « testing » (la place est publiee pour que l'utilisateur teste) ou « available »
//   POST /api/worker/place-3d        activer la pilule « Modifications 3D » du chat
// Le Worker ouvre et ferme Studio lui-meme (sur sa machine) ; la cle Roblox reste sur le Host : seuls des fichiers de place transitent.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { leaseOfChat, releaseChatLease, reserveBench, isThreeD, setLeaseState, setThreeD, type LeaseSource } from './place-leases.ts'
import { publishWhenFree } from './place-publish.ts'
import { listExperiences, type Experience, type Project } from './projects.ts'
import { getAccount, usableKey } from './roblox-accounts.ts'
import type { RobloxClient } from './roblox.ts'
import { findWorkerByToken } from './workers.ts'

interface Ctx { db: Db; roblox: RobloxClient; publishOpts?: Parameters<typeof publishWhenFree>[4] }

const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : null)
const PLACE_MAGIC = '<roblox'

/** Ce que l'agent recoit : de quoi ouvrir la place dans Studio et la tester. */
const leaseJson = (e: Experience, source: LeaseSource, extra: Record<string, unknown> = {}) => ({
  placeId: String(e.place_id), universeId: String(e.universe_id), label: e.label, source,
  studioUrl: `roblox-studio:1+launchmode:edit+task:EditPlace+placeId:${e.place_id}+universeId:${e.universe_id}`, ...extra,
})

export function leaseRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, roblox } = ctx

  const workerChat = (c: Context, rawJob: unknown): Response | { userId: number; chatId: number; project: Project } => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const worker = token ? findWorkerByToken(db, token) : undefined
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    const jobId = int(rawJob)
    const job = jobId === null ? undefined : db.prepare("SELECT payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind = 'ai.chat'").get(jobId, worker.id, worker.user_id) as { payload_json: string } | undefined
    if (!job) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
    let chatId: unknown
    try { chatId = (JSON.parse(job.payload_json) as { chatId?: unknown }).chatId } catch { chatId = null }
    const row = typeof chatId === 'number' ? db.prepare('SELECT c.id AS chat_id, p.* FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, worker.user_id) as (Project & { chat_id: number }) | undefined : undefined
    if (!row) return c.json({ error: 'Conversation introuvable.' }, 403)
    const { chat_id, ...project } = row
    return { userId: worker.user_id, chatId: chat_id, project }
  }

  /** Cle Roblox du compte du projet (lever une erreur lisible sinon). */
  const keyOf = (userId: number, project: Project): string | { error: string } => {
    const account = project.roblox_account_id ? getAccount(db, userId, project.roblox_account_id) : undefined
    if (!account) return { error: "Ce projet n'a pas de compte Roblox rattache : l'utilisateur doit en choisir un sur la page du projet." }
    try { return usableKey(db, account) } catch (e) { return { error: e instanceof Error ? e.message : 'Cle Roblox invalide.' } }
  }

  app.post('/api/worker/place-lease', async (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const current = leaseOfChat(db, w.chatId)
    if (current) {
      // sa place « testing » : l'utilisateur lui a fait un retour, il y retourne travailler (rien n'est republie)
      if (current.state === 'testing') setLeaseState(db, w.chatId, 'working')
      return c.json(leaseJson(current.experience, current.source, { status: current.state === 'testing' ? 'resumed' : 'already-leased' }))
    }
    const body = Buffer.from(await c.req.arrayBuffer())
    if (body.length && body.subarray(0, PLACE_MAGIC.length).toString('latin1') !== PLACE_MAGIC) return c.json({ error: "Template.rbxl n'est pas un fichier de place Roblox." }, 400)
    const source: LeaseSource = body.length ? 'template' : 'develop'
    const benches = listExperiences(db, w.project.id).filter((e) => e.kind === 'bench')
    if (!benches.length) return c.json({ error: "Ce projet n'a aucune place de test : l'utilisateur doit ajouter des experiences « Bench » sur la page du projet." }, 409)
    const develop = listExperiences(db, w.project.id).find((e) => e.kind === 'dev')
    if (source === 'develop' && !develop) return c.json({ error: "Ce projet n'a pas d'experience Dev (DEVELOP, la reference 3D) : l'utilisateur doit l'ajouter sur la page du projet." }, 409)
    const key = keyOf(w.userId, w.project)
    if (typeof key !== 'string') return c.json(key, 409)

    const got = reserveBench(db, w.project.id, w.chatId, source)
    if (!got) return c.json({ error: `Aucune place de test disponible (${benches.length} au total : en travail ou en test). Demande a l'utilisateur d'en liberer une ou d'ajouter un banc d'essai.` }, 409)
    const undo = () => db.prepare('DELETE FROM place_leases WHERE experience_id = ? AND chat_id = ?').run(got.id, w.chatId)
    let data: Buffer = body
    if (source === 'develop') {
      try { data = await roblox.downloadPlace(key, String(develop!.place_id)) } catch (e) {
        undo()
        return c.json({ error: `Recuperation de DEVELOP impossible : ${e instanceof Error ? e.message : 'erreur Roblox'}` }, 502)
      }
    }
    const r = await publishWhenFree(roblox, key, String(got.place_id), data, ctx.publishOpts)
    if (r.status === 'failed') { undo(); return c.json({ error: `Publication sur ${got.label} impossible : ${r.error}` }, 502) }
    return c.json(leaseJson(got, source, { status: r.status, version: r.status === 'published' ? r.version : null }))
  })

  app.get('/api/worker/place-snapshot', async (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const lease = leaseOfChat(db, w.chatId)
    if (!lease) return c.json({ error: "Ce chat n'a pas de place de test louee." }, 404)
    if (!isThreeD(db, w.chatId)) return c.body(null, 204)
    const key = keyOf(w.userId, w.project)
    if (typeof key !== 'string') return c.json(key, 409)
    try {
      const data = await roblox.downloadPlace(key, String(lease.experience.place_id))
      return c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Place-Id': String(lease.experience.place_id) })
    } catch (e) { return c.json({ error: `Recuperation de la place impossible : ${e instanceof Error ? e.message : 'erreur Roblox'}` }, 502) }
  })

  // Liberation (le Worker a deja ferme Studio et, pour un chat 3D, ecrit Template.rbxl). « testing » : la derniere sauvegarde de la place est publiee,
  // comme le bouton « Publish last saved », pour que l'utilisateur teste ; un echec de publication est signale mais la place passe quand meme en test.
  app.post('/api/worker/place-release', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    const state = b.state === undefined ? 'available' : b.state
    if (state !== 'available' && state !== 'testing') return c.json({ error: 'Etat inconnu : « testing » ou « available ».' }, 400)
    const lease = leaseOfChat(db, w.chatId)
    if (!lease) return c.json({ released: null })
    const place = { label: lease.experience.label, placeId: String(lease.experience.place_id) }
    if (state === 'available') { releaseChatLease(db, w.chatId); return c.json({ released: place, state }) }
    setLeaseState(db, w.chatId, 'testing')
    const key = keyOf(w.userId, w.project)
    if (typeof key !== 'string') return c.json({ released: place, state, published: false, error: key.error })
    let r: Awaited<ReturnType<typeof publishWhenFree>>
    try { r = await publishWhenFree(roblox, key, place.placeId, await roblox.downloadPlace(key, place.placeId), ctx.publishOpts) } catch (e) {
      r = { status: 'failed', error: `recuperation de la derniere sauvegarde impossible : ${e instanceof Error ? e.message : 'erreur Roblox'}` }
    }
    return c.json({ released: place, state, published: r.status !== 'failed', version: r.status === 'published' ? r.version : null, error: r.status === 'failed' ? r.error : null })
  })

  app.post('/api/worker/place-3d', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    setThreeD(db, w.project.id, w.chatId, true)
    return c.json({ threeD: true })
  })
}
