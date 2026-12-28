// Meshy (https://www.meshy.ai) : generation de modeles 3D a partir d'une image, pour les IA des chats. Le Host tient la cle d'API (une par compte, chiffree) et fait TOUS
// les appels a Meshy : la cle ne va jamais au Worker. Les credits Meshy coutent cher, d'ou deux etapes, chacune decidee par l'utilisateur :
//   1. maillage SEUL (sans texture) a partir d'une image que l'utilisateur a validee dans le chat ;
//   2. texture, seulement sur un modele dont l'utilisateur a valide le maillage (models.meshy_approved), avec l'image d'origine comme reference de style.
// Le rig et les animations sont faits par l'IA dans Blender (gratuit), pas par Meshy.
//
// Meshy ne garde les fichiers que 3 jours : le GLB est telecharge des que la tache reussit (DATA_DIR/meshy/<id>.glb).
// Les messages d'erreur (MeshyError.message) sont ecrits POUR L'IA : ils disent quoi faire (le plus souvent : ne pas reessayer, prevenir l'utilisateur).
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { config } from './config.ts'
import { decryptSecret, encryptSecret } from './crypto.ts'
import type { Db } from './db.ts'
import { getGenerated, readGenerated } from './generated.ts'
import { readBytes } from './attachments.ts'
import { getImage, readImage } from './library.ts'
import { currentModel, getModel } from './models.ts'

export const MESHY_API = 'https://api.meshy.ai'
/** Taille maximale d'un GLB recu de Meshy. */
export const MAX_MESHY_GLB = 100 * 1024 * 1024
/** Reduction finale (remesh) : Roblox refuse plus de 20 000 triangles par maillage. */
export const POLYCOUNT = { min: 1000, max: 20000, default: 10000 }
export const POSES = ['a-pose', 't-pose'] as const
/** Taches Meshy lancees par compte et par jour (garde-fou contre une IA qui boucle). */
export const MAX_TASKS_PER_DAY = 30

// --- cle d'API -----------------------------------------------------------------------------------------------------------------------------------

export class MeshyError extends Error {
  status: 400 | 403 | 404 | 409 | 429 | 502
  code: string
  constructor(message: string, code = 'error', status: MeshyError['status'] = 409) { super(message); this.code = code; this.status = status }
}

const NOT_CONFIGURED = "Meshy n'est pas configure : l'utilisateur n'a pas encore enregistre de cle d'API Meshy (page Compte du site). Ce n'est pas une erreur de ta part et rien n'est casse : "
  + "ne reessaie pas pendant cette reponse. Dis-le simplement a l'utilisateur en une phrase, et propose une alternative si elle a du sens (construire le modele toi-meme avec model_build d'apres l'image validee)."

export function cleanMeshyKey(raw: string): string | { error: string } {
  const k = raw.trim()
  if (!k) return { error: 'Colle ta cle d\'API Meshy.' }
  if (k.length < 12 || k.length > 200 || /\s/.test(k) || !/^[\x21-\x7e]+$/.test(k)) return { error: 'Cette cle ne ressemble pas a une cle d\'API Meshy (elle commence en general par « msy_ »).' }
  return k
}

export function setMeshyKey(db: Db, userId: number, key: string) {
  db.prepare('INSERT INTO meshy_keys (user_id, key_enc, key_hint, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET key_enc = excluded.key_enc, key_hint = excluded.key_hint, updated_at = excluded.updated_at')
    .run(userId, encryptSecret(key), key.slice(-4), Date.now())
}
export const deleteMeshyKey = (db: Db, userId: number) => Number(db.prepare('DELETE FROM meshy_keys WHERE user_id = ?').run(userId).changes) > 0
export const meshyKeyInfo = (db: Db, userId: number) =>
  db.prepare('SELECT key_hint AS hint, updated_at AS updatedAt FROM meshy_keys WHERE user_id = ?').get(userId) as { hint: string; updatedAt: number } | undefined
function meshyKey(db: Db, userId: number): string {
  const r = db.prepare('SELECT key_enc FROM meshy_keys WHERE user_id = ?').get(userId) as { key_enc: string } | undefined
  if (!r) throw new MeshyError(NOT_CONFIGURED, 'not_configured')
  try { return decryptSecret(r.key_enc) } catch { throw new MeshyError(NOT_CONFIGURED, 'not_configured') }
}

