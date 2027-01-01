// Chats IA d'un projet : un chat = une branche git dediee + une conversation Claude Code sur un Worker. Les reponses viennent des taches `ai.chat` :
// le Host stocke ici le texte, les commits et le diff qu'elles renvoient. Tout est rattache a un projet (donc a son proprietaire).
import { accountsOfPayload } from './ai-accounts.ts'
import type { Db } from './db.ts'
import { slugify } from './projects.ts'
import type { ChatSession } from './worker-protocol.ts'
import { getJob, jobSession, type EventKind, type JobEvent, type JobStatus, latestModels, listJobEvents, parseSession } from './workers.ts'

/** Etat d'un chat dans la liste : reponse en cours, en attente d'un Worker, reponse non lue, echec non lu, ou rien a signaler. */
export type ChatState = 'running' | 'queued' | 'unread' | 'error' | 'idle'

export interface Chat {
  id: number; project_id: number; title: string; branch: string; session_id: string | null
  worker_id: number | null; worker_name: string | null; created_at: number; updated_at: number; message_count: number
  model: string | null; effort: string | null; seen_message_id: number
  /** IA qui repond dans ce chat, et IA a qui appartient la conversation `session_id` (differentes juste apres un changement d'IA). */
  provider: Provider; session_provider: Provider
  /** Compte IA (voir ai-accounts.ts) de cette conversation, null : celui du PC. */
  session_account: number | null
  /** Dossier de la liste (null : a la racine). */
  folder_id: number | null
  /** La branche de travail du projet a-t-elle ete ouverte ? Tant que non, le chat n'a que son atelier (aucune branche, aucun depot). */
  branch_open: boolean
  /** Branche dont part celle du chat (null : la principale). Son travail retourne alors dans cette branche-la, jamais dans la principale (balancing-sync.ts). */
  base_branch: string | null
  /** Derniere fusion de la branche dans la branche principale (PR GitHub), null si jamais. */
  merged_pr: number | null; merged_url: string | null; merged_method: string | null; merged_at: number | null
  /** Mode de l'agent : executant (il fait tout lui-meme) ou orchestrateur (il delegue les grosses etapes a des sous-agents). */
  agent_mode: AgentMode
  /** Taille du contexte de la conversation Claude au dernier tour (tokens), null si inconnue (pas encore mesuree, ou conversation relayee). */
  context_tokens: number | null
  /** Compte rendu laisse par le dernier relais : la prochaine conversation Claude repart de ce resume (null : pas de relais en attente). */
  relay_note: string | null
  relay_count: number
  /** Reponses ou l'agent a vraiment travaille (les questions de mode n'en sont pas) : 0 tant que le chat n'a pas commence. */
  work_count: number
  state: ChatState
}
export interface ChatDetails {
  branch?: string; head?: string; commits?: string[]; diffStat?: string; diff?: string
  costUsd?: number | null; durationMs?: number | null; turns?: number | null
  pushed?: boolean; pushError?: string | null; leftoverFiles?: number
  /** IA qui a repondu (absent : reponse d'avant le choix de l'IA, donc Claude). */
  provider?: Provider
  /** Compte avec lequel l'IA a repondu (absent : aucun compte enregistre a ce moment-la). */
  account?: string
  /** Un plafond (tours ou cout) a interrompu la reponse. */
  limit?: 'turns' | 'budget' | null
  /** Taille du contexte de la conversation a la fin de ce tour (tokens). */
  contextTokens?: number | null
  /** La conversation a ete resumee a la fin de ce tour : le message suivant repart d'un contexte neuf. */
  relayed?: boolean
  /** Verification du mode : la demande ne correspond pas au mode choisi ; rien n'a ete lance, l'utilisateur choisit (resolved : son choix). */
  modeCheck?: { chosen: AgentMode; suggested: AgentMode; reason: string; resolved?: AgentMode } | null
}
export interface ChatMessage {
  id: number; chat_id: number; role: 'user' | 'assistant'; content: string; status: 'done' | 'pending' | 'failed' | 'cancelled'
  job_id: number | null; job_status: JobStatus | null; details: ChatDetails | null; created_at: number
}

export const MAX_TITLE = 80
export const MAX_PROMPT = 20_000
export const DEFAULT_TITLE = 'Nouveau chat'

export type Provider = 'claude' | 'codex'
export interface Choice { value: string; label: string }
export interface ProviderInfo {
  value: Provider; label: string
  /** Outil que le Worker doit avoir (identifiant de capacite), et son nom pour l'utilisateur. */
  tool: string; toolLabel: string
  /** Modeles proposes, chacun avec ses niveaux d'effort (la valeur vide = reglage par defaut). Dans PROVIDERS : ceux de secours, voir aiCatalog. */
  models: (Choice & { efforts: Choice[] })[]
}
const EFFORTS: Choice[] = [
  { value: '', label: 'Effort par defaut' }, { value: 'low', label: 'Faible' }, { value: 'medium', label: 'Moyen' },
  { value: 'high', label: 'Eleve' }, { value: 'xhigh', label: 'Tres eleve' }, { value: 'max', label: 'Maximum' },
]
const EFFORT_LABELS = new Map([...EFFORTS, { value: 'ultra', label: 'Ultra' }].map((e) => [e.value, e.label]))
const DEFAULT_MODEL = 'Modele par defaut'

