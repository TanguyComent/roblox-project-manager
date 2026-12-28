// Modeles 3D d'un chat : l'IA les construit avec l'outil `model_build` (Blender ou Sculta), les montre avec un bloc ```rpm-model```, et le Worker les envoie au Host,
// qui les range dans la bibliotheque de modeles de l'utilisateur et les affiche dans le chat (visionneuse 3D).
//
// Un modele, c'est deux choses : un MAILLAGE (rigge ou non : un FBX pour Roblox + un GLB pour la visionneuse) et des ANIMATIONS (un FBX par animation : meme maillage et meme squelette,
// une seule action). Les animations sont envoyees une par une, apres le modele : on peut en ajouter plus tard a un modele existant sans le renvoyer en entier.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scanFences } from './preview.ts'
import type { ModelStats, RigInfo } from './blender.ts'
import type { Software3d } from './sculta.ts'

export const MODELS_DIR = '_models'
/** Derniere version MONTREE de chaque modele du chat (<nom>.glb, .py ou .sculta, .blend, .png, .json, et .base.glb : son maillage de depart) : une modification part d'elle. */
export const VERSIONS_DIR = '_versions'
export const MAX_MODEL_BLOCKS = 6
export const MAX_GLB_BYTES = 150 * 1024 * 1024 // un maillage Meshy non reduit peut peser des dizaines de Mo
/** Roblox refuse un fichier de plus de 20 Mo. */
export const MAX_FBX_BYTES = 20 * 1024 * 1024
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/

export interface AnimationMeta { name: string; duration: number; fps: number }
/** Modele issu de Meshy : la tache (identifiant du Host) et l'etape (maillage seul, ou texture appliquee). */
/** Etapes Meshy : maillage brut (non reduit), puis texture (non reduit), puis reduction (« remesh » : modele final, pour Roblox). */
export interface MeshyOrigin { task: string; stage: 'mesh' | 'texture' | 'remesh' }
/** Etape intermediaire de Meshy (maillage non reduit) : pas de FBX, pas d'import sur Roblox. */
export const isMeshyDraft = (m: MeshyOrigin | null | undefined) => !!m && m.stage !== 'remesh'
export interface ModelMeta { slug: string; title: string; description: string; tags: string[]; stats: ModelStats; /** logiciel qui a construit le modele, donc langage de son script (absent : Blender) */ software?: Software3d; /** version de ce logiciel */ blender: string | null; animations?: AnimationMeta[]; rig?: RigInfo | null; meshy?: MeshyOrigin | null; /** ce qui change par rapport a la version precedente */ note?: string; /** modele voulu distinct de ceux qui existent deja */ separate?: boolean }
export const isSlug = (s: unknown): s is string => typeof s === 'string' && SLUG.test(s)
export const modelPaths = (atelier: string, slug: string) => {
  const dir = join(atelier, MODELS_DIR)
  return { dir, glb: join(dir, `${slug}.glb`), png: join(dir, `${slug}.png`), json: join(dir, `${slug}.json`), fbx: join(dir, `${slug}.fbx`), py: join(dir, `${slug}.py`), sculta: join(dir, `${slug}.sculta`), blend: join(dir, `${slug}.blend`), base: join(dir, `${slug}.base.glb`), anim: (i: number) => join(dir, `${slug}.anim${i}.fbx`), animRbx: (i: number) => join(dir, `${slug}.anim${i}.rbxmx`) }
}
/** Identifiant (sur le Host) du dernier envoi de ce modele, garde d'un tour a l'autre : reconstruire ce nom en fait une nouvelle VERSION, pas un nouveau modele. */
const hostIdFile = (atelier: string, slug: string) => join(atelier, MODELS_DIR, `${slug}.host`)
export function persistedModelId(atelier: string, slug: string): string | null {
  try { const id = readFileSync(hostIdFile(atelier, slug), 'utf8').trim(); return /^[0-9a-f]{32}$/.test(id) ? id : null } catch { return null }
}

