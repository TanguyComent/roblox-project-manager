// ElevenLabs (https://elevenlabs.io) : effets sonores et musiques pour les IA des chats. Le Host tient la cle d'API (une par compte, chiffree) et fait TOUS les appels :
// la cle ne va jamais au Worker. Les sons crees sont ranges et publies par sounds.ts.
//
// Les messages d'erreur (SoundError.message) sont ecrits POUR L'IA : ils disent quoi faire (le plus souvent : ne pas reessayer, prevenir l'utilisateur).
import { decryptSecret, encryptSecret } from './crypto.ts'
import type { Db } from './db.ts'

export const ELEVENLABS_API = 'https://api.elevenlabs.io'
/** Modeles : les anciens (eleven_text_to_sound_v2, music_v1), encore proposes par defaut par l'API, sont retires debut 2027. */
export const MODELS = { effect: 'eleven_text_to_sound_v3', music: 'music_v2_5' } as const
/** MP3 44,1 kHz 128 kbit/s : accepte par Roblox (48 kHz au plus) et disponible sur tous les abonnements ElevenLabs. */
export const OUTPUT_FORMAT = 'mp3_44100_128'
/** Durees en secondes. Effet : limites de l'API. Musique : Roblox accepte 7 min, on s'arrete avant (credits, temps de generation). */
export const DURATION = { effect: { min: 0.5, max: 30 }, music: { min: 3, max: 240 } } as const
export const MAX_PROMPT = { effect: 450, music: 2000 } as const
/** Taille maximale d'un fichier audio (limite de Roblox). */
export const MAX_SOUND_BYTES = 20 * 1024 * 1024
export type SoundKind = keyof typeof MODELS

export class SoundError extends Error {
  status: 400 | 403 | 404 | 409 | 429 | 502
  code: string
  constructor(message: string, code = 'error', status: SoundError['status'] = 409) { super(message); this.code = code; this.status = status }
}

// --- cle d'API -----------------------------------------------------------------------------------------------------------------------------------

const NOT_CONFIGURED = "ElevenLabs n'est pas configure : l'utilisateur n'a pas encore enregistre de cle d'API ElevenLabs (page Compte du site). Ce n'est pas une erreur de ta part et rien n'est casse : "
  + "ne reessaie pas pendant cette reponse. Dis-le simplement a l'utilisateur en une phrase, et continue le reste du travail sans ce son."

export function cleanElevenKey(raw: string): string | { error: string } {
  const k = raw.trim()
  if (!k) return { error: "Colle ta cle d'API ElevenLabs." }
  if (k.length < 20 || k.length > 200 || !/^[\x21-\x7e]+$/.test(k)) return { error: "Cette cle ne ressemble pas a une cle d'API ElevenLabs (elle commence en general par « sk_ »)." }
  return k
}

export function setElevenKey(db: Db, userId: number, key: string) {
  db.prepare('INSERT INTO elevenlabs_keys (user_id, key_enc, key_hint, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET key_enc = excluded.key_enc, key_hint = excluded.key_hint, updated_at = excluded.updated_at')
    .run(userId, encryptSecret(key), key.slice(-4), Date.now())
}
export const deleteElevenKey = (db: Db, userId: number) => Number(db.prepare('DELETE FROM elevenlabs_keys WHERE user_id = ?').run(userId).changes) > 0
export const elevenKeyInfo = (db: Db, userId: number) =>
  db.prepare('SELECT key_hint AS hint, updated_at AS updatedAt FROM elevenlabs_keys WHERE user_id = ?').get(userId) as { hint: string; updatedAt: number } | undefined
export function elevenKey(db: Db, userId: number): string {
  const r = db.prepare('SELECT key_enc FROM elevenlabs_keys WHERE user_id = ?').get(userId) as { key_enc: string } | undefined
  if (!r) throw new SoundError(NOT_CONFIGURED, 'not_configured')
  try { return decryptSecret(r.key_enc) } catch { throw new SoundError(NOT_CONFIGURED, 'not_configured') }
}

// --- client de l'API ------------------------------------------------------------------------------------------------------------------------------

export interface SoundRequest {
  kind: SoundKind
  prompt: string
  /** Secondes ; null : ElevenLabs choisit d'apres la description. */
  duration: number | null
  /** Effet seulement : boucle sans raccord audible. */
  loop: boolean
  /** Musique seulement : autorise le chant (sinon instrumental garanti). */
  vocals: boolean
}
export interface ElevenLabsClient { generate(key: string, r: SoundRequest): Promise<{ data: Buffer; /** credits consommes, si ElevenLabs le dit */ credits: number | null }> }