/**
 * IA proposees dans le composeur. Les modeles viennent des CLI des Workers (aiCatalog) ; ceux d'ici ne servent que tant qu'aucun Worker n'a annonce les siens :
 * rien a mettre a jour quand un modele sort. Les alias de Claude (opus, sonnet...) designent toujours la version du moment.
 */
export const PROVIDERS: ProviderInfo[] = [
  {
    value: 'claude', label: 'Claude', tool: 'claude', toolLabel: 'Claude Code',
    models: [
      { value: '', label: DEFAULT_MODEL }, { value: 'fable', label: 'Fable' }, { value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' },
    ].map((m) => ({ ...m, efforts: EFFORTS })),
  },
  {
    value: 'codex', label: 'Astra (Codex)', tool: 'codex', toolLabel: 'Codex',
    models: [{ value: '', label: DEFAULT_MODEL, efforts: EFFORTS }],
  },
]
export const providerOk = (v: string): v is Provider => PROVIDERS.some((p) => p.value === v)
export const providerInfo = (v: Provider) => PROVIDERS.find((p) => p.value === v)!
const effortChoices = (ids: string[]): Choice[] => [EFFORTS[0], ...ids.map((e) => ({ value: e, label: EFFORT_LABELS.get(e) ?? e }))]

/**
 * Les IA avec les modeles que les CLI des Workers de l'utilisateur annoncent. Le choix de l'IA determine la liste des modeles, et le modele celle des efforts
 * (public/app.js suit la meme liste). La valeur vide laisse le CLI choisir ; seul Codex dit d'avance quel modele ce sera.
 */
export function aiCatalog(db: Db, userId: number): ProviderInfo[] {
  const found = latestModels(db, userId)
  return PROVIDERS.map((p) => {
    const list = found[p.value]
    if (!list) return p
    const auto = list.find((m) => m.default)
    return {
      ...p,
      models: [
        { value: '', label: auto ? `${DEFAULT_MODEL} (${auto.label})` : DEFAULT_MODEL, efforts: auto ? effortChoices(auto.efforts) : EFFORTS },
        ...list.map((m) => ({ value: m.id, label: m.label, efforts: effortChoices(m.efforts) })),
      ],
    }
  })
}
/** Le modele existe pour cette IA, et l'effort pour ce modele. */
export const choiceOk = (catalog: ProviderInfo[], provider: Provider, model: string, effort: string) =>
  !!catalog.find((p) => p.value === provider)?.models.find((m) => m.value === model)?.efforts.some((e) => e.value === effort)

export interface AiChoice { provider: Provider; model: string | null; effort: string | null }
/** Reglage « Default model » du compte : l'IA, le modele et l'effort d'un nouveau chat. Un modele ou un effort retire du catalogue depuis : ceux par defaut de cette IA. */
export function aiDefaultOf(db: Db, userId: number): AiChoice {
  const r = db.prepare('SELECT provider, model, effort FROM ai_settings WHERE user_id = ?').get(userId) as { provider: string; model: string | null; effort: string | null } | undefined
  if (!r || !providerOk(r.provider)) return { provider: 'claude', model: null, effort: null }
  const catalog = aiCatalog(db, userId)
  if (choiceOk(catalog, r.provider, r.model ?? '', r.effort ?? '')) return { provider: r.provider, model: r.model, effort: r.effort }
  return { provider: r.provider, model: choiceOk(catalog, r.provider, r.model ?? '', '') ? r.model : null, effort: null }
}
export function setAiDefault(db: Db, userId: number, provider: Provider, model: string, effort: string) {
  db.prepare(`INSERT INTO ai_settings (user_id, provider, model, effort) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET provider = excluded.provider, model = excluded.model, effort = excluded.effort`).run(userId, provider, model || null, effort || null)
}
export type AgentMode = 'executant' | 'orchestrateur'
export const AGENT_MODES: { value: AgentMode; label: string; hint: string }[] = [
  { value: 'executant', label: 'Executant', hint: "L'agent fait tout lui-meme : ideal pour les questions et les petites taches." },
  { value: 'orchestrateur', label: 'Orchestrateur', hint: "L'agent delegue les grosses etapes a des sous-agents et ne garde que leurs comptes rendus : ideal pour les grosses taches, son contexte grossit beaucoup moins vite." },
]
export const agentModeOk = (v: string): v is AgentMode => v === 'executant' || v === 'orchestrateur'
export const modeLabel = (m: AgentMode) => AGENT_MODES.find((x) => x.value === m)!.label

/**
 * Le mode demande pour le prochain message, compte tenu des regles : avant le premier message, libre ; ensuite, seul le passage executant -> orchestrateur
 * est possible (un orchestrateur le reste). Une valeur absente ou inconnue garde le mode actuel.
 */
export function nextMode(chat: Pick<Chat, 'agent_mode' | 'work_count'>, wanted: string): AgentMode {
  if (!agentModeOk(wanted)) return chat.agent_mode
  if (chat.work_count > 0 && chat.agent_mode === 'orchestrateur') return 'orchestrateur'
  return wanted
}
export const setAgentMode = (db: Db, chatId: number, mode: AgentMode) => db.prepare('UPDATE chats SET agent_mode = ? WHERE id = ?').run(mode, chatId)

const CHAT_SELECT = `SELECT c.id, c.project_id, c.title, c.branch, c.session_id, c.worker_id, w.name AS worker_name, c.created_at, c.updated_at,
  c.model, c.effort, c.seen_message_id, c.branch_open, c.base_branch, c.folder_id, c.merged_pr, c.merged_url, c.merged_method, c.merged_at,
  c.provider, c.session_provider, c.session_account, c.agent_mode, c.context_tokens, c.relay_note, c.relay_count,
  (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count,
  (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant' AND (m.details_json IS NULL OR m.details_json NOT LIKE '{"modeCheck"%')) AS work_count,
  (SELECT m.id FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant' AND m.status != 'pending' ORDER BY m.id DESC LIMIT 1) AS last_done_id,
  (SELECT m.status FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant' AND m.status != 'pending' ORDER BY m.id DESC LIMIT 1) AS last_done_status,
  (SELECT CASE WHEN j.id IS NULL THEN 'queued' ELSE j.status END FROM chat_messages m LEFT JOIN jobs j ON j.id = m.job_id
     WHERE m.chat_id = c.id AND m.status = 'pending' ORDER BY m.id DESC LIMIT 1) AS pending_job_status
  FROM chats c LEFT JOIN workers w ON w.id = c.worker_id`

type ChatRow = Omit<Chat, 'state' | 'branch_open'> & { branch_open: number; last_done_id: number | null; last_done_status: string | null; pending_job_status: string | null }

function toChat(r: ChatRow): Chat {
  const { last_done_id, last_done_status, pending_job_status, branch_open, ...rest } = r
  const chat = { ...rest, branch_open: !!branch_open }
  let state: ChatState = 'idle'
  if (pending_job_status === 'running') state = 'running'
  else if (pending_job_status === 'queued') state = 'queued'
  else if (pending_job_status === 'succeeded') state = 'unread' // terminee, reponse pas encore reportee dans le chat
  else if (pending_job_status === 'failed') state = 'error'
  else if (last_done_id !== null && last_done_id > chat.seen_message_id) state = last_done_status === 'done' ? 'unread' : last_done_status === 'failed' ? 'error' : 'idle'
  return { ...chat, state }
}

export const listChats = (db: Db, projectId: number) =>
  (db.prepare(`${CHAT_SELECT} WHERE c.project_id = ? ORDER BY c.updated_at DESC, c.id DESC`).all(projectId) as unknown as ChatRow[]).map(toChat)

export const SEARCH_LIMIT = 20
export interface ChatHit { id: number; title: string; created_at: number; folder: string | null }

/** Chats d'un projet, les plus recemment crees d'abord ; un mot-cle filtre sur le titre ou le texte des messages. Au plus SEARCH_LIMIT resultats. */
export function searchChats(db: Db, projectId: number, query: string, limit = SEARCH_LIMIT): ChatHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
  const where: string[] = ['c.project_id = ?']
  const args: (string | number)[] = [projectId]
  for (const w of words) {
    const like = '%' + w.replace(/[\\%_]/g, (m) => '\\' + m) + '%'
    where.push("(LOWER(c.title) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat_id = c.id AND LOWER(m.content) LIKE ? ESCAPE '\\'))")
    args.push(like, like)
  }
  return db.prepare(`SELECT c.id, c.title, c.created_at, f.name AS folder FROM chats c LEFT JOIN chat_folders f ON f.id = c.folder_id
    WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`).all(...args, limit) as unknown as ChatHit[]
}

