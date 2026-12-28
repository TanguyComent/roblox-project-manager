// Outils « contexte v2 » de l'IA d'un chat : les tableaux blancs du projet (voir host/src/boards.ts), que l'utilisateur remplit a la main (notes, colonnes, images, liens...).
//   board_list    l'arborescence des boards (id, emplacement, nombre d'elements) ;
//   board_read    le contenu d'un board, dans l'ordre de lecture (colonnes avec leurs cartes, fleches), ou un element en entier ; l'IA VOIT les images ;
//   board_search  retrouver des elements par mots, dans tous les boards ;
//   board_create  poser des elements (notes, sous-boards, colonnes, liens, renvois, images, fleches), en un lot tout ou rien ;
//   board_delete  supprimer des elements (recuperable 30 jours ; le contenu d'une colonne ou d'un sous-board part avec) ; board_restore les remet.
// L'IA ne modifie rien : pour changer une carte, elle en pose une nouvelle et supprime l'ancienne.
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { atelierImage } from './image-tools.ts'
import type { JobContext } from './jobs.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

/** Ce que le Worker demande au Host (voir hostBoardApi dans upload.ts) ; remplacable en test. */
export interface BoardApi {
  list(): Promise<Record<string, unknown>>
  /** Contenu d'un board ; l'accueil sans id. */
  read(board?: number): Promise<Record<string, unknown>>
  search(query: string): Promise<Record<string, unknown>>
  /** Le fichier d'un element image. */
  image(board: number, item: number): Promise<{ data: Buffer; mime: string }>
  create(board: number | undefined, items: Record<string, unknown>[]): Promise<Record<string, unknown>>
  delete(board: number | undefined, ids: number[]): Promise<Record<string, unknown>>
  restore(board: number | undefined, ids: number[]): Promise<Record<string, unknown>>
  /** Depose une image (octets) ; la reference est a donner a create (source « upload »). */
  upload(name: string, data: Buffer): Promise<{ source: string; ref: string }>
}

export const MAX_READS_PER_TURN = 40
export const MAX_SEARCHES_PER_TURN = 30
export const MAX_CREATES_PER_TURN = 20
export const MAX_DELETES_PER_TURN = 20
export const MAX_ITEMS_PER_CALL = 50
export const DEFAULT_IMAGES = 3
export const MAX_IMAGES = 6
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
/** Texte d'une note montre dans la vue d'un board (au-dela : board_read avec item). */
export const NOTE_CLIP = 1200
const MAX_OUTPUT = 40_000
const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/
const KINDS = ['note', 'board', 'ref', 'column', 'image', 'link', 'arrow'] as const
const COLORS = ['', 'violet', 'blue', 'green', 'yellow', 'orange', 'red']
const COLOR_FR: Record<string, string> = { violet: 'violet', blue: 'bleu', green: 'vert', yellow: 'jaune', orange: 'orange', red: 'rouge' }
const SOURCE_FR: Record<string, string> = { upload: 'televersee', library: 'bibliotheque', model: 'rendu de modele' }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : typeof v === 'string' && /^\d{1,12}$/.test(v.trim()) && Number(v) > 0 ? Number(v) : null)
const errOf = (e: unknown, n = 240) => (e instanceof Error ? e.message.slice(0, n) : 'erreur')

export interface BoardItem {
  id: number; kind: string; x: number; y: number; column: number | null; pos: number; text: string; color: string
  url?: string; source?: string; board?: number; icon?: string; count?: number; path?: string; missing?: boolean; from?: number; to?: number
}
export function parseItems(raw: unknown): BoardItem[] {
  return (isObj(raw) && Array.isArray(raw.items) ? raw.items : []).flatMap((i) => {
    if (!isObj(i) || int(i.id) === null || typeof i.kind !== 'string') return []
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    return [{
      id: i.id as number, kind: i.kind, x: n(i.x), y: n(i.y), column: int(i.column), pos: n(i.pos), text: str(i.text, 25_000), color: str(i.color, 10),
      url: str(i.url, 1000) || undefined, source: str(i.source, 10) || undefined, board: int(i.board) ?? undefined, icon: str(i.icon, 32) || undefined,
      count: typeof i.count === 'number' ? i.count : undefined, path: str(i.path, 300) || undefined, missing: i.missing === true, from: int(i.from) ?? undefined, to: int(i.to) ?? undefined,
    }]
  })
}

