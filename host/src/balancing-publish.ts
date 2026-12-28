// « Publier » du tableur de balancing : le code de la branche « balancing » + la 3D de DEVELOP (RoGit main), publies sur une place choisie par
// l'utilisateur, pour tester ses reglages en jeu sans toucher a DEVELOP. C'est la construction de DEVELOP (tache « place.build », voir place-build.ts)
// avec une autre branche et une autre destination : les deux sont ecrites dans la tache par le Host, jamais choisies par le Worker.
// Publier remplace la place : refuse si un agent l'a reservee ; la place des joueurs (Release) demande de taper le nom du projet.
import { BALANCING_BRANCH } from './balancing.ts'
import { BalancingError } from './balancing-edit.ts'
import type { Db } from './db.ts'
import { buildPayload, type BuildDest } from './place-build.ts'
import { listBenches } from './place-leases.ts'
import { developPlaceOf } from './place-rogit.ts'
import { KIND_LABEL, listExperiences, type Experience, type ExperienceKind, type Project } from './projects.ts'
import { listSlots, placeForSlot, syncSlots } from './slots.ts'
import { listJobEvents, type JobStatus } from './workers.ts'

export interface TargetPlace { slot: string | null; placeId: number }
/** Une experience ou publier. `blocked` : pourquoi c'est impossible pour l'instant. */
export interface Target { experienceId: number; label: string; kind: ExperienceKind; kindLabel: string; places: TargetPlace[]; blocked: string | null }
export interface PublishJob { id: number; status: JobStatus; label: string; places: (TargetPlace & { done: boolean; url: string })[]; events: { level: string; text: string }[]; error: string | null }
export interface PublishReply { targets: Target[]; job: PublishJob | null }

/** La place d'une experience pour un emplacement ; comme pour les agents, un banc d'essai sans association sert avec sa place de depart. */
const placeFor = (db: Db, e: Experience, slot: string | null) => (slot ? placeForSlot(db, e.id, slot) ?? (e.kind === 'bench' ? e.place_id : null) : e.place_id)

const leaseProblem = (db: Db, project: Project, experienceId: number) => {
  const l = listBenches(db, project.id).find((b) => b.experience.id === experienceId)?.lease
  if (!l) return null
  return l.state === 'working' ? `Un agent travaille sur cette place (chat « ${l.chat_title} »).` : `Reservee pour le test du chat « ${l.chat_title} » : libere-la dans l'onglet Experiences.`
}

export function publishTargets(db: Db, project: Project): Target[] {
  syncSlots(db, project.id)
  const ready = listSlots(db, project.id).filter((s) => s.status === 'ready').map((s) => s.name)
  // la 3D et la base viennent de la place DEVELOP de l'emplacement : sans elle, rien a assembler
  const slots = (ready.length ? ready : [null]).filter((s) => !('error' in developPlaceOf(db, project, s)))
  return listExperiences(db, project.id).map((e) => {
    const places = slots.map((slot) => ({ slot, placeId: placeFor(db, e, slot) })).filter((p): p is TargetPlace => p.placeId !== null)
    const blocked = !slots.length ? "La 3D vient de DEVELOP : ajoute l'experience Dev et associe ses places aux emplacements (onglet Experiences)."
      : !places.length ? "Aucune de ses places n'est associee a un emplacement du jeu (onglet Experiences)."
        : leaseProblem(db, project, e.id)
    return { experienceId: e.id, label: e.label, kind: e.kind, kindLabel: KIND_LABEL[e.kind], places, blocked }
  })
}

/** Contenu de la tache, une fois la demande verifiee ; BalancingError sinon. */
export function publishPayload(db: Db, project: Project, b: Record<string, unknown>) {
  if (!project.github_repo) throw new BalancingError("Ce projet n'a pas de depot GitHub.", 400)
  const t = publishTargets(db, project).find((x) => x.experienceId === b.experienceId)
  if (!t) throw new BalancingError('Experience introuvable : recharge la page.', 400)
  if (t.blocked) throw new BalancingError(t.blocked, 409)
  const asked = Array.isArray(b.slots) ? [...new Set(b.slots)] : []
  const places = t.places.filter((p) => asked.includes(p.slot))
  if (!places.length || places.length !== asked.length) throw new BalancingError('Place introuvable : recharge la page.', 400)
  if (new Set(places.map((p) => p.placeId)).size !== places.length) throw new BalancingError("Ces emplacements partagent la meme place : publie-les l'un apres l'autre.", 400)
  if (t.kind === 'release' && b.confirm !== project.name) throw new BalancingError(`« ${t.label} » est le jeu des joueurs : tape le nom du projet pour confirmer.`, 400)
  const running = db.prepare(`SELECT 1 FROM jobs WHERE kind = 'place.build' AND status IN ('queued', 'running') AND json_extract(payload_json, '$.target.experienceId') = ?`).get(t.experienceId)
  if (running) throw new BalancingError(`Une publication sur « ${t.label} » est deja en cours.`, 409)
  return {
    ...buildPayload(project, places.map((p) => p.slot), `Publication de la branche ${BALANCING_BRANCH} sur « ${t.label} »`),
    branch: BALANCING_BRANCH,
    target: { experienceId: t.experienceId, label: t.label, places: Object.fromEntries(places.map((p) => [p.slot ?? '', p.placeId])) },
  }
}

interface Payload { branch?: unknown; target?: unknown }
const targetOf = (p: Payload) => {
  const t = (p.target ?? {}) as { experienceId?: unknown; label?: unknown; places?: unknown }
  return { experienceId: t.experienceId, label: String(t.label ?? ''), places: (t.places && typeof t.places === 'object' ? t.places : {}) as Record<string, number> }
}

/** Destination d'une tache en cours, reverifiee : la place doit toujours etre celle qui a ete choisie, et libre. */
export function destOf(db: Db, project: Project, slot: string | null, payload: Payload): BuildDest | { error: string } {
  const t = targetOf(payload)
  const e = listExperiences(db, project.id).find((x) => x.id === t.experienceId)
  const placeId = t.places[slot ?? '']
  if (payload.branch !== BALANCING_BRANCH || !e || !placeId || placeFor(db, e, slot) !== placeId) return { error: 'La place choisie a change dans le projet depuis la demande : relance la publication.' }
  return { branch: BALANCING_BRANCH, label: e.label, placeId, check: () => leaseProblem(db, project, e.id) }
}

/** Derniere publication demandee depuis le tableur de ce projet : la page la suit, meme apres un rechargement. */
export function lastPublish(db: Db, userId: number, projectId: number): PublishJob | null {
  const j = db.prepare(`SELECT id, status, payload_json, result_json, error FROM jobs WHERE user_id = ? AND kind = 'place.build'
    AND json_extract(payload_json, '$.projectId') = ? AND json_extract(payload_json, '$.target.experienceId') IS NOT NULL ORDER BY id DESC LIMIT 1`).get(userId, projectId) as { id: number; status: JobStatus; payload_json: string; result_json: string | null; error: string | null } | undefined
  if (!j) return null
  const t = targetOf(JSON.parse(j.payload_json) as Payload)
  const built = j.status === 'succeeded' && j.result_json ? (JSON.parse(j.result_json) as { built?: unknown }).built : []
  return {
    id: j.id, status: j.status, label: t.label, error: j.error,
    places: Object.entries(t.places).map(([slot, placeId]) => ({ slot: slot || null, placeId, done: Array.isArray(built) && built.includes(slot || t.label), url: `https://www.roblox.com/games/${placeId}` })),
    events: listJobEvents(db, j.id).slice(-8).map((e) => ({ level: e.level, text: e.text })),
  }
}