function persistModelId(atelier: string, slug: string, id: string) {
  try { mkdirSync(join(atelier, MODELS_DIR), { recursive: true }); writeFileSync(hostIdFile(atelier, slug), id) } catch { /* au pire : un modele de plus */ }
}
/** Noms des modeles de ce chat deja montres a l'utilisateur. */
export function shownSlugs(atelier: string): string[] {
  try { return readdirSync(join(atelier, MODELS_DIR)).filter((f) => f.endsWith('.host')).map((f) => f.slice(0, -5)).filter((x) => isSlug(x) && persistedModelId(atelier, x) !== null) } catch { return [] }
}
/** Garde la version qui vient d'etre montree : les essais suivants peuvent repartir d'elle, meme apres avoir ecrase _models/<nom>. */
function keepShown(atelier: string, slug: string) {
  const dir = join(atelier, VERSIONS_DIR)
  mkdirSync(dir, { recursive: true })
  const p = modelPaths(atelier, slug)
  for (const [file, ext] of [[p.glb, 'glb'], [p.png, 'png'], [p.json, 'json'], [p.py, 'py'], [p.sculta, 'sculta'], [p.blend, 'blend'], [p.base, 'base.glb']] as const) {
    const to = join(dir, `${slug}.${ext}`)
    if (existsSync(file)) copyFileSync(file, to)
    else rmSync(to, { force: true })
  }
}

/** Le modele a-t-il ete reconstruit depuis la derniere fois qu'il a ete montre ? */
function rebuiltSince(atelier: string, slug: string): boolean {
  const shown = join(atelier, VERSIONS_DIR, `${slug}.glb`)
  return existsSync(shown) && !readFileSync(shown).equals(readFileSync(modelPaths(atelier, slug).glb))
}

/** Nom d'atelier d'un modele de la bibliotheque : stable, pour qu'une nouvelle construction du meme nom le mette a jour. */
export const slugOfModel = (id: string) => `m-${id.slice(0, 8)}`

export interface SavedFiles { glb: Buffer; thumb: Buffer | null; fbx: Buffer | null; script: string; animations: Buffer[]; /** KeyframeSequence Roblox de chaque animation R15 (null : FBX seul) */ animRbx?: (Buffer | null)[]; /** fichier .blend de depart (source du modele) */ blend?: Buffer | null; /** maillage de depart (.glb) sur lequel le script a travaille */ base?: Buffer | null }

export function saveModel(atelier: string, meta: ModelMeta, f: SavedFiles) {
  const p = modelPaths(atelier, meta.slug)
  mkdirSync(p.dir, { recursive: true })
  for (const name of readdirSync(p.dir)) if (name.startsWith(`${meta.slug}.anim`) && (name.endsWith('.fbx') || name.endsWith('.rbxmx'))) rmSync(join(p.dir, name), { force: true }) // animations d'une version precedente
  writeFileSync(p.glb, f.glb)
  if (f.thumb) writeFileSync(p.png, f.thumb)
  if (f.fbx) writeFileSync(p.fbx, f.fbx)
  else rmSync(p.fbx, { force: true })
  const [source, other] = meta.software === 'sculta' ? [p.sculta, p.py] : [p.py, p.sculta]
  writeFileSync(source, f.script, 'utf8')
  rmSync(other, { force: true })
  if (f.blend) writeFileSync(p.blend, f.blend)
  else rmSync(p.blend, { force: true })
  if (f.base) writeFileSync(p.base, f.base)
  else rmSync(p.base, { force: true })
  f.animations.forEach((b, i) => writeFileSync(p.anim(i), b))
  f.animRbx?.forEach((b, i) => { if (b) writeFileSync(p.animRbx(i), b) })
  writeFileSync(p.json, JSON.stringify(meta))
}

export interface ModelBlock { n: number; slug: string; title: string }
export interface InvalidModelBlock { n: number; error: string }

/** Blocs `rpm-model` de la reponse : {"file": "_models/<nom>.glb", "title": "..."}. 6 au plus, numerotes dans l'ordre (le Host numerote de la meme facon). */
export function parseModelBlocks(text: string): { blocks: ModelBlock[]; invalid: InvalidModelBlock[] } {
  const blocks: ModelBlock[] = []
  const invalid: InvalidModelBlock[] = []
  let n = 0
  for (const f of scanFences(text)) {
    if (f.info !== 'rpm-model') continue
    const i = n++
    if (i >= MAX_MODEL_BLOCKS) { invalid.push({ n: i, error: `trop de modeles (${MAX_MODEL_BLOCKS} au plus par reponse)` }); continue }
    let j: unknown
    try { j = JSON.parse(f.body) } catch { invalid.push({ n: i, error: 'bloc illisible (JSON invalide)' }); continue }
    const file = j && typeof j === 'object' ? (j as { file?: unknown }).file : undefined
    const m = typeof file === 'string' ? /^_models\/([a-z0-9][a-z0-9-]{0,39})\.glb$/.exec(file) : null
    if (!m) { invalid.push({ n: i, error: 'le champ « file » doit etre « _models/<nom>.glb » (un modele construit avec model_build)' }); continue }
    const title = (j as { title?: unknown }).title
    blocks.push({ n: i, slug: m[1], title: typeof title === 'string' ? title.slice(0, 60) : '' })
  }
  return { blocks, invalid }
}

