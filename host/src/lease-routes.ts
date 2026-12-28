// Places de test : ce que l'IA d'un chat demande au Host (jeton du Worker ; une conversation EN COURS de ce Worker, designee par jobId).
//   POST /api/worker/place-lease     reserver une place (working). Une place disponible recoit la branche RoGit du chat (creee depuis main, la 3D de
//                                    DEVELOP, a la premiere reservation) ; la place « testing » de ce chat est reprise telle quelle.
//   POST /api/worker/place-release   liberer (Studio deja ferme) : la derniere sauvegarde de la place est COMMITEE sur la branche RoGit du chat, puis
//                                    state « testing » (la place est publiee pour que l'utilisateur teste) ou « available »
//   POST /api/worker/rogit           la 3D du chat dans RoGit : « status » (sa branche face a main) ou « merge » (main dans sa branche, place rendue)
//   POST /api/worker/develop-propose proposer un changement 3D de DEVELOP (script deja repete sur la place de test) : l'utilisateur le valide
//   POST /api/worker/develop-apply   appliquer un changement VALIDE : verrou court de DEVELOP, et de quoi l'ouvrir (le script vient d'ici)
//   POST /api/worker/develop-done    compte rendu de l'application (verrou rendu)
//   POST /api/worker/develop-build   construction de DEVELOP (tache « place.build ») : le code construit par Rojo, assemble avec la 3D de RoGit main
//                                    puis publie sur DEVELOP (voir place-build.ts), ou sur la place choisie depuis le tableur (balancing-publish.ts)
// Le Worker ouvre et ferme Studio lui-meme (sur sa machine) ; la cle Roblox reste sur le Host : seuls des fichiers de place transitent.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { leaseOfChat, leasePlaceId, recordPlaceTest, releaseChatLease, reserveBench, setLeaseState, setLeaseTarget, type LeaseSource } from './place-leases.ts'
import { benchPlaceFor, commitBench, projectKey, rogitRepos } from './place-rogit.ts'
import { MAIN, chatBranch, describeSummary, repoName, type Resolution, type Rogit } from './rogit.ts'
import { listSlots, placeForSlot } from './slots.ts'
import { LOCK_MS, MAX_SCRIPT, MAX_TITLE, beginApply, finishApply, proposePatch } from './develop-patches.ts'
import { isBusy, publishPlaceFile, publishWhenFree } from './place-publish.ts'
import { listExperiences, type Experience, type Project } from './projects.ts'
import { getAccount } from './roblox-accounts.ts'
import type { RobloxClient } from './roblox.ts'
import { findWorkerByToken } from './workers.ts'
import { buildDevelop, type Splice } from './place-build.ts'
import { destOf } from './balancing-publish.ts'

interface Ctx { db: Db; roblox: RobloxClient; rogit: Rogit; splice: Splice; publishOpts?: Parameters<typeof publishWhenFree>[4] }

const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : null)

/** Ce que l'agent recoit : de quoi ouvrir la place dans Studio et la tester. */
const leaseJson = (e: Experience, placeId: number, source: LeaseSource, extra: Record<string, unknown> = {}) => ({
  placeId: String(placeId), universeId: String(e.universe_id), label: e.label, source,
  studioUrl: `roblox-studio:1+launchmode:edit+task:EditPlace+placeId:${placeId}+universeId:${e.universe_id}`, ...extra,
})

