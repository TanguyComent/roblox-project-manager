// Import d'un document Markdown (GDD, document technique...) dans le contexte d'un projet, SANS IA : chaque section (titre #, ##, ###, #### ...) devient une note.
//   - le titre de la section est le titre de la note (prefixe du titre parent quand il est trop generique ou en double : « Goblin King : Attacks ») ;
//   - le resume est la premiere phrase ; un texte de plus de 1 900 caracteres est coupe aux paragraphes en notes « (suite) » reliees entre elles ;
//   - les relations du document deviennent des liens : « Dans : [[Parent]] », et chaque mention du titre d'une autre note devient un [[lien]] (la premiere fois, mots entiers, titres sans ambiguite) ;
//   - les blocs de code de plus de 8 lignes sont omis (on ne recopie pas de code dans une note).
// Les notes existantes ne sont jamais ecrasees (meme titre : ignoree).
import type { Db } from './db.ts'
import { LIMITS, VaultError, cleanAliases, findByTitle, isKind, type NoteKind } from './vault.ts'

export const MAX_IMPORT_CHARS = 400_000
export const MAX_IMPORT_NOTES = 120
const CHUNK = 1850
const GENERIC = new Set(['attacks', 'attack', 'look', 'notes', 'note', 'overview', 'description', 'health', 'speed', 'strength', 'rules', 'goal', 'goals', 'design', 'content', 'balancing', 'to define', 'open questions', 'summary', 'details', 'examples', 'example', 'features', 'list', 'loop', 'flow'])
/** Mots qu'on ne transforme jamais en lien automatique (trop courants dans un document). */
const NO_LINK = new Set(['attacks', 'attack', 'look', 'notes', 'note', 'overview', 'description', 'rules', 'goal', 'goals', 'design', 'content', 'summary', 'details', 'examples', 'example', 'features', 'list', 'flow', 'loop', 'theme', 'to define', 'data', 'code', 'layout', 'principle', 'methods', 'bosses', 'server', 'client'])

export interface PlannedNote { title: string; aliases: string; summary: string; body: string; heading: string; parent: string | null }
export interface ImportPlan { notes: PlannedNote[]; skipped: string[]; ignored: number; linked: number; omittedCode: number }

interface Section { level: number; heading: string; lines: string[]; parent: number | null; children: number }

const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const clean = (s: string, n: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)

/** Les sections du document ; les blocs de code courts (formules, grilles) restent, les longs sont remplaces par une ligne. */
function parse(text: string): { sections: Section[]; omittedCode: number } {
  const sections: Section[] = []
  const stack: number[] = []
  let omittedCode = 0
  let fence: string[] | null = null
  for (const raw of text.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (/^```/.test(line.trim())) {
      if (fence === null) { fence = [line]; continue }
      fence.push(line)
      const cur = sections.at(-1)
      const inner = fence.slice(1, -1)
      if (cur) {
        if (inner.length <= 8 && inner.join('\n').length <= 300) cur.lines.push(...fence)
        else { cur.lines.push('[bloc de code omis]'); omittedCode++ }
      }
      fence = null
      continue
    }
    if (fence) { fence.push(line); continue }
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      const level = h[1].length
      while (stack.length && sections[stack.at(-1)!].level >= level) stack.pop()
      const parent = stack.length ? stack.at(-1)! : null
      if (parent !== null) sections[parent].children++
      sections.push({ level, heading: clean(h[2].replace(/[*_`]/g, ''), 80), lines: [], parent, children: 0 })
      stack.push(sections.length - 1)
      continue
    }
    sections.at(-1)?.lines.push(line)
  }
  if (fence && sections.at(-1)) { sections.at(-1)!.lines.push('[bloc de code omis]'); omittedCode++ }
  return { sections, omittedCode }
}

const bodyOf = (lines: string[]) => lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