// --- envoi au Host ----------------------------------------------------------------------------------------------------------------------------------

export interface ModelUpload {
  /** Rang du bloc rpm-model qui montre ce modele (null : envoye sans etre montre, par un outil). */
  n: number | null
  title: string; description: string; tags: string[]; stats: ModelStats | null; software: Software3d; blender: string | null
  glb: string; thumb: string | null
  /** Le maillage pour Roblox (FBX, avec son squelette s'il y en a un), en base64. */
  fbx: string | null
  rig: RigInfo | null
  /** Le script (Python Blender ou Sculta, selon `software`) : il permet de reconstruire le modele pour lui ajouter une animation. */
  script: string
  /** Modele deja connu du Host : il est MIS A JOUR (meme squelette exige) au lieu d'etre cree. */
  modelId: string | null
  /** L'identifiant vient de l'atelier : si ce modele a ete supprime depuis, le Host en cree un nouveau. */
  saved?: boolean
  /** Reconstruit depuis la derniere fois qu'il a ete montre : meme identique a une ANCIENNE version, c'est voulu (retour en arriere), pas un vieux fichier remontre. */
  rebuilt?: boolean
  /** Ce qui change dans cette version, en une phrase (historique du modele). */
  note?: string
  /** Tache Meshy dont vient le modele (le Host le relie a la tache : validation du maillage, puis texture). */
  meshyTask?: string | null
  /** Fichier .blend dont le modele est construit (rig d'animation...), en base64. */
  blend?: string | null
}
export interface AnimationUpload { name: string; duration: number; fps: number; fbx: string; /** KeyframeSequence Roblox (base64), importee a la place du FBX */ rbxmx?: string | null }

/** version : numero de version sur le Host ; proposal : modification en attente de validation ; unchanged : ce contenu y etait deja. */
export interface UploadResult { id: string; version?: number; proposal?: boolean; unchanged?: boolean }

/** Ce que le Worker sait faire sur le Host (voir upload.ts) ; remplacable en test. */
export interface ModelSink {
  upload(m: ModelUpload): Promise<UploadResult>
  /** Montre un modele deja envoye dans le bloc de rang n de cette reponse. */
  attach(modelId: string, n: number): Promise<void>
  /** Renvoie « added », « replaced » ou « kept » (deja publiee sur Roblox : conservee telle quelle). */
  addAnimation(modelId: string, a: AnimationUpload): Promise<string>
}
export interface ModelResult { n: number; slug: string | null; ok: boolean; error: string | null; modelId: string | null }
type Event = (level: 'info' | 'warn' | 'error', text: string) => void

export interface SyncResult extends UploadResult { animations: { name: string; status: string }[] }

/** Envoie les modeles de l'atelier au Host, UNE fois par version : l'outil model_publish et la fin de la reponse (blocs rpm-model) partagent le meme etat. */
export class ModelSync {
  private done = new Map<string, { id: string; stamp: string }>()
  private known = new Map<string, string>()
  private atelier: string
  private sink: ModelSink
  private event: Event
  constructor(atelier: string, sink: ModelSink, event: Event) { this.atelier = atelier; this.sink = sink; this.event = event }

  /** `model_get` a donne ce modele de la bibliotheque : une construction du meme nom le mettra a jour. */
  register(slug: string, id: string) { this.known.set(slug, id); this.done.delete(slug); persistModelId(this.atelier, slug, id) }
  /** Le modele du Host que ce nom designe : dans cette reponse, ou depuis une reponse precedente du chat. */
  idOf(slug: string): string | null { return this.done.get(slug)?.id ?? this.known.get(slug) ?? persistedModelId(this.atelier, slug) }

  private stamp(slug: string): string | null {
    const p = modelPaths(this.atelier, slug)
    if (!existsSync(p.glb) || !existsSync(p.json)) return null
    return createHash('sha1').update(readFileSync(p.glb)).update(readFileSync(p.json)).update(existsSync(p.blend) ? readFileSync(p.blend) : '').digest('hex')
  }

