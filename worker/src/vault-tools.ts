// Outils « contexte du projet » de l'IA d'un chat (voir tools.ts et host/src/vault.ts) :
//   vault_search  retrouver une note a partir de mots (formulation floue : titres, mots-cles, resumes) ;
//   vault_read    lire une note (texte, fichiers cles, et ses IMAGES : l'IA les voit) ;
//   vault_attach  attacher a une note une image triee de la bibliotheque ou le rendu d'un modele valide (reference de style, map...) ;
//   vault_write   creer ou mettre a jour une note de mecanique ou de suivi ; art / technique et notes modifiees a la main : lignes datees seulement ;
//   progress_update  l'AVANCEMENT : une liste fait / en cours / a faire, un nom de fonctionnalite par element (jamais un historique ni un detail d'implementation).
// L'IA voit toujours la liste des TITRES (bloc de contexte) et n'ouvre une note que si elle sert a sa decision ; le Worker suit les notes utilisees pendant le tour pour leur rattacher,
// en fin de tour, les fichiers que l'IA a modifies (`Fichiers cles`) sans lui demander de travail en plus.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { JobContext } from './jobs.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

/** Ce que le Worker demande au Host (voir upload.ts) ; remplacable en test. */
export interface VaultApi {
  index(): Promise<{ index: string; count: number; state: string; /** texte entier des notes epinglees par l'utilisateur */ pinned?: string }>
  search(q: { query?: string; id?: number }): Promise<Record<string, unknown>>
  write(w: Record<string, unknown>): Promise<Record<string, unknown>>
  touch(t: { noteIds: number[]; files: string[]; missing: { id: number; paths: string[] }[] }): Promise<unknown>
  /** Change le statut d'elements de l'avancement ; renvoie la liste a jour. */
  progress(items: { name: string; status: string }[]): Promise<Record<string, unknown>>
  /** Le fichier d'une image attachee a une note. */
  image(noteId: number, imageId: number): Promise<{ data: Buffer; mime: string }>
  attach(a: { note: number; source: 'library' | 'model'; ref: string; caption: string }): Promise<Record<string, unknown>>
}

export const MAX_READS_PER_TURN = 25
export const MAX_SEARCHES_PER_TURN = 30
/** Images montrees par lecture de note (1 000 a 2 000 tokens chacune) : 3 par defaut, 6 au plus ; une image de plus de 2 Mo n'est pas envoyee. */
export const DEFAULT_IMAGES = 3
export const MAX_IMAGES = 6
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024
const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/
const KIND_LABEL: Record<string, string> = { mechanic: 'mecanique', art: 'artistique', tech: 'technique', tracking: 'suivi' }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const s = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')

export interface VaultImage { id: number; caption: string; title: string; source: string }
export interface VaultNote { id: number; kind: string; title: string; summary: string; aliases: string; locked: boolean; stale: boolean; body: string; keyFiles: string[]; staleFiles: string[]; images: VaultImage[] }
export function parseNotes(raw: unknown): VaultNote[] {
  const list = isObj(raw) && Array.isArray(raw.notes) ? raw.notes : []
  return list.slice(0, 20).flatMap((n) => {
    if (!isObj(n) || typeof n.id !== 'number' || !Number.isInteger(n.id)) return []
    const files = Array.isArray(n.key_files) ? n.key_files.filter(isObj).filter((f) => typeof f.path === 'string') : []
    return [{
      id: n.id, kind: s(n.kind, 12), title: s(n.title, 60), summary: s(n.summary, 160), aliases: s(n.aliases, 200), locked: n.locked === true, stale: n.stale === true, body: s(n.body, 2200),
      keyFiles: files.map((f) => s(f.path, 200)), staleFiles: files.filter((f) => f.stale === true).map((f) => s(f.path, 200)),
      images: (Array.isArray(n.images) ? n.images : []).flatMap((i) => (isObj(i) && typeof i.id === 'number' && Number.isInteger(i.id) ? [{ id: i.id, caption: s(i.caption, 120), title: s(i.title, 60), source: s(i.source, 10) }] : [])).slice(0, 12),
    }]
  })
}

