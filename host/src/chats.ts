// Chats IA d'un projet : un chat = une branche git dediee + une conversation Claude Code sur un Worker. Les reponses viennent des taches `ai.chat` :
// le Host stocke ici le texte, les commits et le diff qu'elles renvoient. Tout est rattache a un projet (donc a son proprietaire).
import type { Db } from './db.ts'
import { slugify } from './projects.ts'
import { getJob, type EventKind, type JobEvent, type JobStatus } from './workers.ts'

/** Etat d'un chat dans la liste : reponse en cours, en attente d'un Worker, reponse non lue, echec non lu, ou rien a signaler. */
export type ChatState = 'running' | 'queued' | 'unread' | 'error' | 'idle'

export interface Chat {
  id: number; project_id: number; title: string; branch: string; session_id: string | null
  worker_id: number | null; worker_name: string | null; created_at: number; updated_at: number; message_count: number
  model: string | null; effort: string | null; seen_message_id: number
  /** Dossier de la liste (null : a la racine). */
  folder_id: number | null
  /** Pilule « Modifications 3D » : a la liberation de sa place de test, l'etat de la place est sauvegarde dans Template.rbxl sur la branche. */
  three_d: boolean
  /** La branche de travail du projet a-t-elle ete ouverte ? Tant que non, le chat n'a que son atelier (aucune branche, aucun depot). */
  branch_open: boolean
  /** Derniere fusion de la branche dans la branche principale (PR GitHub), null si jamais. */
  merged_pr: number | null; merged_url: string | null; merged_method: string | null; merged_at: number | null
  state: ChatState
}
export interface ChatDetails {
  branch?: string; head?: string; commits?: string[]; diffStat?: string; diff?: string
  costUsd?: number | null; durationMs?: number | null; turns?: number | null
  pushed?: boolean; pushError?: string | null; leftoverFiles?: number
  /** Un plafond (tours ou cout) a interrompu la reponse. */
  limit?: 'turns' | 'budget' | null
}
export interface ChatMessage {
  id: number; chat_id: number; role: 'user' | 'assistant'; content: string; status: 'done' | 'pending' | 'failed' | 'cancelled'
  job_id: number | null; job_status: JobStatus | null; details: ChatDetails | null; created_at: number
}

export const MAX_TITLE = 80
export const MAX_PROMPT = 20_000
export const DEFAULT_TITLE = 'Nouveau chat'

