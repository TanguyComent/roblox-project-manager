// Chats IA d'un projet : creer / ouvrir / renommer / supprimer un chat, envoyer un message (= une tache `ai.chat` sur un Worker), annuler une reponse,
// et un endpoint « live » que la page interroge pour se mettre a jour sans rechargement.
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { accountRequires, accountsOfPayload, chatAccount, jobAccounts, setChatAccount, type AiAccount } from './ai-accounts.ts'
import { accountsCardBody } from './ai-account-routes.ts'
import { chatAccountsHtml } from './ai-account-views.ts'
import { MAX_PAGE_BYTES, MAX_PAGES_PER_MESSAGE, chatCostLabel, chatListHtml, chatMetaHtml, chatPage, chatPaneHtml, threadHtml } from './chat-views.ts'
import { pageBlocks } from './markdown.ts'
import {
  DEFAULT_TITLE, MAX_PROMPT, allJobIds, activityByJob, addExchange, aiCatalog, createChatIn, createFolder, deleteChat, deleteFolder, choiceOk, getChat, handoverNote, hasAnswer, interruptedNote, providerInfo, providerOk, setAiDefault, getFolder, hasPendingReply, listChats, listFolders, searchChats, SEARCH_LIMIT,
  listMessages, markSeen, moveChat, nextMode, setAgentMode, pendingJobIds, renameChat, renameFolder, setChatPrefs, syncChat, titleFromFirstMessage, titleProblem, wantsAiTitle, type Chat, type Provider,
} from './chats.ts'
import {
  AttachmentError, type Attachment, attachToMessage, attachmentsForMessages, chatAttachments, deleteChatAttachments, deleteStaged, getAttachment, isInline, listStaged, readBytes, saveStaged, stagedByIds,
} from './attachments.ts'
import { config } from './config.ts'
import { mergeChat, mergePreview } from './chat-merge.ts'
import { hasPending3d, mergeChat3d, preview3d } from './chat-merge-3d.ts'
import type { RobloxClient } from './roblox.ts'
import { describeSummary, type Rogit } from './rogit.ts'
import { buildableSlots, buildPayload } from './place-build.ts'
import { uiTemplateOf } from './github-connection.ts'
import type { GithubFactory } from './github.ts'
import type { Db } from './db.ts'
import { defaultSoftwareOf } from './model-settings.ts'
import { deleteGeneratedOfChat, generatedForJobs } from './generated.ts'
import { deleteSoundsOfChat, soundsForJobs } from './sounds.ts'
import { listLibrarySounds, matchesSound } from './sound-library.ts'
import { soundLength } from './sound-views.ts'
import { deleteDraftsOfJobs, getModel, listModels, modelsForJobs, readModel, resolveModel } from './models.ts'
import { getImage, listImages, readImage } from './library.ts'
import { matchesModel } from './models-views.ts'
import { byRecent } from './library-views.ts'
import { deletePreviewsOfJobs, previewsForJobs } from './previews.ts'
import { leaseOfChat, placeTestsForJobs, releaseTestingOfChat } from './place-leases.ts'
import { applyPrompt, decidePatch, patchesForJobs, revokePatch } from './develop-patches.ts'
import { getProject, type Project } from './projects.ts'
import { messagePage } from './views.ts'
import type { WorkerHub } from './worker-hub.ts'
import { getJob } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>
type Status = 200 | 400 | 403 | 404 | 409

interface Ctx {
  db: Db
  hub: WorkerHub
  html: (c: Context, body: string, status?: Status) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
  githubFor: GithubFactory
  roblox: RobloxClient
  rogit: Rogit
}

/** Outils qu'un Worker doit avoir pour repondre : git (dossier de la branche) et le CLI de l'IA du chat (Claude Code ou Codex). */
export const chatRequires = (provider: Provider, account: AiAccount | null = null) => ['git', providerInfo(provider).tool, ...accountRequires(account)]

const intParam = (c: Context, name: string) => { const v = c.req.param(name); return v && /^\d{1,12}$/.test(v) ? Number(v) : null }
const asciiName = (n: string) => n.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
const wantsJson =(c: Context) => (c.req.header('accept') ?? '').includes('application/json')

