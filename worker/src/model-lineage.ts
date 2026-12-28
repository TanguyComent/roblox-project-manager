// Modifier un modele, pas en refaire un autre. Trois protections autour de model_build :
//   duplicateOf      le nouveau nom demande est-il en fait une modification d'un modele qui existe deja ? (l'outil refuse alors, avant de construire)
//   previousVersion  la version actuelle (image, script, statistiques), montree a l'IA a cote de son essai : elle voit ce qu'elle a change sans le vouloir
//   withOrigin       le script garde AUSSI celui du maillage dont il part (`base`) : un modele construit en deux temps (forme dans Sculta, animations dans Blender) reste modifiable
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { VERSIONS_DIR, persistedModelId, shownSlugs, type ModelMeta } from './models.ts'
import type { Software3d } from './sculta.ts'

/** Nom de l'atelier (slug) d'un maillage de depart : _models/x.glb, _versions/x.glb, _versions/x.base.glb, _library/m-1234abcd.glb, _library/m-1234abcd.v2.glb. null : fichier joint, Meshy... */
export function slugOfBase(base: string): string | null {
  return /^_(?:models|versions)\/([a-z0-9][a-z0-9-]{0,39})(?:\.base)?\.(?:glb|blend)$/.exec(base)?.[1] ?? /^_library\/(m-[0-9a-f]{8})(?:\.v\d+)?\.(?:glb|blend)$/.exec(base)?.[1] ?? null
}

const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
/** « epee-v2 » -> « epee » (mais « coffre-2 » reste « coffre-2 » : c'est un autre coffre). */
const stem = (slug: string) => slug.replace(/-v\d+$/, '')

export interface Duplicate { slug: string | null; id: string | null; title: string; why: string }
/** Le modele dont `name` (jamais montre) est sans doute une modification, ou null. `find` : modeles de l'utilisateur qui repondent a ce titre. */
export async function duplicateOf(o: { atelier: string; name: string; title: string; base: string; find?: (title: string) => Promise<{ id: string; title: string }[]> }): Promise<Duplicate | null> {
  if (persistedModelId(o.atelier, o.name)) return null
  if (/^m-[0-9a-f]{8}$/.test(o.name)) return { slug: null, id: null, title: o.name, why: 'ce nom designe un modele de la bibliotheque que tu n\'as pas encore recupere' }
  const from = slugOfBase(o.base)
  if (from && from !== o.name && (from.startsWith('m-') || persistedModelId(o.atelier, from))) return { slug: from, id: null, title: from, why: `il part du maillage de « ${from} »` }
  const near = shownSlugs(o.atelier).filter((s) => stem(o.name) === stem(s) || o.name.startsWith(`${stem(s)}-`)).sort((a, b) => b.length - a.length)[0]
  if (near) return { slug: near, id: null, title: near, why: `« ${near} » existe deja dans ce chat` }
  const title = norm(o.title)
  const same = title && o.find ? (await o.find(o.title).catch(() => [])).find((m) => norm(m.title) === title) : undefined
  return same ? { slug: null, id: same.id, title: same.title, why: `l'utilisateur a deja un modele de ce titre` } : null
}

export interface Previous { png: Buffer | null; script: string; software: Software3d; triangles: number | null; size: number[] | null }
const read = (p: string) => { try { return readFileSync(p) } catch { return null } }
const scriptOf = (stemPath: string): { script: string; software: Software3d } | null => {
  for (const [ext, software] of [['sculta', 'sculta'], ['py', 'blender']] as const) { const b = read(`${stemPath}.${ext}`); if (b && b.length) return { script: b.toString('utf8'), software } }
  return null
}

/** Version actuelle de ce nom : la derniere montree dans ce chat, ou celle que model_get vient de deposer (la plus recente des deux). */
export function previousVersion(atelier: string, name: string): Previous | null {
  if (!persistedModelId(atelier, name)) return null
  const at = ['_library', VERSIONS_DIR].map((d) => join(atelier, d, name)).filter((p) => existsSync(`${p}.glb`)).sort((a, b) => statSync(`${b}.glb`).mtimeMs - statSync(`${a}.glb`).mtimeMs)[0]
  if (!at) return null
  const src = scriptOf(at)
  let stats: Partial<ModelMeta['stats']> = {}
  try { stats = (JSON.parse(readFileSync(`${at}.json`, 'utf8')) as Partial<ModelMeta>).stats ?? {} } catch { /* statistiques inconnues */ }
  return { png: read(`${at}.png`), script: src?.script ?? '', software: src?.software ?? 'blender', triangles: typeof stats.triangles === 'number' ? stats.triangles : null, size: Array.isArray(stats.size) ? stats.size : null }
}

const ORIGIN = '# === ORIGINE :'
/** Separe un script de la section « origine » ajoutee par withOrigin (commentaires, sans effet a l'execution). */
export function splitOrigin(script: string): { body: string; origin: string } {
  const i = script.search(/^# === ORIGINE :/m)
  return i < 0 ? { body: script, origin: '' } : { body: script.slice(0, i).trimEnd(), origin: script.slice(i) }
}
/** Script a garder pour un modele construit sur `base` : le sien, suivi (en commentaires) de celui du maillage de depart. `given` : section origine deja presente dans le script recu. */
export function withOrigin(o: { atelier: string; name: string; body: string; given: string; base: string; software: Software3d; max: number }): string {
  let origin = o.given
  const src = /\.glb$/i.test(o.base) ? scriptOf(join(o.atelier, o.base.replace(/(\.base)?\.glb$/i, ''))) : null
  if (src && /\.base\.glb$/i.test(o.base)) origin = splitOrigin(src.script).origin || origin // meme maillage de depart que la version precedente
  else if (src && slugOfBase(o.base) === o.name && src.software === o.software && (keptShare(src.script, o.body) ?? 0) >= 0.5) origin = splitOrigin(src.script).origin || origin // repart de sa propre version : son script est deja repris dans celui-ci
  else if (src) origin = `${ORIGIN} ce script part d'un maillage (base) construit par le script ${src.software === 'sculta' ? 'Sculta' : 'Blender'} ci-dessous. Pour changer la FORME, modifie d'abord celui-la.\n${src.script.split('\n').map((l) => `# ${l}`.trimEnd()).join('\n')}\n`
  const all = origin ? `${o.body.trimEnd()}\n\n${origin}` : o.body
  return all.length <= o.max ? all : o.body
}

/** Part des lignes de l'ancien script encore presentes dans le nouveau (null : pas comparable). Presque aucune : l'IA a reconstruit le modele au lieu de le modifier. */
export function keptShare(before: string, after: string): number | null {
  const lines = (s: string) => splitOrigin(s).body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !/^(import|from)\s/.test(l))
  const old = lines(before)
  if (old.length < 8) return null
  const now = new Set(lines(after))
  return old.filter((l) => now.has(l)).length / old.length
}