/** Une ligne par element ; `full` : le texte entier d'une note. */
function describe(i: BoardItem, full = false): string {
  const color = i.color && COLOR_FR[i.color] ? ` [${COLOR_FR[i.color]}]` : ''
  switch (i.kind) {
    case 'note': {
      const body = i.text.trim()
      const shown = full || body.length <= NOTE_CLIP ? body : `${body.slice(0, NOTE_CLIP)}… (tronquee : board_read item=${i.id} pour la lire en entier)`
      return `#${i.id} note${color} :\n${shown ? shown.replace(/^/gm, '    ') : '    (vide)'}`
    }
    case 'board': return `#${i.id} sous-board${color} ${i.icon ? `${i.icon} ` : ''}« ${i.text} » → board ${i.board} (${i.count ?? 0} element(s))`
    case 'ref': return i.missing ? `#${i.id} renvoi vers un board supprime` : `#${i.id} renvoi${color} → board ${i.board} « ${i.text} »${i.path ? ` (dans ${i.path})` : ''}`
    case 'column': return `#${i.id} colonne${color} « ${i.text || 'sans titre'} »`
    case 'image': return `#${i.id} image${color} ${i.text ? `« ${i.text} » ` : ''}(${SOURCE_FR[i.source ?? ''] ?? i.source})`
    case 'link': return `#${i.id} lien${color} ${i.text ? `« ${i.text} » ` : ''}${i.url ?? ''}`
    case 'drawing': return `#${i.id} dessin a la main${color} (traits au stylet : tu ne peux pas le lire)`
    case 'arrow': return `#${i.id} fleche #${i.from} → #${i.to}${i.text ? ` « ${i.text} »` : ''}`
    default: return `#${i.id} ${i.kind}`
  }
}

