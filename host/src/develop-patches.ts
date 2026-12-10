// Changements 3D de DEVELOP (la place de reference) faits par un agent, seulement avec l'accord explicite de l'utilisateur :
//   1. proposed   l'agent ecrit un script Luau (decors, terrain, eclairage... jamais de code) et le REPETE sur sa place de test : le Worker l'y execute et
//                 verifie qu'il ne touche aucun script ni service hors 3D. Le script est garde ici tel quel ; un nouveau script du meme chat remplace
//                 l'ancien encore en attente (superseded).
//   2. validated  l'utilisateur, apres avoir teste, le valide d'un clic (ou rejected). La validation vaut pour CE script, pendant VALID_MS.
//   3. applying   l'agent demande a l'appliquer : verrou du projet (un seul a la fois) jusqu'a lock_until. Le Worker ouvre DEVELOP, execute le script
//                 VALIDE (recu d'ici, l'agent ne peut pas le changer), refait la verification, sauvegarde et ferme Studio, le tout borne dans le temps.
//   4. applied, ou failed (le script a echoue ou a touche autre chose que la 3D : rien n'est sauvegarde). Un echec d'infrastructure (Studio n'a pas
//      demarre, DEVELOP ouvert ailleurs) rend le changement « validated » pour reessayer. Un verrou perime (Worker plante) redevient « validated ».
import type { Db } from './db.ts'

export type PatchStatus = 'proposed' | 'validated' | 'applying' | 'applied' | 'failed' | 'rejected' | 'superseded'
export interface DevelopPatch {
  id: number; project_id: number; chat_id: number; job_id: number; slot: string | null; title: string; script: string; rehearsal: string
  status: PatchStatus; error: string | null; lock_until: number | null; place_id: number | null; version: number | null
  created_at: number; decided_at: number | null; applied_at: number | null
}

export const MAX_SCRIPT = 200_000
export const MAX_TITLE = 120
/** Duree maximale pendant laquelle un agent garde DEVELOP (au-dela, le verrou tombe tout seul). */
export const LOCK_MS = 10 * 60_000
/** Une validation n'autorise l'application que pendant ce delai (DEVELOP change : au-dela, l'utilisateur revalide). */
export const VALID_MS = 24 * 3600_000

/** Un verrou perime redevient « validated » (le Worker n'a jamais rendu compte). */
function dropStale(db: Db, projectId: number, now: number) {
  db.prepare("UPDATE develop_patches SET status = 'validated', lock_until = NULL, error = ? WHERE project_id = ? AND status = 'applying' AND lock_until < ?")
    .run("Application interrompue (delai depasse) : rien n'a ete confirme.", projectId, now)
}

export function getPatch(db: Db, id: number): DevelopPatch | undefined {
  return db.prepare('SELECT * FROM develop_patches WHERE id = ?').get(id) as unknown as DevelopPatch | undefined
}

/** Nouvelle proposition (deja repetee sur la place de test par le Worker) ; les precedentes du chat encore en attente sont remplacees. */
export function proposePatch(db: Db, p: { projectId: number; chatId: number; jobId: number; slot: string | null; title: string; script: string; rehearsal: string }, now = Date.now()): DevelopPatch {
  db.prepare("UPDATE develop_patches SET status = 'superseded' WHERE chat_id = ? AND status IN ('proposed', 'validated')").run(p.chatId)
  const r = db.prepare("INSERT INTO develop_patches (project_id, chat_id, job_id, slot, title, script, rehearsal, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?)")
    .run(p.projectId, p.chatId, p.jobId, p.slot, p.title, p.script, p.rehearsal, now)
  return getPatch(db, Number(r.lastInsertRowid))!
}

/** Decision de l'utilisateur sur une proposition en attente. */
export function decidePatch(db: Db, chatId: number, id: number, ok: boolean, now = Date.now()): DevelopPatch | null {
  const r = db.prepare("UPDATE develop_patches SET status = ?, decided_at = ?, error = NULL WHERE id = ? AND chat_id = ? AND status = 'proposed'").run(ok ? 'validated' : 'rejected', now, id, chatId)
  return Number(r.changes) > 0 ? getPatch(db, id)! : null
}

/** L'utilisateur retire son accord avant l'application. */
export function revokePatch(db: Db, chatId: number, id: number): boolean {
  return Number(db.prepare("UPDATE develop_patches SET status = 'rejected' WHERE id = ? AND chat_id = ? AND status = 'validated'").run(id, chatId).changes) > 0
}

