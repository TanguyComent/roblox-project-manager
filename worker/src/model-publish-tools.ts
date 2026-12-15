// Outils « modeles 3D » de l'IA d'un chat qui touchent la bibliotheque de l'utilisateur et Roblox (voir tools.ts) :
//   model_search   chercher parmi les modeles de l'utilisateur (bibliotheque et brouillons de ses chats) ;
//   model_get      recuperer un modele : son script Blender, ses os, ses animations et leur etat sur Roblox (pour lui AJOUTER une animation sans refaire le maillage) ;
//   model_publish  importer sur Roblox le maillage (rigge ou non) et/ou des animations : le Host publie (la cle Roblox ne va jamais au Worker) et renvoie les references.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { baseColorImage, imageMime } from './glb-texture.ts'
import type { JobContext } from './jobs.ts'
import { ModelSync, isSlug, slugOfModel } from './models.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

/** Ce que le Worker demande au Host (voir upload.ts) ; remplacable en test. */
export interface ModelsApi {
  search(q: { query?: string; id?: string }): Promise<Record<string, unknown>>
  publish(req: { modelId: string; mesh: boolean; animations: string[]; textures?: string[] }): Promise<Record<string, unknown>>
  /** GLB d'un modele (pour repartir de lui dans l'atelier). */
  /** Fichier d'un modele : son GLB, ou (kind = blend) le fichier .blend dont il est construit. */
  file?(id: string, kind?: 'glb' | 'blend'): Promise<Buffer>
  /** Ajoute (ou remplace a nom egal) une variante de texture d'un modele. */
  addTexture?(req: { modelId: string; name: string; data: string }): Promise<Record<string, unknown>>
}

export interface ModelPublishState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  api?: ModelsApi
  sync?: ModelSync
  /** Dossier de travail : model_get y depose le modele (_library/), model_texture y lit la texture. */
  atelier?: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const s = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
const REF = /^rbxassetid:\/\/\d{1,20}$/
const ID = /^[0-9a-f]{32}$/
/** Chemin relatif simple dans l'atelier (lettres, chiffres, espaces, tirets, points, parentheses). */
const SAFE_REL = /^[A-Za-z0-9_ ()-][A-Za-z0-9_ ().-]{0,100}(\/[A-Za-z0-9_ ()-][A-Za-z0-9_ ().-]{0,100}){0,3}$/
/** Dossier de l'atelier ou model_get depose les modeles de la bibliotheque (et leur texture). */
export const LIBRARY_DIR = '_library'

interface Asset { status: string; reference: string | null; error: string | null }
export interface ModelEntry {
  id: string; slug: string; title: string; description: string; tags: string[]; inLibrary: boolean; rigged: boolean; bones: string[]; triangles: number
  mesh: Asset | null
  animations: (Asset & { name: string; duration: number })[]
  textures: (Asset & { name: string })[]
  script: string | null
  /** Construit a partir d'un fichier .blend (rig d'animation par exemple) : model_get le depose dans l'atelier. */
  blend: boolean
  /** Modification proposee d'un modele de la bibliotheque, en attente de validation (identifiant du modele vise). */
  proposalOf: string | null
}

const asset = (v: unknown): Asset => {
  const o = isObj(v) ? v : {}
  return { status: s(o.status, 20) || 'unpublished', reference: typeof o.reference === 'string' && REF.test(o.reference) ? o.reference : null, error: s(o.error, 200) || null }
}