export function leaseRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, roblox, rogit } = ctx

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
  const keyOf = (userId: number, project: Project) => projectKey(db, userId, project)

  /** Emplacement demande (?slot= ou corps) parmi ceux du projet ; erreur lisible sinon. Un projet sans emplacements : null. */
  const pickSlot = (project: Project, raw: string): { slot: string | null } | { error: string } => {
    const slots = listSlots(db, project.id).filter((s) => s.status === 'ready')
    const rawSlot = raw.trim()
    const slot = rawSlot ? slots.find((s) => s.name.toLowerCase() === rawSlot.toLowerCase())?.name ?? null : null
    const names = slots.map((s) => s.name).join(', ')
    if (rawSlot && !slot) return { error: `Emplacement inconnu : « ${rawSlot.slice(0, 40)} ». Emplacements du projet : ${names || 'aucun'}.` }
    if (!rawSlot && slots.length) return { error: `Precise l'emplacement (place) : ${names}.` }
    return { slot }
  }

  // Reservation d'une place de test pour un EMPLACEMENT du jeu (?slot=lobby) : la branche RoGit du chat (sa 3D) est exportee puis publiee sur la place
  // du banc d'essai associee a cet emplacement, sinon sur sa place de depart. Un projet sans emplacements : un seul depot RoGit, sur la place DEVELOP.
  app.post('/api/worker/place-lease', async (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const so = pickSlot(w.project, c.req.query('slot') ?? '')
    if ('error' in so) return c.json({ error: so.error }, 400)
    const { slot } = so

    const current = leaseOfChat(db, w.chatId)
    if (current) {
      if ((current.slot ?? null) !== slot) return c.json({ error: `Ce chat a deja la place de test « ${current.experience.label} » pour l'emplacement ${current.slot ?? '(aucun)'} : libere-la (test_place release) avant d'en prendre une pour ${slot ?? '(aucun)'}.` }, 409)
      // sa place « testing » : l'utilisateur lui a fait un retour, il y retourne travailler (rien n'est republie)
      if (current.state === 'testing') setLeaseState(db, w.chatId, 'working')
      return c.json(leaseJson(current.experience, leasePlaceId(current), current.source, { slot, status: current.state === 'testing' ? 'resumed' : 'already-leased', robloxUserId: studioUser(w.userId, w.project) }))
    }
    const source: LeaseSource = 'rogit'
    const benches = listExperiences(db, w.project.id).filter((e) => e.kind === 'bench')
    if (!benches.length) return c.json({ error: "Ce projet n'a aucune place de test : l'utilisateur doit ajouter des experiences « Bench » (onglet Experiences du projet)." }, 409)
    const key = keyOf(w.userId, w.project)
    if (typeof key !== 'string') return c.json(key, 409)
    // la place a publier : la branche RoGit du chat, exportee sur la base de DEVELOP (code et services hors 3D)
    const bench3d = await benchPlaceFor(ctx, key, w.project, slot, w.chatId)
    if ('error' in bench3d) return c.json({ error: bench3d.error }, bench3d.status)

    // Une place sur laquelle un Studio est encore ouvert est refusee par Roblox (« Server is busy ») : on passe a la place libre suivante.
    // Si toutes les places libres sont dans ce cas, on attend que la premiere se libere (Studio ferme depuis peu : Roblox met jusqu'a ~3 min a le voir).
    const data = bench3d.data
    const busy: Experience[] = []
    let got: Experience | null = null
    let target = 0
    let r: Awaited<ReturnType<typeof publishWhenFree>> | null = null
    for (let wait = false; ;) {
      got = reserveBench(db, w.project.id, w.chatId, source, Date.now(), wait ? [] : busy.map((e) => e.id))
      if (!got) {
        if (busy.length && !wait) { wait = true; continue }
        // attendre ne sert a rien : c'est l'utilisateur qui libere les places. Moins de 400 caracteres : test_place coupe les erreurs au-dela.
        return c.json({ error: `Aucune place de test disponible (${benches.length} au total : en travail ou en test). NE REESSAIE PAS et n'attends pas (ni sleep, ni nouvel appel) : seul l'utilisateur peut en liberer une. Termine ce qui ne demande pas de place, puis arrete-toi et dis-lui clairement, dans ta reponse ou ton compte rendu, de liberer une place ou d'ajouter un banc d'essai.` }, 409)
      }
      const bench = got
      target = (slot ? placeForSlot(db, bench.id, slot) : null) ?? bench.place_id
      setLeaseTarget(db, w.chatId, slot, target)
      const undo = () => db.prepare('DELETE FROM place_leases WHERE experience_id = ? AND chat_id = ?').run(bench.id, w.chatId)
      r = wait ? await publishWhenFree(roblox, key, String(target), data, ctx.publishOpts) : await publishPlaceFile(roblox, key, String(target), data, ctx.publishOpts)
      if (!wait && isBusy(r)) { undo(); busy.push(bench); continue }
      if (r.status === 'failed') {
        undo()
        const skipped = busy.filter((e) => e.id !== bench.id).map((e) => e.label)
        return c.json({ error: `Publication sur ${bench.label} impossible : ${r.error}${skipped.length ? ` (Roblox refusait aussi : ${skipped.join(', ')})` : ''}` }, 502)
      }
      break
    }
    return c.json(leaseJson(got, target, source, { slot, status: r.status, version: r.status === 'published' ? r.version : null, skipped: busy.filter((e) => e.id !== got.id).map((e) => e.label), robloxUserId: studioUser(w.userId, w.project), branch: bench3d.branch, branchCreated: bench3d.created }))
  })

  // Liberation (le Worker a deja ferme Studio). La derniere sauvegarde de la place est d'abord COMMITEE sur la branche RoGit du chat : c'est la seule
  // sauvegarde de sa 3D. Si ce commit echoue, la place reste a ce chat (« testing » : rien ne l'ecrase) et l'erreur est renvoyee. Puis « testing » : cette
  // sauvegarde est publiee, comme le bouton « Publish last saved », pour que l'utilisateur teste (un echec de publication est signale, la place passe
  // quand meme en test) ; « available » : la place est rendue.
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
    const key = keyOf(w.userId, w.project)
    const chatTitle = (db.prepare('SELECT title FROM chats WHERE id = ?').get(w.chatId) as { title: string } | undefined)?.title ?? ''
    // 1. derniere sauvegarde de la place, commitee sur la branche RoGit du chat (un bail d'avant RoGit n'a pas de branche : rien a commiter)
    let data: Buffer | null = null
    let commit: Awaited<ReturnType<typeof commitBench>> = null
    let commitError: string | null = null
    if (lease.source === 'rogit') {
      try {
        if (typeof key !== 'string') throw new Error(key.error)
        data = await roblox.downloadPlace(key, place.placeId)
        commit = await commitBench(ctx, w.project, lease.slot, w.chatId, chatTitle, data)
      } catch (e) { commitError = e instanceof Error ? e.message : 'erreur' }
    }
    const rogitJson = commit ? { branch: commit.branch, commit: commit.commit, created: commit.created, summary: commit.summary, text: describeSummary(commit.summary) } : commitError ? { error: commitError } : null
    if (commitError) {
      // rien n'est perdu : la place reste a ce chat, sa sauvegarde intacte ; un prochain release recommitera
      setLeaseState(db, w.chatId, 'testing', { uncommitted: true })
      return c.json({ released: place, state: 'kept', published: false, rogit: rogitJson, error: `Commit RoGit impossible : ${commitError}` })
    }
    if (state === 'available') { releaseChatLease(db, w.chatId); return c.json({ released: place, state, rogit: rogitJson }) }
    // 2. mise en test : cette meme sauvegarde est publiee
    setLeaseState(db, w.chatId, 'testing')
    const tested = (published: boolean) => recordPlaceTest(db, w.jobId, w.chatId, { placeId: Number(place.placeId), label: place.label, slot: place.slot, published })
    if (typeof key !== 'string') { tested(false); return c.json({ released: place, state, published: false, rogit: rogitJson, error: key.error }) }
    let r: Awaited<ReturnType<typeof publishWhenFree>>
    try { r = await publishWhenFree(roblox, key, place.placeId, data ?? await roblox.downloadPlace(key, place.placeId), ctx.publishOpts) } catch (e) {
      r = { status: 'failed', error: `recuperation de la derniere sauvegarde impossible : ${e instanceof Error ? e.message : 'erreur Roblox'}` }
    }
    tested(r.status !== 'failed')
    return c.json({ released: place, state, published: r.status !== 'failed', version: r.status === 'published' ? r.version : null, rogit: rogitJson, error: r.status === 'failed' ? r.error : null })
  })

  // La 3D du chat dans RoGit. « status » : sa branche face a main (DEVELOP) ; « merge » : main fusionne dans sa branche, avec les resolutions de
  // conflits donnees d'avance (sinon la fusion est annulee et les conflits renvoyes). Pas de fusion tant que le chat a une place de test pour cet
  // emplacement : la liberation commite la place, et la prochaine reservation repart de la branche fusionnee.
  app.post('/api/worker/rogit', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    const so = pickSlot(w.project, typeof b.slot === 'string' ? b.slot : '')
    if ('error' in so) return c.json({ error: so.error }, 400)
    const { slot } = so
    if (!rogit.bin) return c.json({ error: "RoGit n'est pas installe sur le Host (ROGIT_BIN)." }, 409)
    const repo = repoName(w.project.id, slot)
    if (!(await rogitRepos(rogit)).has(repo)) return c.json({ error: `RoGit n'est pas active pour ${slot ?? 'ce projet'} : l'utilisateur doit l'activer (page du projet, carte « Emplacements du jeu »).` }, 409)
    const branch = chatBranch(w.chatId)
    try {
      const exists = (await rogit.branches(repo)).some((x) => x.name === branch)
      if (b.action === 'status') {
        const main = await rogit.log(repo, MAIN, 50)
        if (!exists) return c.json({ repo, branch, exists: false, main: main.slice(0, 5) })
        const mine = await rogit.log(repo, branch, 200)
        const known = new Set(mine.map((x) => x.commit))
        const behind = main.filter((x) => !known.has(x.commit))
        const fromMain = new Set(main.map((x) => x.commit))
        return c.json({ repo, branch, exists: true, behind: behind.length, behindCommits: behind.slice(0, 10), commits: mine.filter((x) => !fromMain.has(x.commit)).slice(0, 10), diffFromMain: describeSummary(await rogit.diff(repo, MAIN, branch)) })
      }
      if (b.action === 'merge') {
        const lease = leaseOfChat(db, w.chatId)
        if (lease && (lease.slot ?? null) === slot) return c.json({ error: `Ta place de test « ${lease.experience.label} » est encore a toi (${lease.state === 'testing' ? 'en test' : 'en travail'}) : libere-la d'abord (test_place release, test=false), ce qui commite son etat, puis fusionne. Ta prochaine reservation repartira de la branche fusionnee.` }, 409)
        if (!exists) await rogit.ensureBranch(repo, branch, MAIN)
        const resolutions: Record<string, Resolution> = {}
        if (b.resolutions && typeof b.resolutions === 'object' && !Array.isArray(b.resolutions)) {
          for (const [id, v] of Object.entries(b.resolutions as Record<string, unknown>).slice(0, 500)) {
            if (!/^c-[0-9a-f]{8}$/.test(id) || !v || typeof v !== 'object') continue
            const o = v as Record<string, unknown>
            if (o.pick === 'ours' || o.pick === 'theirs' || o.pick === 'base') resolutions[id] = { pick: o.pick }
            else if ('value' in o) resolutions[id] = { value: o.value }
          }
        }
        const r = await rogit.merge(repo, branch, MAIN, resolutions, `Fusion de DEVELOP (main) dans ${branch}`)
        return c.json(r.status === 'conflicts' ? { repo, branch, ...r } : { repo, branch, ...r, text: describeSummary(r.summary) })
      }
      return c.json({ error: 'Action inconnue : « status » ou « merge ».' }, 400)
    } catch (e) {
      return c.json({ error: `RoGit : ${e instanceof Error ? e.message : 'erreur'}` }, 502)
    }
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

  // Construction de DEVELOP (tache « place.build » EN COURS de ce Worker) : { jobId, slot, commit, projectJson, code (base64) }. Le projet est celui de la tache.
  app.post('/api/worker/develop-build', async (c) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const worker = token ? findWorkerByToken(db, token) : undefined
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const jobId = int(b?.jobId)
    const job = jobId === null ? undefined : db.prepare("SELECT payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind = 'place.build'").get(jobId, worker.id, worker.user_id) as { payload_json: string } | undefined
    if (!job) return c.json({ error: 'Aucune construction de DEVELOP en cours sur ce Worker.' }, 403)
    let payload: { projectId?: unknown; slots?: unknown; check?: unknown; branch?: unknown; target?: unknown }
    try { payload = JSON.parse(job.payload_json) as typeof payload } catch { payload = {} }
    const project = typeof payload.projectId === 'number' ? db.prepare('SELECT * FROM projects WHERE id = ? AND owner_id = ?').get(payload.projectId, worker.user_id) as Project | undefined : undefined
    if (!project) return c.json({ error: 'Projet introuvable.' }, 403)
    if (payload.check) return c.json({ error: 'Cette tache verifie seulement que le code compile : redemarre ce Worker pour qu\'il prenne la derniere version.' }, 409)
    const slot = typeof b.slot === 'string' && b.slot ? b.slot : null
    if (!Array.isArray(payload.slots) || !payload.slots.includes(slot ?? '')) return c.json({ error: `Emplacement non demande par cette tache : ${slot ?? '(aucun)'}.` }, 400)
    if (typeof b.code !== 'string' || !b.code || typeof b.projectJson !== 'string') return c.json({ error: 'Champs « code » (base64) et « projectJson » requis.' }, 400)
    const commit = typeof b.commit === 'string' && /^[0-9a-f]{4,40}$/i.test(b.commit) ? b.commit : null
    // une tache qui vise une autre branche et une autre place : tout vient de la tache ; un Worker trop ancien aurait construit la branche principale
    const dest = payload.target === undefined ? undefined : destOf(db, project, slot, payload)
    if (dest && 'error' in dest) return c.json({ ok: false, error: dest.error }, 409)
    if (dest && b.branch !== dest.branch) return c.json({ ok: false, error: `Ce Worker n'a pas construit la branche ${dest.branch} : redemarre-le pour qu'il prenne la derniere version.` }, 409)
    const r = await buildDevelop(ctx, worker.user_id, project, slot, { code: Buffer.from(b.code, 'base64'), projectJson: b.projectJson, commit }, dest)
    return r.ok ? c.json(r) : c.json(r, 409)
  })

}
