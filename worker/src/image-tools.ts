// Outils « images generees » donnes a l'IA d'un chat (voir tools.ts), via Codex (voir codex.ts) :
//   image_generate   cree 1 a 4 images a partir d'une description ; elles sont envoyees au Host (affichees sous la reponse, l'utilisateur peut les agrandir, les ajouter a sa
//                    bibliotheque d'images ou les valider) et l'IA les VOIT. Pour les interfaces : l'image est aussi copiee dans l'atelier (`_library/`), l'apercu l'affiche ;
//   image_reference  liste les images que l'utilisateur a VALIDEES dans ce chat, et en recupere une (copiee dans l'atelier `_images/`, tu la vois) : par exemple pour
//                    construire un modele 3D d'apres l'image validee.
// Seul l'utilisateur ajoute une image a sa bibliotheque ou la valide : l'IA ne peut ni l'un ni l'autre.
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { MAX_IMAGE_BYTES, MAX_REFERENCES, CodexError, generateImage, type CodexCli, type Generated } from './codex.ts'
import { JobCancelled, type JobContext } from './jobs.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const MAX_IMAGES_PER_CALL = 4
export const MAX_IMAGES_PER_TURN = 24
export const MAX_PROMPT_CHARS = 1500
const EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }
const ID = /^[0-9a-f]{32}$/

export interface ImageApi {
  /** Envoie les images generees au Host ; renvoie leurs identifiants. */
  upload(prompt: string, images: Buffer[]): Promise<{ id: string; width: number; height: number }[]>
  /** Images validees par l'utilisateur dans ce chat. */
  listApproved(): Promise<{ id: string; prompt: string; width: number; height: number }[]>
  download(id: string): Promise<{ data: Buffer; mime: string }>
}

export interface ImageToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'> & { imageApi?: ImageApi }
  /** Dossier de l'atelier de ce chat. */
  atelier: string
  codex?: CodexCli
  /** Compte Codex choisi sur le site. */
  account?: { home: string; env: NodeJS.ProcessEnv }
  /** Appele avant chaque generation (elle consomme les limites du compte Codex). */
  onGenerate?: () => void
  /** Remplacable en test. */
  generate?: (o: { prompt: string; transparent: boolean; references: string[]; signal: AbortSignal }) => Promise<Generated>
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0)

/** Associe `rbxlib://<id>` a un fichier du dossier `_library/` : l'apercu d'interface (preview.mjs --images) l'affiche. */
function remember(libDir: string, id: string, file: string) {
  const f = join(libDir, 'index.json')
  let index: Record<string, string> = {}
  try { const j = JSON.parse(readFileSync(f, 'utf8')); if (isObj(j)) for (const [k, v] of Object.entries(j)) if (typeof v === 'string') index[k] = v } catch { index = {} }
  index[`rbxlib://${id}`] = file
  writeFileSync(f, JSON.stringify(index, null, 1))
}

/** Un fichier d'image de l'atelier (chemin relatif, sans sortir du dossier, sans lien symbolique vers l'exterieur), pour servir de reference. */
export function atelierImage(atelier: string, rel: string): { path: string } | { error: string } {
  if (!rel || isAbsolute(rel) || /[\u0000-\u001f]/.test(rel)) return { error: `chemin invalide « ${rel.slice(0, 60)} » (attendu : relatif a l'atelier, ex. _uploads/maquette.png)` }
  const full = resolve(atelier, rel)
  const inside = (p: string, base: string) => { const r = relative(base, p); return r !== '' && !r.startsWith('..') && !isAbsolute(r) }
  if (!inside(full, resolve(atelier))) return { error: `« ${rel.slice(0, 60)} » est hors de l'atelier` }
  if (!/\.(png|jpe?g|webp)$/i.test(full)) return { error: `« ${rel.slice(0, 60)} » n'est pas une image PNG, JPEG ou WebP` }
  try {
    const real = realpathSync(full)
    if (!inside(real, realpathSync(atelier))) return { error: `« ${rel.slice(0, 60)} » sort de l'atelier` }
    const st = statSync(real)
    if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return { error: `« ${rel.slice(0, 60)} » est introuvable ou trop gros` }
    return { path: real }
  } catch { return { error: `« ${rel.slice(0, 60)} » est introuvable dans l'atelier` } }
}