export const getChat = (db: Db, projectId: number, id: number) => {
  const r = db.prepare(`${CHAT_SELECT} WHERE c.id = ? AND c.project_id = ?`).get(id, projectId) as unknown as ChatRow | undefined
  return r ? toChat(r) : undefined
}

export function titleProblem(title: string): string | null {
  if (!title) return 'Donne un titre au chat.'
  if (title.length > MAX_TITLE) return `Titre trop long (${MAX_TITLE} caracteres maximum).`
  if (/[\r\n\u0000-\u001f]/.test(title)) return 'Titre invalide.'
  return null
}

const branchFor = (id: number, title: string) => `ai/chat-${id}-${slugify(title).slice(0, 30).replace(/-+$/, '') || 'chat'}`

// Chaque chat a sa branche : « ai/chat-<id>-<titre> » (le numero la rend unique et stable, meme si deux chats ont le meme titre).
// Son IA, son modele et son effort sont ceux du reglage « Default model » du proprietaire du projet ; ils se changent ensuite dans le chat.
export function createChat(db: Db, projectId: number, title: string = DEFAULT_TITLE): Chat {
  const now = Date.now()
  const owner = db.prepare('SELECT owner_id FROM projects WHERE id = ?').get(projectId) as { owner_id: number } | undefined
  const ai = aiDefaultOf(db, owner?.owner_id ?? 0)
  const r = db.prepare("INSERT INTO chats (project_id, title, branch, provider, model, effort, created_at, updated_at) VALUES (?, ?, '', ?, ?, ?, ?, ?)")
    .run(projectId, title, ai.provider, ai.model, ai.effort, now, now)
  const id = Number(r.lastInsertRowid)
  db.prepare('UPDATE chats SET branch = ? WHERE id = ?').run(branchFor(id, title), id)
  return getChat(db, projectId, id)!
}

export const renameChat = (db: Db, projectId: number, id: number, title: string) =>
  Number(db.prepare('UPDATE chats SET title = ?, title_auto = 0 WHERE id = ? AND project_id = ?').run(title, id, projectId).changes) > 0

