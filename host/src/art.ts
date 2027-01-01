// Atelier de visuels : des icones ou des thumbnails en masse pour tester des publicites. Un LOT (art_batches) passe par ces etapes :
//   collecting  le Host recupere les images des meilleurs jeux du genre (roblox-charts.ts) ;
//   planning    tache art.plan : Claude cherche les core fantasies du jeu et les patterns du genre, puis ecrit un brief par image, tous differents (art-axes.ts) ;
//   rendering   tache art.render : Codex genere les images une par une ; chacune est gardee des qu'elle est prete ;
//   reviewing   tache art.review : Claude regarde toutes les images ; quasi-doublons et images ratees sont ecartes et remplaces une fois (retour a rendering) ;
//   done / failed / cancelled. « Reprendre » repart de ce qui manque, jamais de zero.
// Ce que renvoient les agents est revalide ici. Les images des autres jeux ne servent qu'a l'analyse : elles ne sont jamais donnees au generateur.
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { accountRequires, activeAccount, jobAccounts } from './ai-accounts.ts'
import { AXES, FREE_SHARES } from './art-axes.ts'
import { cleanName, sniff } from './attachments.ts'
import { listBoards, listItems, readBoardFile } from './boards.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { getImage, imageSize, readImage } from './library.ts'
import { getModel, readThumb } from './models.ts'
import { listExperiences, type Project } from './projects.ts'
import { GENRES, placeOfLink, type Charts } from './roblox-charts.ts'
import type { WorkerHub } from './worker-hub.ts'
import { getJob } from './workers.ts'

export const MAX_COUNT = 50
export const MAX_ART_BYTES = 16 * 1024 * 1024
const MAX_ACTIVE = 3
const MAX_ASSETS = 40
const MAX_ELEMENTS = 40
const REFS = { icon: 24, thumbnail: 30 } as const
/** Relances automatiques d'une etape coupee par une deconnexion du Worker ou un redemarrage du Host. */
const MAX_RESTARTS = 3
const MAX_CONTEXT = 60_000
const ID = /^[0-9a-f]{32}$/
const IMAGE_MIME = ['image/png', 'image/jpeg', 'image/webp']

export type ArtKind = 'icon' | 'thumbnail'
export type BatchStatus = 'collecting' | 'planning' | 'rendering' | 'reviewing' | 'done' | 'failed' | 'cancelled'
export const ACTIVE: readonly BatchStatus[] = ['collecting', 'planning', 'rendering', 'reviewing']

export interface Batch {
  id: number; project_id: number; user_id: number; kind: ArtKind; genre: string; count: number; note: string; links: string; seed_json: string | null
  status: BatchStatus; job_id: number | null; reviewed: number; restarts: number; analysis_json: string; message: string; created_at: number; updated_at: number
}
export interface Idea { key: string; name: string; why: string }
export interface Pattern extends Idea { examples: number[] }
export interface Analysis { summary: string; fantasies: Idea[]; patterns: Pattern[] }
/** Ce que montre une image. `axes` : une valeur par axe (art-axes.ts) ; `refs` : cles d'elements du jeu donnes au generateur ; `overlay` : texte ecrit sur l'image. */
export interface Brief { title: string; fantasy: string; pattern: string; subject: string; axes: Record<string, string>; overlay: string; refs: string[]; prompt: string }
export interface ArtImage { id: string; batch_id: number; n: number; status: 'pending' | 'ready' | 'failed'; brief_json: string; error: string; favorite: number; rejected: string; mime: string; width: number; height: number; created_at: number; done_at: number | null }
interface RefRow { id: string; batch_id: number; n: number; universe_id: number; place_id: number | null; name: string; players: number; rating: number | null; why: string; mime: string }
/** Un element du jeu que les images peuvent montrer. `key` : « upload:<id> », « library:<id> », « model:<id> » ou « board:<id> ». */
export interface Element { key: string; name: string; asset?: string }

export class ArtError extends Error {
  status: 400 | 404 | 409 | 413
  constructor(message: string, status: 400 | 404 | 409 | 413 = 400) { super(message); this.status = status }
}

// --- fichiers et nettoyage -----------------------------------------------------------------------------------------------------------------------------
const dir = () => join(resolve(config.dataDir), 'art')
const fileOf = (id: string) => join(dir(), id)
const newId = () => randomBytes(16).toString('hex')
const store = (id: string, data: Buffer) => { mkdirSync(dir(), { recursive: true }); writeFileSync(fileOf(id), data) }
const drop = (ids: string[]) => { for (const id of ids) if (ID.test(id)) rmSync(fileOf(id), { force: true }) }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const line = (v: unknown, max: number) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
const word = (v: unknown, max = 40) => line(v, 200).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max)
const parse = <T>(json: string | null, fallback: T): T => { try { return json ? JSON.parse(json) as T : fallback } catch { return fallback } }

