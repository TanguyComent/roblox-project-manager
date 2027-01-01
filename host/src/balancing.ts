// Balancing d'un projet : le tableur montre et modifie les fichiers .data.ts, .variables.ts et .formulas.ts de la branche « balancing » du depot GitHub (le meme nom pour
// tous les projets). Aucune copie en base et aucun Worker : lecture et commit passent par l'API GitHub, avec le jeton de l'utilisateur.
import { applyEdits, BalancingError, readSheet, type Edit, type Load } from './balancing-edit.ts'
import { isSheetFile, type Cell, type Column, type ColumnType, type ListShape, type Row, type Sheet } from './balancing-parse.ts'
import { GithubError, type GithubClient } from './github.ts'
import { renderMarkdown } from './markdown.ts'

export const BALANCING_BRANCH = 'balancing'

// contenus deja lus, par empreinte git : un contenu ne change jamais pour une empreinte donnee
const blobs = new Map<string, string>()
const BLOB_CACHE = 5000

interface Snapshot { head: string; texts: Map<string, string>; paths: Set<string>; load: Load; sheet: Sheet }

async function snapshot(gh: GithubClient, repo: string, head: string): Promise<Snapshot> {
  const tree = new Map((await gh.listTree(repo, head)).map((f) => [f.path, f.sha]))
  const load: Load = async (paths) => {
    const out = new Map<string, string>()
    const queue = paths.filter((p) => tree.has(p))
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let p = queue.pop(); p !== undefined; p = queue.pop()) {
        const sha = tree.get(p)!
        let text = blobs.get(sha)
        if (text === undefined) {
          text = await gh.readBlob(repo, sha)
          if (blobs.size >= BLOB_CACHE) blobs.clear()
          blobs.set(sha, text)
        }
        out.set(p, text)
      }
    }))
    return out
  }
  const paths = new Set(tree.keys())
  const texts = await load([...paths].filter(isSheetFile))
  const sheet = await readSheet(texts, paths, load)
  return { head, texts, paths, load, sheet }
}

const help = (md: string) => (md ? { help: renderMarkdown(md) } : {})
/** Le tableur envoye au navigateur : sans les positions dans le code, avec les aides rendues en HTML sur. */
export function publicSheet(s: Sheet) {
  const shape = (l: ListShape): object => ({ ...l, columns: l.columns.map(column) })
  const type = ({ list, ...t }: ColumnType) => ({ ...t, ...(list ? { list: shape(list) } : {}) })
  const column = ({ decl, help: h, type: t, ...c }: Column) => ({ ...c, ...help(h), type: type(t), declared: !!decl })
  const cell = ({ at: _a, prop: _p, help: h, locked, manual, items, list, ...c }: Cell): object => ({ ...c, ...help(h), ...(locked ? { locked } : {}), ...(manual ? { manual } : {}), ...(items ? { items: items.map(row) } : {}), ...(list ? { list: shape(list) } : {}) })
  const row = ({ object: _o, at: _a, help: h, cells, ...r }: Row) => ({ ...r, ...help(h), cells: Object.fromEntries(Object.entries(cells).map(([k, c]) => [k, cell(c)])) })
  return {
    files: s.files.map((f) => ({
      path: f.path, kind: f.kind, problems: f.problems,
      formulas: f.formulas.map(({ start: _s, help: h, parts, inputs, result, ...g }) => ({ ...g, ...help(h), ...(result ? { result: type(result) } : {}), parts: parts.map(({ tree: _t, ...p }) => p), inputs: inputs.map(({ help: ih, ...i }) => ({ ...i, ...help(ih) })) })),
      tables: f.tables.map(({ start: _s, object: _o, help: h, ...t }) => ({
        ...t, ...help(h),
        columns: t.columns.map(column),
        rows: t.rows.map(row),
      })),
    })),
  }
}

export type SheetReply = { state: 'ready'; branch: string; head: string; sheet: ReturnType<typeof publicSheet> } | { state: 'nobranch'; branch: string; base: string }

export const wrap = async <T>(run: () => Promise<T>): Promise<T> => {
  try { return await run() } catch (e) {
    if (e instanceof GithubError) throw new BalancingError(`GitHub : ${e.message}`, 502)
    if (e instanceof TypeError && /fetch/i.test(e.message)) throw new BalancingError('GitHub est injoignable : reessaie dans un instant.', 502)
    throw e
  }
}

export const openSheet = (gh: GithubClient, repo: string): Promise<SheetReply> => wrap(async () => {
  const head = await gh.branchHead(repo, BALANCING_BRANCH)
  if (!head) return { state: 'nobranch', branch: BALANCING_BRANCH, base: await gh.getDefaultBranch(repo) }
  return { state: 'ready', branch: BALANCING_BRANCH, head, sheet: publicSheet((await snapshot(gh, repo, head)).sheet) }
})

/** Cree la branche « balancing » a partir de la branche principale (sans effet si elle existe). */
export const createBalancingBranch = (gh: GithubClient, repo: string): Promise<void> => wrap(async () => {
  if (await gh.branchHead(repo, BALANCING_BRANCH)) return
  const base = await gh.getDefaultBranch(repo)
  const head = await gh.branchHead(repo, base)
  if (!head) throw new BalancingError(`La branche principale « ${base} » est vide.`, 409)
  await gh.createBranch(repo, BALANCING_BRANCH, head)
})

export interface SaveReply { head: string; files: string[]; recalculated: number; /** Valeurs ajoutees d'office pour un nouveau membre d'enum. */ filled: string[]; sheet: ReturnType<typeof publicSheet> }
/** Applique les modifications au dernier etat de la branche et les enregistre en un commit. */
export const saveSheet = (gh: GithubClient, repo: string, edits: Edit[], message: string): Promise<SaveReply> => wrap(async () => {
  const head = await gh.branchHead(repo, BALANCING_BRANCH)
  if (!head) throw new BalancingError(`La branche « ${BALANCING_BRANCH} » n'existe plus : recharge la page.`, 409)
  const s = await snapshot(gh, repo, head)
  const r = await applyEdits(s.texts, s.paths, edits, s.load)
  const files = [...r.changed.keys()].sort()
  if (!files.length) return { head, files, recalculated: 0, filled: [], sheet: publicSheet(r.sheet) }
  const title = message.replace(/\s+/g, ' ').trim().slice(0, 200) || `Balancing : ${files.map((f) => f.split('/').pop()!.replace(/\.ts$/, '')).slice(0, 3).join(', ')}${files.length > 3 ? '…' : ''}`
  let next: string
  try {
    next = await gh.commitFiles(repo, { branch: BALANCING_BRANCH, parent: head, message: title, files: files.map((path) => ({ path, content: r.changed.get(path)! })) })
  } catch (e) {
    if (e instanceof GithubError && (e.status === 422 || e.status === 409)) throw new BalancingError('La branche a change pendant l\'enregistrement : reessaie.', 409)
    throw e
  }
  return { head: next, files, recalculated: r.recalculated, filled: r.filled, sheet: publicSheet(r.sheet) }
})
