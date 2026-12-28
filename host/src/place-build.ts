// Construction de DEVELOP : le code (branche principale du depot git, construit par Rojo sur un Worker) ET la 3D (branche main de RoGit), assembles
// en une seule place puis publies sur la place DEVELOP de l'emplacement.
//   1. Worker (tache « place.build ») : compilation de l'emplacement (npm run build -- <emplacement>), puis « rojo build » de son fichier projet ;
//      la place obtenue (le code seul) est envoyee au Host avec le fichier projet (POST /api/worker/develop-build).
//   2. Host : la place DEVELOP est telechargee ; si RoGit est actif pour l'emplacement, sa branche main est exportee avec DEVELOP comme base (la 3D
//      versionnee, et tout ce que RoGit ne versionne pas repris de DEVELOP).
//   3. Host : Lune (lune/splice-code.luau) remplace dans cette place chaque instance creee par Rojo (noeuds avec $path du fichier projet) par celle du
//      build : le code supprime du depot disparait aussi. Le reste (scripts poses dans des modeles, services) est garde tel quel.
//   4. Host : la place assemblee est publiee sur DEVELOP (en attendant qu'un Studio tout juste ferme soit vu comme tel).
// Ce qui a ete modifie a la main sur DEVELOP sans etre commite dans RoGit est ecrase : RoGit fait foi.
// Autre usage (balancing-publish.ts) : le code d'une AUTRE branche, publie sur une AUTRE place (`dest`) ; la 3D et la base restent celles de DEVELOP,
// qui n'est alors que lue.
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Db } from './db.ts'
import { publishWhenFree } from './place-publish.ts'
import { developPlaceOf, projectKey, rogitRepos, rojoManagedPaths } from './place-rogit.ts'
import type { Project } from './projects.ts'
import type { RobloxClient } from './roblox.ts'
import { MAIN, repoName, tempPlaces, type Rogit } from './rogit.ts'
import { listSlots } from './slots.ts'

export const SPLICE_SCRIPT = fileURLToPath(new URL('../lune/splice-code.luau', import.meta.url))

/** Remplace dans `place` les instances `paths` par celles de `code` (fichiers de place), ecrit `out`. Remplacable en test. */
export type Splice = (place: string, code: string, paths: string[], out: string) => Promise<{ replaced: number; removed: number; created: number }>

/** Assemblage reel : « lune run lune/splice-code.luau » (Lune installe sur le Host, LUNE_BIN sinon « lune » du PATH). */
export function luneSplice(bin: string): Splice {
  return (place, code, paths, out) => new Promise((resolve, reject) => {
    const list = `${out}.paths.json`
    writeFileSync(list, JSON.stringify(paths))
    execFile(bin, ['run', SPLICE_SCRIPT, place, code, list, out], { maxBuffer: 4 * 1024 * 1024, timeout: 5 * 60_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const why = (err as NodeJS.ErrnoException).code === 'ENOENT' ? `Lune est introuvable sur le Host (« ${bin} ») : installe-le (aftman add lune-org/lune) ou renseigne LUNE_BIN dans le .env.` : `${String(stderr || stdout).trim().slice(-500) || err.message}`
        return reject(new Error(`assemblage code + 3D impossible : ${why}`))
      }
      const line = String(stdout).trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'))
      try { resolve(JSON.parse(line ?? '') as { replaced: number; removed: number; created: number }) } catch { reject(new Error(`assemblage code + 3D : sortie de Lune illisible (${String(stdout).slice(-200)})`)) }
    })
  })
}

export interface BuildCtx { db: Db; roblox: RobloxClient; rogit: Rogit; splice: Splice; publishOpts?: Parameters<typeof publishWhenFree>[4] }
/** Une autre branche que la principale, publiee sur une autre place que DEVELOP. `check` : derniere verification, juste avant la publication (null : rien a redire). */
export interface BuildDest { branch: string; label: string; placeId: number; check: () => string | null }
export type BuildResult =
  | { ok: true; placeId: number; version: string | null; status: 'published' | 'publishing'; rogit: string | null; replaced: number; removed: number; message: string }
  | { ok: false; error: string }

const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'erreur')

/** Un seul assemblage a la fois par place publiee (deux publications qui se croisent : la derniere gagnerait au hasard). */
const building = new Set<string>()