/** Premier message d'un chat encore intitule « Nouveau chat » : un titre PROVISOIRE (et la branche, pas encore utilisee) en est deduit ; l'IA le remplace (aiTitle). */
export function titleFromFirstMessage(db: Db, chat: Chat, prompt: string) {
  if (chat.title !== DEFAULT_TITLE || chat.message_count > 0) return
  const first = prompt.split('\n').find((l) => l.trim())?.trim().replace(/\s+/g, ' ') ?? ''
  const title = first.length > 60 ? `${first.slice(0, 59).trimEnd()}…` : first
  if (!title || titleProblem(title)) return
  db.prepare('UPDATE chats SET title = ?, branch = ?, title_auto = 1 WHERE id = ?').run(title, branchFor(chat.id, title), chat.id)
}

/** Le chat attend-il son nom de l'IA ? (titre provisoire, pas renomme par l'utilisateur, branche pas encore ouverte) */
export const wantsAiTitle = (db: Db, chatId: number) =>
  !!db.prepare('SELECT 1 FROM chats WHERE id = ? AND title_auto = 1 AND branch_open = 0').get(chatId)

/**
 * Le nom choisi par l'IA au premier message : il remplace le titre provisoire, et la branche (pas encore ouverte) prend ce nom. Rien ne change si
 * l'utilisateur a renomme le chat entre-temps ou si la branche est deja ouverte. Renvoie le titre et la branche du chat (null : chat introuvable).
 */
