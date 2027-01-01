import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { getConnInfo } from '@hono/node-server/conninfo'
import QRCode from 'qrcode'
import {
  MAX_MFA_ATTEMPTS, RateLimiter, beginTotpSetup, checkCredentials, confirmTotpSetup, countUsers, createSession, createUser,
  deleteSession, deleteUserSessions, findUserByEmail, getSession, isEmail, noteMfaAttempt, normalizeEmail, passwordProblem,
  promoteSession, purgeExpiredSessions, verifySecondFactor, type Session, type User,
} from './auth.ts'
import { config } from './config.ts'
import { otpauthUrl, safeEqual, sha256 } from './crypto.ts'
import type { Db } from './db.ts'
import { renderAccount } from './account-view.ts'
import { aiAccountRoutes } from './ai-account-routes.ts'
import { githubRoutes } from './github-routes.ts'
import { createGithubClient, type GithubFactory } from './github.ts'
import { createRobloxClient, type RobloxClient } from './roblox.ts'
import { robloxRoutes } from './roblox-routes.ts'
import { projectRoutes } from './project-routes.ts'
import { attachmentRoutes } from './attachment-routes.ts'
import { chatRoutes } from './chat-routes.ts'
import { libraryRoutes } from './library-routes.ts'
import { generatedRoutes } from './generated-routes.ts'
import { MAX_GENERATED_BYTES, MAX_PER_CALL } from './generated.ts'
import { modelsRoutes } from './models-routes.ts'
import { createMeshyClient, type MeshyClient } from './meshy.ts'
import { meshyRoutes } from './meshy-routes.ts'
import { createElevenLabsClient, type ElevenLabsClient } from './elevenlabs.ts'
import { soundRoutes } from './sound-routes.ts'
import { soundLibraryRoutes } from './sound-library-routes.ts'
import { workerChatRoutes } from './worker-chat.ts'
import { boardRoutes } from './board-routes.ts'
import { balancingRoutes } from './balancing-routes.ts'
import { artRoutes } from './art-routes.ts'
import { MAX_ART_BYTES } from './art.ts'
import { createCharts, type Charts } from './roblox-charts.ts'
import { leaseRoutes } from './lease-routes.ts'
import { cliExec, createRogit, type Rogit } from './rogit.ts'
import { luneSplice, type Splice } from './place-build.ts'
import { previewRoutes } from './preview-routes.ts'
import { workerRoutes } from './worker-routes.ts'
import { WorkerHub } from './worker-hub.ts'
import { loginPage, mfaPage, recoveryPage, registerPage, setupPage } from './views.ts'

const COOKIE = config.secureCookies ? '__Host-sid' : 'sid'
const PUBLIC_DIR = join(import.meta.dirname, '..', 'public')

export type Env = { Variables: { auth: { session: Session; user: User; token: string } | null } }

