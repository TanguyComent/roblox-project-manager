// Echanges entre la branche « balancing » et la branche principale (main, master...), par l'API GitHub avec le jeton de l'utilisateur :
//   recuperer  la principale est fusionnee dans balancing (GitHub fait la fusion ; en cas de conflit rien ne change et un agent peut s'en charger) ;
//   publier    balancing part sur la principale. Elle doit deja contenir toute la principale : les conflits ne se reglent QUE sur balancing, et ce qui
//              arrive sur la principale est exactement ce qui a ete teste. Un vrai commit de fusion (jamais de squash : les deux branches vivent
//              longtemps, un squash ferait revenir les memes conflits), puis balancing est avancee dessus. Un Worker verifie d'abord que ca compile.
// Conflits : un chat dont la branche part de balancing (chats.base_branch) y fusionne la principale ; l'utilisateur applique ensuite son resultat ici.
import { BALANCING_BRANCH, wrap } from './balancing.ts'
import { BalancingError } from './balancing-edit.ts'
import { getChat, hasPendingReply, syncChat, type ChatState } from './chats.ts'
import type { Db } from './db.ts'
import { GithubError, type GithubClient } from './github.ts'
import { buildPayload } from './place-build.ts'
import type { Project } from './projects.ts'
import { listSlots, syncSlots } from './slots.ts'
import { listJobEvents, type JobStatus } from './workers.ts'

export interface CheckState { id: number; status: JobStatus; error: string | null }
/** Le chat qui regle les conflits. `ready` : sa branche contient balancing et du travail de la principale que balancing n'a pas. */
export interface ResolveState { chatId: number; title: string; state: ChatState; ready: boolean }
export interface SyncState {
  base: string
  head: string
  /** Commits de la principale absents de balancing. */
  behind: number
  /** Commits de balancing absents de la principale, et ce qu'ils changent. */
  ahead: number
  commits: string[]
  files: { name: string; additions: number; deletions: number }[]
  check: CheckState | null
  resolve: ResolveState | null
}

const heads = async (gh: GithubClient, repo: string) => {
  const base = await gh.getDefaultBranch(repo)
  if (base === BALANCING_BRANCH) throw new BalancingError(`« ${BALANCING_BRANCH} » est la branche principale du depot : il n'y a rien a synchroniser.`, 409)
  const [main, head] = await Promise.all([gh.branchHead(repo, base), gh.branchHead(repo, BALANCING_BRANCH)])
  if (!head) throw new BalancingError(`La branche « ${BALANCING_BRANCH} » n'existe pas : recharge la page.`, 409)
  if (!main) throw new BalancingError(`La branche principale « ${base} » est vide.`, 409)
  return { base, main, head }
}

/** Derniere verification (compilation) demandee pour ce commit de balancing. */
export function checkOf(db: Db, userId: number, projectId: number, head: string): CheckState | null {
  const j = db.prepare(`SELECT id, status, error FROM jobs WHERE user_id = ? AND kind = 'place.build' AND json_extract(payload_json, '$.projectId') = ?
    AND json_extract(payload_json, '$.check') = ? ORDER BY id DESC LIMIT 1`).get(userId, projectId, head) as unknown as CheckState | undefined
  return j ? { id: j.id, status: j.status, error: j.error } : null
}

/** Tache du Worker : compiler tous les emplacements du jeu a ce commit, sans rien publier. */
export function checkPayload(db: Db, project: Project, head: string) {
  syncSlots(db, project.id)
  const ready = listSlots(db, project.id).filter((s) => s.status === 'ready').map((s) => s.name)
  return { ...buildPayload(project, ready.length ? ready : [null], `Verification de la branche ${BALANCING_BRANCH} avant sa publication`), branch: BALANCING_BRANCH, check: head }
}
export const lastLine = (db: Db, jobId: number) => listJobEvents(db, jobId).at(-1)?.text ?? null