/** Choix proposes a l'utilisateur (la valeur vide = reglage par defaut du CLI). */
export const MODELS: { value: string; label: string }[] = [
  { value: '', label: 'Modele par defaut' }, { value: 'fable', label: 'Fable' }, { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' },
]
export const EFFORTS: { value: string; label: string }[] = [
  { value: '', label: 'Effort par defaut' }, { value: 'low', label: 'Faible' }, { value: 'medium', label: 'Moyen' },
  { value: 'high', label: 'Eleve' }, { value: 'xhigh', label: 'Tres eleve' }, { value: 'max', label: 'Maximum' },
]
export const modelOk = (v: string) => MODELS.some((m) => m.value === v)
export const effortOk = (v: string) => EFFORTS.some((m) => m.value === v)

const CHAT_SELECT = `SELECT c.id, c.project_id, c.title, c.branch, c.session_id, c.worker_id, w.name AS worker_name, c.created_at, c.updated_at,
  c.model, c.effort, c.seen_message_id, c.branch_open, c.folder_id, c.three_d, c.merged_pr, c.merged_url, c.merged_method, c.merged_at,
  (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count,
  (SELECT m.id FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant' AND m.status != 'pending' ORDER BY m.id DESC LIMIT 1) AS last_done_id,
  (SELECT m.status FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant' AND m.status != 'pending' ORDER BY m.id DESC LIMIT 1) AS last_done_status,
  (SELECT CASE WHEN j.id IS NULL THEN 'queued' ELSE j.status END FROM chat_messages m LEFT JOIN jobs j ON j.id = m.job_id
     WHERE m.chat_id = c.id AND m.status = 'pending' ORDER BY m.id DESC LIMIT 1) AS pending_job_status
  FROM chats c LEFT JOIN workers w ON w.id = c.worker_id`

type ChatRow = Omit<Chat, 'state' | 'branch_open' | 'three_d'> & { branch_open: number; three_d: number; last_done_id: number | null; last_done_status: string | null; pending_job_status: string | null }

function toChat(r: ChatRow): Chat {
  const { last_done_id, last_done_status, pending_job_status, branch_open, three_d, ...rest } = r
  const chat = { ...rest, branch_open: !!branch_open, three_d: !!three_d }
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
export function createChat(db: Db, projectId: number, title: string = DEFAULT_TITLE): Chat {
  const now = Date.now()
  const r = db.prepare("INSERT INTO chats (project_id, title, branch, created_at, updated_at) VALUES (?, ?, '', ?, ?)").run(projectId, title, now, now)
  const id = Number(r.lastInsertRowid)
  db.prepare('UPDATE chats SET branch = ? WHERE id = ?').run(branchFor(id, title), id)
  return getChat(db, projectId, id)!
}

export const renameChat = (db: Db, projectId: number, id: number, title: string) =>
  Number(db.prepare('UPDATE chats SET title = ? WHERE id = ? AND project_id = ?').run(title, id, projectId).changes) > 0

/** Premier message d'un chat encore intitule « Nouveau chat » : le titre (et la branche, pas encore utilisee) en sont deduits. */
export function titleFromFirstMessage(db: Db, chat: Chat, prompt: string) {
  if (chat.title !== DEFAULT_TITLE || chat.message_count > 0) return
  const first = prompt.split('\n').find((l) => l.trim())?.trim().replace(/\s+/g, ' ') ?? ''
  const title = first.length > 60 ? `${first.slice(0, 59).trimEnd()}…` : first
  if (!title || titleProblem(title)) return
  db.prepare('UPDATE chats SET title = ?, branch = ? WHERE id = ?').run(title, branchFor(chat.id, title), chat.id)
}

/** Branche suivante d'un chat dont la branche a ete fusionnee en squash : « …-v2 », « …-v3 »… (repartir de main evite les conflits avec son propre squash). */
export const nextBranch = (b: string) => { const m = /-v(\d{1,4})$/.exec(b); return m ? `${b.slice(0, -m[0].length)}-v${Number(m[1]) + 1}` : `${b}-v2` }

/** Branche fusionnee dans la branche principale. En squash, le prochain tour repart d'une nouvelle branche (fermee tant que l'IA ne l'ouvre pas). */
export function markMerged(db: Db, chat: Chat, pr: { number: number; url: string }, method: 'squash' | 'merge') {
  db.prepare(`UPDATE chats SET merged_pr = ?, merged_url = ?, merged_method = ?, merged_at = ?,
    branch = CASE WHEN ? THEN ? ELSE branch END, branch_open = CASE WHEN ? THEN 0 ELSE branch_open END WHERE id = ?`)
    .run(pr.number, pr.url, method, Date.now(), method === 'squash' ? 1 : 0, nextBranch(chat.branch), method === 'squash' ? 1 : 0, chat.id)
}

export function setChatPrefs(db: Db, chatId: number, model: string, effort: string) {
  db.prepare('UPDATE chats SET model = ?, effort = ? WHERE id = ?').run(model || null, effort || null, chatId)
}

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
  limit: r.limit === 'turns' || r.limit === 'budget' ? r.limit : null,
})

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
      const text = typeof r.text === 'string' ? r.text : ''
      db.prepare("UPDATE chat_messages SET status = 'done', content = ?, details_json = ? WHERE id = ?").run(text || '(reponse vide)', JSON.stringify(pick(r)).slice(0, 60_000), m.id)
      // La conversation Claude et le dossier de travail vivent sur CE Worker : les messages suivants y retournent.
      // contextHash / contextSent : le Worker dit quel contexte il a envoye a la conversation Claude (pour ne le renvoyer que s'il change)
      const hash = typeof r.contextHash === 'string' && /^[0-9a-f]{8,64}$/.test(r.contextHash) ? r.contextHash : null
      db.prepare('UPDATE chats SET session_id = COALESCE(?, session_id), worker_id = COALESCE(?, worker_id), updated_at = ?, branch_open = CASE WHEN ? THEN 1 ELSE branch_open END, context_hash = COALESCE(?, context_hash), context_age = CASE WHEN ? THEN 0 ELSE context_age + 1 END WHERE id = ?')
        .run(typeof r.sessionId === 'string' ? r.sessionId : null, job.worker_id, Date.now(), typeof r.branch === 'string' && r.branch ? 1 : 0, hash, r.contextSent === false ? 0 : 1, chatId)
    } else {
      db.prepare('UPDATE chat_messages SET status = ?, content = ? WHERE id = ?')
        .run(job.status === 'cancelled' ? 'cancelled' : 'failed', job.error ?? (job.status === 'cancelled' ? 'Annulee.' : 'La tache a echoue.'), m.id)
      db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(Date.now(), chatId)
    }
  }
}

/** Toutes les taches des reponses d'un chat (en cours ou terminees). */
export const allJobIds = (db: Db, chatId: number) =>
  (db.prepare('SELECT job_id FROM chat_messages WHERE chat_id = ? AND job_id IS NOT NULL').all(chatId) as unknown as { job_id: number }[]).map((r) => r.job_id)

export const pendingJobIds = (db: Db, chatId: number) =>
  (db.prepare("SELECT job_id FROM chat_messages WHERE chat_id = ? AND status = 'pending' AND job_id IS NOT NULL").all(chatId) as unknown as { job_id: number }[]).map((r) => r.job_id)