/** Assemble le code construit par Rojo (`code`, fichier de place) et la 3D de RoGit main, puis publie le resultat sur DEVELOP. */
export async function buildDevelop(ctx: BuildCtx, userId: number, project: Project, slot: string | null, input: { code: Buffer; projectJson: string; commit: string | null }, dest?: BuildDest): Promise<BuildResult> {
  const { db, roblox, rogit } = ctx
  let paths: string[]
  try { paths = rojoManagedPaths(input.projectJson) } catch { return { ok: false, error: 'Fichier projet Rojo illisible (JSON invalide).' } }
  if (!paths.length) return { ok: false, error: "Le fichier projet Rojo ne cree aucune instance a partir des fichiers du depot (aucun noeud avec $path) : il n'y a pas de code a mettre dans la place." }
  const dev = developPlaceOf(db, project, slot)
  if ('error' in dev) return { ok: false, error: dev.error }
  const target = dest?.placeId ?? dev.placeId
  const what = `${dest?.label ?? 'DEVELOP'}${slot ? ` (${slot})` : ''}`
  const key = projectKey(db, userId, project)
  if (typeof key !== 'string') return { ok: false, error: key.error }
  const lock = String(target)
  if (building.has(lock)) return { ok: false, error: `${what} est deja en cours de construction : attends la fin de la construction en cours.` }
  building.add(lock)
  const tmp = tempPlaces()
  try {
    let develop: Buffer
    try { develop = await roblox.downloadPlace(key, String(dev.placeId)) } catch (e) { return { ok: false, error: `Recuperation de la place DEVELOP${slot ? ` (${slot})` : ''} impossible : ${errMsg(e)}` } }
    let base = tmp.write('develop.rbxl', develop)
    // la 3D : RoGit main, exportee sur DEVELOP (sans RoGit pour cet emplacement : DEVELOP telle quelle)
    let rogitNote: string | null = null
    const repo = repoName(project.id, slot)
    if ((await rogitRepos(rogit)).has(repo)) {
      try {
        const r = await rogit.exportPlace(repo, MAIN, tmp.path('world.rbxl'), base)
        base = tmp.path('world.rbxl')
        rogitNote = `3D de RoGit main (${r.commit.slice(0, 8)})${r.warnings.length ? ` ; avertissements : ${r.warnings.slice(0, 3).join(' ; ')}` : ''}`
      } catch (e) { return { ok: false, error: `Export de la 3D (RoGit main) impossible : ${errMsg(e)}. ${what} n'a pas change.` } }
    }
    let spliced: { replaced: number; removed: number }
    try { spliced = await ctx.splice(base, tmp.write('code.rbxl', input.code), paths, tmp.path('develop-built.rbxl')) } catch (e) { return { ok: false, error: `${errMsg(e)}. ${what} n'a pas change.` } }
    const refused = dest?.check()
    if (refused) return { ok: false, error: `${refused} ${what} n'a pas change.` }
    const r = await publishWhenFree(roblox, key, String(target), tmp.read('develop-built.rbxl'), ctx.publishOpts)
    if (r.status === 'failed') return { ok: false, error: `Publication de ${what} impossible : ${r.error}` }
    const branch = dest?.branch ?? 'main'
    const code = `code de ${input.commit ? `${branch}@${input.commit.slice(0, 8)}` : branch} (${spliced.replaced} dossier(s) Rojo)`
    return {
      ok: true, placeId: target, version: r.status === 'published' ? r.version : null, status: r.status, rogit: rogitNote, replaced: spliced.replaced, removed: spliced.removed,
      message: `${what} ${r.status === 'published' ? `publiee${r.version ? ` (version ${r.version})` : ''}` : 'envoyee (Roblox la traite encore)'} : ${code}${rogitNote ? ` + ${rogitNote}` : ` + ${dest ? 'la 3D actuelle de DEVELOP' : 'sa 3D actuelle'} (RoGit n'est pas actif pour cet emplacement)`}.`,
    }
  } catch (e) {
    return { ok: false, error: `Construction de ${what} impossible : ${errMsg(e)}` }
  } finally { tmp.done(); building.delete(lock) }
}

/** Emplacements a construire : ceux qui sont prets et associes a une place DEVELOP ; [] pour un projet sans emplacements = le projet entier (null). */
export function buildableSlots(db: Db, project: Project): { slots: (string | null)[]; skipped: string[] } {
  const ready = listSlots(db, project.id).filter((s) => s.status === 'ready').map((s) => s.name)
  if (!ready.length) return { slots: 'error' in developPlaceOf(db, project, null) ? [] : [null], skipped: [] }
  const slots: string[] = [], skipped: string[] = []
  for (const s of ready) ('error' in developPlaceOf(db, project, s) ? skipped : slots).push(s)
  return { slots, skipped }
}

/** Contenu de la tache Worker « place.build ». */
export const buildPayload = (project: Project, slots: (string | null)[], reason: string) => ({
  projectId: project.id, project: project.slug, url: `https://github.com/${project.github_repo}.git`, slots: slots.map((s) => s ?? ''), reason,
})