// --- client de l'API Meshy (v2) ------------------------------------------------------------------------------------------------------------------

export interface MeshyTaskObject {
  id: string; status: string; progress: number
  output: { model_urls?: Record<string, string> } | null
  task_error: { code?: string; message?: string } | null
  consumed_credits: number | null
}

export interface MeshyClient {
  create(key: string, path: '/openapi/v2/image-to-3d' | '/openapi/v2/retexture' | '/openapi/v2/remesh', body: Record<string, unknown>): Promise<MeshyTaskObject>
  get(key: string, id: string): Promise<MeshyTaskObject>
  download(url: string): Promise<Buffer>
}

/** Traduit une reponse en erreur de Meshy en message utile pour l'IA. */
export function meshyFailure(status: number, body: { code?: unknown; message?: unknown }): MeshyError {
  const code = typeof body.code === 'string' ? body.code.slice(0, 60) : ''
  const detail = typeof body.message === 'string' ? body.message.replace(/\s+/g, ' ').slice(0, 200) : ''
  const stop = " Ne reessaie pas pendant cette reponse : dis-le a l'utilisateur en une phrase."
  if (status === 401 || code === 'api_key_invalid' || code === 'api_key_missing') return new MeshyError(`La cle d'API Meshy de l'utilisateur est refusee par Meshy (invalide ou revoquee) : il doit la remplacer sur la page Compte.${stop}`, 'key_invalid')
  if (status === 402 || code === 'insufficient_credits' || code === 'credit_limit_reached' || code === 'plan_upgrade_required')
    return new MeshyError(`Le compte Meshy de l'utilisateur ne peut pas lancer de generation (${code || 'credits ou abonnement'} : l'API demande un abonnement Pro et des credits).${stop}`, 'no_credits')
  if (code.startsWith('moderation_blocked')) return new MeshyError(`Meshy a refuse l'image (moderation : ${code}). Propose a l'utilisateur une autre image ; ne relance pas avec la meme.`, 'moderation')
  if (status === 403) return new MeshyError(`Meshy refuse l'acces (${code || 'acces refuse'}${detail ? ` : ${detail}` : ''}).${stop}`, 'forbidden')
  if (status === 429) return new MeshyError(`Meshy est sature (${code || 'trop de requetes'}) : attends une minute avant de reessayer, une seule fois.`, 'busy', 429)
  if (status >= 500) return new MeshyError(`Meshy ne repond pas correctement (HTTP ${status}) : c'est de leur cote. Reessaie plus tard, une seule fois ; sinon previens l'utilisateur.`, 'unavailable', 502)
  return new MeshyError(`Meshy a refuse la demande (HTTP ${status}${code ? `, ${code}` : ''}${detail ? ` : ${detail}` : ''}). C'est probablement un probleme de l'outil, pas de toi : ne reessaie pas, previens l'utilisateur.`, 'rejected', 502)
}

