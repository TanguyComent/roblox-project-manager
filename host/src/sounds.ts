// Sons : creation par une IA (ElevenLabs, voir elevenlabs.ts) pendant un chat, lecture, publication sur Roblox (asset Audio). Fichiers dans DATA_DIR/sounds/<id>.
// Un son cree dans un chat appartient au PROJET : une IA retrouve et reutilise ceux des autres chats au lieu de payer une nouvelle generation. Il disparait avec son chat,
// sauf s'il est dans la BIBLIOTHEQUE du compte (`in_library`, voir sound-library.ts) : l'utilisateur l'y a ajoute, ou il a ete publie (le jeu s'en sert).
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { audioInfo, extOfMime } from './audio.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { DURATION, MAX_PROMPT, MAX_SOUND_BYTES, SoundError, elevenKey, type ElevenLabsClient, type SoundKind } from './elevenlabs.ts'
import { cleanScope, cleanTags } from './library.ts'
import type { PublishTarget } from './library-publish.ts'
import { publishItems, type PartResult, type PublishClient, type PublishOpts } from './models-publish.ts'

/** Generations par compte et par 24 h (garde-fou des credits contre une IA qui boucle). */
export const MAX_PER_DAY: Record<SoundKind, number> = { effect: 100, music: 20 }
const LABEL: Record<SoundKind, string> = { effect: 'effets sonores', music: 'musiques' }
const ID = /^[0-9a-f]{32}$/
export const isSoundId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)

export interface SoundRow {
  id: string; user_id: number; project_id: number | null; chat_id: number | null; job_id: number | null; source: 'generated' | 'upload'; in_library: number
  status: 'pending' | 'sorting' | 'sorted'; sort_job_id: number | null; kind: SoundKind; title: string; /** demande faite a ElevenLabs (vide : fichier depose) */ prompt: string
  description: string; category: string; subject: string; tags: string; file_name: string; origin: string; hint: string
  mime: string; duration_ms: number; sample_rate: number; looped: number; size: number; sha256: string; credits: number | null; created_at: number
  roblox_status: 'unpublished' | 'publishing' | 'published' | 'failed'; roblox_asset_id: string | null; roblox_error: string | null; roblox_owner: string | null
  published_by: string | null; published_at: number | null
}

