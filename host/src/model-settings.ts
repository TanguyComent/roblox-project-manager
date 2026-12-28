// Reglage « Default 3D software » du compte : le logiciel (Blender ou Sculta) que les agents utilisent pour construire un modele 3D quand l'utilisateur n'en precise pas.
// Il part avec chaque message de chat (tache ai.chat, champ software3d) ; voir worker/src/model-tools.ts.
import type { Db } from './db.ts'

export const SOFTWARES_3D = { blender: 'Blender', sculta: 'Sculta' } as const
export type Software3d = keyof typeof SOFTWARES_3D
export const isSoftware3d = (v: unknown): v is Software3d => typeof v === 'string' && Object.hasOwn(SOFTWARES_3D, v)

export const defaultSoftwareOf = (db: Db, userId: number): Software3d => {
  const r = db.prepare('SELECT default_software FROM model_settings WHERE user_id = ?').get(userId) as { default_software: string } | undefined
  return isSoftware3d(r?.default_software) ? r.default_software : 'blender'
}
export const setDefaultSoftware = (db: Db, userId: number, software: Software3d) => {
  db.prepare('INSERT INTO model_settings (user_id, default_software) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET default_software = excluded.default_software').run(userId, software)
}