function checkImage(data: Buffer): { mime: string; width: number; height: number } {
  if (data.length > MAX_ART_BYTES) throw new ArtError(`Image trop grosse (${MAX_ART_BYTES / 1048576} Mo maximum).`, 413)
  const s = sniff(data, 'image.png')
  if (!s.ok || !IMAGE_MIME.includes(s.mime)) throw new ArtError('Seules les images PNG, JPEG et WebP sont acceptees.')
  return { mime: s.mime, ...(imageSize(data) ?? { width: 0, height: 0 }) }
}

export function cleanAnalysis(raw: unknown): Analysis {
  const o = isObj(raw) ? raw : {}
  const ideas = (v: unknown, max: number) => {
    const out: (Idea & { examples: number[] })[] = []
    for (const x of Array.isArray(v) ? v : []) {
      if (!isObj(x) || out.length >= max) continue
      const key = word(x.key || x.name), name = line(x.name, 80)
      if (!key || !name || out.some((e) => e.key === key)) continue
      out.push({ key, name, why: line(x.why, 400), examples: (Array.isArray(x.examples) ? x.examples : []).filter((n): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 100).slice(0, 6) })
    }
    return out
  }
  return { summary: line(o.summary, 600), fantasies: ideas(o.fantasies, 8).map(({ examples: _, ...i }) => i), patterns: ideas(o.patterns, 16) }
}

/** Un brief ecrit par l'agent, ou null s'il est inutilisable. Une valeur d'axe inconnue est laissee vide ; les elements doivent faire partie de ceux du projet. */
export function cleanBrief(raw: unknown, analysis: Analysis, elements: Set<string>): Brief | null {
  if (!isObj(raw)) return null
  const prompt = (typeof raw.prompt === 'string' ? raw.prompt : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 3000)
  const title = line(raw.title, 80), subject = word(raw.subject)
  if (prompt.length < 20 || !title || !subject) return null
  const given = isObj(raw.axes) ? raw.axes : raw
  const axes: Record<string, string> = {}
  for (const a of AXES) axes[a.id] = a.values.find((x) => x.id === given[a.id])?.id ?? ''
  const known = (list: Idea[], v: unknown) => list.find((i) => i.key === word(v))?.key ?? ''
  return {
    title, subject, prompt, axes, fantasy: known(analysis.fantasies, raw.fantasy), pattern: known(analysis.patterns, raw.pattern), overlay: line(raw.overlay, 40),
    refs: [...new Set((Array.isArray(raw.refs) ? raw.refs : []).filter((r): r is string => typeof r === 'string' && elements.has(r)))].slice(0, 4),
  }
}

// --- lecture ------------------------------------------------------------------------------------------------------------------------------------------
export const getBatch = (db: Db, projectId: number, id: number) => db.prepare('SELECT * FROM art_batches WHERE id = ? AND project_id = ?').get(id, projectId) as unknown as Batch | undefined
export const listBatches = (db: Db, projectId: number) => db.prepare('SELECT * FROM art_batches WHERE project_id = ? ORDER BY id DESC LIMIT 100').all(projectId) as unknown as Batch[]
export const batchImages = (db: Db, batchId: number) => db.prepare('SELECT * FROM art_images WHERE batch_id = ? ORDER BY n').all(batchId) as unknown as ArtImage[]
const batchRefs = (db: Db, batchId: number) => db.prepare('SELECT * FROM art_refs WHERE batch_id = ? ORDER BY n').all(batchId) as unknown as RefRow[]
const briefOf = (i: Pick<ArtImage, 'brief_json'>) => JSON.parse(i.brief_json) as Brief

/** Un fichier de l'atelier de ce projet : image generee, image d'un autre jeu, ou capture deposee. */
export function readArtFile(db: Db, projectId: number, id: string): { mime: string; data: Buffer } | undefined {
  if (!ID.test(id)) return undefined
  const r = db.prepare(`SELECT i.mime FROM art_images i JOIN art_batches b ON b.id = i.batch_id WHERE i.id = ?1 AND b.project_id = ?2 AND i.status = 'ready'
    UNION ALL SELECT r.mime FROM art_refs r JOIN art_batches b ON b.id = r.batch_id WHERE r.id = ?1 AND b.project_id = ?2
    UNION ALL SELECT mime FROM art_assets WHERE id = ?1 AND project_id = ?2 AND source = 'upload'`).get(id, projectId) as { mime: string } | undefined
  return r && existsSync(fileOf(id)) ? { mime: r.mime, data: readFileSync(fileOf(id)) } : undefined
}

