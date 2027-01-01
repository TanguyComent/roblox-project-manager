// Executeurs de taches. Un executeur recoit le contenu de la tache, un signal d'annulation et une fonction pour emettre des evenements ;
// il renvoie le resultat (ou leve une erreur). Les vrais types de taches (agents, Studio, Blender...) viendront s'ajouter ici.
export interface JobContext {
  jobId: number
  payload: unknown
  /** Declenche quand le Host annule la tache ou que la connexion est perdue : l'executeur doit s'arreter vite. */
  signal: AbortSignal
  event(level: 'info' | 'warn' | 'error', text: string, kind?: 'info' | 'thinking' | 'tool' | 'text'): void
  /** Chat : annonce la conversation de l'IA des qu'elle travaille, pour que le message suivant la reprenne meme si la tache est coupee. */
  session?(s: import('./protocol.ts').ChatSession): void
  /** Depose un paquet d'apercu (dossier) sur le Host, rattache a cette tache ; sans dossier, ne depose que les metadonnees. Renvoie l'identifiant de l'apercu. */
  /** Telecharge un fichier joint par l'utilisateur (cite par cette tache) depuis le Host. */
  downloadAttachment?(id: string): Promise<Buffer>
  /** Telecharge une image de la bibliotheque de l'utilisateur (citee par cette tache de tri) depuis le Host. */
  downloadLibraryImage?(id: string): Promise<Buffer>
  /** Cherche dans les images triees de la bibliotheque de l'utilisateur (outils des agents d'UI). */
  searchLibrary?(q: { query?: string; scope?: string; style?: string; subject?: string; color?: string; ratio?: string; id?: string; similar?: string }): Promise<unknown>
  /** Demande au Host de publier des images de la bibliotheque sur Roblox (integration d'un concept dans le projet). */
  publishLibrary?(ids: string[]): Promise<unknown>
  /** Envoie les modeles 3D (construits par l'IA) au Host : bibliotheque de modeles et affichage dans le chat. */
  modelSink?: import('./models.ts').ModelSink
  /** Recherche des modeles de l'utilisateur et publication sur Roblox (outils model_search, model_get, model_publish). */
  modelsApi?: import('./model-publish-tools.ts').ModelsApi
  /** Contexte du projet (boards) : outils board_list, board_read, board_search, board_create, board_delete, board_restore. */
  boardApi?: import('./board-tools.ts').BoardApi
  /** Images generees par Codex : depot au Host, images validees par l'utilisateur (outils image_generate, image_reference). */
  imageApi?: import('./image-tools.ts').ImageApi
  /** Meshy (le Host tient la cle) : maillage a partir d'une image validee, texture d'un maillage valide (outils meshy_generate, meshy_texture). */
  meshyApi?: import('./meshy-tools.ts').MeshyApi
  /** Sons : bibliotheque de l'utilisateur et ElevenLabs (le Host tient la cle) : outils sound_generate, sound_search, sound_publish. */
  soundApi?: import('./sound-tools.ts').SoundApi
  /** Places de test du projet (outil test_place) : location, etat 3D, liberation. */
  placesApi?: import('./place-tools.ts').PlacesApi
  /** Premier message d'un chat : enregistre le nom choisi par l'IA ; le Host renvoie le titre et la branche du chat (a utiliser pour ce tour). */
  chatTitleApi?(title: string): Promise<{ title: string; branch: string }>
  /** Atelier de visuels : le lot d'images de cette tache (taches art.*, voir art.ts). */
  artApi?: import('./art.ts').ArtApi
  /** Compte IA choisi sur le site : secret de cette tache, pourcentages releves (voir ai-account.ts). */
  aiAccountApi?: import('./ai-account.ts').AiAccountApi
  /** Masque cette valeur dans tout ce que la tache renvoie au Host ou ecrit dans le journal. */
  hide?(secret: string): void
  uploadPreview?(dir: string | null, meta: import('./preview.ts').PreviewMeta): Promise<string>
}
export type JobHandler = (ctx: JobContext) => Promise<unknown>

export class JobCancelled extends Error {
  constructor() { super('Tache annulee.') }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new JobCancelled())
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); reject(new JobCancelled()) }
    signal.addEventListener('abort', onAbort, { once: true })
  })

export const defaultHandlers: Record<string, JobHandler> = {
  // Renvoie ce qu'on lui envoie : sert a verifier la chaine Host -> Worker -> Host.
  async echo({ payload, event }) {
    event('info', 'echo : tache recue')
    event('info', `echo : ${JSON.stringify(payload).slice(0, 200)}`)
    return { echo: payload }
  },

  // Attend un moment (annulable) : sert a tester la file d'attente et l'annulation.
  async sleep({ payload, signal, event }) {
    const raw = (payload as { ms?: unknown } | null)?.ms
    const ms = typeof raw === 'number' && Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 0), 60_000) : 1000
    event('info', `sleep : ${ms} ms`)
    await sleep(ms, signal)
    return { sleptMs: ms }
  },
}
