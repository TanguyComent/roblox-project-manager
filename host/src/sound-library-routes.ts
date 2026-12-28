// Routes de la bibliotheque de sons : page, depot (fichier, pack ZIP), fenetre d'un son, modification, tri, recherche. Memes adresses que /library, sous /sounds :
// le script public/library.js sert aux deux. L'ecoute et la publication d'un son sont dans sound-routes.ts (communes aux sons d'un chat).
import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { publishTargets } from './library-publish.ts'
import { viewOf } from './library-views.ts'
import { LibraryError, claudeRequires, discard } from './library.ts'
import type { PublishOpts } from './models-publish.ts'
import type { RobloxClient } from './roblox.ts'
import { SEED_CATEGORIES, addSound, addSoundZip, cancelSoundSort, deleteSound, editSound, keepSound, listLibrarySounds, renameSoundFacet, soundCategories, soundCounts, soundFindResult, startSoundFind, startSoundSort, syncSoundSort } from './sound-library.ts'
import { soundFindHtml, soundGridHtml, soundGroupOf, soundInfoHtml, soundLibraryPage } from './sound-library-views.ts'
import { soundKeptHtml } from './sound-views.ts'
import { getSound, syncSoundPublishing } from './sounds.ts'
import type { WorkerHub } from './worker-hub.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  hub: WorkerHub
  roblox: RobloxClient
  publishOpts?: PublishOpts
  html: (c: Context, body: string, status?: 200 | 400 | 403 | 404 | 409) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

const wantsJson = (c: Context) => (c.req.header('accept') ?? '').includes('application/json')
const ONE = '/sounds/:id{[0-9a-f]{32}}'

