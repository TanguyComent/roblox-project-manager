// Routes du contexte d'un projet : la page « Contexte » (lecture, creation, modification, suppression) et les appels de l'IA d'un chat par son Worker
// (index des titres, recherche, lecture, ecriture, fin de tour).
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { readImage, searchImages } from './library.ts'
import { listModels, readThumb } from './models.ts'
import { getProject, type Project } from './projects.ts'
import {
  NOTE_KINDS, VaultError, ensureProgressNote, updateProgress, noteGraph, attachFiles, attachImage, attachedImage, deleteNote, detachImage, findByTitle, getNote, imageCounts, indexText, noteImages, pinnedText, setImageCaption, isKind, isStale, keyFilesOf, listNotes, markStale, saveNoteByUser, searchNotes, stateText, writeNoteByAi,
  type NoteRow,
} from './vault.ts'
import { MAX_IMPORT_CHARS, applyImport, planImport } from './vault-import.ts'
import { contextGraphPage, contextPage } from './vault-views.ts'
import { aiTitle } from './chats.ts'
import { findWorkerByToken } from './workers.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  html: (c: Context, body: string, status?: 200 | 400 | 403 | 404 | 409) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

const int = (v: unknown) => (typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)

/** Appel du Worker pour une tache de chat EN COURS de ce Worker (jeton du Worker) : l'utilisateur, le projet et le chat de la tache, ou la reponse de refus. */
export function workerChatOf(db: Db, c: Context, rawJob: unknown): Response | { userId: number; projectId: number; chatId: number } {
  const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
  const worker = token ? findWorkerByToken(db, token) : undefined
  if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
  const jobId = int(rawJob)
  const job = jobId === null ? undefined : db.prepare("SELECT payload_json FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running' AND kind = 'ai.chat'").get(jobId, worker.id, worker.user_id) as { payload_json: string } | undefined
  if (!job) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
  let chatId: unknown
  try { chatId = (JSON.parse(job.payload_json) as { chatId?: unknown }).chatId } catch { chatId = null }
  const chat = typeof chatId === 'number' ? db.prepare('SELECT c.id, c.project_id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, worker.user_id) as { id: number; project_id: number } | undefined : undefined
  if (!chat) return c.json({ error: 'Conversation introuvable.' }, 403)
  return { userId: worker.user_id, projectId: chat.project_id, chatId: chat.id }
}

export function vaultRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, html, form, csrfOk, requireFull } = ctx
  const viewer = (a: Auth) => ({ email: a.user.email, csrf: a.session.csrf })

  const guard = async (c: Context, post = false) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = post ? await form(c) : { s: (_: string) => '' }
    if (post && !csrfOk(c, f.s('csrf'))) return { res: c.text('Jeton invalide', 403) } as const
    const pid = int(c.req.param('id'))
    const project = pid === null ? undefined : getProject(db, a.user.id, pid)
    if (!project) return { res: c.text('Projet introuvable', 404) } as const
    return { a, f, project } as const
  }

  const render = (c: Context, a: Auth, project: Project, o: { note?: number | null; newKind?: string | null; q?: string; error?: string; notice?: string; status?: 200 | 400 | 404 | 409 } = {}) => {
    const q = (o.q ?? '').slice(0, 100)
    ensureProgressNote(db, a.user.id, project.id)
    const all = listNotes(db, a.user.id, project.id)
    const notes = q ? searchNotes(db, a.user.id, project.id, q, 200) : all
    const selected = o.note ? all.find((n) => n.id === o.note) ?? null : null
    const images = selected ? noteImages(db, a.user.id, [selected.id]).get(selected.id) ?? [] : []
    return html(c, contextPage({ ...viewer(a), project, notes, selected, images, counts: imageCounts(db, project.id), newKind: !selected && isKind(o.newKind) ? o.newKind : null, q, error: o.error, notice: o.notice }), o.status ?? 200)
  }

  app.get('/projects/:id{[0-9]+}/context', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    return render(c, g.a, g.project, { note: int(c.req.query('note')), newKind: c.req.query('new'), q: c.req.query('q') })
  })

  // Import d'un document Markdown : chaque titre devient une note (sans IA). dry=1 : le plan seulement (titres, tailles) ; sinon les notes sont creees. Corps brut, jeton CSRF dans X-CSRF.
  app.post('/projects/:id{[0-9]+}/context/import', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    if (!csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    const pid = int(c.req.param('id'))
    const project = pid === null ? undefined : getProject(db, a.user.id, pid)
    if (!project) return c.json({ error: 'Projet introuvable.' }, 404)
    const kind = c.req.query('kind') ?? ''
    if (!isKind(kind)) return c.json({ error: 'Choisis le type des notes.' }, 400)
    const text = await c.req.text()
    if (text.length > MAX_IMPORT_CHARS) return c.json({ error: `Document trop long (${MAX_IMPORT_CHARS} caracteres au plus) : decoupe-le en plusieurs fichiers.` }, 413)
    if (!/^\s*#{1,6}\s+\S/m.test(text)) return c.json({ error: 'Aucun titre Markdown (# Titre) dans ce document : l\'import decoupe par titres. Un PDF doit d\'abord etre converti en Markdown ou en texte avec des titres.' }, 400)
    try {
      const plan = planImport(text, (title) => !!findByTitle(db, a.user.id, project.id, title))
      if (c.req.query('dry') === '1') {
        return c.json({ notes: plan.notes.map((n) => ({ title: n.title, chars: n.body.length, summary: n.summary })), skipped: plan.skipped, ignored: plan.ignored, linked: plan.linked, omittedCode: plan.omittedCode })
      }
      const created = applyImport(db, a.user.id, project.id, plan, { kind, lock: c.req.query('lock') === '1', file: (c.req.query('file') ?? '').slice(0, 60) })
      return c.json({ created, skipped: plan.skipped.length })
    } catch (e) { return fail(c, e) }
  })

  // Selecteur d'images d'une note : images triees de la bibliotheque, ou rendus de modeles valides (par mots).
  app.get('/projects/:id{[0-9]+}/context/picker.json', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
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

  const imageOp = async (c: Context, op: (g: { a: Auth; f: { s: (k: string) => string }; project: Project }, nid: number) => void) => {
    const g = await guard(c, true)
    if ('res' in g) return g.res
    const nid = int(c.req.param('nid')) ?? 0
    const json = (c.req.header('accept') ?? '').includes('application/json')
    try { op(g, nid) } catch (e) {
      if (e instanceof VaultError) return json ? c.json({ error: e.message }, e.status) : render(c, g.a, g.project, { note: nid, error: e.message, status: e.status === 404 ? 404 : e.status === 409 ? 409 : 400 })
      throw e
    }
    return json ? c.json({ ok: true }) : c.redirect(`/projects/${g.project.id}/context?note=${nid}`, 303)
  }
  app.post('/projects/:id{[0-9]+}/context/:nid{[0-9]+}/images', (c) => imageOp(c, (g, nid) => { attachImage(db, g.a.user.id, g.project.id, nid, { source: g.f.s('source'), ref: g.f.s('ref'), caption: g.f.s('caption') }, 'toi') }))
  app.post('/projects/:id{[0-9]+}/context/:nid{[0-9]+}/images/:iid{[0-9]+}/delete', (c) => imageOp(c, (g, nid) => { if (!detachImage(db, g.a.user.id, g.project.id, nid, Number(c.req.param('iid')))) throw new VaultError('Image introuvable.', 404) }))
  app.post('/projects/:id{[0-9]+}/context/:nid{[0-9]+}/images/:iid{[0-9]+}/caption', (c) => imageOp(c, (g, nid) => { if (!setImageCaption(db, g.a.user.id, g.project.id, nid, Number(c.req.param('iid')), g.f.s('caption'))) throw new VaultError('Image introuvable.', 404) }))

  // Vue en graphe : les notes et leurs liens ([[Titre]] dans les textes, fichiers cles partages) ; clic sur un point = le contenu de la note.
  app.get('/projects/:id{[0-9]+}/context/graph', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    return html(c, contextGraphPage({ ...viewer(g.a), project: g.project, count: listNotes(db, g.a.user.id, g.project.id).filter((n) => !n.system).length }))
  })
  app.get('/projects/:id{[0-9]+}/context/graph.json', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    c.header('Cache-Control', 'no-store')
    const notes = listNotes(db, g.a.user.id, g.project.id)
    return c.json(noteGraph(notes, noteImages(db, g.a.user.id, notes.map((n) => n.id))))
  })

  // Creation (sans nid) ou modification (avec nid) : modifiee a la main, une note est verrouillee contre les reecritures de l'IA, sauf case cochee.
  app.post('/projects/:id{[0-9]+}/context', async (c) => {
    const g = await guard(c, true)
    if ('res' in g) return g.res
    const nid = int(g.f.s('nid'))
    const input = { kind: g.f.s('kind'), title: g.f.s('title'), aliases: g.f.s('aliases'), summary: g.f.s('summary'), body: g.f.s('body'), aiMayRewrite: g.f.s('ai_may_rewrite') === '1', pinned: g.f.s('pinned') === '1' }
    try {
      const note = saveNoteByUser(db, g.a.user.id, g.project.id, g.f.s('nid') ? nid : null, input)
      return c.redirect(`/projects/${g.project.id}/context?note=${note.id}`, 303)
    } catch (e) {
      if (e instanceof VaultError) return render(c, g.a, g.project, { note: nid, newKind: isKind(input.kind) ? input.kind : null, error: e.message, status: e.status === 404 ? 404 : e.status === 409 ? 409 : 400 })
      throw e
    }
  })

  app.post('/projects/:id{[0-9]+}/context/:nid{[0-9]+}/delete', async (c) => {
    const g = await guard(c, true)
    if ('res' in g) return g.res
    const n = getNote(db, g.a.user.id, g.project.id, Number(c.req.param('nid')))
    if (n?.system) return render(c, g.a, g.project, { note: n.id, error: "L'avancement ne se supprime pas : vide sa liste si besoin.", status: 409 })
    if (!n || !deleteNote(db, g.a.user.id, g.project.id, n.id)) return render(c, g.a, g.project, { error: 'Note introuvable.', status: 404 })
    return c.redirect(`/projects/${g.project.id}/context`, 303)
  })

  // --- appels du Worker (jeton du Worker ; une tache de chat EN COURS de ce Worker) ---------------------------------------------------------------
  // Le projet est celui du chat de la tache (jobId) : un Worker peut executer plusieurs taches a la fois, il dit laquelle.
  const workerChat = (c: Context, rawJob: unknown) => workerChatOf(db, c, rawJob)
  const brief = (n: NoteRow) => ({ id: n.id, kind: n.kind, title: n.title, summary: n.summary, aliases: n.aliases, locked: n.locked === 1, stale: isStale(n) })
  const full = (n: NoteRow, images: { id: number; caption: string; title: string; source: string }[] = []) => ({ ...brief(n), body: n.body, key_files: keyFilesOf(n), updated_at: n.updated_at, images: images.map((i) => ({ id: i.id, caption: i.caption, title: i.title, source: i.source })) })
  const fail = (c: Context, e: unknown) => {
    if (e instanceof VaultError) return c.json({ error: e.message }, e.status)
    throw e
  }

  // Les titres (bloc de contexte) et l'etat du suivi (premier message d'un chat).
  app.get('/api/worker/vault', (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const notes = listNotes(db, w.userId, w.projectId)
    const idx = indexText(notes, imageCounts(db, w.projectId))
    const pin = pinnedText(notes)
    return c.json({ index: idx.text, count: idx.count, state: stateText(notes), pinned: pin.text, pinnedCount: pin.count })
  })

  // Recherche par mots (q) ou lecture d'une note (id).
  app.get('/api/worker/vault-search', (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const id = int(c.req.query('id'))
    if (id !== null) { const n = getNote(db, w.userId, w.projectId, id); return c.json({ notes: n ? [full(n, noteImages(db, w.userId, [n.id]).get(n.id))] : [] }) }
    return c.json({ notes: searchNotes(db, w.userId, w.projectId, (c.req.query('q') ?? '').slice(0, 200)).map(brief) })
  })

  // Le fichier d'une image attachee a une note du projet de la tache (l'accord vient de l'attachement : jamais une image quelconque de la bibliotheque).
  app.get('/api/worker/vault-image', (c) => {
    const w = workerChat(c, c.req.query('jobId'))
    if (w instanceof Response) return w
    const img = attachedImage(db, w.userId, w.projectId, int(c.req.query('note')) ?? -1, int(c.req.query('image')) ?? -1)
    const data = img ? (img.source === 'library' ? readImage(img.ref_id) : readThumb(img.ref_id)) : null
    if (!img || !data) return c.json({ error: 'Image introuvable.' }, 404)
    return c.body(new Uint8Array(data), 200, { 'Content-Type': 'application/octet-stream', 'X-Image-Mime': img.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  })

  // L'IA attache une image TRIEE de la bibliotheque ou le rendu d'un modele VALIDE a une note (jamais n'importe quoi ; elle ne retire rien).
  app.post('/api/worker/vault-attach', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    try {
      const r = attachImage(db, w.userId, w.projectId, int(b.note) ?? -1, { source: b.source, ref: b.ref, caption: b.caption }, `IA (chat ${w.chatId})`)
      return c.json({ status: r.created ? 'attached' : 'updated', image: r.image.id })
    } catch (e) { return fail(c, e) }
  })

  app.post('/api/worker/vault-write', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    try {
      const r = writeNoteByAi(db, w.userId, w.projectId, { id: int(b.id), title: b.title, kind: b.kind, aliases: b.aliases, summary: b.summary, body: b.body, mode: b.mode, by: `IA (chat ${w.chatId})` })
      return c.json({ status: r.status, message: r.message, note: brief(r.note) })
    } catch (e) { return fail(c, e) }
  })

  // L'IA change le statut d'elements de l'avancement (fait / en cours / a faire).
  app.post('/api/worker/vault-progress', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    try {
      const items = updateProgress(db, w.userId, w.projectId, Array.isArray(b.items) ? b.items.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [], `IA (chat ${w.chatId})`)
      return c.json({ items })
    } catch (e) { return fail(c, e) }
  })

  // Premier message d'un chat : le nom choisi par l'IA (titre du chat, et nom de sa branche tant qu'elle n'est pas ouverte). Le Worker utilise la branche renvoyee.
  // (Ici parce que l'authentification « tache de chat en cours » est celle des appels du contexte.)
  app.post('/api/worker/chat-title', async (c) => {
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    const r = aiTitle(db, w.chatId, b.title)
    return r ? c.json(r) : c.json({ error: 'Conversation introuvable.' }, 404)
  })

  // Fin de tour : fichiers modifies rattaches aux notes qui ont servi, fichiers cles disparus (aucun historique : l'avancement est tenu par l'IA).
  app.post('/api/worker/vault-touch', async (c) => {
    let b: { jobId?: unknown; noteIds?: unknown; files?: unknown; missing?: unknown }
    try { b = (await c.req.json()) as typeof b } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const w = workerChat(c, b?.jobId)
    if (w instanceof Response) return w
    const ids = Array.isArray(b.noteIds) ? b.noteIds.map(int).filter((x): x is number => x !== null).slice(0, 20) : []
    const files = Array.isArray(b.files) ? b.files.slice(0, 40) : []
    const attached = attachFiles(db, w.userId, w.projectId, ids, files)
    const missing = Array.isArray(b.missing) ? b.missing.slice(0, 20) : []
    for (const m of missing) { const id = m && typeof m === 'object' ? int((m as { id?: unknown }).id) : null; if (id !== null) markStale(db, w.userId, w.projectId, id, Array.isArray((m as { paths?: unknown }).paths) ? (m as { paths: unknown[] }).paths.slice(0, 20) : []) }
    return c.json({ ok: true, attached })
  })

  void NOTE_KINDS
}