// --- elements du jeu ----------------------------------------------------------------------------------------------------------------------------------
const MODELS_OF_PROJECT = `SELECT DISTINCT m.id, m.title, m.created_at FROM models m JOIN jobs j ON j.id = m.job_id
  JOIN chats c ON c.id = CASE WHEN json_valid(j.payload_json) THEN json_extract(j.payload_json, '$.chatId') END
  WHERE c.project_id = ? AND m.user_id = ? AND m.in_library = 1 AND m.has_thumb = 1 AND m.version_of IS NULL ORDER BY m.created_at DESC LIMIT 60`

/** Ce que les images peuvent montrer du jeu : d'abord ce que l'utilisateur a choisi, puis les images de ses boards, puis les modeles 3D faits dans les chats du projet. */
export function gameElements(db: Db, project: Project): Element[] {
  const out = new Map<string, Element>()
  const add = (key: string, name: string, asset?: string) => { if (!out.has(key) && out.size < MAX_ELEMENTS) out.set(key, { key, name: line(name, 80) || 'Element', ...(asset ? { asset } : {}) }) }
  for (const a of db.prepare('SELECT id, source, ref, name FROM art_assets WHERE project_id = ? ORDER BY created_at DESC, rowid DESC').all(project.id) as unknown as { id: string; source: string; ref: string; name: string }[]) {
    if (a.source === 'library' ? getImage(db, project.owner_id, a.ref) : a.source === 'model' ? getModel(db, project.owner_id, a.ref)?.has_thumb : true) add(`${a.source}:${a.ref}`, a.name, a.id)
  }
  const images = db.prepare(`SELECT i.source, i.ref, i.text FROM board_items i JOIN boards b ON b.id = i.board_id WHERE b.project_id = ? AND i.kind = 'image' AND i.deleted_at IS NULL ORDER BY i.updated_at DESC LIMIT 60`).all(project.id) as unknown as { source: string; ref: string; text: string }[]
  for (const i of images) {
    if (i.source === 'library') { const l = getImage(db, project.owner_id, i.ref); if (l) add(`library:${i.ref}`, i.text || l.title) }
    else if (i.source === 'model') { const m = getModel(db, project.owner_id, i.ref); if (m?.has_thumb) add(`model:${i.ref}`, i.text || m.title) }
    else add(`board:${i.ref}`, i.text || 'Image du contexte')
  }
  for (const m of db.prepare(MODELS_OF_PROJECT).all(project.id, project.owner_id) as unknown as { id: string; title: string }[]) add(`model:${m.id}`, m.title)
  return [...out.values()]
}

/** L'image d'un element (relue a chaque fois : il a pu etre supprime depuis). */
export function readElement(db: Db, project: Project, key: string): Buffer | null {
  const [source, ref = ''] = key.split(':')
  if (!ID.test(ref)) return null
  if (source === 'upload') return readArtFile(db, project.id, ref)?.data ?? null
  if (source === 'library') return getImage(db, project.owner_id, ref) ? readImage(ref) : null
  if (source === 'model') return getModel(db, project.owner_id, ref) ? readThumb(ref) : null
  return source === 'board' ? readBoardFile(db, project.id, ref)?.data ?? null : null
}