export function soundLibraryRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, hub, roblox, html, form, csrfOk, requireFull } = ctx

  const state = (c: Context, a: Auth) => {
    const { error } = syncSoundSort(db, hub, a.user.id)
    const counts = soundCounts(db, a.user.id)
    return {
      sounds: listLibrarySounds(db, a.user.id), counts, error: error ?? undefined, view: viewOf(c.req.query('view'), counts), group: soundGroupOf(c.req.query('group')),
      q: (c.req.query('q') ?? '').slice(0, 100), page: Math.max(1, Math.min(100000, Number.parseInt(c.req.query('p') ?? '1', 10) || 1)),
      noWorker: counts.pending + counts.sorting > 0 && !hub.hasCapable(a.user.id, claudeRequires(db, a.user.id), null),
    }
  }
  const page = (c: Context, a: Auth, error?: string, status?: 400 | 404 | 409) => {
    const s = state(c, a)
    return html(c, soundLibraryPage({ email: a.user.email, csrf: a.session.csrf, ...s, error: error ?? s.error }), status)
  }
  const fail = (c: Context, a: Auth, e: unknown) => {
    if (!(e instanceof LibraryError)) throw e
    return wantsJson(c) ? c.json({ error: e.message }, e.status) : page(c, a, e.message, e.status === 413 ? 400 : e.status)
  }
  /** Formulaire de l'utilisateur : session, jeton CSRF, erreurs de bibliotheque rendues en JSON ou dans la page ; `run` rend l'adresse de retour (ou une reponse). */
  const action = (path: string, run: (c: Context, a: Auth, f: { s: (k: string) => string }) => string | Response) => app.post(path, async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return wantsJson(c) ? c.json({ error: 'Session expiree : recharge la page.' }, 403) : c.text('Jeton invalide', 403)
    try {
      const r = run(c, a, f)
      return r instanceof Response ? r : wantsJson(c) ? c.json({ ok: true }) : c.redirect(r, 303)
    } catch (e) { return fail(c, a, e) }
  })

  app.get('/sounds', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    await syncSoundPublishing(db, roblox, a.user.id).catch(() => {})
    return page(c, a)
  })

  app.get('/sounds/live', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const s = state(c, a)
    c.header('Cache-Control', 'no-store')
    return c.json({ html: soundGridHtml(s.sounds, a.session.csrf, s), counts: s.counts, error: s.error ?? null })
  })

  // Depot : corps brut, nom dans X-File-Name, jeton CSRF dans X-CSRF. Un pack ZIP passe par le disque, jamais entier en memoire.
  const upload = (path: string, run: (c: Context, a: Auth, name: string) => Promise<object>) => app.post(path, async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    if (!csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    let name = ''
    try { name = decodeURIComponent(c.req.header('x-file-name') ?? '') } catch { return c.json({ error: 'Nom de fichier invalide.' }, 400) }
    try { return c.json(await run(c, a, name)) } catch (e) {
      if (e instanceof LibraryError) return c.json({ error: e.message }, e.status)
      if ((e as { code?: string })?.code === 'ERR_STREAM_PREMATURE_CLOSE') return c.json({ error: 'Envoi interrompu.' }, 400)
      throw e
    }
  })
  upload('/sounds/upload', async (c, a, name) => { const s = addSound(db, a.user.id, name, Buffer.from(await c.req.arrayBuffer())); return { id: s.id, name: s.title } })
  upload('/sounds/upload-zip', async (c, a, name) => {
    if (!c.req.raw.body) throw new LibraryError('Archive vide.')
    const dir = join(resolve(config.dataDir), 'tmp')
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `${randomBytes(12).toString('hex')}.zip`)
    try {
      await pipeline(Readable.fromWeb(c.req.raw.body as never), createWriteStream(tmp, { mode: 0o600 }))
      return await addSoundZip(db, a.user.id, tmp, name)
    } finally { await discard(tmp) }
  })

  app.get(`${ONE}/info`, async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    await syncSoundPublishing(db, roblox, a.user.id).catch(() => {}) // la moderation a pu se terminer depuis l'ouverture de la page
    const s = getSound(db, a.user.id, c.req.param('id'))
    if (!s?.in_library) return c.json({ error: 'Son introuvable.' }, 404)
    c.header('Cache-Control', 'no-store')
    return c.json({ html: soundInfoHtml(s, a.session.csrf, publishTargets(db, a.user.id), [...new Set([...soundCategories(db, a.user.id), ...SEED_CATEGORIES])]) })
  })

  action(`${ONE}/edit`, (c, a, f) => {
    editSound(db, a.user.id, c.req.param('id')!, { title: f.s('title'), kind: f.s('kind'), category: f.s('category'), subject: f.s('subject'), description: f.s('description'), tags: f.s('tags'), origin: f.s('origin'), loop: f.s('loop') === '1' })
    return '/sounds'
  })
  action(`${ONE}/delete`, (c, a) => { if (!deleteSound(db, a.user.id, c.req.param('id')!)) throw new LibraryError('Son introuvable.', 404); return '/sounds' })
  // depuis un chat : garder un son cree par l'IA
  action(`${ONE}/keep`, (c, a) => c.json({ html: soundKeptHtml(keepSound(db, a.user.id, c.req.param('id')!)) }))

  action('/sounds/rename', (_c, a, f) => {
    const facet = f.s('facet')
    if (facet !== 'category' && facet !== 'subject') throw new LibraryError('Facette inconnue.')
    renameSoundFacet(db, a.user.id, facet, f.s('from'), f.s('to'))
    return `/sounds?group=${facet}`
  })
  action('/sounds/sort', (_c, a, f) => {
    const raw = f.s('count').trim() // vide : tous
    startSoundSort(db, hub, a.user.id, raw === '' ? undefined : Number(raw))
    return '/sounds?view=pending'
  })
  action('/sounds/sort/cancel', (_c, a) => { cancelSoundSort(db, hub, a.user.id); return '/sounds?view=pending' })

  // Recherche par description : un agent parcourt la bibliotheque (tache sound.find) ; la page interroge ensuite l'etat de la tache.
  action('/sounds/find', (c, a, f) => c.json({ jobId: startSoundFind(db, hub, a.user.id, f.s('query')) }))
  app.get('/sounds/find/:job{[0-9]{1,12}}', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const r = soundFindResult(db, a.user.id, Number(c.req.param('job')))
    c.header('Cache-Control', 'no-store')
    if (!r) return c.json({ error: 'Recherche introuvable.' }, 404)
    return c.json(r.state === 'done' ? { state: 'done', html: soundFindHtml(r.matches) } : r)
  })
}