export interface VaultToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  api?: VaultApi
  /** Dossier du projet (branche ouverte, ou copie de reference) : sert a verifier que les fichiers cles existent encore. */
  projectDir?: () => string | null
}

export interface VaultTurn { touched: Set<number>; wrote: Set<number>; missing: Map<number, string[]> }

export function vaultTools(st: VaultToolsState): { tools: ToolDef[]; turn: VaultTurn } {
  const turn: VaultTurn = { touched: new Set(), wrote: new Set(), missing: new Map() }
  let reads = 0
  let searches = 0
  const unavailable = () => text("Le contexte du projet n'est pas disponible sur ce Worker.", true)
  const brief = (n: VaultNote) => `- #${n.id} ${n.title} [${KIND_LABEL[n.kind] ?? n.kind}]${n.locked ? ' 🔒' : ''}${n.stale ? ' (a verifier)' : ''} — ${n.summary}`

  const search: ToolDef = {
    name: 'vault_search',
    description: "Cherche dans les notes du contexte du projet (mecaniques, art, technique, suivi) a partir de quelques mots : titres, mots-cles, resumes et textes. "
      + "A utiliser quand la liste des titres ne suffit pas, notamment si l'utilisateur parle de facon floue (« les coups enchaines »). Renvoie les notes (id, titre, resume) : lis ensuite la bonne avec vault_read.",
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      if (searches >= MAX_SEARCHES_PER_TURN) return text(`Limite atteinte : ${MAX_SEARCHES_PER_TURN} recherches par tour. Travaille avec ce que tu as deja.`, true)
      searches++
      let hits: VaultNote[]
      try { hits = parseNotes(await st.api.search({ query: s(args.query, 200) })) } catch (e) { return text(`Recherche impossible : ${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}`, true) }
      if (!hits.length) return text('Aucune note ne correspond. Essaie d\'autres mots (synonymes), ou cree la note si c\'est un nouveau sujet.')
      return text(`${hits.length} note(s) :\n${hits.map(brief).join('\n')}\n\nvault_read (id) pour lire celle qui sert a ta decision.`)
    },
  }

  const read: ToolDef = {
    name: 'vault_read',
    description: "Lit une note du contexte du projet : son texte et ses « fichiers cles ». A utiliser seulement si la note CHANGE ta decision (ne lis pas des notes « au cas ou » : 25 lectures par tour au plus). "
      + "Si la note a des images (map, style, personnages deja faits), tu les VOIS : regarde-les avant de creer quoi que ce soit qui doit leur ressembler. Une note peut etre perimee : lis toujours le vrai fichier avant de le modifier, jamais sur la foi de la note.",
    inputSchema: { type: 'object', properties: { id: { type: 'number', description: 'Identifiant (#id) de la liste des titres ou de vault_search.' }, images: { type: 'number', description: `Nombre d'images de la note a regarder (par defaut ${DEFAULT_IMAGES}, ${MAX_IMAGES} au plus ; 0 : texte seulement).` } }, required: ['id'] },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const id = typeof args.id === 'number' && Number.isInteger(args.id) ? args.id : typeof args.id === 'string' && /^\d{1,9}$/.test(args.id) ? Number(args.id) : null
      if (id === null) return text('Identifiant invalide : utilise le numero (#id) de la liste des titres.', true)
      if (reads >= MAX_READS_PER_TURN) return text(`Limite atteinte : ${MAX_READS_PER_TURN} lectures de notes par tour. Decide avec ce que tu as lu.`, true)
      reads++
      let n: VaultNote | undefined
      try { n = parseNotes(await st.api.search({ id }))[0] } catch (e) { return text(`Lecture impossible : ${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}`, true) }
      if (!n) return text('Note introuvable : cherche-la avec vault_search.', true)
      turn.touched.add(n.id)
      // les fichiers cles qui n'existent plus dans le projet : la note est marquee « a verifier »
      const dir = st.projectDir?.() ?? null
      const gone = dir && existsSync(dir) ? n.keyFiles.filter((f) => !existsSync(join(dir, f))) : []
      if (gone.length) turn.missing.set(n.id, gone)
      const files = n.keyFiles.length ? n.keyFiles.map((f) => `  - ${f}${gone.includes(f) || n.staleFiles.includes(f) ? ' (INTROUVABLE : a verifier)' : ''}`).join('\n') : '  (aucun pour l\'instant)'
      const wanted = typeof args.images === 'number' && Number.isFinite(args.images) ? Math.max(0, Math.min(MAX_IMAGES, Math.floor(args.images))) : DEFAULT_IMAGES
      const shown: { block: { type: 'image'; data: string; mimeType: string }; label: string }[] = []
      const skipped: string[] = []
      for (const im of n.images.slice(0, wanted)) {
        try {
          const f = await st.api.image(n.id, im.id)
          if (!IMAGE_MIME.test(f.mime) || f.data.length > MAX_IMAGE_BYTES) { skipped.push(`« ${im.caption || im.title} » (format ou taille non pris en charge)`); continue }
          shown.push({ block: { type: 'image', data: f.data.toString('base64'), mimeType: f.mime }, label: `${im.caption || im.title}${im.caption && im.title && im.caption !== im.title ? ` (${im.title})` : ''}` })
        } catch { skipped.push(`« ${im.caption || im.title} » (indisponible)`) }
      }
      const more = n.images.length - Math.min(n.images.length, wanted)
      const imgLine = n.images.length ? `\nImages (${n.images.length}) : ${shown.length ? `les ${shown.length} suivantes sont jointes dans l'ordre : ${shown.map((x, i) => `${i + 1}. ${x.label}`).join(' ; ')}.` : 'aucune jointe.'}${skipped.length ? ` Non jointes : ${skipped.join(', ')}.` : ''}${more > 0 ? ` ${more} autre(s) : relis avec images=${Math.min(MAX_IMAGES, n.images.length)}.` : ''}` : ''
      return {
        content: [
          { type: 'text', text: `#${n.id} ${n.title} [${KIND_LABEL[n.kind] ?? n.kind}]${n.locked ? ' — modifiee a la main : n\'y ajoute que des lignes datees' : ''}\nMots-cles : ${n.aliases || '-'}\nResume : ${n.summary}\n\n${n.body || '(note vide)'}\n\nFichiers cles :\n${files}${imgLine}\n\nCette note peut etre perimee : verifie dans le code avant de t'y fier.` },
          ...shown.map((x) => x.block),
        ],
      }
    },
  }

  const write: ToolDef = {
    name: 'vault_write',
    description: "Cree ou met a jour une note du contexte du projet. A faire quand l'utilisateur DECRIT ou DECIDE quelque chose sur son jeu (une mecanique, le style, un choix technique) : c'est la memoire des prochains chats. "
      + "Une note dit CE QUE FAIT le jeu et les DECISIONS, jamais l'historique de ton travail ni des details d'implementation (« j'ai descendu tel element de 3 studs », « corrige tel bug ») : ca ne sert a personne et coute des tokens a chaque chat. N'ecris PAS de note a la fin de chaque chat ; l'avancement (fait / en cours / a faire) passe par progress_update, pas ici. "
      + "Notes COURTES (2 000 caracteres au plus), titre parlant (« Combat : combos »), resume d'UNE ligne obligatoire (160 caracteres : c'est ce qu'on voit dans la liste des titres), mots-cles pour les retrouver. "
      + "kind : mechanic (une mecanique : regles, decisions), art, tech, tracking (suivi). Pour une note qui existe : `id` ; mode « replace » (mecanique et suivi : reecris la note a jour plutot que d'empiler) ou « append » (ajoute une ligne datee). "
      + "Les notes artistiques et techniques, et celles que l'utilisateur a modifiees a la main (🔒), ne recoivent QUE des lignes datees : ton texte y est ajoute en une ligne. Relie les notes entre elles avec [[Titre d'une autre note]] dans le texte (l'utilisateur voit le graphe de ces liens). Ne recopie pas du code ni de longs textes.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: "Identifiant d'une note existante (sinon, le titre sert a la retrouver)." },
        title: { type: 'string' }, kind: { type: 'string', enum: ['mechanic', 'art', 'tech', 'tracking'] },
        summary: { type: 'string', description: 'Une ligne (160 caracteres).' }, aliases: { type: 'string', description: 'Mots-cles separes par des virgules.' },
        body: { type: 'string' }, mode: { type: 'string', enum: ['replace', 'append'] },
      },
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const id = typeof args.id === 'number' && Number.isInteger(args.id) ? args.id : null
      if (id === null && !s(args.title, 60).trim()) return text('Donne `id` (note existante) ou `title`.', true)
      let body: Record<string, unknown>
      try {
        body = await st.api.write({ ...(id !== null ? { id } : {}), title: s(args.title, 60), kind: s(args.kind, 12), summary: s(args.summary, 200), aliases: s(args.aliases, 300), body: s(args.body, 2400), mode: s(args.mode, 10) })
      } catch (e) { return text(`Ecriture refusee : ${e instanceof Error ? e.message.slice(0, 240) : 'erreur'}`, true) }
      const n = isObj(body.note) ? body.note : null
      if (n && typeof n.id === 'number') { turn.touched.add(n.id); turn.wrote.add(n.id) }
      st.ctx.event('info', `Contexte du projet : « ${s(n?.title, 60)} » ${body.status === 'created' ? 'cree' : body.status === 'appended' ? 'complete' : 'mis a jour'}`)
      return text(`${s(body.message, 200)} Note #${typeof n?.id === 'number' ? n.id : '?'} « ${s(n?.title, 60)} ».`)
    },
  }
  const attach: ToolDef = {
    name: 'vault_attach',
    description: "Attache une image a une note du contexte du projet, comme REFERENCE visuelle : une image TRIEE de la bibliotheque d'images (library_search te donne son id) ou le rendu d'un modele VALIDE de la bibliotheque de modeles (model_search te donne son id). "
      + "A faire quand un element valide devient la reference d'un style, d'un personnage, d'une zone ou d'une map (par exemple le premier modele valide d'une famille d'objets : les suivants devront lui ressembler). Une note a 12 images au plus ; tu ne retires rien (l'utilisateur le fait). "
      + "Les images s'ajoutent meme aux notes que l'utilisateur a verrouillees. Une image deja attachee voit seulement sa legende mise a jour.",
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'number', description: 'Identifiant (#id) de la note.' },
        library_image: { type: 'string', description: "Identifiant d'une image triee de la bibliotheque." },
        model: { type: 'string', description: "Identifiant d'un modele valide de la bibliotheque de modeles." },
        caption: { type: 'string', description: 'Legende courte : ce que montre cette image (120 caracteres).' },
      },
      required: ['note'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const note = typeof args.note === 'number' && Number.isInteger(args.note) ? args.note : null
      const lib = typeof args.library_image === 'string' ? args.library_image.trim().toLowerCase() : ''
      const model = typeof args.model === 'string' ? args.model.trim().toLowerCase() : ''
      if (note === null) return text('Donne `note` : le numero (#id) de la note.', true)
      if (!!lib === !!model) return text('Donne exactement une source : `library_image` OU `model`.', true)
      let body: Record<string, unknown>
      try { body = await st.api.attach({ note, source: lib ? 'library' : 'model', ref: lib || model, caption: s(args.caption, 120) }) } catch (e) { return text(`Ajout refuse : ${e instanceof Error ? e.message.slice(0, 240) : 'erreur'}`, true) }
      turn.touched.add(note)
      st.ctx.event('info', `Contexte du projet : image attachee a la note #${note}`)
      return text(body.status === 'updated' ? `Cette image etait deja attachee a la note #${note} : legende mise a jour.` : `Image attachee a la note #${note}. Elle sera visible par tous les chats du projet (vault_read la montre).`)
    },
  }
  const progress: ToolDef = {
    name: 'progress_update',
    description: "Tient l'AVANCEMENT du projet : une liste de fonctionnalites, chacune faite (done), en cours (doing) ou a faire (todo). Tu la recois au debut de chaque chat. "
      + "Appelle-le seulement quand une fonctionnalite CHANGE de statut (tu commences quelque chose : doing ; c'est termine et valide : done ; l'utilisateur en prevoit une : todo ; abandonnee : remove). "
      + "Un element = un NOM COURT de fonctionnalite (« Combat : combos », « Boutique », « Interface : inventaire » ; 80 caracteres au plus), jamais un detail d'implementation, un bug corrige ou un compte rendu. "
      + "Un element existant est retrouve par son nom (majuscules et accents ignores) : reprends le meme nom pour changer son statut.",
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array', maxItems: 30,
          items: { type: 'object', properties: { name: { type: 'string', description: 'Nom court de la fonctionnalite (80 caracteres).' }, status: { type: 'string', enum: ['done', 'doing', 'todo', 'remove'] } }, required: ['name', 'status'] },
        },
      },
      required: ['items'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const items = (Array.isArray(args.items) ? args.items : []).filter(isObj).slice(0, 30).map((i) => ({ name: s(i.name, 160), status: s(i.status, 10) }))
      if (!items.length) return text('Donne `items` : une liste de { name, status }.', true)
      let body: Record<string, unknown>
      try { body = await st.api.progress(items) } catch (e) { return text(`Avancement refuse : ${e instanceof Error ? e.message.slice(0, 240) : 'erreur'}`, true) }
      const list = Array.isArray(body.items) ? body.items.filter(isObj) : []
      const label: Record<string, string> = { doing: 'En cours', todo: 'A faire', done: 'Fait' }
      st.ctx.event('info', `Avancement : ${items.map((i) => `${i.name} → ${label[i.status] ?? 'retire'}`).join(', ').slice(0, 200)}`)
      const out = ['doing', 'todo', 'done'].flatMap((k) => { const l = list.filter((i) => i.status === k).map((i) => s(i.name, 80)); return l.length ? [`${label[k]} : ${l.join(' ; ')}`] : [] })
      return text(`Avancement a jour :\n${out.join('\n') || '(vide)'}`)
    },
  }
  return { tools: [search, read, write, attach, progress], turn }
}