const roomForAsset = (db: Db, projectId: number) => {
  if ((db.prepare('SELECT COUNT(*) AS n FROM art_assets WHERE project_id = ?').get(projectId) as { n: number }).n >= MAX_ASSETS) throw new ArtError(`${MAX_ASSETS} elements au plus : retires-en avant d'en ajouter.`, 409)
}
export function uploadAsset(db: Db, projectId: number, name: unknown, data: Buffer) {
  roomForAsset(db, projectId)
  const { mime } = checkImage(data)
  const id = newId()
  store(id, data)
  db.prepare("INSERT INTO art_assets (id, project_id, source, ref, name, mime, created_at) VALUES (?, ?, 'upload', ?, ?, ?, ?)").run(id, projectId, id, cleanName(name).replace(/\.[a-z0-9]+$/i, '').slice(0, 80), mime, Date.now())
}
export function addAsset(db: Db, project: Project, source: unknown, ref: unknown) {
  const id = typeof ref === 'string' && ID.test(ref) ? ref : ''
  const name = source === 'library' ? getImage(db, project.owner_id, id)?.title : source === 'model' ? getModel(db, project.owner_id, id)?.title : undefined
  if (name === undefined) throw new ArtError('Image introuvable.', 404)
  roomForAsset(db, project.id)
  db.prepare('INSERT INTO art_assets (id, project_id, source, ref, name, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(newId(), project.id, String(source), id, name, Date.now())
}
export function removeAsset(db: Db, projectId: number, id: string) {
  if (!Number(db.prepare('DELETE FROM art_assets WHERE id = ? AND project_id = ?').run(id, projectId).changes)) throw new ArtError('Element introuvable.', 404)
  drop([id])
}

/** Le contexte du projet (boards) en texte, pour l'agent : notes, titres, legendes et liens, board par board. */
function contextText(db: Db, projectId: number): string {
  let out = ''
  for (const b of listBoards(db, projectId)) {
    const items = listItems(db, projectId, b.id).filter((i) => ['note', 'column', 'image', 'link'].includes(i.kind) && i.text.trim())
    if (!items.length) continue
    out += `## ${[b.path, b.title].filter(Boolean).join(' / ')}\n\n${items.map((i) => (i.kind === 'note' ? i.text.trim() : i.kind === 'column' ? `### ${i.text}` : `- ${i.text}${i.url ? ` (${i.url})` : ''}`)).join('\n\n')}\n\n`
    if (out.length > MAX_CONTEXT) return `${out.slice(0, MAX_CONTEXT)}\n[…suite coupee]`
  }
  return out
}

// --- deroule d'un lot -------------------------------------------------------------------------------------------------------------------------------------
export interface CreateInput { kind: unknown; genre: unknown; count: unknown; note?: unknown; links?: unknown }

export class ArtStudio {
  private db: Db
  private hub: WorkerHub
  private charts: Charts
  /** Collectes en cours (dans ce processus) : les tests attendent leur fin. */
  readonly collecting = new Map<number, Promise<void>>()

  constructor(db: Db, hub: WorkerHub, charts: Charts) {
    this.db = db; this.hub = hub; this.charts = charts
    hub.onFinish = (jobId) => { try { this.onJob(jobId) } catch (e) { console.error('[art] suite du lot impossible', e) } }
    // le Host a redemarre : une collecte ne reprend pas seule, une tache coupee si
    db.prepare("UPDATE art_batches SET status = 'failed', message = 'Le Host a redemarre pendant la collecte : clique sur Reprendre.' WHERE status = 'collecting'").run()
    for (const b of db.prepare(`SELECT job_id FROM art_batches WHERE status IN ('planning', 'rendering', 'reviewing') AND job_id IS NOT NULL`).all() as unknown as { job_id: number }[]) hub.onFinish(b.job_id)
  }

  private set(id: number, f: Partial<Pick<Batch, 'status' | 'job_id' | 'reviewed' | 'restarts' | 'analysis_json' | 'message'>>) {
    const keys = Object.keys(f) as (keyof typeof f)[]
    this.db.prepare(`UPDATE art_batches SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => f[k] as string | number | null), Date.now(), id)
  }
  private project(b: Batch) { return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(b.project_id) as unknown as Project }

  private insert(project: Project, o: { kind: ArtKind; genre: string; count: number; note: string; links: string[]; seed: object | null; status: BatchStatus }): number {
    const active = (this.db.prepare(`SELECT COUNT(*) AS n FROM art_batches WHERE user_id = ? AND status IN ('collecting', 'planning', 'rendering', 'reviewing')`).get(project.owner_id) as { n: number }).n
    if (active >= MAX_ACTIVE) throw new ArtError(`${MAX_ACTIVE} lots sont deja en cours : attends que l'un se termine, ou arrete-le.`, 409)
    const now = Date.now()
    return Number(this.db.prepare('INSERT INTO art_batches (project_id, user_id, kind, genre, count, note, links, seed_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(project.id, project.owner_id, o.kind, o.genre, o.count, o.note, JSON.stringify(o.links), o.seed ? JSON.stringify(o.seed) : null, o.status, now, now).lastInsertRowid)
  }

  create(project: Project, f: CreateInput): number {
    if (f.kind !== 'icon' && f.kind !== 'thumbnail') throw new ArtError('Choisis icones ou thumbnails.')
    const genre = line(f.genre, 60)
    if (genre.length < 2) throw new ArtError('Indique un genre.')
    const links = (typeof f.links === 'string' ? f.links : '').split(/[\s,]+/).filter(Boolean)
    const bad = links.find((l) => !placeOfLink(l))
    if (bad) throw new ArtError(`Lien de jeu invalide : « ${line(bad, 60)} ». Attendu : https://www.roblox.com/games/…`)
    if (links.length > 20) throw new ArtError('20 liens de jeux au plus.')
    const id = this.insert(project, { kind: f.kind, genre, count: this.count(f.count), note: this.note(f.note), links, seed: null, status: 'collecting' })
    this.collect(id)
    return id
  }
  private count(v: unknown) {
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_COUNT) throw new ArtError(`Quantite : entre 1 et ${MAX_COUNT}.`)
    return v as number
  }
  private note(v: unknown) { return (typeof v === 'string' ? v : '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 1000) }

  /** « D'autres comme celle-ci » : un nouveau lot qui repart d'une image reussie ; les jeux du genre et l'analyse sont repris, la collecte n'est pas refaite. */
  more(project: Project, imageId: string, count: unknown, note: unknown): number {
    const image = this.image(project.id, imageId)
    if (image.status !== 'ready') throw new ArtError("Cette image n'est pas prete.", 409)
    const from = getBatch(this.db, project.id, image.batch_id)!
    const id = this.insert(project, { kind: from.kind, genre: from.genre, count: this.count(count), note: this.note(note), links: [], seed: { image: image.id, brief: briefOf(image) }, status: 'planning' })
    for (const r of batchRefs(this.db, from.id)) {
      if (!existsSync(fileOf(r.id))) continue
      const copy = newId()
      copyFileSync(fileOf(r.id), fileOf(copy))
      this.db.prepare('INSERT INTO art_refs (id, batch_id, n, universe_id, place_id, name, players, rating, why, mime) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(copy, id, r.n, r.universe_id, r.place_id, r.name, r.players, r.rating, r.why, r.mime)
    }
    this.set(id, { analysis_json: from.analysis_json })
    this.launch(id)
    return id
  }

  private collect(id: number) {
    const run = async () => {
      const b = this.batch(id)!
      const own = listExperiences(this.db, b.project_id).map((e) => e.universe_id)
      try {
        const { games, warnings } = await this.charts.find({ genre: b.genre, links: parse<string[]>(b.links, []), exclude: own, limit: 24 })
        if (!games.length) throw new Error(`aucun jeu trouve pour « ${b.genre} »${warnings.length ? ` (${warnings.join(' ; ')})` : ''}`)
        const found: { game: (typeof games)[number]; data: Buffer; mime: string }[] = []
        const images = await this.charts.images(games, b.kind, REFS[b.kind])
        for (let i = 0; i < images.length; i += 6) {
          found.push(...(await Promise.all(images.slice(i, i + 6).map(async ({ game, url }) => { try { const data = await this.charts.download(url); return [{ game, data, mime: checkImage(data).mime }] } catch { return [] } }))).flat())
        }
        if (!found.length) throw new Error("les images de ces jeux n'ont pas pu etre telechargees")
        if (this.batch(id)?.status !== 'collecting') return // arrete ou supprime entre-temps
        found.forEach(({ game, data, mime }, i) => {
          const ref = newId()
          store(ref, data)
          this.db.prepare('INSERT INTO art_refs (id, batch_id, n, universe_id, place_id, name, players, rating, why, mime) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(ref, id, i + 1, game.universeId, game.placeId, game.name, game.players, game.rating, game.why.filter(Boolean).slice(0, 3).join(', '), mime)
        })
        this.set(id, { message: warnings.length ? `Collecte partielle : ${warnings.join(' ; ')}`.slice(0, 500) : '' })
        this.launch(id)
      } catch (e) {
        if (this.batch(id)?.status === 'collecting') this.set(id, { status: 'failed', message: `Collecte impossible : ${e instanceof Error ? e.message.slice(0, 300) : 'erreur'}.` })
      }
    }
    const p = run().finally(() => this.collecting.delete(id))
    this.collecting.set(id, p)
  }

  /** Lance la tache qui correspond a ce qui manque au lot : les briefs, puis les images. */
  private launch(id: number, step?: 'review') {
    const b = this.batch(id)
    if (!b) return
    const images = batchImages(this.db, id)
    const provider = images.length && !step ? 'codex' : 'claude'
    const project = this.project(b)
    const accounts = jobAccounts(this.db, b.user_id)
    const kind = step ? 'art.review' : images.length ? 'art.render' : 'art.plan'
    const jobId = this.hub.enqueue(b.user_id, kind, {
      batchId: id, ...(accounts ? { accounts } : {}),
      ...(kind === 'art.plan' && project.github_repo ? { project: { slug: project.slug, url: `https://github.com/${project.github_repo}.git` } } : {}),
    }, { requires: [provider, ...accountRequires(activeAccount(this.db, b.user_id, provider))] })
    this.set(id, { job_id: jobId, status: step ? 'reviewing' : images.length ? 'rendering' : 'planning' })
  }
  private batch(id: number) { return this.db.prepare('SELECT * FROM art_batches WHERE id = ?').get(id) as unknown as Batch | undefined }

  /** Une tache s'est terminee : si c'est celle d'un lot, il passe a l'etape suivante. Sans effet si elle a deja ete prise en compte. */
  onJob(jobId: number) {
    const b = this.db.prepare(`SELECT * FROM art_batches WHERE job_id = ? AND status IN ('planning', 'rendering', 'reviewing')`).get(jobId) as unknown as Batch | undefined
    const job = b && getJob(this.db, b.user_id, jobId)
    if (!b || !job || job.status === 'queued' || job.status === 'running') return
    const review = b.status === 'reviewing'
    if (job.status === 'failed' && /deconnecte|redemarre|Connexion remplacee/.test(job.error ?? '') && b.restarts < MAX_RESTARTS) {
      this.set(b.id, { restarts: b.restarts + 1 })
      return this.launch(b.id, review ? 'review' : undefined)
    }
    const failed = job.status === 'succeeded' ? '' : job.status === 'cancelled' ? 'Tache annulee.' : line(job.error, 400) || 'La tache a echoue.'
    if (failed && !review) return this.set(b.id, { status: 'failed', message: failed })
    const result = isObj(job.result) ? job.result : {}
    if (b.status === 'planning') return this.planned(b, result)
    if (b.status === 'rendering') return this.rendered(b, result)
    // un controle rate n'enleve rien aux images deja faites
    if (failed) return this.set(b.id, { status: 'done', reviewed: 1, message: `Images pretes, mais leur controle n'a pas abouti : ${failed}` })
    this.checked(b, result)
  }

  private planned(b: Batch, result: Record<string, unknown>) {
    const analysis = cleanAnalysis(result.analysis)
    const elements = new Set(gameElements(this.db, this.project(b)).map((e) => e.key))
    const briefs = (Array.isArray(result.briefs) ? result.briefs : []).flatMap((x) => cleanBrief(x, analysis, elements) ?? []).slice(0, b.count)
    if (!briefs.length) return this.set(b.id, { status: 'failed', message: "L'agent n'a ecrit aucun brief utilisable : clique sur Reprendre pour recommencer l'analyse." })
    this.addImages(b.id, 1, briefs)
    this.set(b.id, { analysis_json: JSON.stringify(analysis), ...(briefs.length < b.count ? { message: `L'agent a ecrit ${briefs.length} brief(s) sur ${b.count}.` } : {}) })
    this.launch(b.id)
  }
  private addImages(batchId: number, from: number, briefs: Brief[]) {
    briefs.forEach((x, i) => this.db.prepare('INSERT INTO art_images (id, batch_id, n, brief_json, created_at) VALUES (?, ?, ?, ?, ?)').run(newId(), batchId, from + i, JSON.stringify(x), Date.now()))
  }

  private rendered(b: Batch, result: Record<string, unknown>) {
    const images = batchImages(this.db, b.id)
    const ready = images.filter((i) => i.status === 'ready' && !i.rejected).length
    const left = images.filter((i) => i.status !== 'ready' && !i.rejected).length
    const stopped = line(result.stopped, 300)
    if (stopped || !ready) return this.set(b.id, { status: 'failed', message: `${stopped || 'Aucune image produite'}${left ? ` — ${left} image(s) restante(s) : clique sur Reprendre` : ''}.` })
    if (!b.reviewed && ready >= 3) return this.launch(b.id, 'review')
    this.set(b.id, { status: 'done', ...(left ? { message: `${left} image(s) n'ont pas pu etre generees : clique sur Reprendre pour les retenter.` } : {}) })
  }

  /** Le controle ecarte (sans supprimer) les quasi-doublons et les images ratees ; chacune est remplacee, une seule fois par lot. */
  private checked(b: Batch, result: Record<string, unknown>) {
    const images = batchImages(this.db, b.id)
    const analysis = parse<Analysis>(b.analysis_json, { summary: '', fantasies: [], patterns: [] })
    const elements = new Set(gameElements(this.db, this.project(b)).map((e) => e.key))
    const max = Math.max(1, Math.ceil(b.count * 0.3))
    const seen = new Set<number>()
    const briefs: Brief[] = []
    for (const f of Array.isArray(result.flags) ? result.flags : []) {
      const image = isObj(f) ? images.find((i) => i.n === f.n && i.status === 'ready' && !i.rejected && !i.favorite) : undefined
      const brief = isObj(f) ? cleanBrief(f.brief, analysis, elements) : null
      if (!image || !brief || seen.has(image.n) || briefs.length >= max) continue
      seen.add(image.n)
      briefs.push(brief)
      this.db.prepare('UPDATE art_images SET rejected = ? WHERE id = ?').run(line((f as Record<string, unknown>).reason, 200) || 'Ecartee au controle', image.id)
    }
    this.set(b.id, { reviewed: 1 })
    if (!briefs.length) return this.set(b.id, { status: 'done' })
    this.addImages(b.id, Math.max(...images.map((i) => i.n)) + 1, briefs)
    this.launch(b.id)
  }

  /** Reprend un lot arrete ou en echec la ou il en etait. */
  resume(projectId: number, id: number) {
    const b = this.need(projectId, id)
    if (ACTIVE.includes(b.status)) throw new ArtError('Ce lot est deja en cours.', 409)
    const images = batchImages(this.db, id)
    if (images.length && !images.some((i) => i.status !== 'ready' && !i.rejected)) throw new ArtError('Toutes les images de ce lot sont deja faites.', 409)
    this.db.prepare("UPDATE art_images SET status = 'pending', error = '' WHERE batch_id = ? AND status = 'failed'").run(id)
    this.set(id, { message: '', restarts: 0 })
    if (images.length || batchRefs(this.db, id).length) this.launch(id)
    else { this.set(id, { status: 'collecting' }); this.collect(id) }
  }
  cancel(projectId: number, id: number) {
    const b = this.need(projectId, id)
    if (!ACTIVE.includes(b.status)) return
    this.set(id, { status: 'cancelled', message: 'Arrete. Les images deja faites sont gardees.' })
    if (b.job_id !== null) this.hub.cancel(b.user_id, b.job_id)
  }
  remove(projectId: number, id: number) {
    this.cancel(projectId, id)
    const ids = [...batchImages(this.db, id).map((i) => i.id), ...batchRefs(this.db, id).map((r) => r.id)]
    this.db.prepare('DELETE FROM art_batches WHERE id = ?').run(id)
    drop(ids)
  }
  private need(projectId: number, id: number): Batch {
    const b = getBatch(this.db, projectId, id)
    if (!b) throw new ArtError('Lot introuvable.', 404)
    return b
  }
  private image(projectId: number, id: string): ArtImage {
    const i = ID.test(id) ? this.db.prepare('SELECT i.* FROM art_images i JOIN art_batches b ON b.id = i.batch_id WHERE i.id = ? AND b.project_id = ?').get(id, projectId) as unknown as ArtImage | undefined : undefined
    if (!i) throw new ArtError('Image introuvable.', 404)
    return i
  }
  mark(projectId: number, id: string, f: { favorite?: unknown; rejected?: unknown }) {
    const i = this.image(projectId, id)
    if (typeof f.favorite === 'boolean') this.db.prepare(`UPDATE art_images SET favorite = ?${f.favorite ? ", rejected = ''" : ''} WHERE id = ?`).run(f.favorite ? 1 : 0, i.id)
    if (typeof f.rejected === 'boolean') this.db.prepare(`UPDATE art_images SET rejected = ?${f.rejected ? ', favorite = 0' : ''} WHERE id = ?`).run(f.rejected ? 'Ecartee par toi' : '', i.id)
  }

  // --- pour le Worker (tache en cours d'un lot, verifiee par art-routes.ts) -------------------------------------------------------------------------------
  /** Tout ce dont la tache a besoin : trop gros pour le contenu d'une tache, le Worker vient le chercher. */
  input(b: Batch, kind: string): object {
    const project = this.project(b)
    const images = batchImages(this.db, b.id)
    const analysis = parse<Analysis | null>(b.analysis_json, null)
    const base = { kind: b.kind, count: b.count, genre: b.genre, note: b.note }
    if (kind === 'art.render') return { ...base, images: images.filter((i) => i.status === 'pending' && !i.rejected).map((i) => { const x = briefOf(i); return { id: i.id, n: i.n, title: x.title, prompt: x.prompt, overlay: x.overlay, refs: x.refs } }) }
    const shared = { ...base, axes: AXES.map(({ label: _, ...a }) => ({ ...a, values: a.values.map(({ id, hint }) => ({ id, hint })) })), freeShares: b.seed_json ? null : FREE_SHARES, // « comme celle-ci » : le sujet est voulu identique
      analysis: analysis?.fantasies?.length ? analysis : null, elements: gameElements(this.db, project).map(({ key, name }) => ({ key, name })) }
    if (kind === 'art.review') return { ...shared, images: images.filter((i) => i.status === 'ready' && !i.rejected).map((i) => ({ id: i.id, n: i.n, brief: briefOf(i) })) }
    // ce que l'utilisateur a deja : les nouveaux briefs doivent s'en eloigner
    const before = this.db.prepare(`SELECT i.brief_json FROM art_images i JOIN art_batches b ON b.id = i.batch_id WHERE b.project_id = ? AND b.kind = ? AND b.id != ? AND i.status = 'ready' ORDER BY i.created_at DESC, i.n DESC LIMIT 80`).all(b.project_id, b.kind, b.id) as unknown as ArtImage[]
    return {
      ...shared, project: project.name, context: contextText(this.db, project.id), seed: parse(b.seed_json, null),
      refs: batchRefs(this.db, b.id).map((r) => ({ id: r.id, n: r.n, name: r.name, players: r.players, rating: r.rating, why: r.why })),
      already: before.map((i) => { const x = briefOf(i); return `${x.title} (${x.subject}, ${x.axes.composition})` }),
    }
  }
  /** Un fichier demande par la tache : image du lot, image d'un autre jeu du lot, image de depart, ou element du jeu. */
  file(b: Batch, key: string): Buffer | null {
    if (key.startsWith('art:')) {
      const id = key.slice(4)
      const seed = parse<{ image?: string } | null>(b.seed_json, null)?.image
      const mine = id === seed || this.db.prepare('SELECT 1 FROM art_refs WHERE id = ?1 AND batch_id = ?2 UNION ALL SELECT 1 FROM art_images WHERE id = ?1 AND batch_id = ?2').get(id, b.id)
      return mine ? readArtFile(this.db, b.project_id, id)?.data ?? null : null
    }
    return readElement(this.db, this.project(b), key)
  }
  saveImage(b: Batch, id: string, data: Buffer) {
    const i = this.image(b.project_id, id)
    if (i.batch_id !== b.id) throw new ArtError('Image introuvable.', 404)
    const s = checkImage(data)
    store(i.id, data)
    this.db.prepare("UPDATE art_images SET status = 'ready', error = '', mime = ?, width = ?, height = ?, done_at = ? WHERE id = ?").run(s.mime, s.width, s.height, Date.now(), i.id)
    this.set(b.id, { restarts: 0 }) // il avance : les relances automatiques repartent de zero
  }
  failImage(b: Batch, id: string, error: unknown) {
    this.db.prepare("UPDATE art_images SET status = 'failed', error = ? WHERE id = ? AND batch_id = ? AND status = 'pending'").run(line(error, 300) || 'Generation impossible.', id, b.id)
  }

  // --- pour la page -------------------------------------------------------------------------------------------------------------------------------------------
  summary(projectId: number) {
    const counts = this.db.prepare(`SELECT COALESCE(SUM(status = 'ready' AND rejected = ''), 0) AS ready, COALESCE(SUM(favorite), 0) AS favorites FROM art_images WHERE batch_id = ?`)
    return listBatches(this.db, projectId).map((b) => ({ id: b.id, kind: b.kind, genre: b.genre, count: b.count, status: b.status, created: b.created_at, seeded: !!b.seed_json, ...(counts.get(b.id) as { ready: number; favorites: number }) }))
  }
  detail(projectId: number, id: number) {
    const b = this.need(projectId, id)
    if (b.job_id !== null) this.onJob(b.job_id) // filet de securite : la fin de la tache a pu passer inapercue
    const now = this.need(projectId, id)
    const job = now.job_id === null ? undefined : getJob(this.db, now.user_id, now.job_id)
    const waiting = ACTIVE.includes(now.status) && job?.status === 'queued' ? (this.hub.hasCapable(now.user_id, job.requires) ? 'En attente : le Worker va prendre la tache.' : `En attente d'un Worker connecte avec ${job.requires[0] === 'codex' ? 'Codex' : 'Claude Code'}.`) : ''
    const last = job?.status === 'running' ? this.db.prepare("SELECT text FROM job_events WHERE job_id = ? AND kind = 'info' ORDER BY id DESC LIMIT 1").get(job.id) as { text: string } | undefined : undefined
    return {
      id: now.id, kind: now.kind, genre: now.genre, count: now.count, note: now.note, status: now.status, message: now.message, reviewed: now.reviewed === 1, activity: waiting || line(last?.text, 200), created: now.created_at,
      seed: parse<{ image: string; brief: Brief } | null>(now.seed_json, null),
      analysis: parse<Analysis | Record<string, never>>(now.analysis_json, {}),
      refs: batchRefs(this.db, id).map((r) => ({ id: r.id, n: r.n, name: r.name, place: r.place_id, players: r.players, rating: r.rating, why: r.why })),
      images: batchImages(this.db, id).map((i) => ({ id: i.id, n: i.n, status: i.status, error: i.error, favorite: i.favorite === 1, rejected: i.rejected, width: i.width, height: i.height, brief: briefOf(i) })),
    }
  }
}

export const genreNames = () => GENRES.flatMap((g) => [g.name, ...g.subs])

/** Fichiers de projets supprimes (les lignes partent en cascade, pas les fichiers). */
export function sweepArt(db: Db) {
  if (!existsSync(dir())) return
  const known = new Set((db.prepare('SELECT id FROM art_images UNION ALL SELECT id FROM art_refs UNION ALL SELECT id FROM art_assets').all() as unknown as { id: string }[]).map((r) => r.id))
  drop(readdirSync(dir()).filter((f) => ID.test(f) && !known.has(f)))
}