async function resolveState(db: Db, gh: GithubClient, repo: string, userId: number, project: Project, h: { main: string; head: string }, behind: number): Promise<ResolveState | null> {
  if (!behind) return null // rien a recuperer : le dernier chat de conflits a fini son travail, ou n'est plus utile
  const row = db.prepare('SELECT id FROM chats WHERE project_id = ? AND base_branch = ? ORDER BY id DESC LIMIT 1').get(project.id, BALANCING_BRANCH) as { id: number } | undefined
  if (!row) return null
  syncChat(db, userId, row.id)
  const chat = getChat(db, project.id, row.id)!
  const pending = hasPendingReply(db, chat.id)
  let ready = false
  let done = false
  if (chat.branch_open && !pending) {
    try {
      const [mine, theirs] = await Promise.all([gh.compare(repo, h.head, chat.branch), gh.compare(repo, h.main, chat.branch)])
      ready = mine.aheadBy > 0 && theirs.behindBy < behind
      done = mine.aheadBy === 0 && mine.behindBy > 0 // deja applique : ce chat ne concerne pas les nouveaux commits de la principale
    } catch (e) { if (!(e instanceof GithubError && e.status === 404)) throw e } // branche pas encore poussee
  }
  return done ? null : { chatId: chat.id, title: chat.title, state: chat.state, ready }
}

export const syncState = (db: Db, gh: GithubClient, repo: string, userId: number, project: Project): Promise<SyncState> => wrap(async () => {
  const h = await heads(gh, repo)
  const cmp = await gh.compare(repo, h.main, h.head)
  return {
    base: h.base, head: h.head, behind: cmp.behindBy, ahead: cmp.aheadBy,
    commits: cmp.commits.map((c) => c.message.split('\n')[0]).reverse().slice(0, 30),
    files: cmp.files.map(({ name, additions, deletions }) => ({ name, additions, deletions })),
    check: checkOf(db, userId, project.id, h.head),
    resolve: await resolveState(db, gh, repo, userId, project, h, cmp.behindBy),
  }
})

export type PullReply = { pulled: number; conflict: false } | { pulled: 0; conflict: true }
/** Fusionne la branche principale dans balancing. Conflit : rien n'a change. */
export const pullMain = (gh: GithubClient, repo: string): Promise<PullReply> => wrap(async () => {
  const h = await heads(gh, repo)
  const cmp = await gh.compare(repo, h.main, h.head)
  if (!cmp.behindBy) return { pulled: 0, conflict: false }
  try {
    // aucun reglage en attente sur balancing : elle rejoint simplement la principale, sans commit de fusion inutile
    if (!cmp.aheadBy) await gh.forwardBranch(repo, BALANCING_BRANCH, h.main)
    else await gh.mergeBranch(repo, { base: BALANCING_BRANCH, head: h.main, message: `Balancing : recupere ${h.base}` })
  } catch (e) {
    if (e instanceof GithubError && e.status === 409) return { pulled: 0, conflict: true }
    if (e instanceof GithubError && e.status === 422) throw new BalancingError(`La branche a change entre-temps, ou GitHub la protege : reessaie (${e.message}).`, 409)
    throw e
  }
  return { pulled: cmp.behindBy, conflict: false }
})

/** Pose le resultat du chat de conflits sur balancing. */
export const applyResolution = (db: Db, gh: GithubClient, repo: string, userId: number, project: Project, chatId: unknown): Promise<PullReply> => wrap(async () => {
  const h = await heads(gh, repo)
  const behind = (await gh.compare(repo, h.main, h.head)).behindBy
  const r = await resolveState(db, gh, repo, userId, project, h, behind)
  if (!r || r.chatId !== chatId) throw new BalancingError('Ce chat n\'est plus celui des conflits en cours : recharge la page.', 409)
  if (!r.ready) throw new BalancingError("L'agent n'a pas encore fini : attends la fin de sa reponse.", 409)
  try {
    await gh.mergeBranch(repo, { base: BALANCING_BRANCH, head: getChat(db, project.id, r.chatId)!.branch, message: `Balancing : recupere ${h.base} (conflits regles)` })
  } catch (e) {
    if (e instanceof GithubError && e.status === 409) throw new BalancingError("Tes reglages ont encore change depuis, aux memes endroits : demande a l'agent, dans son chat, de reprendre la branche balancing a jour.", 409)
    throw e
  }
  return { pulled: behind, conflict: false }
})