const dir = () => join(resolve(config.dataDir), 'sounds')
const fileOf = (id: string) => join(dir(), id)
export const removeSoundFiles = (rows: { id: string }[]) => { for (const r of rows) rmSync(fileOf(r.id), { force: true }) }
/** Enregistre le fichier d'un nouveau son et rend son identifiant. */
export function writeSound(data: Buffer): string {
  const id = randomBytes(16).toString('hex')
  mkdirSync(dir(), { recursive: true })
  writeFileSync(fileOf(id), data)
  return id
}
export const cleanText = (raw: unknown) => (typeof raw === 'string' ? raw : '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()

// --- creation -------------------------------------------------------------------------------------------------------------------------------------

export const getSound = (db: Db, userId: number, id: string) =>
  isSoundId(id) ? (db.prepare('SELECT * FROM sounds WHERE id = ? AND user_id = ?').get(id, userId) as unknown as SoundRow | undefined) : undefined
export const readSound = (id: string): Buffer | null => (isSoundId(id) && existsSync(fileOf(id)) ? readFileSync(fileOf(id)) : null)

export async function createSound(db: Db, client: ElevenLabsClient, userId: number, o: { projectId: number; chatId: number; jobId: number; kind: unknown; title: unknown; prompt: unknown; duration?: unknown; loop?: unknown; vocals?: unknown; category?: unknown; tags?: unknown }): Promise<SoundRow> {
  const bad = (m: string) => new SoundError(m, 'bad_input', 400)
  if (o.kind !== 'effect' && o.kind !== 'music') throw bad('kind : « effect » ou « music ».')
  const kind: SoundKind = o.kind
  const title = cleanText(o.title).slice(0, 50)
  const prompt = cleanText(o.prompt)
  if (!title) throw bad('Titre vide.')
  if (!prompt) throw bad('Description vide.')
  if (prompt.length > MAX_PROMPT[kind]) throw bad(`Description trop longue (${MAX_PROMPT[kind]} caracteres au plus) : resume-la.`)
  const { min, max } = DURATION[kind]
  const duration = o.duration === undefined || o.duration === null ? null : o.duration
  if (duration !== null && (typeof duration !== 'number' || !(duration >= min && duration <= max))) throw bad(`duration : entre ${min} et ${max} secondes pour ${kind === 'music' ? 'une musique' : 'un effet'}.`)
  const loop = kind === 'effect' && o.loop === true
  const key = elevenKey(db, userId)
  const made = (db.prepare("SELECT COUNT(*) AS n FROM sounds WHERE user_id = ? AND source = 'generated' AND kind = ? AND created_at > ?").get(userId, kind, Date.now() - 24 * 3600_000) as { n: number }).n
  if (made >= MAX_PER_DAY[kind]) throw new SoundError(`Limite atteinte : ${MAX_PER_DAY[kind]} ${LABEL[kind]} par 24 h sur ce compte (garde-fou des credits). Ne reessaie pas ; previens l'utilisateur.`, 'limit', 429)

  const { data, credits } = await client.generate(key, { kind, prompt, duration, loop, vocals: o.vocals === true })
  const info = data.length <= MAX_SOUND_BYTES ? audioInfo(data) : null
  if (info?.ext !== 'mp3') throw new SoundError("ElevenLabs a renvoye un fichier audio illisible ou trop gros : ne reessaie pas, previens l'utilisateur.", 'rejected', 502)
  const id = writeSound(data)
  const category = cleanText(o.category) ? cleanScope(o.category) : kind === 'music' ? 'musique' : 'divers'
  try {
    db.prepare("INSERT INTO sounds (id, user_id, project_id, chat_id, job_id, source, kind, title, prompt, category, tags, duration_ms, sample_rate, looped, size, sha256, credits, created_at) VALUES (?, ?, ?, ?, ?, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, userId, o.projectId, o.chatId, o.jobId, kind, title, prompt, category, cleanTags(o.tags), info.ms, info.hz, loop ? 1 : 0, data.length, createHash('sha256').update(data).digest('hex'), credits, Date.now())
  } catch (e) { removeSoundFiles([{ id }]); throw e } // chat ou projet supprime pendant la generation
  return getSound(db, userId, id)!
}

// --- lecture --------------------------------------------------------------------------------------------------------------------------------------

/** Sons crees par ces taches, groupes par tache (ordre de creation). */
export function soundsForJobs(db: Db, jobIds: number[]): Map<number, SoundRow[]> {
  const out = new Map<number, SoundRow[]>()
  if (!jobIds.length) return out
  const rows = db.prepare(`SELECT * FROM sounds WHERE job_id IN (${jobIds.map(() => '?').join(',')}) ORDER BY created_at, rowid`).all(...jobIds) as unknown as SoundRow[]
  for (const r of rows) { const k = r.job_id as number; if (!out.has(k)) out.set(k, []); out.get(k)!.push(r) }
  return out
}

// --- publication sur Roblox (asset Audio) ------------------------------------------------------------------------------------------------------------

/** Pourquoi Roblox refuserait ce fichier (limites de sa documentation), ou null. Les sons d'ElevenLabs sont toujours dans les limites ; un fichier depose, pas forcement. */
export const publishBlocker = (s: Pick<SoundRow, 'duration_ms' | 'sample_rate' | 'size'>): string | null =>
  s.duration_ms > 7 * 60_000 ? 'Trop long pour Roblox : 7 minutes au plus.'
    : s.sample_rate > 48_000 ? `Frequence trop haute pour Roblox (${s.sample_rate} Hz) : 48 000 Hz au plus. Convertis le fichier.`
      : s.size > MAX_SOUND_BYTES ? 'Trop gros pour Roblox : 20 Mo au plus.' : null

/**
 * Publie ces sons pour la cible donnee. Un son deja publie n'est jamais renvoye ; un son en cours de moderation est seulement suivi. Un son publie entre d'office dans la
 * bibliotheque : le jeu s'en sert, il ne doit pas disparaitre avec son chat.
 */
export async function publishSounds(db: Db, client: PublishClient, sounds: SoundRow[], userId: number, target: PublishTarget, by: string, opts?: PublishOpts): Promise<PartResult[]> {
  const ok = sounds.filter((s) => {
    const why = s.roblox_status === 'unpublished' || s.roblox_status === 'failed' ? publishBlocker(s) : null
    if (why) db.prepare("UPDATE sounds SET roblox_status = 'failed', roblox_error = ? WHERE id = ?").run(why, s.id)
    return !why
  })
  const results = await publishItems(db, client, userId, ok.map((s) => ({
    table: 'sounds', kind: 'sound', name: s.title, id: s.id, assetType: 'Audio', assetName: s.title, description: (s.description || s.prompt || s.title).slice(0, 1000), data: readSound(s.id), contentType: s.mime, fileName: `sound.${extOfMime(s.mime)}`,
  })), target, by, opts)
  for (const s of ok) db.prepare("UPDATE sounds SET in_library = 1 WHERE id = ? AND roblox_status IN ('published', 'publishing')").run(s.id)
  return results
}

/** Poursuit le suivi des sons restes « en cours » de moderation (appelee a l'ouverture de la bibliotheque de sons). */
export async function syncSoundPublishing(db: Db, client: PublishClient, userId: number): Promise<void> {
  const rows = db.prepare("SELECT * FROM sounds WHERE user_id = ? AND roblox_status = 'publishing' AND roblox_op IS NOT NULL LIMIT 40").all(userId) as unknown as SoundRow[]
  // seul le suivi est demande : la cible ne sert qu'a un nouvel envoi
  if (rows.length) await publishSounds(db, client, rows, userId, { accountId: 0, creator: { userId: '0' }, owner: '' }, '', { attempts: 0 })
}

// --- suppression ----------------------------------------------------------------------------------------------------------------------------------

/** Les sons d'un chat ou d'un projet qui ne sont pas dans la bibliotheque partent avec lui. */
const deleteWhere = (db: Db, column: 'chat_id' | 'project_id', id: number) => {
  const rows = db.prepare(`SELECT id FROM sounds WHERE ${column} = ? AND in_library = 0`).all(id) as unknown as { id: string }[]
  for (const r of rows) db.prepare('DELETE FROM sounds WHERE id = ?').run(r.id)
  removeSoundFiles(rows)
}
export const deleteSoundsOfChat = (db: Db, chatId: number) => deleteWhere(db, 'chat_id', chatId)
export const deleteSoundsOfProject = (db: Db, projectId: number) => deleteWhere(db, 'project_id', projectId)
