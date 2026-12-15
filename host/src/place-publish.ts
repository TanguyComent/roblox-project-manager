// « Publish last saved » : publie la derniere version SAUVEGARDEE d'une place (Ctrl+S dans Studio, publiee ou non) telle quelle.
// 1. API Asset Delivery : fichier de la derniere version sauvegardee (permission legacy-asset:manage) ;
// 2. API Assets, Update Asset avec published=true : ce meme fichier devient une nouvelle version, publiee (permission universe:publish) ;
// 3. Roblox traite l'envoi de facon asynchrone : on interroge l'operation quelques fois avant de rendre la main.
// Le HOST fait tout : la cle d'API ne le quitte jamais.
import { RobloxError, type RobloxClient } from './roblox.ts'

type Client = Pick<RobloxClient, 'downloadPlace' | 'publishPlace' | 'getPlaceOperation'>
export type PlacePublishResult =
  | { status: 'published'; version: string | null }
  | { status: 'publishing' }
  | { status: 'failed'; error: string }
interface Opts { sleep?: (ms: number) => Promise<void>; attempts?: number; delayMs?: number }

export async function publishLastSaved(client: Client, apiKey: string, placeId: string, opts: Opts = {}): Promise<PlacePublishResult> {
  let data: Buffer
  try { data = await client.downloadPlace(apiKey, placeId) } catch (e) { return { status: 'failed', error: `recuperation de la derniere version sauvegardee impossible : ${message(e)}` } }
  return publishPlaceFile(client, apiKey, placeId, data, opts)
}

const message = (e: unknown) => (e instanceof Error ? e.message : 'erreur Roblox')

/** Publie un fichier de place (.rbxl / .rbxlx) sur `placeId` et attend la fin de l'operation (quelques essais). */
export async function publishPlaceFile(client: Pick<Client, 'publishPlace' | 'getPlaceOperation'>, apiKey: string, placeId: string, data: Buffer, opts: Opts = {}): Promise<PlacePublishResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const attempts = opts.attempts ?? 10
  const delayMs = opts.delayMs ?? 1500

  let operationId: string
  try { ({ operationId } = await client.publishPlace(apiKey, placeId, data)) } catch (e) {
    const groupHint = e instanceof RobloxError && (e.status === 401 || e.status === 403) ? ' (une cle creee sous un groupe ne peut pas avoir la permission de publier : il faut une cle de compte utilisateur)' : ''
    return { status: 'failed', error: `publication refusee : ${message(e)}${groupHint}` }
  }

  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(delayMs)
    try {
      const op = await client.getPlaceOperation(apiKey, operationId)
      // « Server is busy » : en pratique, la place de DESTINATION (celle qui recoit la nouvelle version) est ouverte dans Studio (session Team Create en cours) ;
      // Roblox refuse alors toute version envoyee par l'API. La place SOURCE (dont on telecharge la derniere sauvegarde) peut, elle, rester ouverte.
      if (op.error) return { status: 'failed', error: `publication refusee par Roblox : ${op.error}${/server is busy/i.test(op.error) ? ` — en general, la place de destination (${placeId}, celle qu'on publie) est encore ouverte dans Studio : ferme les sessions Studio sur cette place, attends une minute, puis reessaie. La place dont on recupere le contenu peut rester ouverte.` : ''}` }
      if (!op.done) continue
      if (!op.published) return { status: 'failed', error: `Roblox a enregistre la version${op.version ? ` ${op.version}` : ''} sans la publier.` }
      return { status: 'published', version: op.version }
    } catch (e) {
      if (e instanceof RobloxError && e.status >= 500) continue // panne passagere : on reessaie
      return { status: 'failed', error: `suivi de la publication impossible : ${message(e)}` }
    }
  }
  return { status: 'publishing' }
}

export const isBusy = (r: PlacePublishResult) => r.status === 'failed' && /server is busy/i.test(r.error)

/**
 * Comme publishPlaceFile, mais pour une place dont on vient de FERMER Studio : Roblox met un moment a voir que la session Team Create est terminee
 * et repond « Server is busy » entre-temps. On reessaie alors quelques fois (par defaut 9 fois, 20 s d'ecart : environ trois minutes ; mesure : 72 s apres la fermeture de Studio).
 */
export async function publishWhenFree(client: Pick<Client, 'publishPlace' | 'getPlaceOperation'>, apiKey: string, placeId: string, data: Buffer, opts: Opts & { busyRetries?: number; busyDelayMs?: number } = {}): Promise<PlacePublishResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let r = await publishPlaceFile(client, apiKey, placeId, data, opts)
  for (let i = 0; i < (opts.busyRetries ?? 9) && isBusy(r); i++) {
    await sleep(opts.busyDelayMs ?? 20_000)
    r = await publishPlaceFile(client, apiKey, placeId, data, opts)
  }
  return r
}
