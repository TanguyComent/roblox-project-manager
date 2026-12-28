// Comptes IA (Claude, Codex) d'un utilisateur : le Host choisit le compte avec lequel les Workers lancent l'IA (par defaut : page Compte ; pour un seul chat : en bas de ce chat).
//   - Claude, jeton « claude setup-token » ou cle API ; Codex, cle API : le secret est ici, chiffre ; le Worker le demande au debut de SA tache
//     (GET /api/worker/ai-credential, voir ai-account-routes.ts). Il n'entre jamais dans le contenu d'une tache (enregistre en clair, affiche sur le site).
//   - Codex, abonnement ChatGPT : la session se renouvelle seule et ne se partage pas entre machines ; elle reste sur le Worker ou l'utilisateur s'est
//     connecte (dossier a part, nomme par `key`). Le Host ne connait que le compte ; un Worker connecte annonce l'outil `codex-acc-<key>`.
// Sans compte par defaut, l'IA tourne avec le compte connecte sur la machine du Worker (« Compte du PC »).
import { randomBytes } from 'node:crypto'
import type { Provider } from './chats.ts'
import { decryptSecret, encryptSecret } from './crypto.ts'
import type { Db } from './db.ts'

export type AccountKind = 'oauth_token' | 'api_key' | 'chatgpt'
export interface AiAccount {
  id: number; provider: Provider; kind: AccountKind; label: string
  /** Nom du dossier du compte sur un Worker (Codex) : aleatoire, jamais reutilise. */
  key: string
  hint: string | null; email: string | null; plan: string | null
  expires_at: number | null; created_at: number
  /** Cout estime cumule (cle API Claude), en dollars. */
  cost_usd: number
}
/** Compte d'une tache, dans son contenu : jamais de secret. id null : le compte du PC. */
export interface JobAccount { id: number | null; label: string }
export type JobAccounts = Partial<Record<Provider, JobAccount>>

export const PC_LABEL = 'Compte du PC'
export const MAX_ACCOUNTS = 20
export const MAX_LABEL = 40
/** Outil annonce par un Worker qui sait changer de compte. Un Worker plus ancien repondrait avec celui de sa machine sans le dire : il ne recoit pas ces taches. */
export const ACCOUNTS_CAP = 'ai-accounts'
export const codexAccountCap = (key: string) => `codex-acc-${key}`
const TOKEN_LIFE_MS = 365 * 24 * 3600_000 // `claude setup-token` : un an
export const EXPIRY_WARNING_MS = 30 * 24 * 3600_000

const COLS = 'id, provider, kind, label, acc_key AS key, secret_hint AS hint, email, plan, expires_at, created_at, cost_usd'

export const listAiAccounts = (db: Db, userId: number) =>
  db.prepare(`SELECT ${COLS} FROM ai_accounts WHERE user_id = ? ORDER BY provider, id`).all(userId) as unknown as AiAccount[]
export const getAiAccount = (db: Db, userId: number, id: number) =>
  db.prepare(`SELECT ${COLS} FROM ai_accounts WHERE id = ? AND user_id = ?`).get(id, userId) as unknown as AiAccount | undefined

export function labelProblem(label: string): string | null {
  if (!label) return 'Donne un nom a ce compte.'
  if (label.length > MAX_LABEL) return `Nom trop long (${MAX_LABEL} caracteres maximum).`
  return /[\u0000-\u001f\u007f]/.test(label) ? 'Nom invalide.' : null
}

/** Lit ce que l'utilisateur a colle (le terminal coupe parfois un jeton sur plusieurs lignes). */
export function readSecret(provider: Provider, raw: string): { kind: AccountKind; secret: string } | { error: string } {
  const secret = raw.replace(/\s+/g, '')
  const shape = /^[A-Za-z0-9_-]{20,400}$/.test(secret)
  if (provider === 'claude') {
    if (shape && secret.startsWith('sk-ant-oat')) return { kind: 'oauth_token', secret }
    if (shape && secret.startsWith('sk-ant-api')) return { kind: 'api_key', secret }
    return { error: 'Ce n\'est ni un jeton « claude setup-token » (il commence par sk-ant-oat), ni une cle API Claude (sk-ant-api).' }
  }
  if (shape && secret.startsWith('sk-') && !secret.startsWith('sk-ant-')) return { kind: 'api_key', secret }
  return { error: 'Ce n\'est pas une cle API OpenAI (elle commence par sk-).' }
}

const expiryOf = (kind: AccountKind) => (kind === 'oauth_token' ? Date.now() + TOKEN_LIFE_MS : null)