/** Premiere phrase du texte (sans mise en forme), 160 caracteres au plus. */
export function firstSentence(body: string): string {
  const first = body.split('\n').map((l) => l.replace(/^\s*(?:[-*+]|\d+\.|>)\s*/, '').replace(/[*_`|]/g, '').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a: string, b?: string) => b || a).trim()).find((l) => l.length >= 8 && !/^[-: ]+$/.test(l) && !l.startsWith('[bloc de code')) ?? ''
  const cut = /^(.{20,}?[.!?])(\s|$)/.exec(first)
  return clean(cut ? cut[1] : first, 160)
}

/** Coupe un long texte aux paragraphes, en morceaux de 1 850 caracteres au plus. */
function chunks(body: string): string[] {
  if (body.length <= LIMITS.body - 150) return [body]
  const out: string[] = []
  let cur = ''
  const push = (s: string) => { if (s.trim()) out.push(s.trim()) }
  for (const para of body.split(/\n{2,}/)) {
    if (para.length > CHUNK) { // paragraphe enorme (tableau) : coupe aux lignes
      for (const line of para.split('\n')) {
        if ((cur + '\n' + line).length > CHUNK) { push(cur); cur = '' }
        cur += (cur ? '\n' : '') + line.slice(0, CHUNK)
      }
      continue
    }
    if ((cur + '\n\n' + para).length > CHUNK) { push(cur); cur = '' }
    cur += (cur ? '\n\n' : '') + para
  }
  push(cur)
  return out
}

/** Plan d'import d'un document Markdown : les notes a creer, ce qui est ignore (titre deja pris, section vide). Ne touche pas a la base : voir applyImport. */
export function planImport(text: string, existing: (title: string) => boolean): ImportPlan {
  const { sections, omittedCode } = parse(text)
  const ownText = sections.map((s) => bodyOf(s.lines))
  // sections qui deviennent des notes : un peu de texte propre (20 caracteres), ou une feuille (aucun enfant) avec quelques mots
  const isNote = sections.map((s, i) => ownText[i].length >= 20 || (s.children === 0 && ownText[i].length >= 10))
  // le parent d'une note : la section-note qui la contient, sauf le titre du document (#), qui relierait tout a un seul point
  const parentNote = (i: number): number | null => { let p = sections[i].parent; while (p !== null && (sections[p].level < 2 || !isNote[p])) p = sections[p].parent; return p }
  const rawTitle = sections.map((s) => clean(s.heading, LIMITS.title))
  const counts = new Map<string, number>()
  sections.forEach((_s, i) => { if (isNote[i]) counts.set(norm(rawTitle[i]), (counts.get(norm(rawTitle[i])) ?? 0) + 1) })
  const headingParent = (i: number): string | null => { let p = sections[i].parent; while (p !== null && sections[p].level < 2) p = sections[p].parent; return p === null ? null : rawTitle[p] }
  const titles: (string | null)[] = []
  const taken = new Set<string>()
  sections.forEach((_s, i) => {
    if (!isNote[i]) { titles.push(null); return }
    const generic = GENERIC.has(norm(rawTitle[i])) || (counts.get(norm(rawTitle[i])) ?? 0) > 1
    const hp = headingParent(i)
    let t = generic && hp ? `${hp} : ${rawTitle[i]}` : rawTitle[i]
    t = clean(t, LIMITS.title)
    let n = 2
    const base = t
    while (taken.has(norm(t))) t = `${base.slice(0, LIMITS.title - 4)} (${n++})`
    taken.add(norm(t))
    titles.push(t)
  })
  const notes: PlannedNote[] = []
  const skipped: string[] = []
  let ignored = 0
  sections.forEach((_s, i) => {
    const title = titles[i]
    if (!title) { ignored++; return }
    if (existing(title)) { skipped.push(title); return }
    const pi = parentNote(i)
    const parentTitle = pi !== null ? titles[pi] : null
    const parts = chunks(ownText[i])
    const names = parts.map((_p, k) => (k === 0 ? title : clean(`${title} (suite${k > 1 ? ' ' + k : ''})`, LIMITS.title)))
    parts.forEach((part, k) => {
      const head = k === 0 ? (parentTitle ? `Dans : [[${parentTitle}]]\n` : '') : `Dans : [[${names[k - 1]}]]\n`
      const tail = k < parts.length - 1 ? `\n\nSuite : [[${names[k + 1]}]]` : ''
      const n: PlannedNote = {
        title: names[k], heading: rawTitle[i], parent: k === 0 ? parentTitle : names[k - 1],
        aliases: cleanAliases(k === 0 && norm(rawTitle[i]) !== norm(title) ? [rawTitle[i]] : []),
        summary: k === 0 ? firstSentence(part) || title : `Suite de « ${title} »`, body: `${head}${part}${tail}`,
      }
      notes.push(n)
    })
  })
  if (notes.length > MAX_IMPORT_NOTES) throw new VaultError(`Ce document donnerait ${notes.length} notes (${MAX_IMPORT_NOTES} au plus par import) : decoupe-le en plusieurs fichiers.`, 413)
  const linked = autoLink(notes)
  return { notes, skipped, ignored, linked, omittedCode }
}

/** Chaque mention d'un titre (ou d'un mot-cle) d'une AUTRE note devient un [[lien]] : la premiere fois, mots entiers, jamais dans du code ni dans un lien existant. */
function autoLink(notes: PlannedNote[]): number {
  const owners = new Map<string, string[]>()
  const add = (term: string, title: string) => { const k = norm(term); if (k.length >= 4 && !NO_LINK.has(k)) owners.set(k, [...(owners.get(k) ?? []), title]) }
  for (const n of notes) { if (/\(suite/.test(n.title)) continue; add(n.heading, n.title); for (const a of n.aliases.split(',')) add(a, n.title) }
  const unique = [...owners].filter(([, t]) => new Set(t).size === 1).map(([term, t]) => ({ term, target: t[0] })).sort((a, b) => b.term.length - a.term.length)
  let total = 0
  for (const n of notes) {
    let links = 0
    const parts = n.body.split(/(```[\s\S]*?```|`[^`\n]*`|\[\[[^\]]*\]\])/)
    for (const u of unique) {
      if (links >= 8 || u.target === n.title) continue
      const re = new RegExp(`(?<![\\w\\[|])${esc(u.term).replace(/ /g, '\\s+')}(?![\\w\\]|])`, 'i')
      for (let i = 0; i < parts.length; i += 2) { // segments hors code et hors liens
        const hay = norm(parts[i])
        const text = hay.length === parts[i].length ? hay : parts[i] // sans accents quand les positions restent les memes
        const m = re.exec(text)
        if (!m) continue
        const shown = parts[i].slice(m.index, m.index + m[0].length)
        const link = norm(shown) === norm(u.target) && shown === u.target ? `[[${u.target}]]` : `[[${u.target}|${shown}]]`
        const next = parts[i].slice(0, m.index) + link + parts[i].slice(m.index + m[0].length)
        const grown = parts.reduce((s, p, j) => s + (j === i ? next.length : p.length), 0)
        if (grown > LIMITS.body) break
        parts[i] = next
        links++
        total++
        break
      }
    }
    n.body = parts.join('')
  }
  return total
}