export function imageTools(s: ImageToolsState): ToolDef[] {
  let made = 0
  const api = () => s.ctx.imageApi
  const unavailable = () => text("La generation d'images n'est pas disponible sur ce Worker.", true)
  const save = (id: string, mime: string, data: Buffer) => {
    const imgDir = join(s.atelier, '_images')
    mkdirSync(imgDir, { recursive: true })
    const file = `${id}${EXT[mime] ?? '.png'}`
    writeFileSync(join(imgDir, file), data)
    return `_images/${file}`
  }

  const generate: ToolDef = {
    name: 'image_generate',
    description: "Cree des images avec Codex (generateur d'images d'OpenAI) et te les montre ; l'utilisateur les voit aussi sous ta reponse, peut les agrandir, les ajouter a sa bibliotheque d'images ou les valider. "
      + "A utiliser quand une interface a besoin d'une illustration, d'une icone ou d'un fond que la bibliotheque n'a pas (cherche D'ABORD avec library_search), ou quand l'utilisateur te demande une image, un concept visuel, ou une image de reference avant de construire un modele 3D. "
      + "Utilise-le LIBREMENT, sans demander l'accord de l'utilisateur (son abonnement couvre la generation) ; une generation prend environ une minute (1 a 4 images par appel, ${MAX_IMAGES_PER_TURN} par reponse). Decris precisement : sujet, style (cartoon, flat, pixel-art...), cadrage, couleurs, fond (`transparent` pour une icone ou un sprite), SANS texte dans l'image (le texte genere est peu fiable). "
      + "Pour un jeu Roblox : mets le sujet seul, bien centre, sur fond transparent ou uni. Pour un modele 3D : une vue de trois quarts, ou de face et de profil, fond uni. "
      + "`reference_files` : images de l'atelier (ex. _uploads/maquette.png, _images/<id>.png) dont il faut reprendre le style ou le sujet ; `reference_ids` : images deja generees dans ce chat. "
      + "Reponds ensuite en quelques mots ; ne decris pas l'image en detail, l'utilisateur la voit. Pour les INTERFACES : chaque image est copiee dans l'atelier (_library/) avec une reference PROVISOIRE (rbxlib://<id>) que l'apercu affiche ; library_publish la publie sur Roblox a l'integration dans le projet (elle est ajoutee d'office a la bibliotheque) : n'ecris jamais de rbxassetid:// toi-meme.",
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: `Description de l'image (${MAX_PROMPT_CHARS} caracteres au plus). Anglais ou francais.` },
        count: { type: 'integer', minimum: 1, maximum: MAX_IMAGES_PER_CALL, description: 'Nombre d\'images distinctes (variantes), 1 par defaut.' },
        transparent: { type: 'boolean', description: 'Fond transparent (icones, sprites, objets isoles).' },
        reference_files: { type: 'array', items: { type: 'string' }, description: `Images de l'atelier a prendre pour reference (${MAX_REFERENCES} au plus, avec reference_ids).` },
        reference_ids: { type: 'array', items: { type: 'string' }, description: 'Identifiants d\'images generees dans ce chat (voir image_reference).' },
      },
      required: ['prompt'],
    },
    async run(args, signal): Promise<ToolResult> {
      const imageApi = api()
      if (!imageApi) return unavailable()
      const prompt = typeof args.prompt === 'string' ? args.prompt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim() : ''
      if (!prompt) return text('Description vide.', true)
      if (prompt.length > MAX_PROMPT_CHARS) return text(`Description trop longue (${MAX_PROMPT_CHARS} caracteres au plus) : resume-la.`, true)
      const count = args.count === undefined ? 1 : Number(args.count)
      if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES_PER_CALL) return text(`count : entre 1 et ${MAX_IMAGES_PER_CALL}.`, true)
      if (made + count > MAX_IMAGES_PER_TURN) return text(`Limite atteinte : ${MAX_IMAGES_PER_TURN} images par reponse (${made} deja creees). Montre ce que tu as et laisse l'utilisateur choisir.`, true)
      const files = Array.isArray(args.reference_files) ? args.reference_files.filter((x): x is string => typeof x === 'string') : []
      const ids = Array.isArray(args.reference_ids) ? args.reference_ids.filter((x): x is string => typeof x === 'string') : []
      if (files.length + ids.length > MAX_REFERENCES) return text(`References : ${MAX_REFERENCES} au plus.`, true)
      const references: string[] = []
      for (const f of files) { const r = atelierImage(s.atelier, f.trim()); if ('error' in r) return text(`Reference refusee : ${r.error}.`, true); references.push(r.path) }
      for (const id of ids) {
        if (!ID.test(id)) return text(`Identifiant d'image invalide : « ${id.slice(0, 40)} ».`, true)
        try { const d = await imageApi.download(id); references.push(join(s.atelier, save(id, d.mime, d.data))) } catch (e) { return text(`Reference introuvable (${id.slice(0, 8)}…) : ${e instanceof Error ? e.message.slice(0, 120) : 'erreur'}.`, true) }
      }
      const transparent = args.transparent === true
      made += count
      s.onGenerate?.()
      s.ctx.event('info', `Codex genere ${count} image${count > 1 ? 's' : ''}…`)
      const one = (i: number) => (s.generate ?? ((o) => generateImage({ ...o, cli: s.codex, home: s.account?.home, env: s.account?.env })))({
        prompt: count > 1 ? `${prompt}\n(Variation ${i + 1} of ${count}: make it clearly different from the others while keeping the same brief.)` : prompt,
        transparent, references, signal,
      })
      const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => one(i)))
      if (signal.aborted || settled.some((r) => r.status === 'rejected' && r.reason instanceof JobCancelled)) return text('Annule.', true)
      const done = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      const errors = settled.flatMap((r) => (r.status === 'rejected' ? [r.reason instanceof CodexError ? r.reason.message : `erreur inattendue : ${r.reason instanceof Error ? r.reason.message.slice(0, 160) : 'inconnue'}`] : []))
      made -= count - done.length // une generation ratee ne compte pas dans la limite
      if (!done.length) return text(`Generation impossible : ${[...new Set(errors)].join(' | ')}`, true)
      let sent: { id: string; width: number; height: number }[]
      try { sent = await imageApi.upload(prompt, done.map((d) => d.data)) } catch (e) { return text(`Les images sont generees mais n'ont pas pu etre envoyees au Host : ${e instanceof Error ? e.message.slice(0, 200) : 'erreur'}.`, true) }
      const lines: string[] = []
      const libDir = join(s.atelier, '_library')
      sent.forEach((r, i) => {
        const d = done[i]
        if (!d || !ID.test(r.id)) return
        const file = save(r.id, d.mime, d.data)
        mkdirSync(libDir, { recursive: true })
        const libFile = `gen-${r.id.slice(0, 8)}${EXT[d.mime] ?? '.png'}`
        writeFileSync(join(libDir, libFile), d.data)
        remember(libDir, r.id, libFile)
        lines.push(`- image ${i + 1} : id ${r.id}${r.width ? ` (${r.width}x${r.height})` : ''} · fichier ${file} · reference provisoire pour une interface : rbxlib://${r.id}`)
      })
      s.ctx.event('info', `${done.length} image${done.length > 1 ? 's' : ''} generee${done.length > 1 ? 's' : ''}`)
      return {
        content: [
          { type: 'text', text: `${done.length} image(s) generee(s) par Codex et montree(s) a l'utilisateur sous ta reponse :\n${lines.join('\n')}${errors.length ? `\n${errors.length} generation(s) en echec : ${[...new Set(errors)].join(' | ')}` : ''}\n`
            + "Regarde-les et sers-t'en DIRECTEMENT (fichier _images/<id> de l'atelier : par exemple comme reference d'un modele 3D avec model_build), sans attendre de validation ; s'il y en a plusieurs, choisis la meilleure. L'utilisateur peut aussi les ajouter a sa bibliotheque ou en valider une comme reference (image_reference les liste) : s'il le fait, suis son choix." },
          ...done.map((d) => ({ type: 'image' as const, data: d.data.toString('base64'), mimeType: d.mime })),
        ],
      }
    },
  }

  const reference: ToolDef = {
    name: 'image_reference',
    description: "Images que l'UTILISATEUR a validees dans ce chat (bouton « Valider comme reference », ou ajout a sa bibliotheque). Sans `id` : liste (id et description). Avec `id` (une image validee, ou n'importe quelle image generee dans ce chat) : copie l'image dans l'atelier (_images/<id>.png) et te la montre. "
      + "A utiliser quand l'utilisateur te demande de construire quelque chose D'APRES une image qu'il a validee, typiquement un modele 3D (model_build) : regarde l'image, repere les parties, proportions, couleurs et le style, puis modelise-les. Si l'utilisateur en a valide une, c'est elle qu'il faut suivre ; sinon, prends l'image generee qui convient le mieux, sans attendre.",
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Identifiant d\'une image validee (optionnel).' } } },
    async run(args): Promise<ToolResult> {
      const imageApi = api()
      if (!imageApi) return unavailable()
      const id = typeof args.id === 'string' ? args.id.trim().toLowerCase() : ''
      try {
        const list = (await imageApi.listApproved()).filter((x) => ID.test(x.id))
        if (!id) {
          if (!list.length) return text("Aucune image n'a ete validee par l'utilisateur dans ce chat : sers-toi directement des images generees (image_reference avec leur id, ou leur fichier _images/), ou genere-en avec image_generate.")
          return text(`${list.length} image(s) validee(s) :\n${list.map((x) => `- ${x.id}${x.width ? ` (${x.width}x${x.height})` : ''} : ${x.prompt.slice(0, 160)}`).join('\n')}\nRecupere-en une avec image_reference(id).`)
        }
        if (!ID.test(id)) return text('Identifiant invalide.', true)
        const info = list.find((x) => x.id === id)
        const d = await imageApi.download(id)
        const file = save(id, d.mime, d.data)
        return { content: [{ type: 'text', text: `Image ${info ? 'validee par l\'utilisateur' : 'generee'} ${id}${info ? ` : « ${info.prompt.slice(0, 300)} »` : ''}. Copiee dans l'atelier : ${file}. Voici l'image : prends-la pour reference.` }, { type: 'image', data: d.data.toString('base64'), mimeType: d.mime }] }
      } catch (e) { return text(`Recuperation impossible : ${e instanceof Error ? e.message.slice(0, 200) : 'erreur'}`, true) }
    },
  }

  return [generate, reference]
}