  async sync(slug: string, n: number | null, title = ''): Promise<SyncResult> {
    const p = modelPaths(this.atelier, slug)
    const stamp = this.stamp(slug)
    if (!stamp) throw new Error(`modele « ${slug} » introuvable (construis-le d'abord avec model_build)`)
    const before = this.done.get(slug)
    if (before?.stamp === stamp) {
      if (n !== null) await this.sink.attach(before.id, n)
      return { id: before.id, animations: [] }
    }
    if (statSync(p.glb).size > MAX_GLB_BYTES) throw new Error('modele trop gros')
    const meta = JSON.parse(readFileSync(p.json, 'utf8')) as ModelMeta
    const fbx = existsSync(p.fbx) ? readFileSync(p.fbx) : null
    if (fbx && fbx.length > MAX_FBX_BYTES && !isMeshyDraft(meta.meshy)) throw new Error(`maillage trop gros pour Roblox (${Math.round(fbx.length / 1048576)} Mo, ${MAX_FBX_BYTES / 1048576} Mo au plus) : simplifie la geometrie`)
    const software: Software3d = meta.software === 'sculta' ? 'sculta' : 'blender'
    const source = software === 'sculta' ? p.sculta : p.py
    const modelId = this.idOf(slug)
    const sent = await this.sink.upload({
      n, title: title || meta.title, description: meta.description, tags: meta.tags, stats: meta.stats, software, blender: meta.blender,
      glb: readFileSync(p.glb).toString('base64'), thumb: existsSync(p.png) ? readFileSync(p.png).toString('base64') : null,
      fbx: fbx && !isMeshyDraft(meta.meshy) ? fbx.toString('base64') : null, rig: meta.rig ?? null, script: existsSync(source) ? readFileSync(source, 'utf8') : '', modelId, ...(modelId ? { saved: true } : {}), ...(modelId && rebuiltSince(this.atelier, slug) ? { rebuilt: true } : {}), ...(meta.note ? { note: meta.note } : {}), meshyTask: meta.meshy?.task ?? null,
      blend: existsSync(p.blend) ? readFileSync(p.blend).toString('base64') : null,
    })
    const id = sent.id
    this.done.set(slug, { id, stamp })
    persistModelId(this.atelier, slug, id)
    keepShown(this.atelier, slug)
    const animations: SyncResult['animations'] = []
    if (sent.unchanged) return { ...sent, animations }
    for (const [i, a] of (meta.animations ?? []).entries()) {
      const f = p.anim(i)
      if (!existsSync(f)) { animations.push({ name: a.name, status: 'fichier absent' }); continue }
      const data = readFileSync(f)
      if (data.length > MAX_FBX_BYTES) { animations.push({ name: a.name, status: 'fichier trop gros pour Roblox' }); continue }
      try { animations.push({ name: a.name, status: await this.sink.addAnimation(id, { name: a.name, duration: a.duration, fps: a.fps, fbx: data.toString('base64'), rbxmx: existsSync(p.animRbx(i)) ? readFileSync(p.animRbx(i)).toString('base64') : null }) }) }
      catch (e) { animations.push({ name: a.name, status: `refusee : ${e instanceof Error ? e.message.slice(0, 120) : 'erreur'}` }) }
    }
    return { ...sent, animations }
  }
}

/** Envoie au Host les modeles montres dans la reponse. Un modele introuvable ou refuse est signale, jamais fatal. */
export async function uploadModels(text: string, sync: ModelSync, event: Event): Promise<ModelResult[]> {
  const { blocks, invalid } = parseModelBlocks(text)
  const results: ModelResult[] = invalid.map((b) => ({ n: b.n, slug: null, ok: false, error: b.error, modelId: null }))
  for (const b of blocks) {
    try {
      const r = await sync.sync(b.slug, b.n, b.title)
      const what = r.unchanged ? 'montre (inchange)' : r.proposal ? 'modifie : a valider' : (r.version ?? 1) > 1 ? `mis a jour : version ${r.version}` : 'ajoute a ta bibliotheque de modeles'
      event('info', `Modele « ${b.title || b.slug} » ${what}${r.animations.length ? ` (${r.animations.length} animation(s))` : ''}`)
      results.push({ n: b.n, slug: b.slug, ok: true, error: null, modelId: r.id })
    } catch (e) {
      const error = e instanceof Error ? e.message.slice(0, 200) : 'envoi impossible'
      event('warn', `Modele « ${b.slug} » : ${error}`)
      results.push({ n: b.n, slug: b.slug, ok: false, error, modelId: null })
    }
  }
  return results.sort((a, b) => a.n - b.n)
}