/** Prise du verrou de DEVELOP pour appliquer un changement valide de ce chat ; une chaine : pourquoi c'est refuse. */
export function beginApply(db: Db, projectId: number, chatId: number, id: number, placeId: number, now = Date.now()): DevelopPatch | string {
  db.exec('BEGIN IMMEDIATE')
  try {
    dropStale(db, projectId, now)
    const p = getPatch(db, id)
    let why: string | null = null
    if (!p || p.chat_id !== chatId) why = `Changement DEVELOP n°${id} introuvable pour ce chat.`
    else if (p.status === 'proposed') why = `Le changement n°${id} n'est pas encore valide par l'utilisateur : il doit le tester puis cliquer « Valider » sous ta reponse. N'insiste pas.`
    else if (p.status === 'applied') why = `Le changement n°${id} est deja applique sur DEVELOP.`
    else if (p.status !== 'validated' && p.status !== 'applying') why = `Le changement n°${id} ne peut pas etre applique (etat : ${p.status}). Propose-en un nouveau si besoin.`
    else if (p.status === 'applying') why = `Le changement n°${id} est deja en cours d'application.`
    else if (now - (p.decided_at ?? 0) > VALID_MS) why = `La validation du changement n°${id} date de plus de 24 h : DEVELOP a pu changer. Repete-le sur ta place de test (develop_propose) pour que l'utilisateur le revalide.`
    else {
      const busy = db.prepare("SELECT id FROM develop_patches WHERE project_id = ? AND status = 'applying'").get(projectId) as { id: number } | undefined
      if (busy) why = `DEVELOP est deja en cours de modification par un autre agent (changement n°${busy.id}) : reessaie dans quelques minutes.`
    }
    if (why) { db.exec('COMMIT'); return why }
    db.prepare("UPDATE develop_patches SET status = 'applying', lock_until = ?, place_id = ?, error = NULL WHERE id = ?").run(now + LOCK_MS, placeId, id)
    db.exec('COMMIT')
    return getPatch(db, id)!
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

/** Compte rendu du Worker. `retry` : echec avant toute modification (le changement reste valide). */
export function finishApply(db: Db, chatId: number, id: number, r: { ok: boolean; retry?: boolean; error?: string | null; version?: number | null }, now = Date.now()): DevelopPatch | null {
  const p = getPatch(db, id)
  if (!p || p.chat_id !== chatId || p.status !== 'applying') return null
  if (r.ok) db.prepare("UPDATE develop_patches SET status = 'applied', lock_until = NULL, applied_at = ?, version = ?, error = ? WHERE id = ?").run(now, r.version ?? null, r.error ?? null, id)
  else db.prepare('UPDATE develop_patches SET status = ?, lock_until = NULL, error = ? WHERE id = ?').run(r.retry ? 'validated' : 'failed', (r.error ?? 'erreur').slice(0, 1000), id)
  return getPatch(db, id)!
}

/** Changements proposes par des reponses de l'IA (affiches sous chacune). */
export function patchesForJobs(db: Db, jobIds: number[], now = Date.now()): Map<number, DevelopPatch[]> {
  const out = new Map<number, DevelopPatch[]>()
  if (!jobIds.length) return out
  const rows = db.prepare(`SELECT * FROM develop_patches WHERE job_id IN (${jobIds.map(() => '?').join(',')}) ORDER BY id`).all(...jobIds) as unknown as DevelopPatch[]
  for (const r of rows) {
    // un verrou perime s'affiche comme le Host le traitera a la prochaine demande
    const row = r.status === 'applying' && (r.lock_until ?? 0) < now ? { ...r, status: 'validated' as const } : r
    const list = out.get(r.job_id) ?? []
    list.push(row)
    out.set(r.job_id, list)
  }
  return out
}

/** Message envoye a l'IA quand l'utilisateur valide (elle applique tout de suite). */
export const applyPrompt = (p: Pick<DevelopPatch, 'id' | 'title'>) =>
  `J'ai teste et VALIDE le changement DEVELOP n°${p.id} (« ${p.title} »). Applique-le maintenant sur DEVELOP avec test_place(action="develop_apply", patch=${p.id}), puis dis-moi le resultat.`