export function createMeshyClient(o: { fetchImpl?: typeof fetch; base?: string } = {}): MeshyClient {
  const f = o.fetchImpl ?? fetch
  const base = o.base ?? MESHY_API
  const call = async (key: string, path: string, init: { method: string; body?: unknown }): Promise<MeshyTaskObject> => {
    let res: Response
    try {
      res = await f(new URL(path, base), {
        method: init.method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(init.body ? { body: JSON.stringify(init.body) } : {}), signal: AbortSignal.timeout(120_000),
      })
    } catch { throw new MeshyError("Meshy est injoignable (reseau ou delai depasse). Reessaie plus tard, une seule fois ; sinon previens l'utilisateur.", 'unavailable', 502) }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) throw meshyFailure(res.status, body)
    if (typeof body.id !== 'string' || typeof body.status !== 'string') throw new MeshyError("Reponse de Meshy illisible : ne reessaie pas, previens l'utilisateur.", 'rejected', 502)
    return {
      id: body.id, status: body.status, progress: typeof body.progress === 'number' ? body.progress : 0,
      output: body.output && typeof body.output === 'object' ? body.output as MeshyTaskObject['output'] : null,
      task_error: body.task_error && typeof body.task_error === 'object' ? body.task_error as MeshyTaskObject['task_error'] : null,
      consumed_credits: typeof body.consumed_credits === 'number' ? body.consumed_credits : null,
    }
  }
  return {
    create: (key, path, body) => call(key, path, { method: 'POST', body }),
    get: (key, id) => call(key, `/openapi/v2/tasks/${encodeURIComponent(id)}`, { method: 'GET' }),
    async download(url) {
      const u = new URL(url)
      if (u.protocol !== 'https:') throw new MeshyError('Adresse de fichier Meshy invalide.', 'rejected', 502)
      const res = await f(u, { signal: AbortSignal.timeout(300_000) }).catch(() => null)
      if (!res || !res.ok) throw new MeshyError("Le modele est pret chez Meshy mais n'a pas pu etre telecharge : reessaie dans une minute (meme tache).", 'unavailable', 502)
      const len = Number(res.headers.get('content-length') ?? 0)
      if (len > MAX_MESHY_GLB) throw new MeshyError('Modele Meshy trop gros.', 'rejected', 502)
      const data = Buffer.from(await res.arrayBuffer())
      if (data.length > MAX_MESHY_GLB) throw new MeshyError('Modele Meshy trop gros.', 'rejected', 502)
      return data
    },
  }
}

// --- taches -----------------------------------------------------------------------------------------------------------------------------------------

export interface MeshyTaskRow {
  id: string; user_id: number; chat_id: number | null; job_id: number | null; kind: 'mesh' | 'texture' | 'remesh'; meshy_id: string; image_id: string | null; model_id: string | null
  status: 'pending' | 'running' | 'succeeded' | 'failed'; progress: number; error: string | null; credits: number | null; created_at: number; finished_at: number | null
}
const ID = /^[0-9a-f]{32}$/
export const isMeshyTaskId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const dir = () => join(resolve(config.dataDir), 'meshy')
const glbOf = (id: string) => join(dir(), `${id}.glb`)
export const getMeshyTask = (db: Db, userId: number, id: string) =>
  isMeshyTaskId(id) ? (db.prepare('SELECT * FROM meshy_tasks WHERE id = ? AND user_id = ?').get(id, userId) as unknown as MeshyTaskRow | undefined) : undefined
export const readMeshyGlb = (id: string): Buffer | null => (isMeshyTaskId(id) && existsSync(glbOf(id)) ? readFileSync(glbOf(id)) : null)

/** Ce que l'IA (le Worker) sait d'une tache. */
export const meshyTaskJson = (t: MeshyTaskRow) => ({ id: t.id, kind: t.kind, status: t.status, progress: t.progress, error: t.error, credits: t.credits, ready: t.status === 'succeeded' && existsSync(glbOf(t.id)) })

function dailyGuard(db: Db, userId: number) {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM meshy_tasks WHERE user_id = ? AND created_at > ?').get(userId, Date.now() - 24 * 3600_000) as { n: number }).n
  if (n >= MAX_TASKS_PER_DAY) throw new MeshyError(`Limite atteinte : ${MAX_TASKS_PER_DAY} generations Meshy par 24 h sur ce compte (garde-fou des credits). Ne reessaie pas ; previens l'utilisateur.`, 'limit', 429)
}

const dataUri = (mime: string, data: Buffer) => `data:${mime};base64,${data.toString('base64')}`

