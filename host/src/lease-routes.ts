// Places de test : ce que l'IA d'un chat demande au Host (jeton du Worker ; une conversation EN COURS de ce Worker, designee par jobId).
//   POST /api/worker/place-lease     reserver une place (working). Le corps : le Template.rbxl de la branche, ou vide. Une place disponible recoit ce fichier
//                                    ou la derniere sauvegarde de DEVELOP ; la place « testing » de ce chat est reprise telle quelle.
//   GET  /api/worker/place-snapshot  derniere sauvegarde de la place, pour un chat « Modifications 3D » (204 sinon) : le Worker l'ecrit dans Template.rbxl
//   POST /api/worker/place-release   liberer : state « testing » (la place est publiee pour que l'utilisateur teste) ou « available »
//   POST /api/worker/place-3d        activer la pilule « Modifications 3D » du chat
//   POST /api/worker/develop-propose proposer un changement 3D de DEVELOP (script deja repete sur la place de test) : l'utilisateur le valide
//   POST /api/worker/develop-apply   appliquer un changement VALIDE : verrou court de DEVELOP, et de quoi l'ouvrir (le script vient d'ici)
//   POST /api/worker/develop-done    compte rendu de l'application (verrou rendu)
// Le Worker ouvre et ferme Studio lui-meme (sur sa machine) ; la cle Roblox reste sur le Host : seuls des fichiers de place transitent.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { leaseOfChat, leasePlaceId, recordPlaceTest, releaseChatLease, reserveBench, isThreeD, setLeaseState, setLeaseTarget, setThreeD, type LeaseSource } from './place-leases.ts'
import { listSlots, placeForSlot } from './slots.ts'
import { LOCK_MS, MAX_SCRIPT, MAX_TITLE, beginApply, finishApply, proposePatch } from './develop-patches.ts'
import { isBusy, publishPlaceFile, publishWhenFree } from './place-publish.ts'
import { listExperiences, type Experience, type Project } from './projects.ts'
import { getAccount, usableKey } from './roblox-accounts.ts'
import type { RobloxClient } from './roblox.ts'
import { findWorkerByToken } from './workers.ts'

interface Ctx { db: Db; roblox: RobloxClient; publishOpts?: Parameters<typeof publishWhenFree>[4] }

const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : null)
const PLACE_MAGIC = '<roblox'

/** Ce que l'agent recoit : de quoi ouvrir la place dans Studio et la tester. */
const leaseJson = (e: Experience, placeId: number, source: LeaseSource, extra: Record<string, unknown> = {}) => ({
  placeId: String(placeId), universeId: String(e.universe_id), label: e.label, source,
  studioUrl: `roblox-studio:1+launchmode:edit+task:EditPlace+placeId:${placeId}+universeId:${e.universe_id}`, ...extra,
})