/** Le board dans l'ordre de lecture : elements libres de haut en bas puis de gauche a droite, cartes de chaque colonne dans leur ordre, fleches a la fin. */
export function boardText(items: BoardItem[]): { text: string; images: BoardItem[] } {
  const inCol = new Map<number, BoardItem[]>()
  for (const i of items) if (i.column !== null) inCol.set(i.column, [...(inCol.get(i.column) ?? []), i])
  const free = items.filter((i) => i.kind !== 'arrow' && (i.column === null || !items.some((c) => c.id === i.column)))
    .sort((a, b) => Math.round(a.y / 80) - Math.round(b.y / 80) || a.x - b.x || a.id - b.id)
  const lines: string[] = []
  const order: BoardItem[] = []
  for (const i of free) {
    lines.push(`${describe(i)}  @(${Math.round(i.x)}, ${Math.round(i.y)})`)
    order.push(i)
    if (i.kind === 'column') {
      const cards = (inCol.get(i.id) ?? []).sort((a, b) => a.pos - b.pos || a.id - b.id)
      if (!cards.length) lines.push('    (colonne vide)')
      for (const c of cards) { lines.push(describe(c).replace(/^/gm, '  ').replace(/^ {2}#/, '  - #')); order.push(c) }
    }
  }
  const arrows = items.filter((i) => i.kind === 'arrow')
  if (arrows.length) lines.push('Fleches :', ...arrows.map((a) => `  ${describe(a)}`))
  return { text: lines.join('\n'), images: order.filter((i) => i.kind === 'image') }
}

export interface BoardToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  api?: BoardApi
  /** Dossier de l'atelier : les images a poser (`file`) en viennent. */
  atelier: string
}

export function boardTools(st: BoardToolsState): ToolDef[] {
  let reads = 0, searches = 0, creates = 0, deletes = 0
  const unavailable = () => text("Le contexte v2 (boards) n'est pas disponible sur ce Worker.", true)
  const limit = (n: number, max: number, what: string) => (n >= max ? text(`Limite atteinte : ${max} ${what} par tour. Travaille avec ce que tu as deja.`, true) : null)

  const list: ToolDef = {
    name: 'board_list',
    description: "Liste les boards du CONTEXTE V2 du projet (tableaux blancs ou l'utilisateur range ses idees : notes, colonnes, images, liens, sous-boards) : id, emplacement, nombre d'elements. Lis ensuite celui qui t'interesse avec board_read.",
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      if (!st.api) return unavailable()
      let b: Record<string, unknown>
      try { b = await st.api.list() } catch (e) { return text(`Lecture impossible : ${errOf(e, 160)}`, true) }
      return text(boardListText(b) || 'Aucun board.')
    },
  }

  const read: ToolDef = {
    name: 'board_read',
    description: "Lit un board du contexte v2 : ses elements dans l'ordre de lecture (#id, type, texte, position @(x, y)), les cartes de chaque colonne, les fleches qui relient les elements. Sans `board` : l'accueil. "
      + "Un sous-board se lit avec son id de board (« → board 12 »). `item` : un seul element en entier (texte complet d'une note longue, ou l'image d'un element image). "
      + `Les images du board te sont MONTREES (${DEFAULT_IMAGES} par defaut, ${MAX_IMAGES} au plus, 0 : texte seulement) : regarde-les avant de creer quelque chose qui doit leur ressembler.`,
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'number', description: "Id du board (board_list, ou « → board N » d'un sous-board) ; absent : l'accueil." },
        item: { type: 'number', description: 'Id (#id) d\'un element a lire en entier.' },
        images: { type: 'number', description: `Images a regarder (par defaut ${DEFAULT_IMAGES}, ${MAX_IMAGES} au plus).` },
      },
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const over = limit(reads, MAX_READS_PER_TURN, 'lectures de boards'); if (over) return over
      reads++
      const boardArg = args.board === undefined || args.board === null || args.board === 0 ? undefined : int(args.board)
      if (boardArg === null) return text('`board` invalide : donne un id de board_list.', true)
      let b: Record<string, unknown>
      try { b = await st.api.read(boardArg) } catch (e) { return text(`Lecture impossible : ${errOf(e, 160)}`, true) }
      const meta = isObj(b.board) ? b.board : {}
      const boardId = int(meta.id)
      if (boardId === null) return text('Reponse inattendue du Host.', true)
      const items = parseItems(b)
      const head = `Board ${boardId} « ${str(meta.title, 80)} »${str(meta.path, 300) && meta.root !== true ? ` (${str(meta.path, 300)})` : ''}`
      const wanted = typeof args.images === 'number' && Number.isFinite(args.images) ? Math.max(0, Math.min(MAX_IMAGES, Math.floor(args.images))) : DEFAULT_IMAGES
      const show = async (list: BoardItem[]) => {
        const blocks: { type: 'image'; data: string; mimeType: string }[] = []
        const labels: string[] = [], skipped: string[] = []
        for (const im of list) {
          try {
            const f = await st.api!.image(boardId, im.id)
            if (!IMAGE_MIME.test(f.mime) || f.data.length > MAX_IMAGE_BYTES) { skipped.push(`#${im.id} (format ou taille non pris en charge)`); continue }
            blocks.push({ type: 'image', data: f.data.toString('base64'), mimeType: f.mime }); labels.push(`#${im.id}${im.text ? ` « ${im.text} »` : ''}`)
          } catch { skipped.push(`#${im.id} (indisponible)`) }
        }
        return { blocks, line: `${labels.length ? `Images jointes dans l'ordre : ${labels.map((l, i) => `${i + 1}. ${l}`).join(' ; ')}.` : ''}${skipped.length ? ` Non jointes : ${skipped.join(', ')}.` : ''}`.trim() }
      }

      const itemId = args.item === undefined || args.item === null ? null : int(args.item)
      if (args.item !== undefined && args.item !== null) {
        const it = items.find((i) => i.id === itemId)
        if (!it) return text(`Element #${String(args.item).slice(0, 12)} introuvable sur ce board : il est peut-etre dans un sous-board (board_search le retrouve).`, true)
        const cards = it.kind === 'column' ? items.filter((c) => c.column === it.id).sort((a, b) => a.pos - b.pos) : []
        const imgs = it.kind === 'image' && wanted > 0 ? await show([it]) : { blocks: [], line: '' }
        const links = items.filter((a) => a.kind === 'arrow' && (a.from === it.id || a.to === it.id)).map((a) => `  ${describe(a)}`)
        const body = [`${head}\n${describe(it, true)}`, ...(cards.length ? ['Cartes :', ...cards.map((c) => describe(c, true).replace(/^/gm, '  '))] : []), ...(links.length ? ['Fleches :', ...links] : []), imgs.line].filter(Boolean).join('\n')
        return { content: [{ type: 'text', text: clipOut(body) }, ...imgs.blocks] }
      }

      const v = boardText(items)
      const imgs = wanted > 0 ? await show(v.images.slice(0, wanted)) : { blocks: [], line: '' }
      const more = v.images.length - Math.min(v.images.length, wanted)
      const body = `${head} — ${items.filter((i) => i.kind !== 'arrow').length} element(s)\n\n${v.text || '(board vide)'}\n\n${imgs.line}${more > 0 ? ` ${more} autre(s) image(s) : board_read avec item=<id>.` : ''}`.trim()
      return { content: [{ type: 'text', text: clipOut(body) }, ...imgs.blocks] }
    },
  }

  const search: ToolDef = {
    name: 'board_search',
    description: "Cherche par mots dans TOUS les boards du contexte v2 (textes des notes, titres de colonnes et de sous-boards, liens, legendes d'images). Renvoie chaque element trouve avec son board : lis ensuite avec board_read (board, item).",
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const q = str(args.query, 200).trim()
      if (!q) return text('Donne `query` : quelques mots.', true)
      const over = limit(searches, MAX_SEARCHES_PER_TURN, 'recherches'); if (over) return over
      searches++
      let b: Record<string, unknown>
      try { b = await st.api.search(q) } catch (e) { return text(`Recherche impossible : ${errOf(e, 160)}`, true) }
      const hits = (Array.isArray(b.hits) ? b.hits : []).filter(isObj).slice(0, 30)
      if (!hits.length) return text("Rien ne correspond. Essaie d'autres mots (synonymes), ou parcours les boards (board_list).")
      return text(`${hits.length} element(s) :\n${hits.map((h) => `- board ${h.board} (${str(h.path, 200)}) #${h.id} ${str(h.kind, 10)} : ${str(h.text, 220)}`).join('\n')}`)
    },
  }

  const create: ToolDef = {
    name: 'board_create',
    description: "Pose des elements sur un board du contexte v2 (sans `board` : l'accueil), en un lot tout ou rien (50 au plus). A faire quand l'utilisateur te demande d'organiser, de noter ou d'illustrer des idees dans ses boards, ou d'y ranger le resultat d'un travail (plan, liste de taches, references). "
      + "Types : note (texte Markdown, listes de taches « - [ ] » comprises), board (un SOUS-BOARD : text = son titre, icon = un emoji ; son id de board est dans la reponse, pour y poser ensuite), column (colonne : text = titre ; des cartes s'y rangent avec column), "
      + "link (url, text = titre), ref (renvoi vers un autre board : target = son id), image (EXACTEMENT une source : library_image = id d'une image triee de la bibliotheque, model = id d'un modele valide, ou file = image de l'atelier, ex. _images/<id>.png), "
      + "arrow (fleche de from vers to, text = libelle facultatif). Couleurs : violet, blue, green, yellow, orange, red. "
      + "Donne une `key` aux elements que d'autres elements du lot designent : column, from et to acceptent un id existant ou la cle d'un element defini PLUS HAUT dans la liste. "
      + "Position : x / y facultatifs (sinon rangement en grille a droite de l'existant) ; une carte de colonne n'a pas de position. Tu ne peux pas modifier un element : pour en changer un, pose le nouveau puis supprime l'ancien (board_delete). Pose seulement ce qui est utile, sans doublons (lis le board d'abord).",
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'number', description: "Id du board ; absent : l'accueil." },
        items: {
          type: 'array', maxItems: MAX_ITEMS_PER_CALL,
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: [...KINDS] },
              key: { type: 'string', description: 'Nom local, pour designer cet element plus bas dans le lot (column, from, to).' },
              text: { type: 'string', description: 'Note : Markdown (20 000 caracteres au plus). Sinon : titre ou legende.' },
              color: { type: 'string', enum: COLORS },
              x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number', description: 'Largeur (120 a 1600).' },
              column: { type: ['number', 'string'], description: 'Colonne ou ranger cette carte : id ou cle.' },
              url: { type: 'string' }, target: { type: 'number', description: 'ref : id du board vise.' }, icon: { type: 'string', description: 'board : un emoji.' },
              from: { type: ['number', 'string'] }, to: { type: ['number', 'string'] },
              library_image: { type: 'string' }, model: { type: 'string' }, file: { type: 'string' },
            },
            required: ['kind'],
          },
        },
      },
      required: ['items'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const raw = Array.isArray(args.items) ? args.items : []
      if (!raw.length || raw.length > MAX_ITEMS_PER_CALL) return text(`Donne \`items\` : de 1 a ${MAX_ITEMS_PER_CALL} elements.`, true)
      const boardArg = args.board === undefined || args.board === null || args.board === 0 ? undefined : int(args.board)
      if (boardArg === null) return text('`board` invalide : donne un id de board_list.', true)
      const over = limit(creates, MAX_CREATES_PER_TURN, 'poses'); if (over) return over
      creates++
      const items: Record<string, unknown>[] = []
      for (const [n, r] of raw.entries()) {
        if (!isObj(r)) return text(`Element ${n + 1} : objet attendu.`, true)
        const kind = str(r.kind, 10)
        if (!(KINDS as readonly string[]).includes(kind)) return text(`Element ${n + 1} : type inconnu « ${kind} » (${KINDS.join(', ')}).`, true)
        const ref = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40) : typeof v === 'number' ? v : undefined)
        const f: Record<string, unknown> = { kind }
        if (typeof r.key === 'string') f.key = r.key.slice(0, 40)
        if (typeof r.text === 'string') f.text = r.text.slice(0, 20_000)
        if (typeof r.color === 'string') f.color = r.color
        for (const k of ['x', 'y', 'w', 'target'] as const) if (typeof r[k] === 'number') f[k] = r[k]
        for (const k of ['column', 'from', 'to'] as const) if (ref(r[k]) !== undefined) f[k] = ref(r[k])
        if (typeof r.url === 'string') f.url = r.url.slice(0, 1000)
        if (typeof r.icon === 'string') f.icon = r.icon.slice(0, 32)
        if (kind === 'image') {
          const lib = str(r.library_image, 64).trim().toLowerCase(), model = str(r.model, 64).trim().toLowerCase(), file = str(r.file, 300).trim()
          if ([lib, model, file].filter(Boolean).length !== 1) return text(`Element ${n + 1} (image) : donne exactement une source : library_image, model OU file.`, true)
          if (file) {
            const p = atelierImage(st.atelier, file)
            if ('error' in p) return text(`Element ${n + 1} (image) : ${p.error}.`, true)
            if (statSync(p.path).size > MAX_UPLOAD_BYTES) return text(`Element ${n + 1} (image) : fichier trop gros (10 Mo au plus).`, true)
            try { Object.assign(f, await st.api.upload(basename(p.path), readFileSync(p.path))) } catch (e) { return text(`Element ${n + 1} (image) : envoi refuse : ${errOf(e)}`, true) }
          } else Object.assign(f, { source: lib ? 'library' : 'model', ref: lib || model })
        }
        items.push(f)
      }
      let b: Record<string, unknown>
      try { b = await st.api.create(boardArg, items) } catch (e) { return text(`Rien n'a ete pose : ${errOf(e)}`, true) }
      const meta = isObj(b.board) ? b.board : {}
      const made = parseItems(b)
      const where = `board ${String(meta.id)} « ${str(meta.title, 80)} »`
      st.ctx.event('info', `Contexte v2 : ${made.length} element(s) pose(s) sur « ${str(meta.title, 80)} »`)
      const keys = items.map((i) => (typeof i.key === 'string' ? i.key : ''))
      return text(`${made.length} element(s) pose(s) sur le ${where} :\n${made.map((m, i) => `- ${describe(m).split('\n')[0]}${keys[i] ? ` (cle ${keys[i]})` : ''}`).join('\n')}`)
    },
  }
  const ids = (v: unknown) => (Array.isArray(v) ? v : []).map(int).filter((n): n is number => n !== null)
  const removed: ToolDef = {
    name: 'board_delete',
    description: "Supprime des elements d'UN board du contexte v2 (sans `board` : l'accueil) par leur #id (board_read). Supprimer une colonne supprime ses cartes ; supprimer un sous-board met tout son contenu de cote. "
      + "Les fleches attachees disparaissent avec. C'est recuperable 30 jours (board_restore avec les memes ids). Ne supprime que ce que l'utilisateur t'a demande de retirer, ou une carte que tu remplaces par une version corrigee : "
      + "jamais pour « faire le menage » de toi-meme. 50 elements au plus par appel.",
    inputSchema: {
      type: 'object',
      properties: { board: { type: 'number', description: "Id du board ; absent : l'accueil." }, ids: { type: 'array', items: { type: 'number' }, maxItems: MAX_ITEMS_PER_CALL, description: 'Ids (#id) des elements a supprimer.' } },
      required: ['ids'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const list = ids(args.ids)
      if (!list.length || list.length > MAX_ITEMS_PER_CALL) return text(`Donne \`ids\` : de 1 a ${MAX_ITEMS_PER_CALL} ids d'elements (#id de board_read).`, true)
      const boardArg = args.board === undefined || args.board === null || args.board === 0 ? undefined : int(args.board)
      if (boardArg === null) return text('`board` invalide : donne un id de board_list.', true)
      const over = limit(deletes, MAX_DELETES_PER_TURN, 'suppressions'); if (over) return over
      deletes++
      let b: Record<string, unknown>
      try { b = await st.api.delete(boardArg, list) } catch (e) { return text(`Rien n'a ete supprime : ${errOf(e)}`, true) }
      const meta = isObj(b.board) ? b.board : {}
      const gone = parseItems(b)
      st.ctx.event('info', `Contexte v2 : ${gone.length} element(s) supprime(s) de « ${str(meta.title, 80)} »`)
      const extra = gone.filter((g) => !list.includes(g.id)).length
      return text(`${gone.length} element(s) supprime(s) du board ${String(meta.id)} « ${str(meta.title, 80)} »${extra ? ` (dont ${extra} carte(s) de colonne)` : ''} :\n${gone.map((g) => `- ${describe(g).split('\n')[0]}${g.kind === 'note' ? ` ${g.text.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`).join('\n')}\nRecuperable : board_restore avec ids [${gone.map((g) => g.id).join(', ')}].`)
    },
  }
  const restore: ToolDef = {
    name: 'board_restore',
    description: "Remet des elements supprimes d'un board du contexte v2 (ids donnes par board_delete), par exemple apres une suppression par erreur ou si l'utilisateur change d'avis.",
    inputSchema: {
      type: 'object',
      properties: { board: { type: 'number', description: "Id du board ; absent : l'accueil." }, ids: { type: 'array', items: { type: 'number' }, maxItems: MAX_ITEMS_PER_CALL } },
      required: ['ids'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const list = ids(args.ids)
      if (!list.length || list.length > MAX_ITEMS_PER_CALL) return text(`Donne \`ids\` : de 1 a ${MAX_ITEMS_PER_CALL} ids d'elements supprimes.`, true)
      const boardArg = args.board === undefined || args.board === null || args.board === 0 ? undefined : int(args.board)
      if (boardArg === null) return text('`board` invalide : donne un id de board_list.', true)
      let b: Record<string, unknown>
      try { b = await st.api.restore(boardArg, list) } catch (e) { return text(`Rien n'a ete remis : ${errOf(e)}`, true) }
      const meta = isObj(b.board) ? b.board : {}
      const back = parseItems(b)
      st.ctx.event('info', `Contexte v2 : ${back.length} element(s) remis sur « ${str(meta.title, 80)} »`)
      return text(`${back.length} element(s) remis sur le board ${String(meta.id)} « ${str(meta.title, 80)} » :\n${back.map((g) => `- ${describe(g).split('\n')[0]}`).join('\n')}`)
    },
  }
  return [list, read, search, create, removed, restore]
}