// opts.githubFor : fabrique de client GitHub a partir du jeton d'un utilisateur (remplacable dans les tests).
// opts.hub : concentrateur des Workers connectes (il doit etre rattache au serveur HTTP : hub.attach(server)).
export function createApp(db: Db, opts: { githubFor?: GithubFactory; roblox?: RobloxClient; robloxFetch?: typeof fetch; charts?: Charts; hub?: WorkerHub; publishSleep?: (ms: number) => Promise<void>; rogit?: Rogit; splice?: Splice; meshy?: MeshyClient; meshyFetch?: typeof fetch; eleven?: ElevenLabsClient } = {}) {
  const app = new Hono<Env>()
  // Tentatives de connexion : par adresse IP (large) et par e-mail (strict, uniquement les echecs).
  const ipLimit = new RateLimiter(30, 15 * 60_000)
  const emailLimit = new RateLimiter(5, 15 * 60_000)
  const signupLimit = new RateLimiter(10, 60 * 60_000)

  const clientIp = (c: Context) => {
    if (config.trustProxy) {
      const xff = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
      if (xff) return xff
    }
    try { return getConnInfo(c).remote.address ?? 'unknown' } catch { return 'unknown' }
  }

  const html = (c: Context, body: string, status: 200 | 400 | 401 | 403 | 404 | 409 | 429 | 502 = 200) => {
    c.header('Cache-Control', 'no-store')
    return c.html(body, status)
  }

  // --- en-tetes de securite -------------------------------------------------------------------------------------------------
  app.use('*', async (c, next) => {
    await next()
    if (/^\/(projects\/\d+\/chats\/\d+\/attachments|projects\/\d+\/art\/(files|elements\/[a-z]+)|library|models|generated)\/[0-9a-f]{32}(\/(file|thumb|embed|fbx|animations\/[0-9a-f]{32}\/file))?$/.test(c.req.path) && c.res.headers.has('Content-Security-Policy')) return // fichier joint : politique propre (sandbox), voir chat-routes.ts
    if (c.req.path.startsWith('/preview/')) return // les apercus d'interface portent leur propre politique (voir preview-routes.ts)
    if (/^\/projects\/\d+\/chats\/\d+\/messages\/\d+\/pages\/\d+$/.test(c.req.path) && c.res.headers.has('Content-Security-Policy')) return // page ```rpm-page : politique propre (sandbox), voir chat-routes.ts
    c.header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'same-origin')
    c.header('X-Frame-Options', 'DENY')
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    if (config.secureCookies) c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  })

  // 16 Ko partout, sauf les messages de chat (jusqu'a 20 000 caracteres, soit 80 Ko en UTF-8).
  const smallBody = bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.text('Requete trop volumineuse', 413) })
  const chatBody = bodyLimit({ maxSize: 100 * 1024, onError: (c) => c.text('Requete trop volumineuse', 413) })
  const previewBody = bodyLimit({ maxSize: 24 * 1024 * 1024, onError: (c) => c.json({ error: 'Apercu trop gros.' }, 413) }) // 12 Mo de fichiers en base64
  const libraryBody = bodyLimit({ maxSize: config.library.maxFile + 64 * 1024, onError: (c) => c.json({ error: `Image trop grosse (${Math.round(config.library.maxFile / 1048576)} Mo maximum).` }, 413) })
  const zipBody = bodyLimit({ maxSize: config.library.maxZip, onError: (c) => c.json({ error: `Archive trop grosse (${Math.round(config.library.maxZip / 1048576)} Mo maximum).` }, 413) })
  const soundBody = bodyLimit({ maxSize: config.sounds.maxFile + 64 * 1024, onError: (c) => c.json({ error: `Son trop gros (${Math.round(config.sounds.maxFile / 1048576)} Mo maximum).` }, 413) })
  const soundZipBody = bodyLimit({ maxSize: config.sounds.maxZip, onError: (c) => c.json({ error: `Archive trop grosse (${Math.round(config.sounds.maxZip / 1048576)} Mo maximum).` }, 413) })
  const modelBody = bodyLimit({ maxSize: config.models.maxFile + 64 * 1024, onError: (c) => c.json({ error: `Modele trop gros (${Math.round(config.models.maxFile / 1048576)} Mo maximum).` }, 413) })
  const workerModelBody = bodyLimit({ maxSize: Math.ceil((config.models.maxFile + config.models.maxFbx) * 1.4) + 4 * 1048576, onError: (c) => c.json({ error: 'Modele trop gros.' }, 413) }) // GLB + FBX + vignette en base64
  const workerAnimBody = bodyLimit({ maxSize: Math.ceil(config.models.maxFbx * 1.4) + 64 * 1024, onError: (c) => c.json({ error: 'Animation trop grosse.' }, 413) }) // un FBX en base64
  const generatedBody = bodyLimit({ maxSize: Math.ceil(MAX_PER_CALL * MAX_GENERATED_BYTES * 1.4) + 1048576, onError: (c) => c.json({ error: 'Images trop grosses.' }, 413) }) // jusqu'a 4 images en base64
  const placeBody = bodyLimit({ maxSize: 150 * 1024 * 1024, onError: (c) => c.json({ error: 'Template.rbxl trop gros (150 Mo maximum).' }, 413) }) // un fichier de place, en binaire
  const buildBody = bodyLimit({ maxSize: 200 * 1024 * 1024, onError: (c) => c.json({ error: 'Place du code trop grosse (140 Mo maximum).' }, 413) }) // un fichier de place en base64
  const drawingBody = bodyLimit({ maxSize: 8 * 1024 * 1024, onError: (c) => c.json({ error: 'Dessin trop charge : continue dans un nouveau dessin.' }, 413) })
  const sheetBody = bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "Trop de modifications d'un coup : enregistre en plusieurs fois." }, 413) })
  const artBody = bodyLimit({ maxSize: MAX_ART_BYTES + 64 * 1024, onError: (c) => c.json({ error: `Image trop grosse (${MAX_ART_BYTES / 1048576} Mo maximum).` }, 413) })
  const uploadBody = bodyLimit({ maxSize: config.attach.maxFile + 64 * 1024, onError: (c) => c.json({ error: `Fichier trop gros (${Math.round(config.attach.maxFile / 1048576)} Mo maximum).` }, 413) })
  app.use('*', (c, next) => (/^\/projects\/\d+\/chats\/\d+\/messages$/.test(c.req.path) ? chatBody(c, next) : /^\/projects\/\d+\/chats\/\d+\/attachments$/.test(c.req.path) ? uploadBody(c, next) : c.req.path === '/models/upload' ? modelBody(c, next) : c.req.path === '/api/worker/models' ? workerModelBody(c, next) : c.req.path === '/api/worker/models/animations' ? workerAnimBody(c, next) : c.req.path === '/api/worker/generated-images' && c.req.method === 'POST' ? generatedBody(c, next) : c.req.path === '/library/upload-zip' ? zipBody(c, next) : c.req.path === '/library/upload' ? libraryBody(c, next) : c.req.path === '/sounds/upload' ? soundBody(c, next) : c.req.path === '/sounds/upload-zip' ? soundZipBody(c, next) : c.req.path === '/api/worker/previews' ? previewBody(c, next) : c.req.path === '/api/worker/place-lease' ? placeBody(c, next) : c.req.path === '/api/worker/develop-build' ? buildBody(c, next) : c.req.path === '/api/worker/art-image' || /^\/projects\/\d+\/art\/assets\/upload$/.test(c.req.path) ? artBody(c, next) : /^\/projects\/\d+\/balancing\/save$/.test(c.req.path) ? sheetBody(c, next) : /^\/projects\/\d+\/boards\/\d+\/upload$/.test(c.req.path) ? uploadBody(c, next) : /^\/projects\/\d+\/boards\/\d+\/drawing$/.test(c.req.path) ? drawingBody(c, next) : /^\/projects\/\d+\/boards\/\d+\/(create|update|paste)$/.test(c.req.path) ? chatBody(c, next) : smallBody(c, next)))

  // --- controle d'origine : toute requete qui modifie l'etat doit venir de ce site ----------------------------------------------
  app.use('*', async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()
    if (c.req.path.startsWith('/api/worker/')) return next() // appels des Workers : jeton en Authorization, ni cookie ni navigateur (voir preview-routes.ts)
    const origin = c.req.header('origin')
    const fetchSite = c.req.header('sec-fetch-site')
    let ok = false
    if (origin) {
      try {
        const host = new URL(origin).host
        ok = host === c.req.header('host') || host === new URL(config.publicUrl).host
      } catch { ok = false }
    } else if (fetchSite) ok = fetchSite === 'same-origin' || fetchSite === 'none'
    if (!ok) return c.text('Origine refusee', 403)
    return next()
  })

  // --- session ----------------------------------------------------------------------------------------------------------------
  app.use('*', async (c, next) => {
    const token = getCookie(c, COOKIE)
    const found = getSession(db, token)
    c.set('auth', found && token ? { ...found, token } : null)
    if (token && !found) deleteCookie(c, COOKIE, { path: '/' })
    await next()
  })

  const startSession = (c: Context, token: string, full: boolean) =>
    setCookie(c, COOKIE, token, {
      httpOnly: true, secure: config.secureCookies, sameSite: 'Lax', path: '/',
      ...(full ? { maxAge: 14 * 24 * 3600 } : {}), // cookie de session tant que l'authentification n'est pas terminee
    })

  const ua = (c: Context) => c.req.header('user-agent') ?? ''
  const auth = (c: Context) => (c as Context<Env>).get('auth')
  const form = async (c: Context) => {
    const b = await c.req.parseBody()
    const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '')
    return { s }
  }
  const csrfOk = (c: Context, given: string) => {
    const a = auth(c)
    return !!a && safeEqual(a.session.csrf, given)
  }
  // Redirige vers l'etape qui correspond a l'etat de la session.
  const home = (c: Context) => {
    const a = auth(c)
    if (!a) return c.redirect('/login')
    if (a.session.stage === 'mfa') return c.redirect('/login/2fa')
    if (a.session.stage === 'setup') return c.redirect('/2fa/setup')
    return null
  }

  const signupOpen = () => config.allowSignup || countUsers(db) === 0

  // --- pages ------------------------------------------------------------------------------------------------------------------
  // Fichiers statiques (feuille de style, script) : relus a chaque requete (modification visible sans redemarrer), revalides par ETag.
  const asset = (name: string, type: string) => (c: Context) => {
    const body = readFileSync(join(PUBLIC_DIR, name))
    const etag = `"${sha256(body.toString('latin1')).slice(0, 16)}"`
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, { ETag: etag, 'Cache-Control': 'no-cache' })
    return c.body(body, 200, { 'Content-Type': `${type}; charset=utf-8`, ETag: etag, 'Cache-Control': 'no-cache' })
  }
  app.get('/static/app.css', asset('app.css', 'text/css'))
  app.get('/static/app.js', asset('app.js', 'text/javascript'))
  app.get('/static/chat.js', asset('chat.js', 'text/javascript'))
  app.get('/static/library.js', asset('library.js', 'text/javascript'))
  app.get('/static/models.js', asset('models.js', 'text/javascript'))
  app.get('/static/board-draw.js', asset('board-draw.js', 'text/javascript'))
  app.get('/static/boards.js', asset('boards.js', 'text/javascript'))
  app.get('/static/art.js', asset('art.js', 'text/javascript'))
  app.get('/static/balancing.js', asset('balancing.js', 'text/javascript'))
  app.get('/static/balancing-core.js', asset('balancing-core.js', 'text/javascript'))
  app.get('/static/image-modal.js', asset('image-modal.js', 'text/javascript'))
  app.get('/static/sounds.js', asset('sounds.js', 'text/javascript'))
  app.get('/static/model-modal.js', asset('model-modal.js', 'text/javascript'))
  app.get('/static/model-viewer.js', asset('model-viewer.js', 'text/javascript'))
  app.get('/healthz', (c) => c.json({ ok: true }))

  app.get('/', (c) => home(c) ?? c.redirect('/projects'))

  const hub = opts.hub ?? new WorkerHub(db)
  const roblox = opts.roblox ?? createRobloxClient({ fetchImpl: opts.robloxFetch })
  app.get('/account', async (c) => {
    const a = auth(c)
    const redirect = home(c)
    if (redirect) return redirect
    return html(c, await renderAccount(db, hub, roblox, a!, {
      notice: c.req.query('others') ? 'Les autres appareils ont ete deconnectes.' : undefined,
      githubKey: c.req.query('g'),
      robloxKey: c.req.query('r'),
      meshyKey: c.req.query('m'),
      elevenKey: c.req.query('e'),
      models3dKey: c.req.query('d'),
      aiKey: c.req.query('i'),
      aiAccountsKey: c.req.query('ia'),
    }))
  })

  // Projets, experiences, GitHub (sessions completes uniquement)
  const githubFor: GithubFactory = opts.githubFor ?? ((token) => createGithubClient(token))
  const shared = {
    db, hub, html, form, csrfOk, githubFor, roblox,
    requireFull: (c: Context) => { const a = auth(c); return a && a.session.stage === 'full' ? a : (home(c) ?? c.redirect('/login')) },
  }
  githubRoutes(app, shared)
  robloxRoutes(app, shared)
  aiAccountRoutes(app, shared)
  const rogit = opts.rogit ?? createRogit(config.rogit.bin ? cliExec(config.rogit.bin, config.rogit.workdir) : null, config.rogit.bin, config.rogit.workdir)
  const publishOpts = opts.publishSleep ? { sleep: opts.publishSleep } : undefined
  const splice = opts.splice ?? luneSplice(config.lune.bin)
  projectRoutes(app, { ...shared, rogit, publishOpts })
  workerRoutes(app, { db, hub, html, form, csrfOk, requireFull: shared.requireFull })
  const { startChat } = chatRoutes(app, { db, hub, html, form, csrfOk, requireFull: shared.requireFull, githubFor, roblox, rogit })
  modelsRoutes(app, { db, roblox, html, form, csrfOk, requireFull: shared.requireFull })
  generatedRoutes(app, { db, form, csrfOk, requireFull: shared.requireFull })
  meshyRoutes(app, { db, hub, roblox, meshy: opts.meshy ?? createMeshyClient({ fetchImpl: opts.meshyFetch }), html, form, csrfOk, requireFull: shared.requireFull })
  soundRoutes(app, { db, hub, roblox, eleven: opts.eleven ?? createElevenLabsClient(), publishOpts, html, form, csrfOk, requireFull: shared.requireFull })
  workerChatRoutes(app, { db })
  boardRoutes(app, { db, html, csrfOk, requireFull: shared.requireFull })
  balancingRoutes(app, { db, hub, startChat, html, csrfOk, githubFor, requireFull: shared.requireFull })
  artRoutes(app, { db, hub, charts: opts.charts ?? createCharts(db, { fetchImpl: opts.robloxFetch }), html, csrfOk, requireFull: shared.requireFull })
  soundLibraryRoutes(app, { db, hub, roblox, html, form, csrfOk, requireFull: shared.requireFull })
  libraryRoutes(app, { db, hub, roblox, html, form, csrfOk, requireFull: shared.requireFull })
  previewRoutes(app, { db })
  attachmentRoutes(app, { db, roblox })
  leaseRoutes(app, { db, roblox, rogit, publishOpts, splice })

  // Connexion --------------------------------------------------------------------------------------------------------------------
  app.get('/login', (c) => {
    const a = auth(c)
    if (a) return home(c) ?? c.redirect('/')
    return html(c, loginPage({ canSignup: signupOpen(), notice: c.req.query('out') ? 'Tu es deconnecte.' : undefined }))
  })

  app.post('/login', async (c) => {
    const { s } = await form(c)
    const email = normalizeEmail(s('email'))
    const password = s('password')
    const ip = clientIp(c)
    const fail = (msg: string, status: 400 | 401 | 429 = 401) => html(c, loginPage({ error: msg, email, canSignup: signupOpen() }), status)
    if (emailLimit.blocked(`e:${email}`) || !ipLimit.hit(`i:${ip}`)) {
      return fail('Trop de tentatives. Reessaie dans quelques minutes.', 429)
    }
    if (!email || !password || password.length > 200) return fail('E-mail ou mot de passe incorrect.')
    const user = await checkCredentials(db, email, password)
    if (!user) { emailLimit.hit(`e:${email}`); return fail('E-mail ou mot de passe incorrect.') }
    emailLimit.reset(`e:${email}`)
    // Une ancienne session eventuelle est remplacee (pas de fixation de session).
    const old = auth(c)
    if (old) deleteSession(db, old.token)
    const stage = user.totp_enabled ? 'mfa' : 'setup'
    const { token } = createSession(db, user.id, stage, ua(c))
    startSession(c, token, false)
    return c.redirect(stage === 'mfa' ? '/login/2fa' : '/2fa/setup')
  })

  // Inscription ------------------------------------------------------------------------------------------------------------------
  app.get('/register', (c) => {
    if (auth(c)) return home(c) ?? c.redirect('/')
    if (!signupOpen()) return html(c, loginPage({ error: 'Les inscriptions sont fermees.', canSignup: false }), 403)
    return html(c, registerPage({ first: countUsers(db) === 0 }))
  })

  app.post('/register', async (c) => {
    if (!signupOpen()) return html(c, loginPage({ error: 'Les inscriptions sont fermees.', canSignup: false }), 403)
    const { s } = await form(c)
    const email = normalizeEmail(s('email'))
    const first = countUsers(db) === 0
    const fail = (msg: string, status: 400 | 429 = 400) => html(c, registerPage({ error: msg, email, first }), status)
    if (!signupLimit.hit(`i:${clientIp(c)}`)) return fail('Trop de creations de compte depuis cette adresse. Reessaie plus tard.', 429)
    if (!isEmail(email)) return fail('Adresse e-mail invalide.')
    const problem = passwordProblem(s('password'))
    if (problem) return fail(problem)
    if (s('password') !== s('confirm')) return fail('Les deux mots de passe ne correspondent pas.')
    if (findUserByEmail(db, email)) return fail('Impossible de creer ce compte avec ces informations.') // message neutre : pas d'enumeration trop evidente
    const user = await createUser(db, email, s('password'))
    const { token } = createSession(db, user.id, 'setup', ua(c))
    startSession(c, token, false)
    return c.redirect('/2fa/setup')
  })

  // Configuration de l'A2F ----------------------------------------------------------------------------------------------------
  const setupView = async (c: Context, a: NonNullable<ReturnType<typeof auth>>, error?: string, status: 200 | 400 | 429 = 200) => {
    const secret = beginTotpSetup(db, a.user.id)
    const qrSvg = await QRCode.toString(otpauthUrl(a.user.email, secret), { type: 'svg', margin: 0, errorCorrectionLevel: 'M' })
    return html(c, setupPage({ error, csrf: a.session.csrf, email: a.user.email, secret, qrSvg: qrSvg.replace(/<\?xml[^>]*>/, '') }), status)
  }

  app.get('/2fa/setup', async (c) => {
    const a = auth(c)
    if (!a) return c.redirect('/login')
    if (a.session.stage !== 'setup') return home(c) ?? c.redirect('/')
    return setupView(c, a)
  })

  app.post('/2fa/setup', async (c) => {
    const a = auth(c)
    if (!a || a.session.stage !== 'setup') return c.redirect('/login')
    const { s } = await form(c)
    if (!csrfOk(c, s('csrf'))) return c.text('Jeton invalide', 403)
    if (!noteMfaAttempt(db, a.session)) {
      deleteCookie(c, COOKIE, { path: '/' })
      return html(c, loginPage({ error: 'Trop d\'essais. Reconnecte-toi.', canSignup: signupOpen() }), 429)
    }
    const codes = confirmTotpSetup(db, a.user.id, s('code'))
    if (!codes) return setupView(c, a, 'Code incorrect. Verifie l\'heure de ton telephone et reessaie.', 400)
    const { token } = promoteSession(db, a.token, a.user.id, 'full', ua(c))
    startSession(c, token, true)
    return html(c, recoveryPage({ codes }))
  })

  // Verification A2F a la connexion --------------------------------------------------------------------------------------------
  app.get('/login/2fa', (c) => {
    const a = auth(c)
    if (!a) return c.redirect('/login')
    if (a.session.stage !== 'mfa') return home(c) ?? c.redirect('/')
    return html(c, mfaPage({ csrf: a.session.csrf, email: a.user.email }))
  })

  app.post('/login/2fa', async (c) => {
    const a = auth(c)
    if (!a || a.session.stage !== 'mfa') return c.redirect('/login')
    const { s } = await form(c)
    if (!csrfOk(c, s('csrf'))) return c.text('Jeton invalide', 403)
    const stillAllowed = noteMfaAttempt(db, a.session)
    const method = verifySecondFactor(db, a.user.id, s('code'))
    if (!method) {
      if (!stillAllowed) {
        deleteCookie(c, COOKIE, { path: '/' })
        return html(c, loginPage({ error: `Trop de codes incorrects (${MAX_MFA_ATTEMPTS}). Reconnecte-toi.`, canSignup: signupOpen() }), 429)
      }
      return html(c, mfaPage({ csrf: a.session.csrf, email: a.user.email, error: 'Code incorrect ou deja utilise.' }), 401)
    }
    const { token } = promoteSession(db, a.token, a.user.id, 'full', ua(c))
    startSession(c, token, true)
    purgeExpiredSessions(db)
    return c.redirect('/')
  })

  // Deconnexion ------------------------------------------------------------------------------------------------------------------
  app.post('/logout', async (c) => {
    const a = auth(c)
    if (a) {
      const { s } = await form(c)
      if (!csrfOk(c, s('csrf'))) return c.text('Jeton invalide', 403)
      deleteSession(db, a.token)
    }
    deleteCookie(c, COOKIE, { path: '/' })
    return c.redirect('/login?out=1', 303)
  })

  app.post('/logout-all', async (c) => {
    const a = auth(c)
    if (!a || a.session.stage !== 'full') return c.redirect('/login')
    const { s } = await form(c)
    if (!csrfOk(c, s('csrf'))) return c.text('Jeton invalide', 403)
    deleteUserSessions(db, a.user.id, a.session.id)
    return c.redirect('/account?others=1', 303)
  })

  app.notFound((c) => c.text('Page introuvable', 404))
  app.onError((err, c) => {
    console.error('[host] erreur', err)
    return c.text('Erreur interne', 500)
  })

  return app
}