/** Le bloc de contexte automatique : les titres (stables) et les regles d'usage. */
export function vaultContext(v: { index: string; count: number; pinned?: string } | null): string {
  if (!v) return ''
  const rules = v.pinned ? `REGLES DU PROJET (notes epinglees par l'utilisateur : a respecter TOUJOURS, pour tout ce que tu fais dans ce projet) :\n${v.pinned}\n\n` : ''
  return `${rules}CONTEXTE DU PROJET, aussi appele « contexte v1 » (onglet « Contexte » du site : les NOTES, memoire partagee par tous les chats de ce projet ; ${v.count} note(s)) :
${v.index || "(aucune note pour l'instant)"}
- Quand on te parle d'une mecanique ou d'une fonctionnalite, regarde cette liste : l'utilisateur peut etre flou (« le systeme de combo »), le titre ou le resume te dit de quoi il s'agit. Lis la note (vault_read) SEULEMENT si elle change ta decision, vault_search si le titre ne suffit pas.
- Une mention « [3 images] » dans la liste : la note a des images (map, style, personnages deja faits) ; vault_read te les montre, regarde-les avant de creer quelque chose qui doit leur ressembler.
- Quand une image triee de la bibliotheque ou un modele valide devient la reference d'un style, d'une zone ou d'un personnage, attache-le a la note concernee avec vault_attach.
- Les notes peuvent etre perimees : lis toujours le vrai fichier avant de le modifier.
- Tiens le contexte a jour : quand l'utilisateur decrit ou decide quelque chose sur son jeu (mecanique, style, choix technique), cree ou complete la note avec vault_write (courte, resume d'une ligne). Art, technique et notes verrouillees : lignes datees seulement.
- Les notes disent ce que fait le jeu et ce qui a ete decide, PAS l'historique de ton travail : aucun detail d'implementation (« deplace de 3 studs », « bug corrige dans tel fichier »), aucune note de fin de chat.
- AVANCEMENT : une simple liste fait / en cours / a faire (tu la recois au debut du chat). Quand une fonctionnalite change de statut, mets-la a jour avec progress_update (nom court de fonctionnalite, rien d'autre).
- Relie les notes entre elles : ecris [[Titre d'une autre note]] dans le texte (une note d'economie qui parle de combat cite [[Combat : combos]]) ; l'utilisateur voit le graphe de ces liens.
`
}
