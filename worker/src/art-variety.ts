// Controle de la variete d'un lot de visuels : ce que l'agent a ecrit est COMPTE. Trop de briefs avec le meme arrangement, le meme sujet ou les memes couleurs, ou deux
// briefs qui ne different que d'un detail : il doit les reecrire (voir art.ts). Les axes et leurs parts maximales viennent du Host (host/src/art-axes.ts).
export interface Axis { id: string; share: number; values: { id: string; hint: string }[] }
export interface Brief { n: number; title: string; fantasy: string; pattern: string; subject: string; axes: Record<string, string>; overlay: string; refs: string[]; prompt: string }
export interface VarietyRules {
  axes: Axis[]
  /** Parts maximales de ce que l'agent nomme lui-meme (sujet, core fantasy, pattern). Absent : pas de limite (« d'autres comme celle-ci » garde le sujet). */
  freeShares?: { subject: number; fantasy: number; pattern: number; /** un meme element du jeu, meme sous un autre sujet */ element: number }
}

/** Nombre d'images d'un lot qui peuvent partager une valeur. */
export const quota = (share: number, count: number) => Math.max(count <= 3 ? 1 : 2, Math.ceil(share * count - 1e-9))
/** Au-dela, deux briefs ont trop d'axes en commun pour etre deux essais differents. */
const MAX_SAME_AXES = 4
const MAX_SAME_WORDS = 0.55

const wordsOf = (s: string) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) ?? [])
const overlap = (a: Set<string>, b: Set<string>) => { let n = 0; for (const w of a) if (b.has(w)) n++; return n / (a.size + b.size - n || 1) }
export const sameAxes = (a: Brief, b: Brief, axes: Axis[]) => axes.filter((x) => a.axes[x.id] && a.axes[x.id] === b.axes[x.id]).map((x) => x.id)

/** Ce qui ne va pas, en phrases pour l'agent. `kept` : briefs deja faits, avec lesquels les nouveaux doivent aussi contraster. */
export function varietyProblems(briefs: Brief[], rules: VarietyRules, kept: Brief[] = []): string[] {
  const out: string[] = []
  const all = [...kept, ...briefs]
  const fresh = new Set(briefs)
  const count = (label: string, of: (b: Brief) => string[], share: number) => {
    const groups = new Map<string, Brief[]>()
    for (const b of all) for (const v of new Set(of(b))) if (v) groups.set(v, [...(groups.get(v) ?? []), b])
    const max = quota(share, all.length)
    for (const [v, list] of groups) if (list.length > max && list.some((b) => fresh.has(b))) out.push(`${label} « ${v} » : ${list.length} fois (briefs ${list.map((b) => b.n).join(', ')}), ${max} au maximum.`)
  }
  for (const a of rules.axes) {
    const missing = briefs.filter((b) => !a.values.some((v) => v.id === b.axes[a.id]))
    if (missing.length) out.push(`${a.id} absent ou hors de la liste : briefs ${missing.map((b) => b.n).join(', ')}.`)
    count(a.id, (b) => [b.axes[a.id] ?? ''], a.share)
  }
  if (rules.freeShares) {
    for (const k of ['subject', 'fantasy', 'pattern'] as const) count(k, (b) => [b[k]], rules.freeShares[k])
    count('element montre', (b) => b.refs, rules.freeShares.element)
  }

  const words = new Map(all.map((b) => [b, wordsOf(b.prompt)]))
  all.forEach((a, i) => {
    for (const b of all.slice(i + 1)) {
      if (!fresh.has(a) && !fresh.has(b)) continue
      const same = sameAxes(a, b, rules.axes)
      const max = rules.freeShares && a.subject === b.subject ? MAX_SAME_AXES - 1 : MAX_SAME_AXES
      if (same.length > max) out.push(`briefs ${a.n} et ${b.n} trop proches : memes ${same.join(', ')}${a.subject === b.subject ? ', et meme sujet' : ''}.`)
      else if (overlap(words.get(a)!, words.get(b)!) > MAX_SAME_WORDS) out.push(`briefs ${a.n} et ${b.n} trop proches : leurs prompts decrivent presque la meme image.`)
    }
  })
  return out
}
