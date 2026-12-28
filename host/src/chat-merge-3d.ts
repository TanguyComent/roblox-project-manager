// Fusion de la 3D d'un chat dans DEVELOP, validee par l'utilisateur (bouton « Merger dans main », case « 3D ») : pour chaque emplacement dont le
// depot RoGit est actif, la branche du chat (chat-<id>) est fusionnee dans main (la 3D de DEVELOP). Comme pour le code, la branche doit d'abord
// contenir tout main (l'IA recupere la 3D de DEVELOP avec test_place rogit_merge, main -> sa branche) : la fusion est alors sans conflit.
// L'IA ne touche jamais a main ni a la branche d'un autre chat : seul ce bouton ecrit sur main.
import { hasPendingReply, type Chat } from './chats.ts'
import type { Db } from './db.ts'
import { leaseOfChat } from './place-leases.ts'
import { rogitRepos } from './place-rogit.ts'
import type { Project } from './projects.ts'
import { MAIN, chatBranch, describeSummary, repoName, type LogEntry, type Rogit } from './rogit.ts'
import { listSlots } from './slots.ts'

export interface Slot3d {
  /** Emplacement (null : le projet sans emplacements). */
  slot: string | null
  repo: string
  /** Commits de la branche du chat absents de main, et l'inverse. */
  ahead: number
  behind: number
  commits: { commit: string; message: string }[]
  /** Ce que la fusion changera dans main (« 3 ajouts, 1 propriete modifiee »). */
  diff: string
}
export interface Preview3d {
  /** RoGit est-il actif pour au moins un emplacement du projet ? */
  active: boolean
  branch: string
  /** Emplacements ou la branche du chat apporte de la 3D (vide : rien a fusionner). */
  slots: Slot3d[]
  blockers: string[]
  /** La branche n'a pas tout main : l'IA doit d'abord recuperer la 3D de DEVELOP. */
  behindBlocker: boolean
}

const slotLabel = (slot: string | null) => (slot ? `l'emplacement ${slot}` : 'le projet')

/** La branche du chat a-t-elle des commits RoGit pas encore fusionnes dans main ? (drapeau tenu a jour par commitBench et mergeChat3d) */
export const hasPending3d = (db: Db, chatId: number) => !!(db.prepare('SELECT three_d FROM chats WHERE id = ?').get(chatId) as { three_d: number } | undefined)?.three_d
export const setPending3d = (db: Db, chatId: number, on: boolean) => { db.prepare('UPDATE chats SET three_d = ? WHERE id = ?').run(on ? 1 : 0, chatId) }

/** Depots RoGit actifs du projet, avec leur emplacement. */
async function activeRepos(db: Db, rogit: Rogit, project: Project): Promise<{ slot: string | null; repo: string }[]> {
  if (!rogit.bin) return []
  const repos = await rogitRepos(rogit)
  const slots = listSlots(db, project.id).filter((s) => s.status === 'ready').map((s) => s.name)
  return (slots.length ? slots : [null]).map((slot) => ({ slot, repo: repoName(project.id, slot) })).filter((x) => repos.has(x.repo))
}

export async function preview3d(db: Db, rogit: Rogit, project: Project, chat: Chat): Promise<Preview3d> {
  const branch = chatBranch(chat.id)
  const p: Preview3d = { active: false, branch, slots: [], blockers: [], behindBlocker: false }
  const repos = await activeRepos(db, rogit, project)
  p.active = repos.length > 0
  try {
    for (const { slot, repo } of repos) {
      if (!(await rogit.branches(repo)).some((b) => b.name === branch)) continue
      const [mine, main] = await Promise.all([rogit.log(repo, branch, 500), rogit.log(repo, MAIN, 500)])
      const inMain = new Set(main.map((c) => c.commit))
      const inMine = new Set(mine.map((c) => c.commit))
      const ahead = mine.filter((c) => !inMain.has(c.commit))
      if (!ahead.length) continue
      const behind = main.filter((c) => !inMine.has(c.commit)).length
      p.slots.push({ slot, repo, ahead: ahead.length, behind, commits: ahead.slice(0, 50).map((c: LogEntry) => ({ commit: c.commit, message: c.message })), diff: describeSummary(await rogit.diff(repo, MAIN, branch)) })
      if (behind) {
        p.blockers.push(`3D de ${slotLabel(slot)} : DEVELOP (main RoGit) a ${behind} commit(s) que la branche du chat n'a pas : demande a l'IA de recuperer la 3D de DEVELOP (elle fusionne main dans sa branche et regle les conflits).`)
        p.behindBlocker = true
      }
    }
  } catch (e) {
    p.blockers.push(`RoGit : ${e instanceof Error ? e.message.slice(0, 300) : 'erreur'}`)
    return p
  }
  if (!p.slots.length) return p
  if (hasPendingReply(db, chat.id)) p.blockers.push("Une reponse de l'IA est en cours : attends qu'elle se termine.")
  const lease = leaseOfChat(db, chat.id)
  // une place en test ne bloque pas : sa 3D a ete commitee a sa liberation par l'IA (RoGit fait foi, la place n'est pas relue)... sauf si ce commit a echoue
  if (lease?.state === 'testing' && lease.uncommitted) {
    p.blockers.push(`La derniere 3D de la place de test « ${lease.experience.label} » n'a pas pu etre commitee dans RoGit : libere la place (onglet Experiences du projet), ce qui la recommite, puis rouvre l'apercu.`)
  }
  if (lease?.state === 'working' && p.slots.some((s) => s.slot === (lease.slot ?? null))) {
    p.blockers.push(`L'IA travaille encore sur la place de test « ${lease.experience.label} » : sa derniere 3D n'est commitee qu'a sa liberation. Attends que l'IA la rende.`)
  }
  return p
}

export type Merge3dOutcome =
  | { ok: true; slots: { slot: string | null; commit: string; text: string }[] }
  | { ok: false; error: string; status: 409 | 502 }

/** Fusionne la branche RoGit du chat dans main, emplacement par emplacement, seulement si l'apercu ne bloque pas. */
export async function mergeChat3d(db: Db, rogit: Rogit, project: Project, chat: Chat): Promise<Merge3dOutcome> {
  const p = await preview3d(db, rogit, project, chat)
  if (p.blockers.length) return { ok: false, error: p.blockers[0], status: 409 }
  if (!p.slots.length) return { ok: false, error: "La branche du chat n'apporte aucune 3D a DEVELOP.", status: 409 }
  const done: { slot: string | null; commit: string; text: string }[] = []
  for (const s of p.slots) {
    let r
    try {
      r = await rogit.merge(s.repo, MAIN, p.branch, {}, `Fusion de ${p.branch} (chat « ${chat.title.slice(0, 80)} ») dans main`)
    } catch (e) {
      return { ok: false, error: `${done.length ? `3D fusionnee pour ${done.map((d) => d.slot ?? 'le projet').join(', ')}, mais ` : ''}fusion de la 3D de ${slotLabel(s.slot)} impossible : ${e instanceof Error ? e.message.slice(0, 300) : 'erreur'}`, status: 502 }
    }
    if (r.status === 'conflicts') return { ok: false, error: `${done.length ? `3D fusionnee pour ${done.map((d) => d.slot ?? 'le projet').join(', ')}, mais ` : ''}la 3D de ${slotLabel(s.slot)} a ${r.conflicts.length} conflit(s) avec main (fusion annulee) : demande a l'IA de recuperer la 3D de DEVELOP.`, status: 409 }
    done.push({ slot: s.slot, commit: r.commit, text: s.diff })
  }
  setPending3d(db, chat.id, false)
  return { ok: true, slots: done }
}