export function leaseRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, roblox } = ctx

  const workerChat = (c: Context, rawJob: unknown): Response | { userId: number; chatId: number; jobId: number; project: Project } => {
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
    return { userId: worker.user_id, chatId: chat_id, jobId: jobId!, project }
  }

  /** Compte Roblox (utilisateur) avec lequel le Worker ouvre Studio : celui du projet, qui a acces a ses places de test. */
  const studioUser = (userId: number, project: Project) => {
    const account = project.roblox_account_id ? getAccount(db, userId, project.roblox_account_id) : undefined
    return account?.roblox_user_id && /^\d{1,20}$/.test(String(account.roblox_user_id)) ? String(account.roblox_user_id) : null
  }

  /** Cle Roblox du compte du projet (lever une erreur lisible sinon). */
  const keyOf = (userId: number, project: Project): string | { error: string } => {
    const account = project.roblox_account_id ? getAccount(db, userId, project.roblox_account_id) : undefined
    if (!account) return { error: "Ce projet n'a pas de compte Roblox rattache : l'utilisateur doit en choisir un sur la page du projet." }
    try { return usableKey(db, account) } catch (e) { return { error: e instanceof Error ? e.message : 'Cle Roblox invalide.' } }
  }

  // Reservation d'une place de test pour un EMPLACEMENT du jeu (?slot=lobby) : la place DEVELOP de cet emplacement (ou le Template.rbxl envoye) est
  // publiee sur la place du banc d'essai associee a cet emplacement, sinon sur sa place de depart. Un projet sans emplacements : comme avant (DEVELOP).
  app.post('/api/worker/place-lease', async (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const slots = listSlots(db, w.project.id).filter((s) => s.status === 'ready')
    const rawSlot = (c.req.query('slot') ?? '').trim()
    const slot = rawSlot ? slots.find((s) => s.name.toLowerCase() === rawSlot.toLowerCase())?.name ?? null : null
    const names = slots.map((s) => s.name).join(', ')
    if (rawSlot && !slot) return c.json({ error: `Emplacement inconnu : « ${rawSlot.slice(0, 40)} ». Emplacements du projet : ${names || 'aucun'}.` }, 400)
    if (!rawSlot && slots.length) return c.json({ error: `Precise l'emplacement a tester (place) : ${names}.` }, 400)

    const current = leaseOfChat(db, w.chatId)
    if (current) {
      if ((current.slot ?? null) !== slot) return c.json({ error: `Ce chat a deja la place de test « ${current.experience.label} » pour l'emplacement ${current.slot ?? '(aucun)'} : libere-la (test_place release) avant d'en prendre une pour ${slot ?? '(aucun)'}.` }, 409)
      // sa place « testing » : l'utilisateur lui a fait un retour, il y retourne travailler (rien n'est republie)
      if (current.state === 'testing') setLeaseState(db, w.chatId, 'working')
      return c.json(leaseJson(current.experience, leasePlaceId(current), current.source, { slot, status: current.state === 'testing' ? 'resumed' : 'already-leased', robloxUserId: studioUser(w.userId, w.project) }))
    }
    const body = Buffer.from(await c.req.arrayBuffer())
    if (body.length && body.subarray(0, PLACE_MAGIC.length).toString('latin1') !== PLACE_MAGIC) return c.json({ error: "Template.rbxl n'est pas un fichier de place Roblox." }, 400)
    const source: LeaseSource = body.length ? 'template' : 'develop'
    const benches = listExperiences(db, w.project.id).filter((e) => e.kind === 'bench')
    if (!benches.length) return c.json({ error: "Ce projet n'a aucune place de test : l'utilisateur doit ajouter des experiences « Bench » (onglet Experiences du projet)." }, 409)
    const develop = listExperiences(db, w.project.id).find((e) => e.kind === 'dev')
    let developPlace: number | null = null
    if (source === 'develop') {
      if (!develop) return c.json({ error: "Ce projet n'a pas d'experience Dev (DEVELOP, la reference) : l'utilisateur doit l'ajouter (onglet Experiences du projet)." }, 409)
      developPlace = slot ? placeForSlot(db, develop.id, slot) : develop.place_id
      if (developPlace === null) return c.json({ error: `Aucune place DEVELOP n'est associee a l'emplacement ${slot} : l'utilisateur doit l'associer (onglet Experiences du projet, experience Dev).` }, 409)
    }
    const key = keyOf(w.userId, w.project)
    if (typeof key !== 'string') return c.json(key, 409)

    // Une place sur laquelle un Studio est encore ouvert est refusee par Roblox (« Server is busy ») : on passe a la place libre suivante.
    // Si toutes les places libres sont dans ce cas, on attend que la premiere se libere (Studio ferme depuis peu : Roblox met jusqu'a ~3 min a le voir).
    let data: Buffer | null = source === 'develop' ? null : body
    const busy: Experience[] = []
    let got: Experience | null = null
    let target = 0
    let r: Awaited<ReturnType<typeof publishWhenFree>> | null = null
    for (let wait = false; ;) {
      got = reserveBench(db, w.project.id, w.chatId, source, Date.now(), wait ? [] : busy.map((e) => e.id))
      if (!got) {
        if (busy.length && !wait) { wait = true; continue }
        return c.json({ error: `Aucune place de test disponible (${benches.length} au total : en travail ou en test). Demande a l'utilisateur d'en liberer une ou d'ajouter un banc d'essai.` }, 409)
      }
      const bench = got
      target = (slot ? placeForSlot(db, bench.id, slot) : null) ?? bench.place_id
      setLeaseTarget(db, w.chatId, slot, target)
      const undo = () => db.prepare('DELETE FROM place_leases WHERE experience_id = ? AND chat_id = ?').run(bench.id, w.chatId)
      if (!data) {
        try { data = await roblox.downloadPlace(key, String(developPlace)) } catch (e) {
          undo()
          return c.json({ error: `Recuperation de la place DEVELOP${slot ? ` (${slot})` : ''} impossible : ${e instanceof Error ? e.message : 'erreur Roblox'}` }, 502)
        }
      }
      r = wait ? await publishWhenFree(roblox, key, String(target), data, ctx.publishOpts) : await publishPlaceFile(roblox, key, String(target), data, ctx.publishOpts)
      if (!wait && isBusy(r)) { undo(); busy.push(bench); continue }
      if (r.status === 'failed') {
        undo()
        const skipped = busy.filter((e) => e.id !== bench.id).map((e) => e.label)
        return c.json({ error: `Publication sur ${bench.label} impossible : ${r.error}${skipped.length ? ` (Roblox refusait aussi : ${skipped.join(', ')})` : ''}` }, 502)
      }
      break
    }
    return c.json(leaseJson(got, target, source, { slot, status: r.status, version: r.status === 'published' ? r.version : null, skipped: busy.filter((e) => e.id !== got.id).map((e) => e.label), robloxUserId: studioUser(w.userId, w.project) }))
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
      const data = await roblox.downloadPlace(key, String(leasePlaceId(lease)))
      return c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Place-Id': String(leasePlaceId(lease)), ...(lease.slot ? { 'X-Slot': lease.slot } : {}) })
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
    const place = { label: lease.experience.label, placeId: String(leasePlaceId(lease)), slot: lease.slot }
    if (state === 'available') { releaseChatLease(db, w.chatId); return c.json({ released: place, state }) }
    setLeaseState(db, w.chatId, 'testing')
    const key = keyOf(w.userId, w.project)
    const tested = (published: boolean) => recordPlaceTest(db, w.jobId, w.chatId, { placeId: Number(place.placeId), label: place.label, slot: place.slot, published })
    if (typeof key !== 'string') { tested(false); return c.json({ released: place, state, published: false, error: key.error }) }
    let r: Awaited<ReturnType<typeof publishWhenFree>>
    try { r = await publishWhenFree(roblox, key, place.placeId, await roblox.downloadPlace(key, place.placeId), ctx.publishOpts) } catch (e) {
      r = { status: 'failed', error: `recuperation de la derniere sauvegarde impossible : ${e instanceof Error ? e.message : 'erreur Roblox'}` }
    }
    tested(r.status !== 'failed')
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

  // --- changements 3D de DEVELOP (voir develop-patches.ts) ---------------------------------------------------------------------------------
  const jsonBody = async (c: Context) => { try { const b = (await c.req.json()) as unknown; return b && typeof b === 'object' ? (b as Record<string, unknown>) : null } catch { return null } }

  app.post('/api/worker/develop-propose', async (c) => {
    const b = await jsonBody(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const w = workerChat(c, b.jobId)
    if (w instanceof Response) return w
    const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : ''
    const script = typeof b.script === 'string' ? b.script : ''
    if (!title) return c.json({ error: 'Donne un titre court au changement (title).' }, 400)
    if (!script.trim() || script.length > MAX_SCRIPT) return c.json({ error: `Script vide ou trop long (${MAX_SCRIPT} caracteres maximum).` }, 400)
    // repete sur la place de test que ce chat a en travail : c'est elle que l'utilisateur va tester avant de valider
    const lease = leaseOfChat(db, w.chatId)
    if (!lease || lease.state !== 'working') return c.json({ error: "Un changement DEVELOP se repete d'abord sur ta place de test : reserve-la (test_place lease) puis propose-le." }, 409)
    const slot = typeof b.slot === 'string' && b.slot ? b.slot : null
    if ((lease.slot ?? null) !== slot) return c.json({ error: `Ta place de test est celle de l'emplacement ${lease.slot ?? '(aucun)'}, pas ${slot ?? '(aucun)'}.` }, 409)
    const develop = listExperiences(db, w.project.id).find((e) => e.kind === 'dev')
    if (!develop) return c.json({ error: "Ce projet n'a pas d'experience Dev (DEVELOP)." }, 409)
    if ((slot ? placeForSlot(db, develop.id, slot) : develop.place_id) === null) return c.json({ error: `Aucune place DEVELOP n'est associee a l'emplacement ${slot}.` }, 409)
    const rehearsal = typeof b.rehearsal === 'string' ? b.rehearsal.slice(0, 2000) : ''
    const p = proposePatch(db, { projectId: w.project.id, chatId: w.chatId, jobId: w.jobId, slot, title, script, rehearsal })
    return c.json({ id: p.id, status: p.status })
  })

  app.post('/api/worker/develop-apply', async (c) => {
    const b = await jsonBody(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const w = workerChat(c, b.jobId)
    if (w instanceof Response) return w
    const id = int(b.patchId)
    if (id === null) return c.json({ error: 'Numero de changement invalide.' }, 400)
    const develop = listExperiences(db, w.project.id).find((e) => e.kind === 'dev')
    if (!develop) return c.json({ error: "Ce projet n'a pas d'experience Dev (DEVELOP)." }, 409)
    const slotOf = (db.prepare('SELECT slot FROM develop_patches WHERE id = ? AND chat_id = ?').get(id, w.chatId) as { slot: string | null } | undefined)
    if (!slotOf) return c.json({ error: `Changement DEVELOP n°${id} introuvable pour ce chat.` }, 404)
    const placeId = slotOf.slot ? placeForSlot(db, develop.id, slotOf.slot) : develop.place_id
    if (placeId === null) return c.json({ error: `Aucune place DEVELOP n'est associee a l'emplacement ${slotOf.slot}.` }, 409)
    const p = beginApply(db, w.project.id, w.chatId, id, placeId)
    if (typeof p === 'string') return c.json({ error: p }, 409)
    return c.json({ id: p.id, title: p.title, slot: p.slot, script: p.script, placeId: String(placeId), universeId: String(develop.universe_id), label: develop.label, lockMs: LOCK_MS, robloxUserId: studioUser(w.userId, w.project) })
  })

  app.post('/api/worker/develop-done', async (c) => {
    const b = await jsonBody(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const w = workerChat(c, b.jobId)
    if (w instanceof Response) return w
    const id = int(b.patchId)
    if (id === null) return c.json({ error: 'Numero de changement invalide.' }, 400)
    const p = finishApply(db, w.chatId, id, { ok: b.ok === true, retry: b.retry === true, error: typeof b.error === 'string' ? b.error : null, version: int(b.version) })
    if (!p) return c.json({ error: `Le changement n°${id} n'est pas en cours d'application.` }, 409)
    return c.json({ id: p.id, status: p.status })
  })
}