export function aiTitle(db: Db, chatId: number, raw: unknown): { title: string; branch: string; renamed: boolean } | null {
  const row = db.prepare('SELECT title, branch, title_auto, branch_open FROM chats WHERE id = ?').get(chatId) as { title: string; branch: string; title_auto: number; branch_open: number } | undefined
  if (!row) return null
  const title = (typeof raw === 'string' ? raw : '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim()
  if (!row.title_auto || row.branch_open || !title || titleProblem(title)) return { title: row.title, branch: row.branch, renamed: false }
  const branch = branchFor(chatId, title)
  db.prepare('UPDATE chats SET title = ?, branch = ?, title_auto = 0 WHERE id = ?').run(title, branch, chatId)
  return { title, branch, renamed: true }
}

/** Branche suivante d'un chat dont la branche a ete fusionnee en squash : « …-v2 », « …-v3 »… (repartir de main evite les conflits avec son propre squash). */
export const nextBranch = (b: string) => { const m = /-v(\d{1,4})$/.exec(b); return m ? `${b.slice(0, -m[0].length)}-v${Number(m[1]) + 1}` : `${b}-v2` }

/** Branche fusionnee dans la branche principale. En squash, le prochain tour repart d'une nouvelle branche (fermee tant que l'IA ne l'ouvre pas). */
export function markMerged(db: Db, chat: Chat, pr: { number: number; url: string }, method: 'squash' | 'merge') {
  db.prepare(`UPDATE chats SET merged_pr = ?, merged_url = ?, merged_method = ?, merged_at = ?,
    branch = CASE WHEN ? THEN ? ELSE branch END, branch_open = CASE WHEN ? THEN 0 ELSE branch_open END WHERE id = ?`)
    .run(pr.number, pr.url, method, Date.now(), method === 'squash' ? 1 : 0, nextBranch(chat.branch), method === 'squash' ? 1 : 0, chat.id)
}

export function setChatPrefs(db: Db, chatId: number, provider: Provider, model: string, effort: string) {
  db.prepare('UPDATE chats SET provider = ?, model = ?, effort = ? WHERE id = ?').run(provider, model || null, effort || null, chatId)
}

// --- ce que l'IA doit savoir des tours precedents quand sa conversation ne les contient pas -------------------------------------------------
const MAX_NOTE = 12_000 // le Worker accepte 16 000 caracteres (MAX_NOTE de worker/src/ai.ts)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Un message de l'utilisateur et sa reponse. `cut` : elle a ete coupee (pourquoi) ; `session` : la conversation ou elle a commence, null si l'IA n'a pas demarre. */
interface PastTurn { user: string; reply: string; cut: string | null; asked: boolean; jobId: number | null; session: string | null }

/** Derniers tours d'un chat, du plus recent au plus ancien ; `before` : identifiant du message relance (il n'est pas un tour passe). */
function pastTurns(db: Db, chatId: number, before: number | null): PastTurn[] {
  const rows = db.prepare(`SELECT m.role, m.content, m.status, m.job_id, m.details_json, j.session_json FROM chat_messages m LEFT JOIN jobs j ON j.id = m.job_id
    WHERE m.chat_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT 40`).all(chatId, before ?? Number.MAX_SAFE_INTEGER) as unknown as
    { role: 'user' | 'assistant'; content: string; status: ChatMessage['status']; job_id: number | null; details_json: string | null; session_json: string | null }[]
  const turns: PastTurn[] = []
  for (let i = 0; i + 1 < rows.length; i++) {
    const [r, u] = [rows[i], rows[i + 1]]
    if (r.role !== 'assistant' || u.role !== 'user') continue
    const cut = r.status === 'cancelled' ? "arretee par l'utilisateur" : r.status === 'failed' ? clip(r.content.replace(/\s+/g, ' ').trim(), 300) : null
    turns.push({ user: u.content, reply: r.content, cut, asked: !!r.details_json?.startsWith('{"modeCheck"'), jobId: r.job_id, session: parseSession(r.session_json)?.sessionId ?? null })
    i++
  }
  return turns
}

/**
 * Ce que l'IA a dit, pense et fait pendant une reponse coupee. Trop long : la fin est gardee, et ses paroles passent avant ses actions (des dizaines de captures
 * ou de lectures les feraient disparaitre).
 */
function activityText(db: Db, jobId: number | null, max: number): string {
  const lines: { text: string; said: boolean; times: number; kept: boolean }[] = []
  for (const e of jobId === null ? [] : listJobEvents(db, jobId)) {
    if (e.kind === 'info') continue
    const text = e.kind === 'text' ? clip(e.text, 2000) : e.kind === 'thinking' ? `(reflexion) ${clip(e.text, 600)}`
      : `- ${clip(e.text.replace(/(?:[A-Za-z]:)?\/.*?\/branches\/[^/]+\//, ''), 200)}` // chemins depuis la racine de la branche
    const prev = lines.at(-1)
    if (prev?.text === text) prev.times++
    else lines.push({ text, said: e.kind !== 'tool', times: 1, kept: false })
  }
  const full = (l: (typeof lines)[number]) => (l.times > 1 ? `${l.text} (x${l.times})` : l.text)
  let left = max
  for (const [said, reserve] of [[true, max * 0.3], [false, 0]] as const) {
    for (const l of lines.filter((x) => x.said === said).reverse()) {
      const size = full(l).length + 7 // la ligne, et un eventuel « […] » avant elle
      if (left - size < reserve) break
      left -= size
      l.kept = true
    }
  }
  return lines.flatMap((l, i) => (l.kept ? [full(l)] : i === 0 || lines[i - 1].kept ? ['[…]'] : [])).join('\n')
}

/** Ecrit des tours (recus du plus recent au plus ancien) dans l'ordre chronologique, sans depasser `max` caracteres : les plus anciens sont omis. */
function turnsText(db: Db, turns: PastTurn[], max: number): string {
  const parts: string[] = []
  let left = max
  for (const t of turns) {
    const part = t.asked ? `\n\n[Utilisateur]\n${clip(t.user, 4000)}\n\n[IA]\n(demande jamais lancee : la question sur le mode est restee sans reponse)`
      : t.cut === null ? `\n\n[Utilisateur]\n${clip(t.user, 1500)}\n\n[IA]\n${clip(t.reply, 1500)}`
        : `\n\n[Utilisateur]\n${clip(t.user, 4000)}\n\n[IA, reponse coupee avant la fin : ${t.cut}]\n${activityText(db, t.jobId, 5000) || "(rien : l'IA n'avait pas commence)"}`
    if (part.length > left) break
    left -= part.length
    parts.unshift(part)
  }
  return parts.join('')
}

const ALREADY_DONE = "Le travail deja fait est conserve (atelier, branche, commits, modeles...) : ne le refais pas ; verifie seulement ou en etait l'action en cours au moment de la coupure. Le message actuel prime : s'il demande de reprendre, continue la ou la reponse s'est arretee ; s'il corrige ou remplace la demande, suis-le."

/**
 * De quoi reprendre un chat quand la conversation de l'IA n'est pas disponible : l'utilisateur vient de changer l'IA (ou le compte Codex), ou elle est perdue (Worker supprime,
 * conversation effacee). Les derniers echanges, reponses coupees comprises. `before` : voir pastTurns.
 */
export function handoverNote(db: Db, chat: Chat, switched: boolean, before: number | null = null): string {
  const turns = pastTurns(db, chat.id, before)
  const why = !switched ? "La conversation precedente n'est plus disponible"
    : `L'utilisateur vient de changer ${chat.session_provider === chat.provider ? `de compte ${providerInfo(chat.provider).label}` : `d'IA (${providerInfo(chat.session_provider).label} -> ${providerInfo(chat.provider).label})`}`
  const head = `${why} : tu reprends ce chat. ${turns[0]?.cut ? `${ALREADY_DONE} ` : ''}Derniers echanges, du plus ancien au plus recent (les fichiers deja produits sont dans l'atelier et sur la branche) :`
  const text = turnsText(db, turns, MAX_NOTE - head.length)
  return text ? head + text : ''
}

/**
 * Les reponses coupees (arret, limite, panne) depuis la derniere reponse terminee. Celles qui ont commence dans la conversation reprise (`sessionId`) y sont deja : l'IA est
 * seulement prevenue de la coupure. Les autres (coupees avant que l'IA demarre, ou conversation perdue) sont racontees : la demande, et ce que l'IA avait dit et fait.
 */
export function interruptedNote(db: Db, chat: Chat, sessionId: string | null, before: number | null = null): string {
  const missing: PastTurn[] = []
  let inside: PastTurn | null = null
  for (const t of pastTurns(db, chat.id, before)) {
    if (sessionId !== null && t.session === sessionId) { inside = t.cut ? t : null; break } // elle contient aussi tout ce qui precede
    if (t.cut === null && !t.asked) break
    missing.push(t)
  }
  const notes: string[] = []
  if (inside) notes.push(`Ta ${missing.length ? 'derniere reponse visible dans cette conversation' : 'reponse precedente'} a ete coupee avant la fin (${inside.cut}).`)
  if (missing.length) {
    const head = `${inside ? 'Puis ces' : 'Ces'} echanges n'ont pas abouti, et ne sont pas dans ta conversation (du plus ancien au plus recent) :`
    notes.push(head + turnsText(db, missing, MAX_NOTE - 1500))
  }
  return notes.length ? [...notes, ALREADY_DONE].join('\n\n') : ''
}

/** Le chat a-t-il deja recu une vraie reponse ? (les questions de mode n'en sont pas) */
export const hasAnswer = (db: Db, chatId: number) =>
  !!db.prepare(`SELECT 1 FROM chat_messages WHERE chat_id = ? AND role = 'assistant' AND status = 'done' AND (details_json IS NULL OR details_json NOT LIKE '{"modeCheck"%')`).get(chatId)

/** L'utilisateur a vu tout ce qui est termine dans ce chat : plus de point « non lu ». */
export function markSeen(db: Db, chatId: number) {
  db.prepare("UPDATE chats SET seen_message_id = (SELECT COALESCE(MAX(id), 0) FROM chat_messages WHERE chat_id = ? AND status != 'pending') WHERE id = ?").run(chatId, chatId)
}

// --- dossiers : un seul niveau, propres a un projet ---------------------------------------------------------------------------
export interface ChatFolder { id: number; project_id: number; name: string }
export const MAX_FOLDER_NAME = 40
export const MAX_FOLDERS = 50

export const listFolders = (db: Db, projectId: number) =>
  db.prepare('SELECT id, project_id, name FROM chat_folders WHERE project_id = ? ORDER BY name COLLATE NOCASE, id').all(projectId) as unknown as ChatFolder[]

export const getFolder = (db: Db, projectId: number, id: number) =>
  db.prepare('SELECT id, project_id, name FROM chat_folders WHERE id = ? AND project_id = ?').get(id, projectId) as unknown as ChatFolder | undefined

export function folderNameProblem(name: string): string | null {
  if (!name) return 'Donne un nom au dossier.'
  if (name.length > MAX_FOLDER_NAME) return `Nom trop long (${MAX_FOLDER_NAME} caracteres maximum).`
  if (/[\u0000-\u001f]/.test(name)) return 'Nom invalide.'
  return null
}

/** Cree un dossier ; renvoie une erreur lisible si le nom est refuse (invalide, deja pris, trop de dossiers). */
export function createFolder(db: Db, projectId: number, name: string): ChatFolder | string {
  const bad = folderNameProblem(name)
  if (bad) return bad
  const all = listFolders(db, projectId)
  if (all.length >= MAX_FOLDERS) return `Trop de dossiers (${MAX_FOLDERS} maximum).`
  if (all.some((f) => f.name.toLowerCase() === name.toLowerCase())) return 'Un dossier porte deja ce nom.'
  const r = db.prepare('INSERT INTO chat_folders (project_id, name, created_at) VALUES (?, ?, ?)').run(projectId, name, Date.now())
  return { id: Number(r.lastInsertRowid), project_id: projectId, name }
}

export function renameFolder(db: Db, projectId: number, id: number, name: string): string | null {
  const bad = folderNameProblem(name)
  if (bad) return bad
  if (listFolders(db, projectId).some((f) => f.id !== id && f.name.toLowerCase() === name.toLowerCase())) return 'Un dossier porte deja ce nom.'
  db.prepare('UPDATE chat_folders SET name = ? WHERE id = ? AND project_id = ?').run(name, id, projectId)
  return null
}

/** Supprime le dossier ; ses chats ne sont pas supprimes : ils retournent a la racine. */
export const deleteFolder = (db: Db, projectId: number, id: number) =>
  Number(db.prepare('DELETE FROM chat_folders WHERE id = ? AND project_id = ?').run(id, projectId).changes) > 0

/** Range un chat dans un dossier du meme projet (null : a la racine). Ne change pas `updated_at` : le tri de la liste ne bouge pas. */
export function moveChat(db: Db, projectId: number, chatId: number, folderId: number | null): boolean {
  if (folderId !== null && !getFolder(db, projectId, folderId)) return false
  return Number(db.prepare('UPDATE chats SET folder_id = ? WHERE id = ? AND project_id = ?').run(folderId, chatId, projectId).changes) > 0
}

/** Cree un chat directement dans un dossier. */
export function createChatIn(db: Db, projectId: number, title: string, folderId: number | null): Chat {
  const chat = createChat(db, projectId, title)
  if (folderId !== null && moveChat(db, projectId, chat.id, folderId)) return getChat(db, projectId, chat.id)!
  return chat
}

export const deleteChat = (db: Db, projectId: number, id: number) =>
  Number(db.prepare('DELETE FROM chats WHERE id = ? AND project_id = ?').run(id, projectId).changes) > 0

export function listMessages(db: Db, chatId: number): ChatMessage[] {
  const rows = db.prepare(
    `SELECT m.id, m.chat_id, m.role, m.content, m.status, m.job_id, j.status AS job_status, m.details_json, m.created_at
     FROM chat_messages m LEFT JOIN jobs j ON j.id = m.job_id WHERE m.chat_id = ? ORDER BY m.id`,
  ).all(chatId) as unknown as (Omit<ChatMessage, 'details'> & { details_json: string | null })[]
  return rows.map(({ details_json, ...m }) => {
    let details: ChatDetails | null = null
    try { details = details_json ? (JSON.parse(details_json) as ChatDetails) : null } catch { /* illisible */ }
    return { ...m, details }
  })
}

/** Activite (pensee, outils, texte) des taches d'un chat, regroupee par tache. */
export function activityByJob(db: Db, jobIds: number[]): Map<number, JobEvent[]> {
  const out = new Map<number, JobEvent[]>()
  if (!jobIds.length) return out
  const rows = db.prepare(`SELECT job_id, id, at, level, text, kind FROM job_events WHERE job_id IN (${jobIds.map(() => '?').join(',')}) ORDER BY id`).all(...jobIds) as unknown as
    (JobEvent & { job_id: number; kind: EventKind | null })[]
  for (const { job_id, kind, ...e } of rows) {
    if (!out.has(job_id)) out.set(job_id, [])
    out.get(job_id)!.push({ ...e, kind: kind ?? 'info' })
  }
  return out
}

export const hasPendingReply = (db: Db, chatId: number) =>
  !!db.prepare("SELECT 1 FROM chat_messages WHERE chat_id = ? AND status = 'pending'").get(chatId)

/** Enregistre le message de l'utilisateur et la reponse « en attente » liee a la tache. */
export function addExchange(db: Db, chatId: number, prompt: string, jobId: number): number {
  const now = Date.now()
  const user = db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, created_at) VALUES (?, 'user', ?, 'done', ?)").run(chatId, prompt, now)
  db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, job_id, created_at) VALUES (?, 'assistant', '', 'pending', ?, ?)").run(chatId, jobId, now + 1)
  db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now, chatId)
  return Number(user.lastInsertRowid) // message de l'utilisateur (les fichiers joints y sont rattaches)
}