const clipOut = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (sortie tronquee : lis les elements un par un avec item)` : s)

/** L'arborescence des boards (reponse de /api/worker/boards), une ligne par board. */
export function boardListText(raw: Record<string, unknown>, max = 200, counts = true): string {
  const boards = (Array.isArray(raw.boards) ? raw.boards : []).filter(isObj).filter((b) => int(b.id) !== null)
  const lines = boards.slice(0, max).map((b) => `- board ${b.id} ${str(b.icon, 32) ? `${str(b.icon, 32)} ` : ''}« ${str(b.title, 80)} »${b.root === true ? ' (accueil)' : str(b.path, 300) ? ` (dans ${str(b.path, 300)})` : ''} ${counts ? `— ${typeof b.count === 'number' ? b.count : 0} element(s)` : ''}`.trimEnd())
  return lines.join('\n') + (boards.length > max ? `\n… et ${boards.length - max} autre(s) : board_search pour les retrouver.` : '')
}

/** Le bloc de contexte automatique du contexte v2 : l'arborescence (courte, sans les nombres d'elements : le bloc reste stable d'un tour a l'autre) et les regles d'usage. */
export function boardContext(raw: Record<string, unknown> | null): string {
  if (!raw) return ''
  const boards = (Array.isArray(raw.boards) ? raw.boards : []).filter(isObj)
  const empty = boards.every((b) => !b.count)
  return `CONTEXTE V2 (onglet « Contexte v2 » du site : les BOARDS, tableaux blancs ou l'utilisateur range ses idees, references et plans ; ${boards.length} board(s)${empty ? ', vides pour l\'instant' : ''}). Quand l'utilisateur dit « contexte v2 », c'est CECI, jamais les notes (contexte v1) : outils board_*.
${empty ? '' : `${boardListText(raw, 40, false)}\n`}- Quand l'utilisateur parle de ses boards, de ses idees ou de ce qu'il a « mis dans le contexte », lis-les : board_read (un board, ses images comprises), board_search (par mots). Lis seulement ce qui sert a ta decision.
- Quand il te demande d'y noter, d'organiser ou d'illustrer quelque chose, pose des elements avec board_create (notes, colonnes, sous-boards, liens, images, fleches) ; lis le board d'abord pour ne rien dupliquer. Pour corriger une carte : pose la nouvelle, puis supprime l'ancienne avec board_delete.
- board_delete seulement pour ce que l'utilisateur te demande de retirer (ou une carte que tu remplaces) ; c'est recuperable avec board_restore.
`
}
