// La 3D des places de test versionnee par RoGit (voir rogit.ts) : activation d'un emplacement, place a publier sur une place de test, commit a la
// liberation. La cle Roblox reste ici ; les fichiers de place ne font que passer par un dossier temporaire.
import type { Db } from './db.ts'
import { leasePlaceId, type Lease } from './place-leases.ts'
import { isBusy, publishPlaceFile } from './place-publish.ts'
import { listExperiences, type Experience, type Project } from './projects.ts'
import { getAccount, usableKey } from './roblox-accounts.ts'
import type { RobloxClient } from './roblox.ts'
import { MAIN, chatBranch, repoName, tempPlaces, type Rogit, type Summary } from './rogit.ts'
import { placeForSlot } from './slots.ts'

export interface RogitCtx { db: Db; roblox: RobloxClient; rogit: Rogit; publishOpts?: Parameters<typeof publishPlaceFile>[4] }

const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'erreur')

/** Cle Roblox du compte du projet, ou une erreur lisible. */
export function projectKey(db: Db, userId: number, project: Project): string | { error: string } {
  const account = project.roblox_account_id ? getAccount(db, userId, project.roblox_account_id) : undefined
  if (!account) return { error: "Ce projet n'a pas de compte Roblox rattache : l'utilisateur doit en choisir un sur la page du projet." }
  try { return usableKey(db, account) } catch (e) { return { error: e instanceof Error ? e.message : 'Cle Roblox invalide.' } }
}

/** Place DEVELOP d'un emplacement (null : pas d'experience Dev, ou emplacement non associe), avec une erreur lisible. */
export function developPlaceOf(db: Db, project: Project, slot: string | null): { placeId: number } | { error: string } {
  const develop = listExperiences(db, project.id).find((e) => e.kind === 'dev')
  if (!develop) return { error: "Ce projet n'a pas d'experience Dev (DEVELOP, la reference) : l'utilisateur doit l'ajouter (onglet Experiences du projet)." }
  const placeId = slot ? placeForSlot(db, develop.id, slot) : develop.place_id
  if (placeId === null) return { error: `Aucune place DEVELOP n'est associee a l'emplacement ${slot} : l'utilisateur doit l'associer (onglet Experiences du projet, experience Dev).` }
  return { placeId }
}

/** Depots RoGit existants (vide si RoGit n'est pas installe). */
export async function rogitRepos(rogit: Rogit): Promise<Set<string>> {
  if (!rogit.bin) return new Set()
  try { return new Set(await rogit.repos()) } catch { return new Set() }
}

/**
 * Active RoGit pour un emplacement : la place DEVELOP est telechargee, le depot est cree avec un premier commit sur main (rogit init --stamp : ses
 * objets 3D recoivent un RoGitId, ecrit dans le fichier), puis la place ainsi marquee est REPUBLIEE sur DEVELOP (sinon DEVELOP et RoGit ne
 * partageraient pas les memes identifiants). Si cette publication echoue (un Studio est ouvert sur DEVELOP...), le depot est supprime : rien n'a change.
 * Le .rogitignore (`ignore`, voir rogitIgnore) est ecrit avant : le premier commit et les identifiants respectent deja les exclusions.
 */