/** `secret` null : compte ChatGPT, a connecter ensuite sur un Worker. */
export function addAiAccount(db: Db, userId: number, o: { provider: Provider; label: string; kind: AccountKind; secret: string | null }): { id: number } | { error: string } {
  const problem = labelProblem(o.label)
  if (problem) return { error: problem }
  const mine = listAiAccounts(db, userId)
  if (mine.length >= MAX_ACCOUNTS) return { error: `${MAX_ACCOUNTS} comptes au maximum.` }
  if (mine.some((a) => a.provider === o.provider && a.label === o.label)) return { error: 'Un compte de cette IA porte deja ce nom.' }
  const r = db.prepare('INSERT INTO ai_accounts (user_id, provider, kind, label, acc_key, secret_enc, secret_hint, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(userId, o.provider, o.kind, o.label, randomBytes(8).toString('hex'), o.secret === null ? null : encryptSecret(o.secret), o.secret?.slice(-4) ?? null, expiryOf(o.kind), Date.now())
  return { id: Number(r.lastInsertRowid) }
}

export function renameAiAccount(db: Db, userId: number, a: AiAccount, label: string): string | null {
  const problem = labelProblem(label)
  if (problem) return problem
  if (listAiAccounts(db, userId).some((x) => x.id !== a.id && x.provider === a.provider && x.label === label)) return 'Un compte de cette IA porte deja ce nom.'
  db.prepare('UPDATE ai_accounts SET label = ? WHERE id = ?').run(label, a.id)
  return null
}

export function replaceSecret(db: Db, a: AiAccount, s: { kind: AccountKind; secret: string }) {
  db.prepare('UPDATE ai_accounts SET kind = ?, secret_enc = ?, secret_hint = ?, expires_at = ? WHERE id = ?').run(s.kind, encryptSecret(s.secret), s.secret.slice(-4), expiryOf(s.kind), a.id)
}

/** Le compte par defaut retombe sur celui du PC, et les chats qui l'avaient choisi sur le compte par defaut (cles etrangeres) ; les pourcentages du compte partent avec lui. */
export function deleteAiAccount(db: Db, userId: number, a: AiAccount) {
  db.prepare('DELETE FROM ai_usage WHERE user_id = ? AND scope = ?').run(userId, accountScope(a.id))
  db.prepare('DELETE FROM ai_accounts WHERE id = ? AND user_id = ?').run(a.id, userId)
}

export function accountSecret(db: Db, userId: number, id: number): string | null {
  const r = db.prepare('SELECT secret_enc FROM ai_accounts WHERE id = ? AND user_id = ?').get(id, userId) as { secret_enc: string | null } | undefined
  return r?.secret_enc ? decryptSecret(r.secret_enc) : null
}

// --- compte par defaut, et compte d'un chat ------------------------------------------------------------------------------------------------------------------------------
export function activeAccount(db: Db, userId: number, provider: Provider): AiAccount | null {
  const r = db.prepare('SELECT account_id FROM ai_active WHERE user_id = ? AND provider = ?').get(userId, provider) as { account_id: number } | undefined
  return (r && getAiAccount(db, userId, r.account_id)) ?? null
}
/** `id` null : le compte du PC. */
export function setActiveAccount(db: Db, userId: number, provider: Provider, id: number | null): boolean {
  if (id === null) { db.prepare('DELETE FROM ai_active WHERE user_id = ? AND provider = ?').run(userId, provider); return true }
  if (getAiAccount(db, userId, id)?.provider !== provider) return false
  db.prepare('INSERT INTO ai_active (user_id, provider, account_id) VALUES (?, ?, ?) ON CONFLICT(user_id, provider) DO UPDATE SET account_id = excluded.account_id').run(userId, provider, id)
  return true
}

/** Compte choisi pour ce chat : `id` null pour celui du PC. undefined : aucun choix, le chat suit le compte par defaut. */
export const chatChoice = (db: Db, chatId: number, provider: Provider) =>
  db.prepare('SELECT account_id AS id FROM chat_ai_accounts WHERE chat_id = ? AND provider = ?').get(chatId, provider) as { id: number | null } | undefined
/** Le compte avec lequel ce chat lance `provider` (null : celui du PC). */
export function chatAccount(db: Db, userId: number, chatId: number, provider: Provider): AiAccount | null {
  const choice = chatChoice(db, chatId, provider)
  if (!choice) return activeAccount(db, userId, provider)
  return choice.id === null ? null : getAiAccount(db, userId, choice.id) ?? null
}
/** `id` null : le compte du PC ; 'default' : le chat suit de nouveau le compte par defaut. Le chat doit appartenir a l'utilisateur (verifie par l'appelant). */
export function setChatAccount(db: Db, userId: number, chatId: number, provider: Provider, id: number | null | 'default'): boolean {
  if (id === 'default') { db.prepare('DELETE FROM chat_ai_accounts WHERE chat_id = ? AND provider = ?').run(chatId, provider); return true }
  if (id !== null && getAiAccount(db, userId, id)?.provider !== provider) return false
  db.prepare('INSERT INTO chat_ai_accounts (chat_id, provider, account_id) VALUES (?, ?, ?) ON CONFLICT(chat_id, provider) DO UPDATE SET account_id = excluded.account_id').run(chatId, provider, id)
  return true
}

const jobAccount = (a: AiAccount | null): JobAccount => (a ? { id: a.id, label: a.label } : { id: null, label: PC_LABEL })
/** Les comptes d'une nouvelle tache (ceux du chat, sinon ceux par defaut), fixes a sa creation. undefined tant que l'utilisateur n'a ajoute aucun compte : rien ne change pour lui. */
export function jobAccounts(db: Db, userId: number, chatId?: number): JobAccounts | undefined {
  if (!listAiAccounts(db, userId).length) return undefined
  const of = (p: Provider) => jobAccount(chatId === undefined ? activeAccount(db, userId, p) : chatAccount(db, userId, chatId, p))
  return { claude: of('claude'), codex: of('codex') }
}
/** Outils qu'un Worker doit annoncer pour lancer `provider` avec ce compte (null : celui du PC). */
export const accountRequires = (a: AiAccount | null) => (!a ? [] : a.kind === 'chatgpt' ? [ACCOUNTS_CAP, codexAccountCap(a.key)] : [ACCOUNTS_CAP])

/** Comptes ecrits dans le contenu d'une tache ({} si elle n'en a pas). */
export function accountsOfPayload(payload: unknown): JobAccounts {
  const raw = payload && typeof payload === 'object' ? (payload as { accounts?: unknown }).accounts : null
  const out: JobAccounts = {}
  if (!raw || typeof raw !== 'object') return out
  for (const p of ['claude', 'codex'] as const) {
    const a = (raw as Record<string, unknown>)[p] as { id?: unknown; label?: unknown } | null | undefined
    if (a && typeof a === 'object' && (a.id === null || Number.isInteger(a.id))) out[p] = { id: a.id as number | null, label: String(a.label ?? '').slice(0, MAX_LABEL) }
  }
  return out
}

// --- utilisation (pourcentages des limites de l'abonnement) --------------------------------------------------------------------------------------
export interface UsageWindow { percent: number; resetsAt: number | null }
export interface Usage { fiveHour: UsageWindow | null; week: UsageWindow | null; at: number }
/** A qui sont ces chiffres : un compte enregistre ici, ou celui de la machine d'un Worker. */
export const accountScope = (id: number) => `a:${id}`
export const workerScope = (workerId: number) => `w:${workerId}`

function readWindow(v: unknown): UsageWindow | null {
  const w = v as { percent?: unknown; resetsAt?: unknown } | null
  if (!w || typeof w !== 'object' || typeof w.percent !== 'number' || !Number.isFinite(w.percent)) return null
  const at = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? Math.round(w.resetsAt) : null
  return { percent: Math.min(100, Math.max(0, Math.round(w.percent))), resetsAt: at }
}

/** Releve envoye par un Worker : verifie avant d'etre enregistre. Une fenetre absente garde sa derniere valeur. */
export function saveUsage(db: Db, userId: number, provider: Provider, scope: string, raw: { fiveHour?: unknown; week?: unknown }): boolean {
  const next = { fiveHour: readWindow(raw.fiveHour), week: readWindow(raw.week) }
  if (!next.fiveHour && !next.week) return false
  const old = usageOf(db, userId, provider, scope)
  const u: Usage = { fiveHour: next.fiveHour ?? old?.fiveHour ?? null, week: next.week ?? old?.week ?? null, at: Date.now() }
  db.prepare('INSERT INTO ai_usage (user_id, provider, scope, usage_json) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, provider, scope) DO UPDATE SET usage_json = excluded.usage_json').run(userId, provider, scope, JSON.stringify(u))
  return true
}
export function usageOf(db: Db, userId: number, provider: Provider, scope: string): Usage | null {
  const r = db.prepare('SELECT usage_json FROM ai_usage WHERE user_id = ? AND provider = ? AND scope = ?').get(userId, provider, scope) as { usage_json: string } | undefined
  if (!r) return null
  try { return JSON.parse(r.usage_json) as Usage } catch { return null }
}

export const addCost = (db: Db, id: number, usd: number) => { db.prepare("UPDATE ai_accounts SET cost_usd = cost_usd + ? WHERE id = ? AND kind = 'api_key'").run(usd, id) }
export const setIdentity = (db: Db, id: number, email: string | null, plan: string | null) => {
  db.prepare('UPDATE ai_accounts SET email = COALESCE(?, email), plan = COALESCE(?, plan) WHERE id = ?').run(email, plan, id)
}
