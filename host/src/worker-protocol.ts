// Protocole Host <-> Worker (messages JSON sur un WebSocket que le WORKER ouvre vers le Host : aucun port a ouvrir cote Worker).
// Le paquet worker/ en garde une copie des types : toute modification doit etre repercutee dans worker/src/protocol.ts.

export const WORKER_WS_PATH = '/ws/worker'
export const PROTOCOL_VERSION = 1

/** Types de taches que le Host sait envoyer. Les autres seront ajoutes avec les agents, Studio, Blender... */
export const JOB_KINDS = ['echo', 'sleep', 'git.prepare', 'git.pull', 'git.push', 'git.status', 'git.cleanup', 'ai.chat', 'library.sort', 'library.find', 'sound.sort', 'sound.find', 'git.slot', 'place.build', 'ai.usage', 'codex.login', 'codex.forget', 'art.plan', 'art.render', 'art.review'] as const
export type JobKind = (typeof JOB_KINDS)[number]

/**
 * Conversation d'une tache `ai.chat`, annoncee des que l'IA travaille (et de nouveau si la branche s'ouvre) : si la tache est coupee (arret, limite, panne),
 * le message suivant la reprend, travail interrompu compris. `branch` : la branche de travail du chat est ouverte.
 */
export interface ChatSession { provider: 'claude' | 'codex'; sessionId: string; contextHash: string; contextSent: boolean; branch: boolean }

// Worker -> Host
export type WorkerMessage =
  | { type: 'hello'; token: string; protocol: number; version: string; info: Record<string, unknown>; capabilities?: Capability[] }
  | { type: 'capabilities'; capabilities: Capability[] }
  | { type: 'heartbeat'; busyJobId: number | null }
  | { type: 'event'; jobId: number; level: 'info' | 'warn' | 'error'; text: string; kind?: 'info' | 'thinking' | 'tool' | 'text' }
  | ({ type: 'session'; jobId: number } & ChatSession)
  | { type: 'result'; jobId: number; ok: boolean; cancelled?: boolean; output?: unknown; error?: string }

// Host -> Worker
export type HostMessage =
  | { type: 'welcome'; workerId: number; name: string; heartbeatMs: number }
  | { type: 'job'; jobId: number; kind: string; payload: unknown }
  | { type: 'cancel'; jobId: number }
  | { type: 'error'; message: string }

/** Codes de fermeture applicatifs (4000-4999). */
export const CLOSE = { badToken: 4401, badHello: 4400, replaced: 4409, revoked: 4403 } as const

/**
 * Code de jumelage : une seule chaine a coller dans l'interface du Worker (adresse du Host + jeton).
 * Il contient le jeton : il est traite comme lui (affiche une seule fois). Le decodage est dans worker/src/protocol.ts.
 */
export const PAIRING_PREFIX = 'rpm1.'
export const encodePairingCode = (hostUrl: string, token: string) =>
  PAIRING_PREFIX + Buffer.from(JSON.stringify({ u: hostUrl, t: token }), 'utf8').toString('base64url')

/** Ce a quoi un Worker a acces (outils detectes sur sa machine). Seule la presence et la version sont envoyees. */
export interface Capability { id: string; label: string; version: string | null; /** Claude Code et Codex : les modeles que leur CLI annonce. */ models?: AiModel[] }
/** Un modele propose par un CLI d'IA, avec les niveaux d'effort qu'il accepte (aucun : pas reglable). `default` : celui que le CLI prend sans choix. */
export interface AiModel { id: string; label: string; efforts: string[]; default?: boolean }
