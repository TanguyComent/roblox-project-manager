// Limites de ressources propres a la machine : combien d'instances de Blender / de Roblox Studio tournent en meme temps sur ce Worker.
// Les sessions IA (Claude, Codex) ne sont pas limitees. Une tache qui a besoin d'une ressource pleine attend son tour ; les autres continuent.
import { readLimit, type ResourceName } from './config.ts'

export type { ResourceName }

const active: Record<ResourceName, number> = { blender: 0, studio: 0 }
const waiting: Record<ResourceName, (() => void)[]> = { blender: [], studio: [] }

/** Le nombre d'instances est relu a chaque demande : un changement du .env s'applique sans redemarrer. */
let limitOf: (r: ResourceName) => number = (r) => readLimit(r)
export const setLimitSource = (fn: (r: ResourceName) => number) => { limitOf = fn }

function wake(r: ResourceName) {
  while (waiting[r].length && active[r] < limitOf(r)) waiting[r].shift()!()
}

/**
 * Attend une place pour `resource` puis la reserve ; renvoie la fonction qui la rend. `onWait` est appele une fois si la tache doit patienter.
 * Annulable : si `signal` s'arrete pendant l'attente, la promesse est rejetee sans avoir pris de place.
 */
export function acquire(resource: ResourceName, signal: AbortSignal, onWait?: () => void): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Annule.'))
    const take = () => {
      signal.removeEventListener('abort', cancel)
      active[resource]++
      let released = false
      resolve(() => { if (released) return; released = true; active[resource]--; wake(resource) })
    }
    const cancel = () => {
      const i = waiting[resource].indexOf(take)
      if (i >= 0) waiting[resource].splice(i, 1)
      reject(new Error('Annule.'))
    }
    if (active[resource] < limitOf(resource)) return take()
    onWait?.()
    waiting[resource].push(take)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export const usage = (r: ResourceName) => ({ active: active[r], waiting: waiting[r].length, limit: limitOf(r) })