/** Lit la reponse du Host : tout ce qui est mal forme est ignore. */
export function parseModels(raw: unknown): ModelEntry[] {
  const list = isObj(raw) && Array.isArray(raw.models) ? raw.models : []
  const out: ModelEntry[] = []
  for (const m of list.slice(0, 30)) {
    if (!isObj(m) || typeof m.id !== 'string' || !ID.test(m.id)) continue
    const strs = (v: unknown, n: number, l: number) => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string').slice(0, n).map((t) => t.slice(0, l)) : [])
    out.push({
      id: m.id, slug: slugOfModel(m.id), title: s(m.title, 60), description: s(m.description, 300), tags: strs(m.tags, 8, 30), inLibrary: m.in_library === true,
      rigged: m.rigged === true, bones: strs(m.bones, 60, 40), triangles: typeof m.triangles === 'number' ? m.triangles : 0,
      mesh: isObj(m.mesh) ? asset(m.mesh) : null,
      animations: (Array.isArray(m.animations) ? m.animations : []).flatMap((a) => (isObj(a) && typeof a.name === 'string' ? [{ ...asset(a), name: a.name.slice(0, 40), duration: typeof a.duration === 'number' ? a.duration : 0 }] : [])).slice(0, 12),
      textures: (Array.isArray(m.textures) ? m.textures : []).flatMap((a) => (isObj(a) && typeof a.name === 'string' ? [{ ...asset(a), name: a.name.slice(0, 40) }] : [])).slice(0, 20),
      script: typeof m.script === 'string' ? m.script.slice(0, 60_000) : null,
      blend: m.blend === true, proposalOf: typeof m.proposal_of === 'string' && ID.test(m.proposal_of) ? m.proposal_of : null,
    })
  }
  return out
}

const state = (a: Asset | null) => (!a ? 'sans fichier pour Roblox' : a.status === 'published' && a.reference ? `importe : ${a.reference}` : a.status === 'publishing' ? 'import en cours (moderation Roblox)' : a.status === 'failed' ? `import echoue : ${a.error ?? 'erreur'}` : 'pas encore importe sur Roblox')

const line = (m: ModelEntry) => `- ${m.title || '(sans titre)'} [id ${m.id}] ${m.inLibrary ? '' : m.proposalOf ? `(modification de ${m.proposalOf} en attente de validation) ` : '(brouillon d\'un chat, pas encore valide) '}: ${m.description || '-'}\n    ${m.rigged ? `rigge (${m.bones.length} os)` : 'sans squelette'} · ${m.triangles} triangles · maillage : ${state(m.mesh)}\n    animations : ${m.animations.length ? m.animations.map((a) => `${a.name} (${a.duration} s, ${state(a)})`).join(' ; ') : 'aucune'}${m.textures.length ? `
    variantes de texture : ${m.textures.map((t) => `${t.name} (${state(t)})`).join(' ; ')}` : ''}`