function insertTask(db: Db, userId: number, o: { chatId: number | null; jobId: number | null; kind: MeshyTaskRow['kind']; task: MeshyTaskObject; imageId?: string | null; modelId?: string | null }): MeshyTaskRow {
  const id = randomBytes(16).toString('hex')
  db.prepare('INSERT INTO meshy_tasks (id, user_id, chat_id, job_id, kind, meshy_id, image_id, model_id, status, progress, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, o.chatId, o.jobId, o.kind, o.task.id, o.imageId ?? null, o.modelId ?? null, 'pending', 0, Date.now())
  return getMeshyTask(db, userId, id)!
}

/** Maillage SEUL (sans texture, donc moins cher) a partir d'une image generee dans CE chat et validee par l'utilisateur. */
const INLINE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/**
 * Image source d'un maillage Meshy : n'importe quelle image PRESENTE DANS CE CHAT. C'est une demande explicite de l'utilisateur (« fais un modele Meshy de
 * cette image ») qui vaut validation ; l'IA n'appelle l'outil que dans ce cas. Acceptees : une image generee dans ce chat, un fichier image que l'utilisateur
 * a joint a un message (envoye), ou une image de sa bibliotheque jointe a un message. Le maillage, lui, reste a valider avant la texture.
 */
function chatImage(db: Db, userId: number, chatId: number, id: string): { id: string; mime: string; data: Buffer } | null {
  const gen = getGenerated(db, userId, id)
  if (gen) { const data = gen.chat_id === chatId ? readGenerated(gen.id) : null; return data ? { id: gen.id, mime: gen.mime, data } : null }
  const att = db.prepare("SELECT id, mime FROM chat_attachments WHERE id = ? AND chat_id = ? AND user_id = ? AND kind = 'image' AND message_id IS NOT NULL").get(id, chatId, userId) as { id: string; mime: string } | undefined
  if (att && INLINE.includes(att.mime)) { const data = readBytes(att.id); return data ? { id: att.id, mime: att.mime, data } : null }
  const ref = db.prepare("SELECT 1 FROM chat_attachments WHERE chat_id = ? AND user_id = ? AND ref_kind = 'library' AND ref_id = ? AND message_id IS NOT NULL").get(chatId, userId, id)
  const lib = ref ? getImage(db, userId, id) : undefined
  const data = lib ? readImage(lib.id) : null
  return lib && data ? { id: lib.id, mime: lib.mime, data } : null
}

export async function startMesh(db: Db, client: MeshyClient, userId: number, o: { chatId: number; jobId: number; imageId: string; pose?: unknown }): Promise<MeshyTaskRow> {
  const key = meshyKey(db, userId)
  const img = chatImage(db, userId, o.chatId, o.imageId)
  if (!img) throw new MeshyError("Image introuvable dans ce chat : passe l'identifiant d'une image de ce chat (image jointe par l'utilisateur : id indique avec le fichier ; image generee : image_reference ; image de la bibliotheque jointe : son id).", 'bad_input', 404)
  const data = img.data
  dailyGuard(db, userId)
  const pose = (POSES as readonly unknown[]).includes(o.pose) ? o.pose as string : null
  // etape 1 : maillage SANS limite de triangles (pas de remesh : le plus de details possible) ; la reduction vient a la fin, sur le modele texture
  const task = await client.create(key, '/openapi/v2/image-to-3d', {
    image_url: dataUri(img.mime, data), ai_model: 'latest', should_texture: false, should_remesh: false, target_formats: ['glb'],
    ...(pose ? { pose_mode: pose } : {}),
  })
  return insertTask(db, userId, { chatId: o.chatId, jobId: o.jobId, kind: 'mesh', task, imageId: img.id })
}

/** Texture d'un modele que l'utilisateur a valide (le GLB tel qu'il l'a vu), avec l'image d'origine comme reference de style. */
export async function startTexture(db: Db, client: MeshyClient, userId: number, o: { chatId: number; jobId: number; modelId: string; prompt?: unknown }): Promise<MeshyTaskRow> {
  const key = meshyKey(db, userId)
  const m = currentModel(db, userId, o.modelId)
  if (!m) throw new MeshyError('Modele introuvable.', 'bad_input', 404)
  const source = m.meshy_task ? getMeshyTask(db, userId, m.meshy_task) : undefined
  if (!source) throw new MeshyError("Ce modele ne vient pas de Meshy : la texture Meshy ne s'applique qu'a un maillage genere avec meshy_generate.", 'bad_input', 409)
  if (source.kind !== 'mesh') throw new MeshyError(source.kind === 'texture' ? "Ce modele a deja sa texture Meshy : l'etape suivante est la reduction (meshy_reduce), apres validation par l'utilisateur." : 'Ce modele est deja la version finale reduite : on ne lui applique plus de texture Meshy (une variante de couleur se fait dans Blender, sans credits).', 'bad_input', 409)
  if (m.meshy_approved !== 1) throw new MeshyError("L'utilisateur n'a pas encore valide ce maillage (ou il a change depuis sa validation). Montre-le avec un bloc rpm-model et demande-lui de cliquer « Valider ce maillage pour la texture » dans la fenetre du modele ; ne lance pas la texture avant.", 'not_approved', 409)
  if (m.rig) throw new MeshyError('Ce modele a deja un squelette : la texture Meshy le supprimerait. Applique la texture sur le maillage AVANT de le rigger (repars du modele valide sans squelette).', 'bad_input', 409)
  // reference de style : l'image d'origine du maillage (sinon sa description, ou la consigne de l'IA)
  // (une tache de texture garde l'image du maillage dont elle part : image_id)
  const gen = source.image_id ? getGenerated(db, userId, source.image_id) : undefined
  const other = !gen && source.image_id && source.chat_id ? chatImage(db, userId, source.chat_id, source.image_id) : null // image jointe ou de la bibliotheque
  const img = gen ?? (other ? { id: other.id, mime: other.mime, prompt: '' } : undefined)
  const imgData = gen ? readGenerated(gen.id) : other ? other.data : null
  const prompt = typeof o.prompt === 'string' ? o.prompt.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 800) : ''
  const style = prompt ? { texture_prompt: prompt } : img && imgData ? { texture_image_url: dataUri(img.mime, imgData) } : img?.prompt ? { texture_prompt: img.prompt.slice(0, 800) } : null
  if (!style) throw new MeshyError("Aucune reference pour la texture (image d'origine introuvable) : passe une description de la texture (texture_prompt).", 'bad_input', 400)
  dailyGuard(db, userId)
  // etape 2 : la texture part de la tache Meshy du maillage (pas d'envoi du fichier : un maillage non reduit peut peser des dizaines de Mo)
  const task = await client.create(key, '/openapi/v2/retexture', { input_task_id: source.meshy_id, ...style, texture_model: 'meshy-7', uv_mode: 'auto', target_formats: ['glb'] })
  return insertTask(db, userId, { chatId: o.chatId, jobId: o.jobId, kind: 'texture', task, modelId: m.id, imageId: source.image_id })
}

