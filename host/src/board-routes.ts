// Routes du contexte d'un projet (tableaux blancs, voir boards.ts) : la page d'un tableau, et les appels JSON de public/boards.js (jeton CSRF dans X-CSRF).
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import { boardPage } from './board-views.ts'
import { AI_BATCH, BoardError, boardPath, createItem, createItems, imageOf, searchBoards, deleteItems, listBoards, listItems, pasteItems, readBoardFile, readDrawing, restoreItems, rootBoard, saveBoardFile, saveDrawing, transferItems, updateItems, type Board, type Fields } from './boards.ts'
import type { Db } from './db.ts'
import { sniff } from './attachments.ts'
import { readImage, searchImages } from './library.ts'
import { listModels, readThumb } from './models.ts'
import { getProject, type Project } from './projects.ts'
import { workerChatOf } from './worker-chat.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  html: (c: Context, body: string) => Response
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}
interface Opened { a: Auth; project: Project }
interface Call extends Opened { board: Board; body: Fields }

export function boardRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, html, csrfOk, requireFull } = ctx
  const open = (c: Context): Opened | Response => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const project = getProject(db, a.user.id, Number(c.req.param('id')))
    return project ? { a, project } : c.text('Projet introuvable', 404)
  }
  const page = (c: Context, g: Opened, path: Board[]) =>
    html(c, boardPage({ email: g.a.user.email, csrf: g.a.session.csrf, project: g.project, path, items: listItems(db, g.project.id, path.at(-1)!.id) }))

  app.get('/projects/:id{[0-9]+}/boards', (c) => {
    const g = open(c)
    return g instanceof Response ? g : page(c, g, [rootBoard(db, g.project.id, g.project.name)])
  })
  app.get('/projects/:id{[0-9]+}/boards/:bid{[0-9]+}', (c) => {
    const g = open(c)
    if (g instanceof Response) return g
    const path = boardPath(db, g.project.id, Number(c.req.param('bid')))
    return path ? page(c, g, path) : c.redirect(`/projects/${g.project.id}/boards`) // tableau supprime : retour a l'accueil
  })
  // Anciennes adresses de l'onglet « Contexte » (les notes, retirees) : vers les boards.
  for (const old of ['context', 'context/graph']) app.get(`/projects/:id{[0-9]+}/${old}`, (c) => c.redirect(`/projects/${c.req.param('id')}/boards`))

  // Selecteur d'images d'un board : images triees de la bibliotheque, ou rendus de modeles valides (par mots).
  app.get('/projects/:id{[0-9]+}/boards/picker.json', (c) => {
    const g = open(c)
    if (g instanceof Response) return g
    const q = (c.req.query('q') ?? '').slice(0, 60).trim()
    c.header('Cache-Control', 'no-store')
    if (c.req.query('source') === 'model') {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean)
      const items = listModels(db, g.a.user.id).filter((m) => m.has_thumb === 1 && words.every((w) => (m.title + ' ' + m.tags + ' ' + m.description).toLowerCase().includes(w))).slice(0, 40)
      return c.json({ items: items.map((m) => ({ source: 'model', id: m.id, title: m.title, detail: m.triangles ? m.triangles + ' triangles' : 'modele', url: '/models/' + m.id + '/thumb' })) })
    }
    const hits = searchImages(db, g.a.user.id, { query: q || undefined, limit: 40 })
    return c.json({ items: hits.map((h) => ({ source: 'library', id: h.id, title: h.title, detail: [h.scope, h.style].filter(Boolean).join(' · '), url: '/library/' + h.id + '/file' })) })
  })

  app.get('/projects/:id{[0-9]+}/boards/files/:file{[0-9a-f]{32}}', (c) => {
    const g = open(c)
    if (g instanceof Response) return g
    const f = readBoardFile(db, g.project.id, c.req.param('file'))
    return f ? c.body(new Uint8Array(f.data), 200, { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=31536000, immutable' }) : c.text('Image introuvable', 404)
  })

  const call = async (c: Context, run: (o: Call) => unknown, kind: 'get' | 'json' | 'raw') => {
    const g = open(c)
    if (g instanceof Response) return g
    if (kind !== 'get' && !csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    const board = boardPath(db, g.project.id, Number(c.req.param('bid')))?.at(-1)
    if (!board) return c.json({ error: 'Ce board a ete supprime.' }, 404)
    let body: Fields = {}
    if (kind === 'json') {
      try { const b = (await c.req.json()) as unknown; if (b && typeof b === 'object') body = b as Fields } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    }
    c.header('Cache-Control', 'no-store')
    try { return c.json((await run({ ...g, board, body })) as Record<string, unknown>) } catch (e) {
      if (e instanceof BoardError) return c.json({ error: e.message }, e.status)
      throw e
    }
  }
  const at = '/projects/:id{[0-9]+}/boards/:bid{[0-9]+}'
  const post = (name: string, run: (o: Call) => unknown) => app.post(`${at}/${name}`, (c) => call(c, run, 'json'))

  app.get(`${at}/items`, (c) => call(c, (o) => ({ items: listItems(db, o.project.id, o.board.id) }), 'get'))
  app.get(`${at}/boards`, (c) => call(c, (o) => ({ boards: listBoards(db, o.project.id).filter((b) => b.id !== o.board.id) }), 'get'))
  app.get(`${at}/drawing/:item{[0-9]+}`, (c) => call(c, (o) => readDrawing(db, o.board.id, Number(c.req.param('item'))), 'get'))
  post('drawing', (o) => ({ item: saveDrawing(db, o.project.id, o.board.id, o.body) }))
  post('create', (o) => ({ item: createItem(db, o.a.user.id, o.project.id, o.board.id, o.body) }))
  post('update', (o) => ({ items: updateItems(db, o.project.id, o.board.id, o.body.items) }))
  post('delete', (o) => ({ ids: deleteItems(db, o.board.id, o.body.ids) }))
  post('restore', (o) => ({ items: restoreItems(db, o.project.id, o.board.id, o.body.ids) }))
  post('transfer', (o) => ({ ids: transferItems(db, o.project.id, o.board.id, o.body.ids, o.body.to) }))
  // la copie peut venir d'un autre projet de l'utilisateur (meme navigateur) : son board doit etre a lui
  post('paste', (o) => {
    const from = db.prepare('SELECT project_id FROM boards WHERE id = ?').get(typeof o.body.from === 'number' ? o.body.from : -1) as { project_id: number } | undefined
    const source = from && getProject(db, o.a.user.id, from.project_id) ? from.project_id : o.project.id
    return { items: pasteItems(db, o.project.id, o.board.id, o.body.from, o.body.items, source) }
  })
  // corps brut : les octets de l'image ; renvoie la reference a donner a « create »
  app.post(`${at}/upload`, (c) => call(c, async (o) => ({ source: 'upload', ref: saveBoardFile(db, o.a.user.id, o.project.id, (c.req.query('name') ?? '').slice(0, 200), Buffer.from(await c.req.arrayBuffer())) }), 'raw'))

  // --- IA des chats, par leur Worker (jeton du Worker ; le projet est celui du chat de la tache en cours, voir workerChatOf) -----------------------------
  // Lecture de tout le contexte, pose et suppression (recuperable) d'elements ; jamais de modification.
  type Worker = { userId: number; projectId: number; chatId: number }
  const pathText = (path: Board[]) => path.map((b) => (b.root ? 'Accueil' : b.title)).join(' / ')
  const rootOf = (w: Worker) => rootBoard(db, w.projectId, getProject(db, w.userId, w.projectId)?.name ?? 'Accueil')
  /** Le board demande (id), l'accueil sans id ; undefined : inconnu, d'un autre projet ou supprime. */
  const boardOf = (w: Worker, raw: unknown): Board[] | undefined => {
    const id = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,12}$/.test(raw) ? Number(raw) : null
    if (raw === undefined || raw === null || raw === '' || raw === 0) return [rootOf(w)]
    return id === null ? undefined : boardPath(db, w.projectId, id)
  }
  const plain = ({ html: _, ...v }: ReturnType<typeof listItems>[number]) => v
  const gone = (c: Context) => c.json({ error: 'Board introuvable : verifie son id avec board_list.' }, 404)
  const run = (c: Context, f: () => unknown) => {
    c.header('Cache-Control', 'no-store')
    try { return c.json(f() as Record<string, unknown>) } catch (e) {
      if (e instanceof BoardError) return c.json({ error: e.message }, e.status)
      throw e
    }
  }
  const bodyOf = async (c: Context): Promise<Fields | null> => { try { const b = (await c.req.json()) as unknown; return b && typeof b === 'object' ? b as Fields : {} } catch { return null } }

  // L'arborescence : tous les boards ouvrables, avec leur emplacement et leur nombre d'elements.
  app.get('/api/worker/boards', (c) => {
    const w = workerChatOf(db, c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const root = rootOf(w)
    const count = db.prepare("SELECT COUNT(*) AS n FROM board_items WHERE board_id = ? AND deleted_at IS NULL AND kind != 'arrow'")
    return run(c, () => ({ root: root.id, boards: listBoards(db, w.projectId).map((b) => ({ ...b, root: b.id === root.id, count: (count.get(b.id) as { n: number }).n })) }))
  })

  // Le contenu d'un board (l'accueil sans `board`).
  app.get('/api/worker/board', (c) => {
    const w = workerChatOf(db, c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const path = boardOf(w, c.req.query('board'))
    if (!path) return gone(c)
    const b = path.at(-1)!
    return run(c, () => ({ board: { id: b.id, title: b.root ? 'Accueil' : b.title, icon: b.icon, root: !!b.root, path: pathText(path) }, items: listItems(db, w.projectId, b.id).map(plain) }))
  })

  app.get('/api/worker/board-search', (c) => {
    const w = workerChatOf(db, c, c.req.query('jobId'))
    if (w instanceof Response) return w
    return run(c, () => ({ hits: searchBoards(db, w.projectId, (c.req.query('q') ?? '').slice(0, 200)) }))
  })

  // Le fichier d'un element image (fichier du board, image de la bibliotheque ou rendu d'un modele) : seulement une image POSEE sur un board du projet.
  app.get('/api/worker/board-image', (c) => {
    const w = workerChatOf(db, c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const path = boardOf(w, c.req.query('board') || 'x')
    const img = path ? imageOf(db, path.at(-1)!.id, Number(c.req.query('item'))) : undefined
    const data = !img ? null : img.source === 'upload' ? readBoardFile(db, w.projectId, img.ref)?.data ?? null : img.source === 'library' ? readImage(img.ref) : readThumb(img.ref)
    const kind = data ? sniff(data, 'image') : null
    if (!data || !kind?.ok) return c.json({ error: 'Image introuvable.' }, 404)
    return c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'X-Image-Mime': kind.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  })

  // Pose d'elements (lot, tout ou rien).
  app.post('/api/worker/board-create', async (c) => {
    const b = await bodyOf(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const w = workerChatOf(db, c, b.jobId)
    if (w instanceof Response) return w
    const path = boardOf(w, b.board)
    if (!path) return gone(c)
    const board = path.at(-1)!
    return run(c, () => {
      if (Array.isArray(b.items) && b.items.length > AI_BATCH) throw new BoardError(`${AI_BATCH} elements au plus par appel.`)
      return { board: { id: board.id, title: board.root ? 'Accueil' : board.title, path: pathText(path) }, items: createItems(db, w.userId, w.projectId, board.id, b.items).map(plain) }
    })
  })

  // Suppression (recuperable 30 jours, comme dans la page : le contenu d'une colonne part avec elle) et restauration de ce qui a ete supprime.
  app.post('/api/worker/board-delete', async (c) => {
    const b = await bodyOf(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const w = workerChatOf(db, c, b.jobId)
    if (w instanceof Response) return w
    const path = boardOf(w, b.board)
    if (!path) return gone(c)
    const board = path.at(-1)!
    return run(c, () => {
      if (Array.isArray(b.ids) && b.ids.length > AI_BATCH) throw new BoardError(`${AI_BATCH} elements au plus par appel.`)
      const before = new Map(listItems(db, w.projectId, board.id).map((i) => [i.id, plain(i)]))
      const ids = deleteItems(db, board.id, b.ids)
      return { board: { id: board.id, title: board.root ? 'Accueil' : board.title, path: pathText(path) }, items: ids.flatMap((id) => (before.has(id) ? [before.get(id)!] : [])) }
    })
  })
  app.post('/api/worker/board-restore', async (c) => {
    const b = await bodyOf(c)
    if (!b) return c.json({ error: 'Corps JSON invalide.' }, 400)
    const w = workerChatOf(db, c, b.jobId)
    if (w instanceof Response) return w
    const path = boardOf(w, b.board)
    if (!path) return gone(c)
    const board = path.at(-1)!
    return run(c, () => ({ board: { id: board.id, title: board.root ? 'Accueil' : board.title, path: pathText(path) }, items: restoreItems(db, w.projectId, board.id, b.ids).map(plain) }))
  })

  // Une image de l'atelier de l'IA, a poser ensuite (create, source « upload »). Corps brut : les octets.
  app.post('/api/worker/board-upload', async (c) => {
    const w = workerChatOf(db, c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const data = Buffer.from(await c.req.arrayBuffer())
    return run(c, () => ({ source: 'upload', ref: saveBoardFile(db, w.userId, w.projectId, (c.req.query('name') ?? '').slice(0, 200), data) }))
  })
}