export function modelPublishTools(st: ModelPublishState): ToolDef[] {
  const unavailable = () => text("Les modeles de l'utilisateur ne sont pas disponibles sur ce Worker.", true)

  const search: ToolDef = {
    name: 'model_search',
    description: "Cherche parmi les modeles 3D de l'utilisateur (sa bibliotheque et les brouillons de ses chats) : titre, squelette, animations, et si le maillage et chaque animation sont deja importes sur Roblox. "
      + "A utiliser quand on te parle d'un modele existant (ajouter une animation, l'importer sur Roblox...). `query` : quelques mots ; sans rien, liste les modeles recents.",
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      let hits: ModelEntry[]
      try { hits = parseModels(await st.api.search({ query: s(args.query, 200) })) } catch (e) { return text(`Recherche impossible : ${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}`, true) }
      if (!hits.length) return text('Aucun modele trouve.')
      return text(`${hits.length} modele(s) :\n${hits.map(line).join('\n')}\n\nmodel_get (id) recupere le script et les details d'un modele ; model_publish l'importe sur Roblox.`)
    },
  }

  const get: ToolDef = {
    name: 'model_get',
    description: "Recupere un modele 3D de l'utilisateur : ses os, ses animations, son etat sur Roblox et SON SCRIPT BLENDER. "
      + "Pour AJOUTER une animation a un modele existant (sans refaire ni reimporter le maillage) : appelle model_get, puis model_build avec CE script complete par la nouvelle animation, en reprenant le `name` indique (les anciennes animations deja importees sur Roblox sont conservees telles quelles), "
      + "puis montre le resultat avec un bloc rpm-model. Pour changer le maillage lui-meme, garde les memes noms de pieces (le squelette doit rester identique). "
      + "Tu peux modifier N'IMPORTE QUEL modele de la bibliotheque : la modification est PROPOSEE a l'utilisateur, qui la valide dans le chat ; tant qu'elle n'est pas validee, le modele de la bibliotheque ne change pas et ses nouvelles animations ne s'importent pas sur Roblox.",
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Identifiant renvoye par model_search.' } }, required: ['id'] },
    async run(args): Promise<ToolResult> {
      if (!st.api) return unavailable()
      const id = typeof args.id === 'string' ? args.id.trim().toLowerCase() : ''
      if (!ID.test(id)) return text('Identifiant invalide : utilise celui renvoye par model_search.', true)
      let m: ModelEntry | undefined
      try { m = parseModels(await st.api.search({ id }))[0] } catch (e) { return text(`Recuperation impossible : ${e instanceof Error ? e.message.slice(0, 160) : 'erreur'}`, true) }
      if (!m) return text('Modele introuvable.', true)
      st.sync?.register(m.slug, m.id)
      // le fichier du modele (et sa texture) dans l'atelier : base de model_build, image a regarder ou a decliner
      let files = ''
      if (st.atelier && st.api.file) {
        try {
          const glb = await st.api.file(m.id)
          const dir = join(st.atelier, LIBRARY_DIR)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, `${m.slug}.glb`), glb)
          if (m.blend) {
            writeFileSync(join(dir, `${m.slug}.blend`), await st.api.file(m.id, 'blend'))
            files = `\nFichier source : ${LIBRARY_DIR}/${m.slug}.blend (rig et controleurs compris) : c'est LA base de model_build pour ce modele (base = ${LIBRARY_DIR}/${m.slug}.blend), avec son script ci-dessous complete.`
          } else files = `\nFichier du modele : ${LIBRARY_DIR}/${m.slug}.glb (utilisable comme base de model_build).`
          const tex = baseColorImage(glb)
          if (tex.image) {
            const rel = `${LIBRARY_DIR}/${m.slug}.texture.${tex.image.mime === 'image/png' ? 'png' : 'jpg'}`
            writeFileSync(join(st.atelier, rel), tex.image.data)
            files += `\nSa texture (originale) : ${rel} (ouvre-la avec Read pour la voir). Pour en faire une VARIANTE (autre couleur...), voir model_texture.`
          } else if (tex.count > 1) files += `\nIl utilise ${tex.count} images de couleur : pas de variantes de texture possibles.`
          else files += "\nIl n'a pas de texture (couleurs de materiaux seulement)."
        } catch (e) { files = `\n(Fichier du modele indisponible : ${e instanceof Error ? e.message.slice(0, 120) : 'erreur'})` }
      }
      const script = m.script ? `\nScript Blender du modele :\n\`\`\`python\n${m.script}\n\`\`\`` : `\n(Ce modele n'a pas de script : il n'a pas ete construit par une IA. Pour le modifier, le rigger ou l'animer, pars de son fichier : model_build avec base = ${LIBRARY_DIR}/${m.slug}.glb.)`
      return text(`${line(m)}\nOs : ${m.bones.join(', ') || '-'}${files}\nPour le modifier ou lui ajouter une animation : model_build avec name = « ${m.slug} »${m.blend ? ` et base = ${LIBRARY_DIR}/${m.slug}.blend` : ''}, puis montre-le avec un bloc rpm-model : ${m.inLibrary ? "c'est une MODIFICATION PROPOSEE, que l'utilisateur valide (ou non) dans le chat ; le modele de sa bibliotheque ne change qu'apres sa validation, et les nouvelles animations ne peuvent etre importees sur Roblox qu'ensuite" : 'cela met a jour ce brouillon'}.${script}`)
    },
  }

  const texture: ToolDef = {
    name: 'model_texture',
    description: "Ajoute une VARIANTE DE TEXTURE a un modele de la bibliotheque (meme maillage, memes UV, autre image : « bleu », « rouille »...) SANS creer de nouveau modele. "
      + "L'utilisateur la compare a l'originale dans la fenetre du modele (liste « Texture » de la visionneuse), l'importe sur Roblox ou la supprime. Une variante du meme nom est remplacee. "
      + "Marche a suivre : model_get (id) depose le modele et sa texture dans _library/ ; puis model_build avec base = _library/<slug>.glb et un NOUVEAU name (ex. <slug>-bleu, jamais le slug du modele : ce serait le remplacer) "
      + "et un script qui modifie l'image de la texture (numpy, voir la competence 3D) ; regarde les rendus ; puis model_texture avec `id`, `name` (nom de la variante) et `from` = le fichier construit (_models/<name>.glb : sa texture est extraite). "
      + "`from` peut aussi etre une image PNG ou JPEG de l'atelier, de la meme taille que l'originale. Ne montre PAS ce modele intermediaire avec un bloc rpm-model (il entrerait dans la bibliotheque) : dis a l'utilisateur d'ouvrir le modele pour voir la variante. "
      + "Seuls les modeles a UNE texture sont geres.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Identifiant du modele de la bibliotheque (model_search / model_get).' },
        name: { type: 'string', description: 'Nom de la variante, court et parlant (ex. bleu, rouille, hiver).' },
        from: { type: 'string', description: "Fichier de l'atelier : _models/<name>.glb (modele construit avec la nouvelle texture) ou une image .png / .jpg." },
      },
      required: ['id', 'name', 'from'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api?.addTexture || !st.atelier) return unavailable()
      const id = typeof args.id === 'string' ? args.id.trim().toLowerCase() : ''
      if (!ID.test(id)) return text('Identifiant invalide : utilise celui renvoye par model_search.', true)
      const name = s(args.name, 40).trim()
      if (!name) return text('Donne un nom a la variante (ex. bleu).', true)
      const from = typeof args.from === 'string' ? args.from.trim().split('\\').join('/') : ''
      if (!SAFE_REL.test(from) || from.split('/').some((p) => p === '..' || p.startsWith('.'))) return text("`from` invalide : un fichier de l'atelier (_models/<name>.glb, ou une image .png / .jpg).", true)
      const abs = join(st.atelier, from)
      if (!existsSync(abs)) return text(`Fichier introuvable dans l'atelier : ${from}.`, true)
      const raw = readFileSync(abs)
      let data: Buffer
      if (/\.glb$/i.test(from)) {
        const tex = baseColorImage(raw)
        if (!tex.image) return text(tex.count > 1 ? `Ce fichier utilise ${tex.count} images de couleur : impossible de savoir laquelle est la texture.` : "Ce fichier n'a pas de texture embarquee (PNG ou JPEG) : verifie que ton script modifie l'image et que le modele est bien exporte avec elle.", true)
        data = tex.image.data
      } else {
        if (!imageMime(raw)) return text('Ce fichier n\'est pas une image PNG ou JPEG.', true)
        data = raw
      }
      let r: Record<string, unknown>
      try { r = await st.api.addTexture({ modelId: id, name, data: data.toString('base64') }) } catch (e) { return text(`Ajout impossible : ${e instanceof Error ? e.message.slice(0, 240) : 'erreur'}`, true) }
      st.ctx.event('info', `Texture « ${name} » ${r.replaced ? 'remplacee' : 'ajoutee'}`)
      const warn = typeof r.warning === 'string' ? `\nATTENTION : ${r.warning.slice(0, 200)}` : ''
      return text(`Variante « ${s(r.name, 40) || name} » ${r.replaced ? 'remplacee' : 'ajoutee'} (${Number(r.width) || '?'}x${Number(r.height) || '?'}).${warn}\nDis a l'utilisateur d'ouvrir le modele (bibliotheque de modeles, ou bouton Agrandir) et de choisir « Texture : ${name} » dans la visionneuse ; il peut l'importer sur Roblox depuis la fenetre, ou te le demander (model_publish avec textures).`)
    },
  }

  const publish: ToolDef = {
    name: 'model_publish',
    description: "Importe sur Roblox (via le compte et le groupe du projet de ce chat) le MAILLAGE d'un modele 3D (avec son squelette s'il est rigge) et/ou ses ANIMATIONS : une animation est un asset a part, avec son propre identifiant. "
      + "Donne `name` (modele construit dans ce chat avec model_build : il est envoye au Host s'il ne l'est pas deja) OU `id` (modele de la bibliotheque, via model_search). `mesh` : importe le maillage (par defaut oui) ; `animations` : noms des animations a importer, ou [\"*\"] pour toutes (par defaut aucune). "
      + "Un maillage ou une animation deja importe n'est jamais renvoye. Tu recois les references rbxassetid://... : le maillage est un Model (InsertService:LoadAsset), une animation va dans la propriete AnimationId d'une Animation chargee sur un Animator ou AnimationController. "
      + "Si Roblox est encore en moderation, ou si l'utilisateur doit confirmer l'import, dis-le clairement.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "Nom (model_build) d'un modele de cet atelier." }, id: { type: 'string', description: "Identifiant d'un modele de la bibliotheque." },
        mesh: { type: 'boolean' }, animations: { type: 'array', items: { type: 'string' } },
        textures: { type: 'array', items: { type: 'string' }, description: 'Noms de variantes de texture a importer (assets Image, a mettre dans TextureID ou SurfaceAppearance.ColorMap).' },
      },
    },
    async run(args, signal): Promise<ToolResult> {
      if (!st.api) return unavailable()
      let id = typeof args.id === 'string' ? args.id.trim().toLowerCase() : ''
      const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      if (!id && !name) return text('Indique `name` (modele construit dans ce chat) ou `id` (modele de la bibliotheque).', true)
      let uploaded = ''
      if (name) {
        if (!isSlug(name)) return text('Nom invalide.', true)
        if (!st.sync) return unavailable()
        try {
          const r = await st.sync.sync(name, null)
          id = r.id
          if (r.animations.length) uploaded = `\nEnvoi au Host : ${r.animations.map((a) => `${a.name} (${a.status})`).join(', ')}`
        } catch (e) { return text(`Envoi du modele impossible : ${e instanceof Error ? e.message.slice(0, 200) : 'erreur'}`, true) }
      }
      if (!ID.test(id)) return text('Identifiant invalide.', true)
      const animations = Array.isArray(args.animations) ? args.animations.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, 40)).filter(Boolean).slice(0, 12) : []
      const textures = Array.isArray(args.textures) ? args.textures.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, 40)).filter(Boolean).slice(0, 20) : []
      const mesh = typeof args.mesh === 'boolean' ? args.mesh : !textures.length
      if (!mesh && !animations.length && !textures.length) return text('Rien a importer : demande le maillage (mesh), des animations et/ou des textures.', true)
      let results: { kind: string; name: string; status: string; reference: string | null; error: string | null }[]
      try {
        const body = await st.api.publish({ modelId: id, mesh, animations, ...(textures.length ? { textures } : {}) })
        results = (Array.isArray(body.results) ? body.results : []).flatMap((r) => (isObj(r) ? [{ kind: s(r.kind, 12), name: s(r.name, 40), status: s(r.status, 24), reference: typeof r.reference === 'string' && REF.test(r.reference) ? r.reference : null, error: s(r.error, 200) || null }] : []))
      } catch (e) { return text(`Import impossible : ${e instanceof Error ? e.message.slice(0, 240) : 'erreur'}`, true) }
      if (signal.aborted) return text('Annule.', true)
      st.ctx.event('info', `Import Roblox : ${results.filter((r) => r.status === 'published').length}/${results.length} publie(s)`)
      const lines = results.map((r) => `- ${r.kind === 'mesh' ? 'maillage' : r.kind === 'texture' ? `texture « ${r.name} » (asset Image)` : `animation « ${r.name} »`} : ${r.status === 'published' ? `importe → ${r.reference}` : r.status === 'publishing' ? 'en cours de moderation chez Roblox (rappelle model_publish plus tard)' : r.status === 'needs-confirmation' ? "a confirmer par l'utilisateur dans la bibliotheque de modeles" : `ECHEC : ${r.error ?? 'erreur'}`}`)
      return text(`${lines.join('\n')}${uploaded}\nIndique a l'utilisateur ce qui a ete importe, les references, et ce qui reste a faire.`)
    },
  }
  return [search, get, publish, texture]
}