const pick = (r: Record<string, unknown>): ChatDetails => ({
  branch: typeof r.branch === 'string' ? r.branch : undefined,
  head: typeof r.head === 'string' ? r.head : undefined,
  commits: Array.isArray(r.commits) ? r.commits.filter((c): c is string => typeof c === 'string').slice(0, 30) : [],
  diffStat: typeof r.diffStat === 'string' ? r.diffStat : '',
  diff: typeof r.diff === 'string' ? r.diff : '',
  costUsd: typeof r.costUsd === 'number' ? r.costUsd : null,
  durationMs: typeof r.durationMs === 'number' ? r.durationMs : null,
  turns: typeof r.turns === 'number' ? r.turns : null,
  pushed: r.pushed === true,
  pushError: typeof r.pushError === 'string' ? r.pushError : null,
  leftoverFiles: typeof r.leftoverFiles === 'number' ? r.leftoverFiles : 0,
  provider: providerOf(r),
  limit: r.limit === 'turns' || r.limit === 'budget' ? r.limit : null,
  contextTokens: tokensOf(r.contextTokens),
  relayed: typeof r.relay === 'string' && !!r.relay.trim(),
})
/** IA qui a repondu, dite par le Worker (un Worker plus ancien ne connait que Claude). */
const providerOf = (r: Record<string, unknown>): Provider => (r.provider === 'codex' ? 'codex' : 'claude')
const tokensOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null)
const MAX_RELAY = 6000