/**
 * Etape 3 : REDUCTION du modele texture que l'utilisateur a valide vers un nombre de triangles (remesh Meshy, environ 5 credits), en partant de la tache de texture.
 * Le resultat est le modele final (rig, animations, import sur Roblox).
 */
export async function startRemesh(db: Db, client: MeshyClient, userId: number, o: { chatId: number; jobId: number; modelId: string; polycount?: unknown }): Promise<MeshyTaskRow> {
  const key = meshyKey(db, userId)
  const m = currentModel(db, userId, o.modelId)
  if (!m) throw new MeshyError('Modele introuvable.', 'bad_input', 404)
  const source = m.meshy_task ? getMeshyTask(db, userId, m.meshy_task) : undefined
  if (!source) throw new MeshyError("Ce modele ne vient pas de Meshy : pour le simplifier, utilise model_build (modificateur Decimate), sans credits.", 'bad_input', 409)
  if (source.kind === 'mesh') throw new MeshyError("Ce maillage n'a pas encore sa texture : l'ordre est maillage, puis texture (meshy_texture), puis reduction. Fais d'abord valider le maillage et applique la texture.", 'bad_input', 409)
  if (source.kind === 'remesh') throw new MeshyError('Ce modele est deja reduit. Pour un autre nombre de triangles, repars du modele texture (meme name, avant reduction) ou simplifie-le dans Blender.', 'bad_input', 409)
  if (m.meshy_approved !== 1) throw new MeshyError("L'utilisateur n'a pas encore valide ce modele texture (ou il a change depuis). Montre-le avec un bloc rpm-model et demande-lui de cliquer « Valider ce modele texture » dans la fenetre du modele ; ne lance pas la reduction avant.", 'not_approved', 409)
  if (m.rig) throw new MeshyError('Ce modele a deja un squelette : la reduction le supprimerait. Reduis-le AVANT de le rigger.', 'bad_input', 409)
  const polycount = typeof o.polycount === 'number' && Number.isInteger(o.polycount) ? Math.min(POLYCOUNT.max, Math.max(POLYCOUNT.min, o.polycount)) : POLYCOUNT.default
  dailyGuard(db, userId)
  const task = await client.create(key, '/openapi/v2/remesh', { input_task_id: source.meshy_id, target_polycount: polycount, topology: 'triangle', target_formats: ['glb'] })
  return insertTask(db, userId, { chatId: o.chatId, jobId: o.jobId, kind: 'remesh', task, modelId: m.id, imageId: source.image_id })
}