export function chatRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, hub, html, form, csrfOk, requireFull, githubFor, roblox, rogit } = ctx
  /**
   * Bouton « Merger dans main » : du code (branche git ouverte) ou de la 3D (commits RoGit pas encore dans main) a fusionner.
   */
  const canMerge = (project: Project, chat: Chat | null | undefined) => !!chat && ((!!project.github_repo && chat.branch_open && !chat.base_branch) || hasPending3d(db, chat.id))

  // Garde commune : session complete, jeton CSRF (POST), projet de l'utilisateur et, si l'adresse en contient un, chat de ce projet.
  const guard = async (c: Context, opts: { post?: boolean; chat?: boolean; raw?: boolean } = {}) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    // raw : corps binaire (televersement) : le jeton CSRF est dans l'en-tete X-CSRF, le corps n'est pas un formulaire
    const f = opts.post && !opts.raw ? await form(c) : { s: (_: string) => '' }
    if (opts.post && !csrfOk(c, opts.raw ? c.req.header('x-csrf') ?? '' : f.s('csrf'))) return { res: wantsJson(c) ? c.json({ error: 'Session expiree : recharge la page.' }, 403) : c.text('Jeton invalide', 403) } as const
    const pid = intParam(c, 'id')
    const project = pid === null ? undefined : getProject(db, a.user.id, pid)
    const notFound = (what: string) => ({ res: html(c, messagePage(`${what} introuvable`, "Cet element n'existe pas ou ne t'appartient pas.", 404).html, 404) }) as const
    if (!project) return notFound('Projet')
    let chat: Chat | undefined
    if (opts.chat) {
      const cid = intParam(c, 'cid')
      chat = cid === null ? undefined : getChat(db, project.id, cid)
      if (!chat) return notFound('Chat')
    }
    return { a, f, project, chat } as const
  }

  const viewer = (a: Auth) => ({ email: a.user.email, csrf: a.session.csrf })

  /** Reporte les taches terminees dans tous les chats du projet (le chat ouvert est ensuite marque comme lu). */
  const syncProject = (a: Auth, project: Project, activeId: number | null) => {
    for (const ch of listChats(db, project.id)) syncChat(db, a.user.id, ch.id)
    if (activeId !== null) markSeen(db, activeId)
    return listChats(db, project.id)
  }

  const snapshot = (a: Auth, project: Project, activeId: number | null) => {
    const chats = syncProject(a, project, activeId)
    const chat = activeId === null ? null : chats.find((x) => x.id === activeId) ?? null
    const messages = chat ? listMessages(db, chat.id) : []
    const files = chat ? attachmentsForMessages(db, messages.map((m) => m.id)) : new Map()
    const staged = chat ? listStaged(db, chat.id) : []
    const jobIds = messages.flatMap((m) => (m.job_id ? [m.job_id] : []))
    const events = activityByJob(db, jobIds)
    const previews = previewsForJobs(db, jobIds)
    const models = modelsForJobs(db, jobIds)
    const generated = generatedForJobs(db, jobIds)
    const sounds = soundsForJobs(db, jobIds)
    const placeTests = placeTestsForJobs(db, jobIds)
    const patches = patchesForJobs(db, jobIds)
    const pendingMsg = messages.find((m) => m.status === 'pending')
    const pending = !!pendingMsg
    // les outils demandes par la tache elle-meme : le compte du chat a pu changer depuis
    const queued = pendingMsg?.job_status === 'queued' && pendingMsg.job_id ? getJob(db, a.user.id, pendingMsg.job_id) : undefined
    const noWorker = !!queued && !!chat && !hub.hasCapable(a.user.id, queued.requires, chat.worker_id)
    const account = queued && chat ? accountsOfPayload(queued.payload)[chat.provider] : undefined
    const noWorkerAccount = account && account.id !== null ? account.label : null
    const accountsHtml = chat ? chatAccountsHtml(db, a.user.id, chat) : ''
    const lease = chat ? leaseOfChat(db, chat.id) : undefined
    return { chats, folders: listFolders(db, project.id), chat, lease: lease ? { label: lease.experience.label, placeId: lease.experience.place_id, state: lease.state } : null, messages, files, staged, events, models, generated, sounds, placeTests, patches, previews, pending, noWorker, noWorkerAccount, accountsHtml, catalog: aiCatalog(db, a.user.id), canMerge: canMerge(project, chat) }
  }

  const renderPage = (c: Context, a: Auth, project: Project, activeId: number | null, error?: string, status: Status = 200) => {
    const s = snapshot(a, project, activeId)
    return html(c, chatPage({ ...viewer(a), project, ...s, error }), status)
  }

  // Page Compte : IA, modele et effort d'un nouveau chat.
  app.post('/account/ai', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return c.text('Jeton invalide', 403)
    const provider = f.s('provider')
    if (!providerOk(provider) || !choiceOk(aiCatalog(db, a.user.id), provider, f.s('model'), f.s('effort'))) return c.text('IA, modele ou effort inconnu', 400)
    setAiDefault(db, a.user.id, provider, f.s('model'), f.s('effort'))
    return c.redirect('/account?i=saved#ai', 303)
  })

  // Sans chat choisi : on ouvre le plus recent (ou l'ecran d'accueil s'il n'y en a pas encore).
  app.get('/projects/:id{[0-9]+}/chats', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const chats = listChats(db, g.project.id)
    if (chats.length) return c.redirect(`/projects/${g.project.id}/chats/${chats[0].id}`, 302)
    return renderPage(c, g.a, g.project, null)
  })

  app.post('/projects/:id{[0-9]+}/chats', async (c) => {
    const g = await guard(c, { post: true })
    if ('res' in g) return g.res
    const title = g.f.s('title').trim() || DEFAULT_TITLE
    const problem = titleProblem(title)
    if (problem) return wantsJson(c) ? c.json({ error: problem }, 400) : renderPage(c, g.a, g.project, null, problem, 400)
    const folder = /^\d{1,12}$/.test(g.f.s('folder')) ? Number(g.f.s('folder')) : null // dossier inconnu : le chat reste a la racine
    const chat = createChatIn(db, g.project.id, title, folder)
    return wantsJson(c) ? c.json({ ok: true, id: chat.id }) : c.redirect(`/projects/${g.project.id}/chats/${chat.id}`, 303)
  })

  // Liste de gauche seule (dossiers compris), interrogee par la page : elle ne depend pas du chat ouvert, la page marque elle-meme les chats ouverts.
  app.get('/projects/:id{[0-9]+}/chats/sidebar', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const chats = syncProject(g.a, g.project, null)
    c.header('Cache-Control', 'no-store')
    return c.json({
      list: chatListHtml({ project: g.project, chats, folders: listFolders(db, g.project.id), csrf: g.a.session.csrf }),
      busy: chats.some((x) => x.state === 'running' || x.state === 'queued'),
      unread: chats.filter((x) => x.state === 'unread').length,
      ids: chats.map((x) => x.id),
    })
  })

  // Changer de chat depuis la barre d'un volet : les chats les plus recemment crees, filtres par mot-cle (20 au plus)
  app.get('/projects/:id{[0-9]+}/chats/search', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    c.header('Cache-Control', 'no-store')
    const q = (c.req.query('q') ?? '').slice(0, 80)
    return c.json({ chats: searchChats(db, g.project.id, q), limit: SEARCH_LIMIT })
  })

  // --- dossiers de chats : creer, renommer, supprimer (les chats retournent a la racine) ; ranger un chat -------------------------------
  const done = (c: Context, project: Project, extra: Record<string, unknown> = {}) =>
    (wantsJson(c) ? c.json({ ok: true, ...extra }) : c.redirect(`/projects/${project.id}/chats`, 303))
  const refuse = (c: Context, a: Auth, project: Project, error: string) =>
    (wantsJson(c) ? c.json({ error }, 400) : renderPage(c, a, project, null, error, 400))
  const folderOf = (c: Context, project: Project) => { const fid = intParam(c, 'fid'); return fid === null ? undefined : getFolder(db, project.id, fid) }
  const noFolder = (c: Context) => (wantsJson(c) ? c.json({ error: 'Dossier introuvable.' }, 404) : c.text('Dossier introuvable', 404))

  app.post('/projects/:id{[0-9]+}/folders', async (c) => {
    const g = await guard(c, { post: true })
    if ('res' in g) return g.res
    const r = createFolder(db, g.project.id, g.f.s('name').trim())
    return typeof r === 'string' ? refuse(c, g.a, g.project, r) : done(c, g.project, { id: r.id })
  })

  app.post('/projects/:id{[0-9]+}/folders/:fid{[0-9]+}/rename', async (c) => {
    const g = await guard(c, { post: true })
    if ('res' in g) return g.res
    const folder = folderOf(c, g.project)
    if (!folder) return noFolder(c)
    const problem = renameFolder(db, g.project.id, folder.id, g.f.s('name').trim())
    return problem ? refuse(c, g.a, g.project, problem) : done(c, g.project)
  })

  app.post('/projects/:id{[0-9]+}/folders/:fid{[0-9]+}/delete', async (c) => {
    const g = await guard(c, { post: true })
    if ('res' in g) return g.res
    const folder = folderOf(c, g.project)
    if (!folder) return noFolder(c)
    deleteFolder(db, g.project.id, folder.id)
    return done(c, g.project)
  })

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/move', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    const raw = g.f.s('folder')
    if ((raw !== '' && !/^\d{1,12}$/.test(raw)) || !moveChat(db, g.project.id, g.chat!.id, raw === '' ? null : Number(raw))) return refuse(c, g.a, g.project, 'Dossier inconnu.')
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect(`/projects/${g.project.id}/chats/${g.chat!.id}`, 303)
  })

  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    return renderPage(c, g.a, g.project, g.chat!.id)
  })

  // Un volet entier (en-tete, conversation, saisie) pour l'ouvrir dans la page sans la recharger (voir public/chat.js).
  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/pane', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    const s = snapshot(g.a, g.project, g.chat!.id)
    c.header('Cache-Control', 'no-store')
    return c.json({ html: chatPaneHtml({ ...viewer(g.a), project: g.project, ...s }) })
  })

  // Fragments HTML + etat, interroges par la page (voir public/chat.js).
  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/live', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    const s = snapshot(g.a, g.project, g.chat!.id)
    c.header('Cache-Control', 'no-store')
    return c.json({
      thread: threadHtml({ files: s.files, chatUrl: `/projects/${g.project.id}/chats/${g.chat!.id}`, messages: s.messages, events: s.events, previews: s.previews, models: s.models, generated: s.generated, sounds: s.sounds, placeTests: s.placeTests, patches: s.patches, csrf: g.a.session.csrf, noWorker: s.noWorker, noWorkerAccount: s.noWorkerAccount, provider: s.chat?.provider, workerName: s.chat?.worker_name ?? null }),
      pending: s.pending,
      accounts: s.accountsHtml,
      busy: s.chats.some((x) => x.state === 'running' || x.state === 'queued'),
      unread: s.chats.filter((x) => x.state === 'unread').length,
      title: s.chat?.title ?? '',
      cost: chatCostLabel(s.messages),
      // l'IA peut ouvrir sa branche (ou une fusion la refermer) pendant que le volet est affiche : pastilles et bouton « Merger dans main » suivent
      meta: s.chat ? chatMetaHtml({ project: g.project, chat: s.chat, messages: s.messages, lease: s.lease }) : '',
      canMerge: canMerge(g.project, s.chat),
    })
  })

  // Compte IA de ce chat : le contenu de la modale (`ai` : l'IA choisie dans le composeur), et le choix (id vide : compte du PC ; « default » : suivre le compte par defaut).
  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/accounts', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    const ai = c.req.query('ai')
    c.header('Cache-Control', 'no-store')
    return c.json(accountsCardBody(db, hub, g.a, { first: ai && providerOk(ai) ? ai : g.chat!.provider, chatId: g.chat!.id, base: `/projects/${g.project.id}/chats/${g.chat!.id}` }))
  })

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/account', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    const provider = g.f.s('provider')
    const id = g.f.s('id')
    if (!providerOk(provider) || !/^(default|\d{0,12})$/.test(id) || !setChatAccount(db, g.a.user.id, g.chat!.id, provider, id === 'default' ? id : id === '' ? null : Number(id))) {
      return wantsJson(c) ? c.json({ error: 'Compte introuvable.' }, 400) : c.text('Compte introuvable', 400)
    }
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect(`/projects/${g.project.id}/chats/${g.chat!.id}`, 303)
  })

  /** Ce que le Worker sait d'un fichier joint qui reference la bibliotheque (l'original peut avoir ete supprime depuis : on l'indique quand meme). */
  const refOf = (userId: number, x: { ref_kind: string | null; ref_id: string | null }) => {
    if (x.ref_kind === 'library' && x.ref_id) return { ref: { kind: 'library', id: x.ref_id } }
    if (x.ref_kind === 'model' && x.ref_id) {
      const m = resolveModel(db, userId, x.ref_id)
      return { ref: { kind: 'model', id: m?.id ?? x.ref_id, title: m?.title ?? '' } }
    }
    return {}
  }

  /**
   * Lance la reponse de l'IA a un message (tache `ai.chat`). `checkMode` : le Worker verifie d'abord que la demande correspond au mode (premier message,
   * ou chat executant) ; si non, il s'arrete sans rien lancer et l'utilisateur choisit (voir /mode-choice). `replay` : le message relance, deja enregistre.
   */
  const launch = (a: Auth, project: Project, chatId: number, prompt: string, files: Attachment[], checkMode: boolean, replay: number | null = null) => {
    const current = getChat(db, project.id, chatId)!
    // Le Worker qui detient le dossier et la conversation Claude est reutilise ; s'il n'existe plus, un autre prend le relais (nouvelle conversation, meme branche).
    // Une conversation appartient a une IA : si l'utilisateur en a change, l'autre demarre une conversation neuve avec les derniers echanges.
    // Une session Codex reste avec son compte : en changer, c'est aussi repartir a neuf. Claude reprend la sienne avec n'importe quel compte.
    const account = chatAccount(db, a.user.id, current.id, current.provider)
    const accounts = jobAccounts(db, a.user.id, current.id)
    const switched = !!current.session_id && (current.session_provider !== current.provider || (current.provider === 'codex' && current.session_account !== (account?.id ?? null)))
    const sessionId = current.worker_id && !switched ? current.session_id : null
    // conversation indisponible (autre IA, Worker supprime...) : tous les derniers echanges ; sinon, ce qui a ete coupe depuis la derniere reponse
    const lost = !sessionId && (switched || (!current.relay_note && hasAnswer(db, current.id)))
    const interrupted = lost ? null : interruptedNote(db, current, sessionId, replay) || null
    // Un chat ne demande rien d'avance : pas de branche, pas de depot. Le Worker lui donne un ATELIER (dossier libre, copie du depot de maquette du compte GitHub
    // s'il y en a un, jamais pousse). Le projet (depot GitHub) est lu et sa branche ouverte A LA DEMANDE de l'IA, quand elle doit vraiment le modifier ;
    // `open` dit si elle l'a deja fait. Un projet sans depot : l'atelier seul.
    const template = uiTemplateOf(db, a.user.id, config.uiTemplateRepo)
    const ctxState = db.prepare('SELECT context_hash, context_age FROM chats WHERE id = ?').get(current.id) as { context_hash: string | null; context_age: number }
    const ids = new Set(files.map((x) => x.id))
    const all = chatAttachments(db, current.id).filter((x) => !ids.has(x.id)).concat(files)
    return hub.enqueue(a.user.id, 'ai.chat', {
      chatId: current.id, prompt, sessionId, nameChat: wantsAiTitle(db, current.id), contextHash: ctxState.context_hash, contextAge: ctxState.context_age, provider: current.provider, model: current.model, effort: current.effort, push: true,
      mode: current.agent_mode, checkMode, contextTokens: switched ? null : current.context_tokens, software3d: defaultSoftwareOf(db, a.user.id),
      relayNote: sessionId ? null : lost ? handoverNote(db, current, switched, replay) || null : current.relay_note, interrupted,
      project: project.github_repo ? { slug: project.slug, url: `https://github.com/${project.github_repo}.git`, branch: current.branch, base: current.base_branch, open: current.branch_open } : null,
      attachments: all.map((x) => ({ id: x.id, name: x.name, kind: x.kind, mime: x.mime, size: x.size, sha256: x.sha256, current: ids.has(x.id), ...refOf(a.user.id, x) })),
      ...(accounts ? { accounts } : {}),
      atelier: template ? { url: `https://github.com/${template.repo}.git`, base: template.branch } : null,
    }, { workerId: current.worker_id, requires: chatRequires(current.provider, account) })
  }

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/messages', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    const { a, project, chat, f } = g
    let prompt = f.s('prompt').replace(/\r\n/g, '\n').trim()
    const model = f.s('model')
    const effort = f.s('effort')
    const provider = f.s('provider') || chat!.provider
    const back = `/projects/${project.id}/chats/${chat!.id}`
    const fail = (error: string, status: Status | 413 = 400) => (wantsJson(c) ? c.json({ error }, status) : renderPage(c, a, project, chat!.id, error, status === 413 ? 400 : status))
    let files: ReturnType<typeof stagedByIds> = []
    try { files = stagedByIds(db, chat!.id, f.s('attachments').split(',').filter(Boolean)) } catch (e) {
      if (e instanceof AttachmentError) return fail(e.message, e.status)
      throw e
    }
    if (!prompt && !files.length) return fail('Ecris un message.')
    if (!prompt) prompt = files.length > 1 ? 'Voici des fichiers.' : 'Voici un fichier.'
    if (prompt.length > MAX_PROMPT) return fail(`Message trop long (${MAX_PROMPT} caracteres maximum).`)
    if (!providerOk(provider)) return fail('IA inconnue.')
    if (!choiceOk(aiCatalog(db, a.user.id), provider, model, effort)) return fail('Modele ou effort inconnu.')
    syncChat(db, a.user.id, chat!.id)
    if (hasPendingReply(db, chat!.id)) return fail('Une reponse est deja en cours pour ce chat.', 409)

    const fresh = getChat(db, project.id, chat!.id)!
    const first = fresh.work_count === 0
    titleFromFirstMessage(db, fresh, prompt) // premier message : le titre (et la branche, pas encore utilisee) en sont deduits
    setChatPrefs(db, fresh.id, provider, model, effort)
    // mode : libre avant le premier message ; ensuite seul le passage executant -> orchestrateur est possible
    const mode = nextMode(fresh, f.s('mode'))
    if (mode !== fresh.agent_mode) setAgentMode(db, fresh.id, mode)
    // verification du mode (le Worker classe la demande) : au premier message, puis a chaque message tant que le chat est executant ; pas apres un choix explicite
    const jobId = launch(a, project, fresh.id, prompt, files, f.s('checked') !== '1' && (first || mode === 'executant'))
    attachToMessage(db, addExchange(db, fresh.id, prompt, jobId), files.map((x) => x.id))
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect(back, 303)
  })

  // Reponse a la verification du mode : l'utilisateur garde son mode ou prend celui propose ; la meme demande est alors lancee (sans nouvelle verification),
  // et la reponse « question du mode » devient la vraie reponse.
  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/mode-choice', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    const { a, project, chat, f } = g
    syncChat(db, a.user.id, chat!.id)
    if (hasPendingReply(db, chat!.id)) return c.json({ error: 'Une reponse est deja en cours pour ce chat.' }, 409)
    const msgs = listMessages(db, chat!.id)
    const last = msgs[msgs.length - 1]
    const user = msgs[msgs.length - 2]
    const check = last?.details?.modeCheck
    if (!last || String(last.id) !== f.s('message') || last.role !== 'assistant' || !check || check.resolved || user?.role !== 'user') return c.json({ error: 'Cette question a deja ete traitee : recharge le chat.' }, 409)
    const wanted = f.s('mode')
    if (wanted !== check.chosen && wanted !== check.suggested) return c.json({ error: 'Mode inconnu.' }, 400)
    const current = getChat(db, project.id, chat!.id)!
    // memes regles que pour un message : un orchestrateur qui a deja travaille le reste
    const mode = nextMode(current, wanted)
    setAgentMode(db, current.id, mode)
    const files = attachmentsForMessages(db, [user.id]).get(user.id) ?? []
    const jobId = launch(a, project, current.id, user.content, files, false, user.id)
    db.prepare("UPDATE chat_messages SET status = 'pending', content = '', job_id = ?, details_json = NULL WHERE id = ?").run(jobId, last.id)
    db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(Date.now(), current.id)
    return c.json({ ok: true, mode })
  })

  // --- fichiers joints : televersement (corps brut, nom dans X-File-Name), retrait d'un fichier en attente, service ---------------------------
  const attBase = '/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/attachments'
  const attJson = (a: { id: string; name: string; kind: string; mime: string; size: number; ref_kind?: string | null; ref_id?: string | null }, chatUrl: string) =>
    ({ id: a.id, name: a.name, kind: a.kind, size: a.size, url: isInline(a as never) ? `${chatUrl}/attachments/${a.id}` : null, ...(a.ref_kind === 'model' && a.ref_id ? { model: a.ref_id, thumb: `/models/${a.ref_id}/thumb` } : {}) })

  // --- elements de la bibliotheque references dans un message : choisis dans le selecteur du composeur, copies comme fichiers joints ---------------------
  const pickerQuery = (raw: string | undefined) => (raw ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim().slice(0, 100)
  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/library-picker', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    c.header('Cache-Control', 'no-store')
    const q = pickerQuery(c.req.query('q'))
    if (c.req.query('type') === 'models') {
      const items = listModels(db, g.a.user.id).filter((m) => !q || matchesModel(m, q)).slice(0, 60)
      return c.json({ items: items.map((m) => ({ id: m.id, title: m.title, thumb: m.has_thumb ? `/models/${m.id}/thumb` : null, sub: [m.triangles ? `${m.triangles} triangles` : '', m.rig ? 'rigge' : ''].filter(Boolean).join(' · ') })) })
    }
    if (c.req.query('type') === 'sounds') {
      const items = listLibrarySounds(db, g.a.user.id).filter((s) => matchesSound(s, q)).slice(0, 60)
      return c.json({ items: items.map((s) => ({ id: s.id, title: s.title, sub: [s.category, soundLength(s.duration_ms)].filter(Boolean).join(' · ') })) })
    }
    const words = q.split(/\s+/).filter(Boolean)
    const hay = (i: ReturnType<typeof listImages>[number]) => [i.title, i.file_name, i.folder, i.description, i.tags, i.scope, i.style, i.subject, i.colors].join(' ').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    // les plus recentes d'abord (ordre d'ajout a la bibliotheque)
    const items = listImages(db, g.a.user.id).filter((i) => words.every((w) => hay(i).includes(w))).sort(byRecent).slice(0, 60)
    return c.json({ items: items.map((i) => ({ id: i.id, title: i.title || i.file_name, thumb: `/library/${i.id}/file`, sub: [i.scope, i.width && i.height ? `${i.width}x${i.height}` : ''].filter(Boolean).join(' · ') })) })
  })

  app.post(`${attBase}/from-library`, async (c) => {
    const g = await guard(c, { post: true, chat: true, raw: true })
    if ('res' in g) return g.res
    let b: { kind?: unknown; id?: unknown }
    try { b = (await c.req.json()) as typeof b } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const id = typeof b.id === 'string' ? b.id : ''
    let src: { name: string; data: Buffer | null; ref: { kind: 'library' | 'model'; id: string } } | null = null
    if (b.kind === 'image') { const i = getImage(db, g.a.user.id, id); if (i) src = { name: i.file_name || `${i.title || 'image'}.png`, data: readImage(i.id), ref: { kind: 'library', id: i.id } } }
    else if (b.kind === 'model') { const m = getModel(db, g.a.user.id, id); if (m) src = { name: `${m.title || 'modele'}.glb`, data: readModel(m.id), ref: { kind: 'model', id: m.id } } }
    if (!src || !src.data) return c.json({ error: 'Element introuvable dans ta bibliotheque.' }, 404)
    try {
      return c.json(attJson(saveStaged(db, g.a.user.id, g.chat!.id, src.name, src.data, src.ref), `/projects/${g.project.id}/chats/${g.chat!.id}`))
    } catch (e) {
      if (e instanceof AttachmentError) return c.json({ error: e.message }, e.status)
      throw e
    }
  })

  app.post(attBase, async (c) => {
    const g = await guard(c, { post: true, chat: true, raw: true })
    if ('res' in g) return g.res
    let name = ''
    try { name = decodeURIComponent(c.req.header('x-file-name') ?? '') } catch { return c.json({ error: 'Nom de fichier invalide.' }, 400) }
    const data = Buffer.from(await c.req.arrayBuffer())
    try {
      return c.json(attJson(saveStaged(db, g.a.user.id, g.chat!.id, name, data), `/projects/${g.project.id}/chats/${g.chat!.id}`))
    } catch (e) {
      if (e instanceof AttachmentError) return c.json({ error: e.message }, e.status)
      throw e
    }
  })

  app.post(`${attBase}/:aid{[0-9a-f]{32}}/delete`, async (c) => {
    const g = await guard(c, { post: true, chat: true, raw: true })
    if ('res' in g) return g.res
    return deleteStaged(db, g.chat!.id, c.req.param('aid')) ? c.json({ ok: true }) : c.json({ error: 'Introuvable.' }, 404)
  })

  // Service : proprietaire seulement (404 pour les autres). Images verifiees (PNG / JPEG / WebP / GIF) en ligne ; tout le reste en telechargement.
  app.get(`${attBase}/:aid{[0-9a-f]{32}}`, async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    const row = getAttachment(db, g.chat!.id, c.req.param('aid'))
    const data = row ? readBytes(row.id) : null
    if (!row || !data) return c.text('Introuvable', 404)
    const inline = isInline(row)
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': inline ? row.mime : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName(row.name)}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, max-age=3600',
    })
  })

  // Page ```rpm-page d'une reponse de l'IA. SECURITE : du HTML et du JavaScript ecrits par une IA ; la politique `sandbox allow-scripts` lui donne une origine
  // opaque (ni cookies, ni session, ni acces au site ou a ses API), connect-src / img-src sans reseau : elle ne peut rien envoyer ni charger. Le cadre du chat
  // a le meme bac a sable ; la page ne fait que signaler sa hauteur (postMessage) pour que le cadre s'ajuste.
  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/messages/:mid{[0-9]+}/pages/:n{[0-9]+}', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    const row = db.prepare("SELECT content FROM chat_messages WHERE id = ? AND chat_id = ? AND role = 'assistant' AND status = 'done'").get(Number(c.req.param('mid')), g.chat!.id) as { content: string } | undefined
    const n = Number(c.req.param('n'))
    const page = row && n < MAX_PAGES_PER_MESSAGE ? pageBlocks(row.content)[n] : undefined
    if (page === undefined || Buffer.byteLength(page) > MAX_PAGE_BYTES) return c.text('Introuvable', 404)
    const resize = "<script>(function(){var last=0;function s(){var h=Math.ceil(Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0));if(h!==last){last=h;parent.postMessage({rpmPage:1,h:h},'*')}}addEventListener('load',s);if(window.ResizeObserver)new ResizeObserver(s).observe(document.documentElement);setTimeout(s,50)})()</script>"
    const html = /<\/body>/i.test(page) ? page.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${resize}</body>`) : `${page}${resize}`
    return c.body(html, 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, no-cache',
    })
  })

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/cancel', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    for (const jobId of pendingJobIds(db, g.chat!.id)) hub.cancel(g.a.user.id, jobId)
    syncChat(db, g.a.user.id, g.chat!.id)
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect(`/projects/${g.project.id}/chats/${g.chat!.id}`, 303)
  })

  // Changement 3D de DEVELOP propose par l'IA : seul l'utilisateur l'autorise (valider), le refuse, ou retire son accord avant l'application.
  // Valider renvoie le message a envoyer a l'IA pour qu'elle l'applique tout de suite (voir public/chat.js).
  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/develop/:pid{[0-9]+}', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    const pid = Number(c.req.param('pid'))
    const act = g.f.s('do')
    let prompt: string | null = null
    if (act === 'validate' || act === 'reject') {
      const p = decidePatch(db, g.chat!.id, pid, act === 'validate')
      if (!p) return c.json({ error: 'Ce changement a deja ete traite (ou remplace par un plus recent) : recharge le chat.' }, 409)
      if (act === 'validate') prompt = applyPrompt(p)
    } else if (act === 'revoke') {
      if (!revokePatch(db, g.chat!.id, pid)) return c.json({ error: "Ce changement n'est plus en attente d'application." }, 409)
    } else return c.json({ error: 'Action inconnue.' }, 400)
    return wantsJson(c) ? c.json({ ok: true, prompt }) : c.redirect(`/projects/${g.project.id}/chats/${g.chat!.id}`, 303)
  })

  // --- « Merger dans main » : le CODE (PR creee ou reutilisee et fusionnee avec le jeton GitHub de l'utilisateur) et/ou la 3D (branche RoGit du chat
  // fusionnee dans main, voir chat-merge-3d.ts) ; deux cases, cochees quand il y a quelque chose a fusionner. Apercu d'abord, puis fusion.
  // La 3D fusionnee est celle de RoGit, commitee quand l'IA libere sa place : RoGit fait foi, la place de test n'est ni relue ni commitee ici. Elle est
  // seulement liberee apres une fusion reussie. ---
  /** Place que le chat a en test, rendue par une fusion reussie ; `uncommitted` : sa 3D n'a pas pu etre commitee, elle reste au chat. */
  const placeInTest = (chatId: number): { label: string; uncommitted: boolean } | null => { const l = leaseOfChat(db, chatId); return l?.state === 'testing' ? { label: l.experience.label, uncommitted: !!l.uncommitted } : null }

  app.get('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/merge', async (c) => {
    const g = await guard(c, { chat: true })
    if ('res' in g) return g.res
    syncChat(db, g.a.user.id, g.chat!.id)
    const chat = getChat(db, g.project.id, g.chat!.id)!
    const [{ gh: _gh, ...preview }, threeD] = await Promise.all([mergePreview(db, githubFor, g.a.user.id, g.project, chat), preview3d(db, rogit, g.project, chat)])
    c.header('Cache-Control', 'no-store')
    return c.json({ ...preview, codeChanges: preview.ahead > 0 && !!preview.headSha, threeD, place: placeInTest(chat.id) })
  })

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/merge', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    // code : case cochee par defaut (anciens formulaires) ; 3D : seulement si demandee
    const wantCode = g.f.s('code') !== '0'
    const want3d = g.f.s('threeD') === '1'
    if (!wantCode && !want3d) return c.json({ error: 'Coche ce qu\'il faut fusionner : le code, la 3D, ou les deux.' }, 400)
    const sha = g.f.s('sha')
    if (wantCode && !/^[0-9a-f]{40}$/.test(sha)) return c.json({ error: "Apercu manquant : rouvre-le avant de fusionner." }, 400)
    syncChat(db, g.a.user.id, g.chat!.id)
    const chat = getChat(db, g.project.id, g.chat!.id)!
    // la 3D est verifiee AVANT de fusionner le code : un blocage 3D ne doit pas laisser le code fusionne seul
    if (want3d) {
      const p3 = await preview3d(db, rogit, g.project, chat)
      if (p3.blockers.length || !p3.slots.length) return c.json({ error: p3.blockers[0] ?? "La branche du chat n'apporte aucune 3D a DEVELOP." }, 409)
    }
    let code: Extract<Awaited<ReturnType<typeof mergeChat>>, { ok: true }> | null = null
    if (wantCode) {
      const r = await mergeChat(db, githubFor, g.a.user.id, g.project, chat, { method: g.f.s('squash') === '1' ? 'squash' : 'merge', expectedSha: sha })
      if (!r.ok) return c.json({ error: r.error, pr: r.pr ?? null }, r.status)
      code = r
    }
    let threeD: { slots: { slot: string | null; commit: string; text: string }[] } | null = null
    let threeDError: string | null = null
    if (want3d) {
      const r3 = await mergeChat3d(db, rogit, g.project, chat)
      if (r3.ok) threeD = { slots: r3.slots }
      else if (!code) return c.json({ error: r3.error }, r3.status)
      else threeDError = r3.error
    }
    // tout ce qui etait demande est fusionne : la place en test est rendue (sa 3D est sur la branche RoGit du chat)
    const place = placeInTest(chat.id)
    const released = !!place && !threeDError && releaseTestingOfChat(db, chat.id)
    // ce qui a ete fusionne doit arriver dans DEVELOP : construction (code de la branche principale + 3D de RoGit main) de chaque emplacement
    const { slots } = buildableSlots(db, g.project)
    const build = g.project.github_repo && slots.length && (code || threeD)
      ? { jobId: hub.enqueue(g.a.user.id, 'place.build', buildPayload(g.project, slots, code ? `Apres la fusion de la PR #${code.pr.number}${threeD ? ' et de la 3D' : ''}` : `Apres la fusion de la 3D du chat « ${chat.title.slice(0, 60)} »`), { requires: ['git'] }), slots: slots.map((s) => s ?? 'DEVELOP') }
      : null
    return c.json({ ok: true, ...(code ?? {}), code: !!code, threeD, threeDError, place: place && { ...place, released }, build })
  })

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/rename', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    const title = g.f.s('title').trim()
    const problem = titleProblem(title)
    if (problem) return wantsJson(c) ? c.json({ error: problem }, 400) : renderPage(c, g.a, g.project, g.chat!.id, problem, 400)
    renameChat(db, g.project.id, g.chat!.id, title) // la branche ne change pas : elle est deja liee au travail pousse
    if (wantsJson(c)) return c.json({ ok: true, title })
    return c.redirect(`/projects/${g.project.id}/chats/${g.chat!.id}`, 303)
  })

  app.post('/projects/:id{[0-9]+}/chats/:cid{[0-9]+}/delete', async (c) => {
    const g = await guard(c, { post: true, chat: true })
    if ('res' in g) return g.res
    for (const jobId of pendingJobIds(db, g.chat!.id)) hub.cancel(g.a.user.id, jobId) // une reponse en cours est arretee
    deletePreviewsOfJobs(db, allJobIds(db, g.chat!.id)) // paquets d'apercu : lignes et fichiers
    deleteDraftsOfJobs(db, allJobIds(db, g.chat!.id)) // modeles 3D jamais valides (ceux de la bibliotheque restent)
    deleteGeneratedOfChat(db, g.chat!.id) // images generees (celles ajoutees a la bibliotheque y restent)
    deleteSoundsOfChat(db, g.chat!.id) // sons jamais publies sur Roblox (les autres restent au projet)
    deleteChatAttachments(db, g.chat!.id)
    deleteChat(db, g.project.id, g.chat!.id)
    if (wantsJson(c)) return c.json({ ok: true })
    return c.redirect(`/projects/${g.project.id}/chats`, 303)
  })

  /** Nouveau chat dont le premier message est deja ecrit, lance tout de suite ; `base` : la branche dont part la sienne. */
  const startChat = (a: Auth, project: Project, o: { title: string; prompt: string; base: string }): number => {
    const chat = createChatIn(db, project.id, o.title, null)
    db.prepare('UPDATE chats SET base_branch = ? WHERE id = ?').run(o.base, chat.id)
    addExchange(db, chat.id, o.prompt, launch(a, project, chat.id, o.prompt, [], false))
    return chat.id
  }
  return { startChat }
}
export type StartChat = ReturnType<typeof chatRoutes>['startChat']
