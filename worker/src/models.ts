// Modeles 3D d'un chat : l'IA les construit avec l'outil `model_build` (Blender), les montre avec un bloc ```rpm-model```, et le Worker les envoie au Host,
// qui les range dans la bibliotheque de modeles de l'utilisateur et les affiche dans le chat (visionneuse 3D).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scanFences } from './preview.ts'
import type { ModelStats } from './blender.ts'

export const MODELS_DIR = '_models'
export const MAX_MODEL_BLOCKS = 6
export const MAX_GLB_BYTES = 40 * 1024 * 1024
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/

export interface ModelMeta { slug: string; title: string; description: string; tags: string[]; stats: ModelStats; blender: string | null; animations?: { name: string; duration: number }[] }
export const isSlug = (s: unknown): s is string => typeof s === 'string' && SLUG.test(s)
export const modelPaths = (atelier: string, slug: string) => ({ dir: join(atelier, MODELS_DIR), glb: join(atelier, MODELS_DIR, `${slug}.glb`), png: join(atelier, MODELS_DIR, `${slug}.png`), json: join(atelier, MODELS_DIR, `${slug}.json`) })

export function saveModel(atelier: string, meta: ModelMeta, glb: Buffer, thumb: Buffer | null) {
  const p = modelPaths(atelier, meta.slug)
  mkdirSync(p.dir, { recursive: true })
  writeFileSync(p.glb, glb)
  if (thumb) writeFileSync(p.png, thumb)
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

export interface ModelUpload { n: number; title: string; description: string; tags: string[]; stats: ModelStats | null; blender: string | null; glb: string; thumb: string | null }
export interface ModelResult { n: number; slug: string | null; ok: boolean; error: string | null; modelId: string | null }

/** Envoie au Host les modeles montres dans la reponse. Un modele introuvable ou refuse est signale, jamais fatal. */
export async function uploadModels(text: string, atelier: string, upload: (m: ModelUpload) => Promise<string>, event: (level: 'info' | 'warn' | 'error', text: string) => void): Promise<ModelResult[]> {
  const { blocks, invalid } = parseModelBlocks(text)
  const results: ModelResult[] = invalid.map((b) => ({ n: b.n, slug: null, ok: false, error: b.error, modelId: null }))
  for (const b of blocks) {
    const p = modelPaths(atelier, b.slug)
    if (!existsSync(p.glb) || !existsSync(p.json)) { results.push({ n: b.n, slug: b.slug, ok: false, error: `modele « ${b.slug} » introuvable (construis-le d'abord avec model_build)`, modelId: null }); continue }
    try {
      if (statSync(p.glb).size > MAX_GLB_BYTES) throw new Error('modele trop gros')
      const meta = JSON.parse(readFileSync(p.json, 'utf8')) as ModelMeta
      const modelId = await upload({
        n: b.n, title: b.title || meta.title, description: meta.description, tags: meta.tags, stats: meta.stats, blender: meta.blender,
        glb: readFileSync(p.glb).toString('base64'), thumb: existsSync(p.png) ? readFileSync(p.png).toString('base64') : null,
      })
      event('info', `Modele « ${b.title || meta.title} » ajoute a ta bibliotheque de modeles`)
      results.push({ n: b.n, slug: b.slug, ok: true, error: null, modelId })
    } catch (e) {
      const error = e instanceof Error ? e.message.slice(0, 200) : 'envoi impossible'
      event('warn', `Modele « ${b.slug} » : ${error}`)
      results.push({ n: b.n, slug: b.slug, ok: false, error, modelId: null })
    }
  }
  return results.sort((a, b) => a.n - b.n)
}