/** Verification du mode renvoyee par le Worker (la tache s'est arretee avant de lancer Claude), null si absente ou illisible. */
function modeCheckOf(r: Record<string, unknown>): ChatDetails['modeCheck'] {
  const m = r.modeCheck as Record<string, unknown> | null | undefined
  if (!m || typeof m !== 'object') return null
  const chosen = String(m.chosen ?? ''), suggested = String(m.suggested ?? '')
  if (!agentModeOk(chosen) || !agentModeOk(suggested) || chosen === suggested) return null
  return { chosen, suggested, reason: typeof m.reason === 'string' ? m.reason.replace(/[\u0000-\u001f]/g, ' ').slice(0, 300) : '' }
}

/** Texte de la reponse « verification du mode » (les boutons de choix sont ajoutes par l'affichage). */
export const modeCheckText = (c: NonNullable<ChatDetails['modeCheck']>) =>
  `Cette demande semble ${c.suggested === 'orchestrateur' ? 'GROSSE' : 'SIMPLE'} : le mode **${modeLabel(c.suggested)}** conviendrait mieux que **${modeLabel(c.chosen)}**.${c.reason ? `\n\nPourquoi : ${c.reason}` : ''}\n\nRien n'a encore ete lance : choisis le mode pour cette demande.`

/** Retient la conversation de l'IA : elle et le dossier de travail vivent sur CE Worker, les messages suivants y retournent. */
function saveConversation(db: Db, chatId: number, v: Omit<ChatSession, 'sessionId'> & { sessionId: string | null; account: number | null; workerId: number | null }) {
  // L'IA du chat a change : la conversation de l'ancienne (et sa taille) est abandonnee. Tant que la nouvelle n'a pas travaille, on peut y revenir.
  // Une session Codex est rangee avec son compte : meme chose quand le compte change. Une conversation Claude se reprend avec n'importe quel compte.
  db.prepare("UPDATE chats SET session_id = NULL, context_tokens = NULL WHERE id = ? AND (session_provider != ? OR (session_provider = 'codex' AND session_account IS NOT ?))").run(chatId, v.provider, v.account)
  db.prepare('UPDATE chats SET session_provider = ?, session_account = ? WHERE id = ?').run(v.provider, v.account, chatId)
  // contextHash / contextSent : le Worker dit quel contexte il a envoye a la conversation (pour ne le renvoyer que s'il change)
  const hash = /^[0-9a-f]{8,64}$/.test(v.contextHash) ? v.contextHash : null
  db.prepare('UPDATE chats SET session_id = COALESCE(?, session_id), worker_id = COALESCE(?, worker_id), updated_at = ?, branch_open = CASE WHEN ? THEN 1 ELSE branch_open END, context_hash = COALESCE(?, context_hash), context_age = CASE WHEN ? THEN 0 ELSE context_age + 1 END WHERE id = ?')
    .run(v.sessionId, v.workerId, Date.now(), v.branch ? 1 : 0, hash, v.contextSent ? 1 : 0, chatId)
}