/** Envoie balancing sur la branche principale. `head` : le commit que l'utilisateur a vu ; `force` : meme si la compilation n'a pas ete verifiee. */
export const pushMain = (db: Db, gh: GithubClient, repo: string, userId: number, project: Project, o: { head: unknown; force: boolean }): Promise<{ base: string; commit: string }> => wrap(async () => {
  const h = await heads(gh, repo)
  if (o.head !== h.head) throw new BalancingError(`La branche ${BALANCING_BRANCH} a change depuis : rouvre cette fenetre.`, 409)
  const cmp = await gh.compare(repo, h.main, h.head)
  if (cmp.behindBy) throw new BalancingError(`${h.base} a avance : recupere d'abord ses changements.`, 409)
  if (!cmp.aheadBy) throw new BalancingError(`Rien a publier : ${h.base} a deja tous tes reglages.`, 409)
  if (!o.force && checkOf(db, userId, project.id, h.head)?.status !== 'succeeded') throw new BalancingError("La compilation n'a pas ete verifiee.", 409)
  const list = cmp.commits.map((c) => c.message.split('\n')[0]).filter((m) => !m.startsWith('Merge ')).slice(-50)
  let commit: string
  try {
    commit = await gh.commitMerge(repo, { branch: h.base, into: h.main, from: h.head, message: `Balancing : publie sur ${h.base}\n\n${list.map((m) => `- ${m}`).join('\n')}` })
  } catch (e) {
    if (e instanceof GithubError && e.status === 422 && /fast.?forward/i.test(e.message)) throw new BalancingError(`${h.base} vient d'avancer : recupere d'abord ses changements.`, 409)
    if (e instanceof GithubError && (e.status === 422 || e.status === 403)) throw new BalancingError(`GitHub refuse d'ecrire sur ${h.base} : ${e.message}. Rien n'a change.`, 409)
    throw e
  }
  // les deux branches repartent du meme commit ; une modification enregistree entre-temps laisse simplement balancing un commit derriere
  try { await gh.forwardBranch(repo, BALANCING_BRANCH, commit) } catch (e) { if (!(e instanceof GithubError)) throw e }
  return { base: h.base, commit }
})

/** Le premier message du chat de conflits. */
export const resolvePrompt = (base: string) => `Regle les conflits entre la branche ${BALANCING_BRANCH} (mes reglages, faits dans le tableur du site) et ${base}.

Ta branche part de ${BALANCING_BRANCH}. Ouvre-la, puis fusionne ${base} dedans (project open_branch, puis sync_main) et resous chaque conflit :

- La structure vient de ${base} : lignes et colonnes ajoutees, renommees ou retirees, types, imports, fonctions.
- Mes valeurs sont gardees quand ${BALANCING_BRANCH} ne fait que regler un chiffre ou une formule. Si une ligne ou un champ a ete renomme, reporte ma valeur au nouvel endroit.
- Si la mecanique a change et que ma valeur n'a plus de sens (autre unite, autre formule, champ remplace), prends celle de ${base}.
- Garde les commentaires \`///\` (UTILITY, LOCK, FORMULA, MANUAL, ANALYSIS, PREVIEW). Une case marquee MANUAL garde sa valeur ; ne recalcule pas les autres resultats de FORMULA, le site le fait.
- Regarde aussi ce que git a fusionne sans conflit dans les fichiers .data.ts, .variables.ts et .formulas.ts : une valeur peut etre au bon endroit et ne plus vouloir dire la meme chose.

Verifie que le projet compile. Ne change rien d'autre.

Termine par la liste de tes choix, valeur par valeur : ce que tu as garde, ce que tu as pris de ${base}, et pourquoi. Signale ceux dont tu n'es pas sur. J'appliquerai ensuite ton resultat depuis l'onglet Balancing : ne le fusionne pas toi-meme.`
