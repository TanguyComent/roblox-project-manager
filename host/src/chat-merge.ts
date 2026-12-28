// Fusion de la branche d'un chat dans la branche principale, validee par l'utilisateur (bouton « Merger dans main ») :
// apercu (commits, fichiers, retard, blocages), puis pull request creee (ou reutilisee) et fusionnee par l'API GitHub, avec SON jeton.
// L'IA ne pousse jamais sur la branche principale ; elle fusionne seulement la principale dans sa branche (outil project sync_main) pour regler les conflits.
import { hasPendingReply, listMessages, markMerged, type Chat } from './chats.ts'
import type { Db } from './db.ts'
import { getToken } from './github-connection.ts'
import { GithubError, type GithubClient, type GithubFactory, type MergeMethod } from './github.ts'
import type { Project } from './projects.ts'

export interface MergePreview {
  repo: string | null
  base: string | null
  branch: string
  ahead: number
  behind: number
  headSha: string | null
  commits: { sha: string; message: string }[]
  files: { name: string; status: string; additions: number; deletions: number }[]
  /** A lire avant de valider (n'empechent pas la fusion). */
  warnings: string[]
  /** Empechent la fusion. `behind` : la branche doit d'abord etre synchronisee avec la principale (l'IA s'en charge). */
  blockers: string[]
  behindBlocker: boolean
}

// Fichiers qu'une branche d'IA ne devrait en general pas modifier : on le signale avant la fusion.
const SUSPICIOUS = [/(^|\/)(yarn\.lock|package-lock\.json|pnpm-lock\.yaml|bun\.lockb?)$/, /(^|\/)\.env(\..+)?$/]

const ghMessage = (e: unknown) => (e instanceof GithubError ? e.message : e instanceof Error ? e.message : 'erreur GitHub').slice(0, 300)

/** Le dernier tour de l'IA a-t-il echoue a pousser ? (GitHub ne verrait alors pas tout son travail.) */
function lastPushError(db: Db, chatId: number): string | null {
  const last = listMessages(db, chatId).filter((m) => m.role === 'assistant' && m.status === 'done').at(-1)
  return last?.details?.pushError ?? null
}

export async function mergePreview(db: Db, githubFor: GithubFactory, userId: number, project: Project, chat: Chat): Promise<MergePreview & { gh: GithubClient | null }> {
  const p: MergePreview = { repo: project.github_repo, base: null, branch: chat.branch, ahead: 0, behind: 0, headSha: null, commits: [], files: [], warnings: [], blockers: [], behindBlocker: false }
  if (!project.github_repo) { p.blockers.push("Ce projet n'a pas de depot GitHub."); return { ...p, gh: null } }
  if (!chat.branch_open) { p.blockers.push(chat.merged_pr ? `La branche a deja ete fusionnee (PR #${chat.merged_pr}) ; aucune nouvelle modification depuis.` : "L'IA n'a pas encore ouvert de branche : rien a fusionner."); return { ...p, gh: null } }
  if (chat.base_branch) { p.blockers.push(`Ce chat travaille pour la branche ${chat.base_branch} : applique son resultat depuis l'onglet Balancing.`); return { ...p, gh: null } }
  const token = getToken(db, userId)
  if (!token) { p.blockers.push('Connecte ton compte GitHub (page Compte) pour fusionner.'); return { ...p, gh: null } }
  const gh = githubFor(token)
  try {
    p.base = await gh.getDefaultBranch(project.github_repo)
    const cmp = await gh.compare(project.github_repo, p.base, chat.branch)
    Object.assign(p, { ahead: cmp.aheadBy, behind: cmp.behindBy, headSha: cmp.headSha, commits: cmp.commits, files: cmp.files })
  } catch (e) {
    p.blockers.push(e instanceof GithubError && e.status === 404 ? `La branche ${chat.branch} n'est pas (encore) sur GitHub.` : `GitHub : ${ghMessage(e)}`)
    return { ...p, gh }
  }
  if (hasPendingReply(db, chat.id)) p.blockers.push("Une reponse de l'IA est en cours : attends qu'elle se termine.")
  const pushError = lastPushError(db, chat.id)
  if (pushError) p.blockers.push(`Le dernier push de l'IA a echoue : GitHub n'a pas tout son travail (${pushError.slice(0, 160)}).`)
  if (!p.ahead) p.blockers.push(`La branche n'apporte rien de plus que ${p.base}.`)
  if (p.behind) {
    p.blockers.push(`La branche a ${p.behind} commit(s) de retard sur ${p.base} : demande a l'IA de se synchroniser (elle fusionne ${p.base} dans sa branche et regle les conflits).`)
    p.behindBlocker = true
  }
  const odd = p.files.map((f) => f.name).filter((n) => SUSPICIOUS.some((re) => re.test(n)))
  if (odd.length) p.warnings.push(`Fichiers rarement modifies volontairement : ${odd.join(', ')}. Verifie qu'ils doivent bien partir dans ${p.base}.`)
  if (p.files.length >= 300) p.warnings.push('Plus de 300 fichiers modifies : la liste est tronquee.')
  return { ...p, gh }
}

export type MergeOutcome =
  | { ok: true; pr: { number: number; url: string }; method: MergeMethod; sha: string; branch: string }
  | { ok: false; error: string; status: 400 | 409 | 502; pr?: { number: number; url: string } }

/** Fusionne la branche du chat : seulement si l'apercu ne bloque pas et que sa tete est toujours `expectedSha` (ce que l'utilisateur a vu). */
export async function mergeChat(db: Db, githubFor: GithubFactory, userId: number, project: Project, chat: Chat, o: { method: MergeMethod; expectedSha: string }): Promise<MergeOutcome> {
  const p = await mergePreview(db, githubFor, userId, project, chat)
  if (p.blockers.length || !p.gh || !p.base || !p.headSha) return { ok: false, error: p.blockers[0] ?? 'Fusion impossible.', status: 409 }
  if (o.expectedSha !== p.headSha) return { ok: false, error: "La branche a change depuis l'apercu : rouvre-le pour voir ses nouveaux commits.", status: 409 }
  const repo = project.github_repo!
  const body = `Fusion de la branche du chat « ${chat.title} » (Roblox Project Manager).\n\n${p.commits.map((c) => `- ${c.message.split('\n')[0]}`).slice(0, 50).join('\n')}`
  let pr: { number: number; url: string }
  try {
    pr = await p.gh.ensurePullRequest(repo, { head: chat.branch, base: p.base, title: chat.title, body })
  } catch (e) { return { ok: false, error: `Pull request impossible : ${ghMessage(e)}`, status: 502 } }
  try {
    const r = await p.gh.mergePullRequest(repo, pr.number, { method: o.method, sha: p.headSha, ...(o.method === 'squash' ? { title: `${chat.title} (#${pr.number})`, message: body } : {}) })
    markMerged(db, chat, pr, o.method)
    return { ok: true, pr, method: o.method, sha: r.sha, branch: chat.branch }
  } catch (e) {
    const status = e instanceof GithubError ? e.status : 0
    const why = status === 405 ? `GitHub refuse la fusion (${ghMessage(e)}) : branche protegee, verifications en attente ou methode « ${o.method === 'squash' ? 'squash' : 'merge commit'} » desactivee sur le depot. La pull request reste ouverte.`
      : status === 409 ? "La branche a change pendant la fusion : rouvre l'apercu."
      : `Fusion impossible : ${ghMessage(e)}`
    return { ok: false, error: why, status: status === 409 || status === 405 ? 409 : 502, pr }
  }
}