export async function activateRogit(ctx: RogitCtx, userId: number, project: Project, slot: string | null, ignore: RogitIgnore): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const { db, roblox, rogit } = ctx
  if (!rogit.bin) return { ok: false, error: "RoGit n'est pas installe sur le Host : renseigne ROGIT_BIN dans son .env." }
  const repo = repoName(project.id, slot)
  if ((await rogitRepos(rogit)).has(repo)) return { ok: false, error: `RoGit est deja actif pour ${slot ?? 'ce projet'}.` }
  const dev = developPlaceOf(db, project, slot)
  if ('error' in dev) return { ok: false, error: dev.error }
  const key = projectKey(db, userId, project)
  if (typeof key !== 'string') return { ok: false, error: key.error }
  const tmp = tempPlaces()
  try {
    let data: Buffer
    try { data = await roblox.downloadPlace(key, String(dev.placeId)) } catch (e) { return { ok: false, error: `Recuperation de la place DEVELOP impossible : ${errMsg(e)}` } }
    const file = tmp.write('develop.rbxl', data)
    await rogit.writeIgnore(repo, ignore.text)
    let init: { commit: string }
    try { init = await rogit.init(repo, file) } catch (e) { await rogit.drop(repo).catch(() => {}); throw e }
    const stamped = tmp.read('develop.rbxl')
    if (!stamped.equals(data)) {
      // des identifiants ont ete poses : DEVELOP doit les porter aussi
      const r = await publishPlaceFile(roblox, key, String(dev.placeId), stamped, ctx.publishOpts)
      if (r.status === 'failed') {
        await rogit.drop(repo)
        return { ok: false, error: isBusy(r) ? 'Un Studio est ouvert sur la place DEVELOP : ferme-le (Roblox met jusqu\'a 3 minutes a le voir), puis reessaie. Rien n\'a ete change.' : `Publication de DEVELOP avec ses identifiants impossible : ${r.error}. Rien n'a ete change.` }
      }
    }
    return { ok: true, message: `RoGit actif pour ${slot ?? 'ce projet'} : premier commit ${init.commit.slice(0, 8)} sur main${stamped.equals(data) ? ' (DEVELOP avait deja ses identifiants)' : ', DEVELOP republiee avec les identifiants de ses objets 3D'}. ${ignore.note}` }
  } catch (e) {
    return { ok: false, error: `RoGit : ${errMsg(e)}` }
  } finally { tmp.done() }
}

/**
 * Place a publier sur la place de test d'un chat : sa branche RoGit (creee depuis main a la premiere reservation), exportee avec la place DEVELOP
 * comme base pour tout ce que RoGit ne versionne pas (code, services hors 3D).
 */