/** Traduit une reponse en erreur d'ElevenLabs en message utile pour l'IA. `detail` : { type, code, status (ancien champ), message }, une liste (422) ou un texte. */
export function elevenFailure(status: number, body: unknown): SoundError {
  const raw = body && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined
  const d = (Array.isArray(raw) ? { message: (raw[0] as { msg?: unknown } | undefined)?.msg } : raw && typeof raw === 'object' ? raw : { message: raw }) as Record<string, unknown>
  const codes = [d.code, d.status].filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 60))
  const is = (...list: string[]) => codes.some((x) => list.includes(x))
  const why = typeof d.message === 'string' ? d.message.replace(/\s+/g, ' ').slice(0, 300) : ''
  const stop = " Ne reessaie pas pendant cette reponse : dis-le a l'utilisateur en une phrase."
  // l'ancienne API repond 401 pour tout (credits, permissions) : le code passe donc avant le statut HTTP
  if (status === 402 || is('insufficient_credits', 'quota_exceeded')) return new SoundError(`Le compte ElevenLabs de l'utilisateur n'a plus assez de credits.${stop}`, 'no_credits')
  if (is('subscription_required', 'feature_not_available', 'paid_plan_required')) return new SoundError(`L'abonnement ElevenLabs de l'utilisateur ne permet pas cette generation (il faut peut-etre un abonnement superieur).${stop}`, 'plan')
  if (is('insufficient_permissions', 'missing_permissions')) return new SoundError(`La cle d'API ElevenLabs de l'utilisateur n'a pas la permission necessaire (« Sound Effects » pour un effet, « Music Generation » pour une musique) : il doit l'activer sur la cle, chez ElevenLabs.${stop}`, 'forbidden')
  if (codes.some((x) => /bad_prompt|moderation|content_policy|terms_of_service/.test(x))) return new SoundError(`ElevenLabs a refuse la description${why ? ` : ${why}` : ''}. Reformule-la une seule fois, sans nom d'artiste, de marque ni d'oeuvre existante.`, 'moderation')
  if (is('daily_generation_limit_reached')) return new SoundError(`Limite quotidienne du compte ElevenLabs atteinte.${stop}`, 'limit', 429)
  if (status === 429) return new SoundError('ElevenLabs est sature (trop de generations en meme temps) : attends un peu avant de reessayer, une seule fois.', 'busy', 429)
  if (status === 401) return new SoundError(`La cle d'API ElevenLabs de l'utilisateur est refusee (invalide ou revoquee) : il doit la remplacer sur la page Compte.${stop}`, 'key_invalid')
  if (status === 403) return new SoundError(`ElevenLabs refuse l'acces${why ? ` : ${why}` : ''}.${stop}`, 'forbidden')
  if (status >= 500) return new SoundError(`ElevenLabs ne repond pas correctement (HTTP ${status}) : c'est de leur cote. Reessaie plus tard, une seule fois ; sinon previens l'utilisateur.`, 'unavailable', 502)
  return new SoundError(`ElevenLabs a refuse la demande (HTTP ${status}${codes[0] ? `, ${codes[0]}` : ''}${why ? ` : ${why}` : ''}). Ne reessaie pas a l'identique ; previens l'utilisateur si tu ne vois pas quoi corriger.`, 'rejected', 502)
}

export function createElevenLabsClient(o: { fetchImpl?: typeof fetch; base?: string; sleep?: (ms: number) => Promise<void> } = {}): ElevenLabsClient {
  const f = o.fetchImpl ?? fetch
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const call = async (key: string, r: SoundRequest) => {
    const url = new URL(r.kind === 'music' ? '/v1/music' : '/v1/sound-generation', o.base ?? ELEVENLABS_API)
    url.searchParams.set('output_format', OUTPUT_FORMAT)
    const body = r.kind === 'music'
      ? { prompt: r.prompt, model_id: MODELS.music, force_instrumental: !r.vocals, ...(r.duration ? { music_length_ms: Math.round(r.duration * 1000) } : {}) }
      : { text: r.prompt, model_id: MODELS.effect, loop: r.loop, ...(r.duration ? { duration_seconds: r.duration } : {}) }
    let res: Response
    let data: Buffer
    try {
      res = await f(url, { method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) })
      data = Buffer.from(await res.arrayBuffer())
    } catch { throw new SoundError("ElevenLabs est injoignable (reseau ou delai depasse) ; la generation a peut-etre quand meme consomme des credits. Reessaie une seule fois ; sinon previens l'utilisateur.", 'unavailable', 502) }
    if (!res.ok) {
      let j: unknown = null
      try { j = JSON.parse(data.toString('utf8')) } catch { /* corps non JSON */ }
      throw elevenFailure(res.status, j)
    }
    const cost = Number(res.headers.get('character-cost') ?? NaN)
    return { data, credits: Number.isFinite(cost) ? Math.round(cost) : null }
  }
  return {
    // trop de generations en meme temps (la limite depend de l'abonnement) : rien n'a ete genere, on attend son tour
    async generate(key, r) {
      for (let n = 0; ; n++) {
        try { return await call(key, r) } catch (e) {
          if (!(e instanceof SoundError) || e.code !== 'busy' || n >= 3) throw e
          await sleep(3000 * (n + 1))
        }
      }
    },
  }
}