const STATUS: Record<string, MeshyTaskRow['status']> = { PENDING: 'pending', IN_PROGRESS: 'running', SUCCEEDED: 'succeeded', FAILED: 'failed', CANCELED: 'failed' }

/** Etat a jour d'une tache (interroge Meshy tant qu'elle n'est pas finie ; telecharge le GLB des qu'elle reussit). */
export async function refreshTask(db: Db, client: MeshyClient, userId: number, id: string): Promise<MeshyTaskRow> {
  const t = getMeshyTask(db, userId, id)
  if (!t) throw new MeshyError('Tache Meshy introuvable.', 'bad_input', 404)
  if (t.status === 'failed' || (t.status === 'succeeded' && existsSync(glbOf(t.id)))) return t
  const key = meshyKey(db, userId)
  const r = await client.get(key, t.meshy_id)
  const status = STATUS[r.status] ?? 'running'
  if (status === 'failed') {
    const why = r.task_error?.message ? r.task_error.message.replace(/\s+/g, ' ').slice(0, 300) : 'raison inconnue'
    db.prepare('UPDATE meshy_tasks SET status = ?, progress = ?, error = ?, credits = ?, finished_at = ? WHERE id = ?').run('failed', r.progress, `${r.task_error?.code ?? 'echec'} : ${why}`, r.consumed_credits ?? 0, Date.now(), t.id)
  } else if (status === 'succeeded') {
    const url = r.output?.model_urls?.glb
    if (!url) throw new MeshyError("Meshy n'a pas fourni de fichier GLB pour cette tache : previens l'utilisateur.", 'rejected', 502)
    const data = await client.download(url)
    mkdirSync(dir(), { recursive: true })
    writeFileSync(glbOf(t.id), data)
    db.prepare('UPDATE meshy_tasks SET status = ?, progress = 100, error = NULL, credits = ?, finished_at = ? WHERE id = ?').run('succeeded', r.consumed_credits, Date.now(), t.id)
  } else {
    db.prepare('UPDATE meshy_tasks SET status = ?, progress = ? WHERE id = ?').run(status, Math.max(0, Math.min(100, Math.round(r.progress))), t.id)
  }
  return getMeshyTask(db, userId, t.id)!
}

/** L'utilisateur valide (ou non) le maillage d'un modele issu de Meshy : la texture devient possible. */
export function setMeshyApproved(db: Db, userId: number, modelId: string, approved: boolean) {
  const m = getModel(db, userId, modelId)
  if (!m) throw new MeshyError('Modele introuvable.', 'bad_input', 404)
  if (!m.meshy_task) throw new MeshyError('Ce modele ne vient pas de Meshy.', 'bad_input', 400)
  db.prepare('UPDATE models SET meshy_approved = ? WHERE id = ?').run(approved ? 1 : 0, m.id)
}

/** Un modele envoye par le Worker vient de cette tache Meshy (reussie, du meme utilisateur) : le lien permet la validation puis la texture. */
export function linkModelToTask(db: Db, userId: number, modelId: string, taskId: unknown) {
  // modifie dans Blender sans origine Meshy : il sort des etapes Meshy (qui repartiraient des fichiers de Meshy, pas de ce modele)
  if (!isMeshyTaskId(taskId)) { db.prepare('UPDATE models SET meshy_task = NULL, meshy_approved = 0 WHERE id = ? AND user_id = ?').run(modelId, userId); return }
  const t = getMeshyTask(db, userId, taskId)
  if (!t || t.status !== 'succeeded') return
  db.prepare('UPDATE models SET meshy_task = ? WHERE id = ? AND user_id = ?').run(t.id, modelId, userId)
}