export async function benchPlaceFor(ctx: RogitCtx, key: string, project: Project, slot: string | null, chatId: number): Promise<{ data: Buffer; branch: string; created: boolean } | { error: string; status: 409 | 502 }> {
  const { db, roblox, rogit } = ctx
  if (!rogit.bin) return { error: "RoGit n'est pas installe sur le Host (ROGIT_BIN) : les places de test sont indisponibles. Previens l'utilisateur.", status: 409 }
  const repo = repoName(project.id, slot)
  if (!(await rogitRepos(rogit)).has(repo)) return { error: `La 3D ${slot ? `de l'emplacement ${slot}` : 'de ce projet'} n'est pas encore versionnee : l'utilisateur doit activer RoGit (page du projet, carte « Emplacements du jeu »). Previens-le.`, status: 409 }
  const dev = developPlaceOf(db, project, slot)
  if ('error' in dev) return { error: dev.error, status: 409 }
  const tmp = tempPlaces()
  try {
    let develop: Buffer
    try { develop = await roblox.downloadPlace(key, String(dev.placeId)) } catch (e) { return { error: `Recuperation de la place DEVELOP${slot ? ` (${slot})` : ''} impossible : ${errMsg(e)}`, status: 502 } }
    const branch = chatBranch(chatId)
    const { created } = await rogit.ensureBranch(repo, branch, MAIN)
    await rogit.exportPlace(repo, branch, tmp.path('bench.rbxl'), tmp.write('develop.rbxl', develop))
    return { data: tmp.read('bench.rbxl'), branch, created }
  } catch (e) {
    return { error: `RoGit : ${errMsg(e)}`, status: 502 }
  } finally { tmp.done() }
}

/** Commit de la place de test d'un chat (sa derniere sauvegarde, Studio ferme) sur sa branche RoGit. null : ce chat n'a pas de branche (rien a faire). */
export async function commitBench(ctx: RogitCtx, project: Project, slot: string | null, chatId: number, chatTitle: string, data: Buffer): Promise<{ branch: string; commit: string; created: boolean; summary: Summary | null } | null> {
  const { rogit } = ctx
  const repo = repoName(project.id, slot)
  const branch = chatBranch(chatId)
  if (!rogit.bin || !(await rogitRepos(rogit)).has(repo)) return null
  if (!(await rogit.branches(repo)).some((b) => b.name === branch)) return null
  const tmp = tempPlaces()
  try {
    const r = await rogit.commit(repo, branch, tmp.write('bench.rbxl', data), `Chat « ${chatTitle.slice(0, 80)} » (#${chatId}) : etat de la place de test`)
    // la branche apporte de la 3D pas encore dans main : le bouton « Merger dans main » du chat apparait (voir chat-merge-3d.ts)
    if (r.created) ctx.db.prepare('UPDATE chats SET three_d = 1 WHERE id = ?').run(chatId)
    return { branch, ...r }
  } finally { tmp.done() }
}

/**
 * Commit de la derniere SAUVEGARDE d'une place en test : ce que l'utilisateur a pu y retoucher a la main (liberation depuis la page du projet).
 * null : rien a commiter (bail d'avant RoGit, ou chat sans branche). Leve une erreur lisible si la place ou RoGit est inaccessible.
 */
export async function commitTestingPlace(ctx: RogitCtx, userId: number, project: Project, lease: Lease & { experience: Experience }, chatTitle: string): Promise<Awaited<ReturnType<typeof commitBench>>> {
  if (lease.state !== 'testing' || lease.source !== 'rogit') return null
  const key = projectKey(ctx.db, userId, project)
  if (typeof key !== 'string') throw new Error(key.error)
  return commitBench(ctx, project, lease.slot, lease.chat_id, chatTitle, await ctx.roblox.downloadPlace(key, String(leasePlaceId(lease))))
}

// --- .rogitignore d'un emplacement ---------------------------------------------------------------------------------------------------------------

/** Regles par defaut de RoGit (rogit/src/ignore.rs) : le code est versionne par git et Rojo. */
const DEFAULT_RULES = ['class:LuaSourceContainer', 'Workspace/Camera']

export interface RogitIgnore { text: string; note: string }

/** Fichier projet Rojo d'un emplacement dans le depot git (celui que le Worker sert : places/<nom>/<nom>.project.json). */
export const rojoProjectPath = (slot: string | null) => (slot ? `places/${slot}/${slot}.project.json` : 'default.project.json')

/**
 * Chemins (depuis le service) des instances que Rojo cree a partir des fichiers du depot : chaque noeud de l'arbre qui a un `$path`. Tout leur
 * contenu vient du code : RoGit ne doit ni le versionner ni le fusionner (sinon chaque place synchronisee par Rojo le committerait).
 */
export function rojoManagedPaths(projectJson: string): string[] {
  const tree = (JSON.parse(projectJson) as { tree?: unknown }).tree
  const out: string[] = []
  const walk = (node: unknown, path: string[]) => {
    if (!node || typeof node !== 'object') return
    const n = node as Record<string, unknown>
    if (path.length && typeof n.$path === 'string') { out.push(path.join('/')); return }
    for (const [k, v] of Object.entries(n)) if (!k.startsWith('$') && !/[/*?!]/.test(k) && !k.startsWith('#')) walk(v, [...path, k])
  }
  walk(tree, [])
  return out
}

/** Le .rogitignore d'un emplacement : regles par defaut, plus une exclusion par dossier gere par Rojo (`project`, null si pas de fichier projet). */
export function rogitIgnore(project: { path: string; json: string } | null): RogitIgnore {
  const rojo = project ? rojoManagedPaths(project.json) : []
  const lines = [
    '# Regles d\'exclusion RoGit, ecrites par Roblox Project Manager a l\'activation (modifiables : une regle ne vaut que pour les commits suivants).',
    '# Le code est versionne par git et Rojo : scripts exclus.',
    DEFAULT_RULES[0],
    '',
    '# Camera courante du Workspace, recreee par Studio.',
    DEFAULT_RULES[1],
  ]
  if (project) lines.push('', `# Instances creees par Rojo (noeuds avec $path de ${project.path}).`, ...rojo.map((p) => `${p}/**`))
  const note = !project ? 'Aucun fichier projet Rojo trouve : seules les exclusions par defaut (scripts, camera) sont appliquees.'
    : rojo.length ? `${rojo.length} dossier(s) gere(s) par Rojo exclu(s) du versionnage (${rojo.join(', ')}).` : `Aucun dossier gere par Rojo dans ${project.path}.`
  return { text: `${lines.join('\n')}\n`, note }
}