/**
 * Reporte dans le chat l'issue des taches terminees (reponse, echec ou annulation). Appelee a chaque affichage : fonctionne aussi pour une tache
 * terminee pendant que personne ne regardait, ou apres un redemarrage du Host.
 */
export function syncChat(db: Db, userId: number, chatId: number) {
  const pending = db.prepare("SELECT id, job_id FROM chat_messages WHERE chat_id = ? AND status = 'pending'").all(chatId) as unknown as { id: number; job_id: number | null }[]
  for (const m of pending) {
    const job = m.job_id === null ? undefined : getJob(db, userId, m.job_id)
    if (!job) { db.prepare("UPDATE chat_messages SET status = 'failed', content = ? WHERE id = ?").run('La tache de cette reponse a disparu.', m.id); continue }
    if (job.status === 'queued' || job.status === 'running') continue
    if (job.status === 'succeeded') {
      const r = (job.result && typeof job.result === 'object' ? job.result : {}) as Record<string, unknown>
      const check = modeCheckOf(r)
      if (check) { // rien n'a ete lance : la reponse est la question du mode, la conversation ne change pas
        db.prepare("UPDATE chat_messages SET status = 'done', content = ?, details_json = ? WHERE id = ?").run(modeCheckText(check), JSON.stringify({ modeCheck: check }), m.id)
        db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(Date.now(), chatId)
        continue
      }
      const text = typeof r.text === 'string' ? r.text : ''
      const provider = providerOf(r)
      const account = accountsOfPayload(job.payload)[provider]
      db.prepare("UPDATE chat_messages SET status = 'done', content = ?, details_json = ? WHERE id = ?").run(text || '(reponse vide)', JSON.stringify({ ...pick(r), ...(account ? { account: account.label } : {}) }).slice(0, 60_000), m.id)
      saveConversation(db, chatId, {
        provider, account: account?.id ?? null, workerId: job.worker_id, sessionId: typeof r.sessionId === 'string' ? r.sessionId : null,
        branch: typeof r.branch === 'string' && !!r.branch, contextHash: typeof r.contextHash === 'string' ? r.contextHash : '', contextSent: r.contextSent !== false,
      })
      // relais : la conversation a ete resumee, la suivante repart de ce compte rendu ; sinon le compte rendu precedent a servi (il est oublie)
      const relay = typeof r.relay === 'string' ? r.relay.trim().slice(0, MAX_RELAY) : ''
      if (relay) db.prepare('UPDATE chats SET session_id = NULL, relay_note = ?, context_tokens = NULL, relay_count = relay_count + 1 WHERE id = ?').run(relay, chatId)
      else db.prepare('UPDATE chats SET relay_note = NULL, context_tokens = COALESCE(?, context_tokens) WHERE id = ?').run(tokensOf(r.contextTokens), chatId)
    } else {
      db.prepare('UPDATE chat_messages SET status = ?, content = ? WHERE id = ?')
        .run(job.status === 'cancelled' ? 'cancelled' : 'failed', job.error ?? (job.status === 'cancelled' ? 'Annulee.' : 'La tache a echoue.'), m.id)
      // La reponse est coupee, pas la conversation : celle que le Worker avait annoncee contient la demande et le travail deja fait, le message suivant la reprend.
      const s = jobSession(db, job.id)
      if (s) {
        saveConversation(db, chatId, { ...s, account: accountsOfPayload(job.payload)[s.provider]?.id ?? null, workerId: job.worker_id })
        db.prepare('UPDATE chats SET relay_note = NULL WHERE id = ?').run(chatId) // le compte rendu du relais est dans cette conversation
      } else if (/No conversation found|no rollout found/i.test(job.error ?? '')) {
        // le CLI a efface cette conversation : sans ceci, chaque message suivant echouerait de la meme facon
        db.prepare('UPDATE chats SET session_id = NULL, context_tokens = NULL WHERE id = ?').run(chatId)
      }
      db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(Date.now(), chatId)
    }
  }
}

/** Toutes les taches des reponses d'un chat (en cours ou terminees). */
export const allJobIds = (db: Db, chatId: number) =>
  (db.prepare('SELECT job_id FROM chat_messages WHERE chat_id = ? AND job_id IS NOT NULL').all(chatId) as unknown as { job_id: number }[]).map((r) => r.job_id)

export const pendingJobIds = (db: Db, chatId: number) =>
  (db.prepare("SELECT job_id FROM chat_messages WHERE chat_id = ? AND status = 'pending' AND job_id IS NOT NULL").all(chatId) as unknown as { job_id: number }[]).map((r) => r.job_id)