export interface ImportOptions { kind: NoteKind; /** verrouillees : l'IA n'y ajoute que des lignes datees */ lock: boolean; file: string }

/** Cree les notes du plan (une transaction) ; les notes existantes ne sont jamais touchees. */
export function applyImport(db: Db, userId: number, projectId: number, plan: ImportPlan, o: ImportOptions): number {
  if (!isKind(o.kind)) throw new VaultError('Choisis le type des notes.')
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ? AND owner_id = ?').get(projectId, userId)) throw new VaultError('Projet introuvable.', 404)
  const count = (db.prepare('SELECT COUNT(*) AS n FROM project_notes WHERE project_id = ?').get(projectId) as { n: number }).n
  if (count + plan.notes.length > LIMITS.notes) throw new VaultError(`Trop de notes : ${count} existantes + ${plan.notes.length} a creer depasse ${LIMITS.notes}. Supprime des notes ou decoupe le document.`, 413)
  const by = `import ${clean(o.file, 30) || 'document'}`
  const now = Date.now()
  let created = 0
  db.exec('BEGIN')
  try {
    const ins = db.prepare('INSERT INTO project_notes (project_id, kind, title, aliases, summary, body, locked, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (const n of plan.notes) {
      if (findByTitle(db, userId, projectId, n.title)) continue
      ins.run(projectId, o.kind, n.title, n.aliases, n.summary, n.body, o.lock ? 1 : 0, now, now, by)
      created++
    }
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
  return created
}
