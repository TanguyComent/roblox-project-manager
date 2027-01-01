// Comptes IA (voir ai-accounts.ts) : la carte de la page Compte, et ce qu'un Worker demande ou rapporte pendant une tache qui lance une IA.
//   GET  /api/worker/ai-credential   le compte de CETTE tache (secret compris), pour l'IA demandee. Refuse sur un reseau non chiffre.
//   POST /api/worker/ai-usage        pourcentages d'utilisation releves pendant la tache (et cout, adresse, abonnement)
//   POST /api/worker/ai-login        lien et code a montrer a l'utilisateur pendant une connexion Codex (gardes en memoire, jamais en base)
import type { Context, Hono } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import {
  ACCOUNTS_CAP, PC_LABEL, accountRequires, accountScope, accountSecret, accountsOfPayload, addAiAccount, addCost, codexAccountCap, deleteAiAccount, getAiAccount, readSecret, renameAiAccount, replaceSecret,
  saveUsage, setActiveAccount, setIdentity, workerScope,
} from './ai-accounts.ts'
import { aiAccountsBody, type AccountCheck, type ChatModal } from './ai-account-views.ts'
import type { Env } from './app.ts'
import { renderAccount } from './account-view.ts'
import { providerOk } from './chats.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import type { RobloxClient } from './roblox.ts'
import type { WorkerHub } from './worker-hub.ts'
import { findWorkerByToken, getWorker, listWorkers } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>
interface Ctx {
  db: Db
  hub: WorkerHub
  roblox: RobloxClient
  html: (c: Context, body: string, status?: 200 | 400 | 403) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

type Login = { url: string; code: string }
const CHECK_KINDS = "'ai.usage', 'codex.login'"
/** Un echec ancien n'interesse plus personne. */
const CHECK_TTL_MS = 60 * 60_000

/** Derniere verification de chaque compte, d'apres les taches. Cle : « a:<compte> », ou « w:<Worker>:<IA> » pour le compte d'un PC. */
export function accountChecks(db: Db, userId: number, logins: Map<number, Login>): Map<string, AccountCheck> {
  const rows = db.prepare(`SELECT id, kind, status, error, payload_json, target_worker_id FROM jobs WHERE user_id = ? AND kind IN (${CHECK_KINDS}) AND (status IN ('queued', 'running') OR finished_at > ?) ORDER BY id DESC LIMIT 60`)
    .all(userId, Date.now() - CHECK_TTL_MS) as unknown as { id: number; kind: string; status: string; error: string | null; payload_json: string; target_worker_id: number | null }[]
  const out = new Map<string, AccountCheck>()
  for (const r of rows) {
    let accounts: ReturnType<typeof accountsOfPayload> = {}
    try { accounts = accountsOfPayload(JSON.parse(r.payload_json)) } catch { /* illisible */ }
    for (const p of ['claude', 'codex'] as const) {
      const a = accounts[p]
      if (!a) continue
      const key = a.id === null ? `${workerScope(r.target_worker_id ?? 0)}:${p}` : accountScope(a.id)
      if (!out.has(key)) out.set(key, { kind: r.kind, status: r.status, error: r.error, login: logins.get(r.id) ?? null })
    }
  }
  return out
}

const LOGINS = new WeakMap<Db, Map<number, Login>>()
const loginsOf = (db: Db) => { let m = LOGINS.get(db); if (!m) { m = new Map(); LOGINS.set(db, m) } return m }

/** Contenu de la carte « Comptes IA » (page Compte et mise a jour en direct), ou de la modale d'un chat (voir chat-routes.ts). */
export const accountsCardBody = (db: Db, hub: WorkerHub, a: Auth, modal?: ChatModal) =>
  aiAccountsBody(db, a.user.id, { csrf: a.session.csrf, workers: hub.online(a.user.id), checks: accountChecks(db, a.user.id, loginsOf(db)), ...(modal ? { modal } : {}) })

export function aiAccountRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, hub, roblox, html, form, csrfOk, requireFull } = ctx
  const logins = loginsOf(db)
  const json = (c: Context) => (c.req.header('accept') ?? '').includes('application/json')

  const guard = async (c: Context) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return { res: json(c) ? c.json({ error: 'Session expiree : recharge la page.' }, 403) : c.text('Jeton invalide', 403) } as const
    return { a, f } as const
  }
  // la modale d'un chat envoie les memes formulaires, mais reste sur sa page : elle demande du JSON
  const back = (c: Context, key: string) => (json(c) ? c.json({ ok: true }) : c.redirect(`/account?ia=${key}#ai-accounts`, 303))
  const fail = async (c: Context, a: Auth, aiAccountsError: string) => json(c) ? c.json({ error: aiAccountsError }, 400) : html(c, await renderAccount(db, hub, roblox, a, { aiAccountsError }), 400)
  const mine = (c: Context, a: Auth) => getAiAccount(db, a.user.id, Number(c.req.param('id')))

  app.get('/account/ai-accounts/live', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    c.header('Cache-Control', 'no-store')
    return c.json(accountsCardBody(db, hub, a))
  })

  app.post('/account/ai-accounts', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const provider = g.f.s('provider')
    if (!providerOk(provider)) return c.text('IA inconnue', 400)
    const chatgpt = provider === 'codex' && g.f.s('mode') === 'chatgpt'
    const s = chatgpt ? { kind: 'chatgpt' as const, secret: null } : readSecret(provider, g.f.s('secret'))
    if ('error' in s) return fail(c, g.a, s.error)
    const r = addAiAccount(db, g.a.user.id, { provider, label: g.f.s('label').trim(), ...s })
    return 'error' in r ? fail(c, g.a, r.error) : back(c, chatgpt ? 'connect' : 'added')
  })

  app.post('/account/ai-accounts/active', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const provider = g.f.s('provider')
    const id = g.f.s('id')
    if (!providerOk(provider) || !/^\d{0,12}$/.test(id) || !setActiveAccount(db, g.a.user.id, provider, id === '' ? null : Number(id))) return json(c) ? c.json({ error: 'Compte introuvable.' }, 400) : c.text('Compte introuvable', 400)
    return back(c, 'active')
  })

  app.post('/account/ai-accounts/refresh', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const provider = g.f.s('provider')
    if (!providerOk(provider)) return c.text('IA inconnue', 400)
    const userId = g.a.user.id
    const account = g.f.s('id') ? getAiAccount(db, userId, Number(g.f.s('id'))) : null
    const worker = account ? null : getWorker(db, userId, Number(g.f.s('worker')))
    if (account === undefined || (account && account.provider !== provider) || worker === undefined) return c.text('Compte introuvable', 404)
    const check = accountChecks(db, userId, logins).get(account ? accountScope(account.id) : `${workerScope(worker!.id)}:${provider}`)
    if (check?.status !== 'queued' && check?.status !== 'running') {
      const requires = [...new Set([provider, ACCOUNTS_CAP, ...accountRequires(account)])]
      if (!hub.hasCapable(userId, requires, worker?.id)) return fail(c, g.a, 'Aucun Worker connecte ne peut verifier ce compte.')
      hub.enqueue(userId, 'ai.usage', { provider, accounts: { [provider]: account ? { id: account.id, label: account.label } : { id: null, label: PC_LABEL } } }, { workerId: worker?.id ?? null, requires })
    }
    return back(c, '')
  })

  app.post('/account/ai-accounts/:id{[0-9]{1,12}}/connect', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const account = mine(c, g.a)
    const worker = getWorker(db, g.a.user.id, Number(g.f.s('worker')))
    if (!account || account.kind !== 'chatgpt' || !worker) return c.text('Compte ou Worker introuvable', 404)
    const requires = ['codex', ACCOUNTS_CAP]
    if (!hub.hasCapable(g.a.user.id, requires, worker.id)) return fail(c, g.a, `« ${worker.name} » n'est pas connecte, ou n'a pas Codex.`)
    const check = accountChecks(db, g.a.user.id, logins).get(accountScope(account.id))
    if (check?.status !== 'queued' && check?.status !== 'running') hub.enqueue(g.a.user.id, 'codex.login', { accounts: { codex: { id: account.id, label: account.label } } }, { workerId: worker.id, requires })
    return back(c, '')
  })

  app.post('/account/ai-accounts/:id{[0-9]{1,12}}/rename', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const account = mine(c, g.a)
    if (!account) return c.text('Compte introuvable', 404)
    const problem = renameAiAccount(db, g.a.user.id, account, g.f.s('label').trim())
    return problem ? fail(c, g.a, problem) : back(c, 'saved')
  })

  app.post('/account/ai-accounts/:id{[0-9]{1,12}}/secret', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const account = mine(c, g.a)
    if (!account || account.kind === 'chatgpt') return c.text('Compte introuvable', 404)
    const s = readSecret(account.provider, g.f.s('secret'))
    if ('error' in s) return fail(c, g.a, s.error)
    replaceSecret(db, account, s)
    return back(c, 'saved')
  })

  app.post('/account/ai-accounts/:id{[0-9]{1,12}}/delete', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    const account = mine(c, g.a)
    if (!account) return c.text('Compte introuvable', 404)
    deleteAiAccount(db, g.a.user.id, account)
    // la session ChatGPT vit sur les Workers : chacun de ceux qui l'ont l'efface (des sa prochaine connexion s'il est eteint)
    if (account.kind === 'chatgpt') {
      for (const w of listWorkers(db, g.a.user.id)) if (w.capabilities.some((x) => x.id === codexAccountCap(account.key))) hub.enqueue(g.a.user.id, 'codex.forget', { key: account.key }, { workerId: w.id, requires: [ACCOUNTS_CAP] })
    }
    return back(c, 'deleted')
  })

  // --- appels d'un Worker : seulement pour une tache EN COURS de ce Worker, et pour le compte ecrit dans CETTE tache -------------------------------
  const guardWorker = (c: Context, rawJob: unknown, rawProvider: unknown) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const worker = token ? findWorkerByToken(db, token) : undefined
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    const jobId = /^\d{1,12}$/.test(String(rawJob ?? '')) ? Number(rawJob) : 0
    const row = db.prepare("SELECT kind, payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind IN ('ai.chat', 'library.sort', 'library.find', 'sound.sort', 'sound.find', 'ai.usage', 'codex.login', 'art.plan', 'art.render', 'art.review')")
      .get(jobId, worker.id, worker.user_id) as { kind: string; payload_json: string } | undefined
    const provider = String(rawProvider ?? '')
    if (!row || !providerOk(provider)) return c.json({ error: 'Aucune tache IA en cours sur ce Worker.' }, 403)
    let wanted: ReturnType<typeof accountsOfPayload>[typeof provider]
    try { wanted = accountsOfPayload(JSON.parse(row.payload_json))[provider] } catch { /* illisible */ }
    return { userId: worker.user_id, workerId: worker.id, jobId, kind: row.kind, provider, accountId: wanted?.id ?? null, label: wanted?.label ?? PC_LABEL }
  }
  const body = async (c: Context) => { try { const b = (await c.req.json()) as unknown; return b && typeof b === 'object' ? b as Record<string, unknown> : {} } catch { return {} } }

  /** Un secret ne part que sur la machine du Host, ou par HTTPS (site en https, et requete arrivee en https d'apres le proxy). */
  const secure = (c: Context) => {
    if (config.secureCookies && c.req.header('x-forwarded-proto') === 'https') return true
    const proxied = c.req.header('x-forwarded-for') ?? c.req.header('forwarded')
    let from = ''
    try { from = getConnInfo(c).remote.address ?? '' } catch { /* inconnue */ }
    return !proxied && /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(from)
  }

  app.get('/api/worker/ai-credential', (c) => {
    const g = guardWorker(c, c.req.query('jobId'), c.req.query('provider'))
    if (g instanceof Response) return g
    c.header('Cache-Control', 'no-store')
    if (g.accountId === null) return c.json({ id: null, label: PC_LABEL })
    const account = getAiAccount(db, g.userId, g.accountId)
    if (!account || account.provider !== g.provider) return c.json({ error: `Le compte « ${g.label} » a ete supprime : renvoie ton message.` }, 409)
    if (account.kind === 'chatgpt') return c.json({ id: account.id, label: account.label, kind: account.kind, key: account.key, secret: null })
    if (!secure(c)) return c.json({ error: `Le compte « ${account.label} » n'est pas envoye a ce Worker : il n'est pas sur la machine du Host, et ne passe pas par HTTPS.` }, 403)
    let secret: string | null = null
    try { secret = accountSecret(db, g.userId, account.id) } catch { /* cle de chiffrement changee */ }
    if (!secret) return c.json({ error: `Le jeton du compte « ${account.label} » est illisible : remplace-le sur la page Compte.` }, 409)
    return c.json({ id: account.id, label: account.label, kind: account.kind, key: account.key, secret })
  })

  app.post('/api/worker/ai-usage', async (c) => {
    const b = await body(c)
    const g = guardWorker(c, b.jobId, b.provider)
    if (g instanceof Response) return g
    const account = g.accountId === null ? null : getAiAccount(db, g.userId, g.accountId)
    if (account === undefined) return c.json({ ok: false }) // supprime pendant la tache
    const text = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v) ? v : null)
    saveUsage(db, g.userId, g.provider, account ? accountScope(account.id) : workerScope(g.workerId), b)
    if (account) {
      if (typeof b.costUsd === 'number' && Number.isFinite(b.costUsd) && b.costUsd > 0 && b.costUsd < 10_000) addCost(db, account.id, b.costUsd)
      setIdentity(db, account.id, text(b.email, /^[^\s@<>]{1,100}@[^\s@<>]{1,100}$/), text(b.plan, /^[\w -]{1,30}$/))
    }
    return c.json({ ok: true })
  })

  app.post('/api/worker/ai-login', async (c) => {
    const b = await body(c)
    const g = guardWorker(c, b.jobId, 'codex')
    if (g instanceof Response) return g
    let url: URL | null = null
    try { url = new URL(String(b.url)) } catch { /* invalide */ }
    if (g.kind !== 'codex.login' || !url || url.protocol !== 'https:' || !/(^|\.)(openai|chatgpt)\.com$/.test(url.hostname) || typeof b.code !== 'string' || !/^[A-Za-z0-9-]{4,24}$/.test(b.code)) return c.json({ error: 'Connexion invalide.' }, 400)
    if (logins.size > 100) logins.clear()
    logins.set(g.jobId, { url: url.href, code: b.code })
    return c.json({ ok: true })
  })
}
