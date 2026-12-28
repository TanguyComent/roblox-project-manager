// Import des modeles 3D sur Roblox (API Assets d'Open Cloud) : le MAILLAGE est un asset de type Model (FBX avec son squelette, ou GLB a defaut), chaque ANIMATION un asset de type
// Animation (FBX : meme maillage et squelette, une seule action — c'est ainsi que Roblox calcule des mouvements propres), avec son propre identifiant.
//
// Meme principe que les images (library-publish.ts) : le HOST publie, la cle d'API ne le quitte jamais ; Roblox examine l'envoi de facon asynchrone (moderation) et on interroge
// l'operation jusqu'a son terme. Qui declenche : l'utilisateur (boutons de la fenetre du modele) ou l'IA d'un chat (outil model_publish, voir models-routes.ts).
import type { Db } from './db.ts'
import { referenceOfAsset, type PublishTarget } from './library-publish.ts'
import { getModel, listAnimationRows, readAnimation, readAnimationRbxmx, readFbx, readModel, type AnimationRow, type ModelRow } from './models.ts'
import { listTextures, readTexture, type TextureRow } from './model-textures.ts'
import { canUploadAssets, getAccount, usableKey } from './roblox-accounts.ts'
import { RobloxError, type RobloxClient } from './roblox.ts'

export type PublishClient = Pick<RobloxClient, 'createAsset' | 'getAssetOperation'>
type Client = PublishClient
type Table = 'models' | 'model_animations' | 'model_textures' | 'sounds'
export type PartStatus = 'published' | 'publishing' | 'failed' | 'needs-confirmation'
export interface PartResult { kind: 'mesh' | 'animation' | 'texture' | 'sound'; name: string; id: string; status: PartStatus; reference: string | null; error: string | null }
export interface PublishOpts { sleep?: (ms: number) => Promise<void>; attempts?: number; delayMs?: number }
export interface WantedParts { mesh: boolean; /** noms des animations ; « * » : toutes */ animations: string[]; /** noms des variantes de texture (asset Image) */ textures?: string[] }

interface Row { id: string; roblox_status: string; roblox_asset_id: string | null; roblox_op: string | null; roblox_account_id: number | null }
const rowOf = (db: Db, table: Table, id: string) => db.prepare(`SELECT id, roblox_status, roblox_asset_id, roblox_op, roblox_account_id FROM ${table} WHERE id = ?`).get(id) as unknown as Row | undefined

const result = (kind: PartResult['kind'], name: string, id: string, status: PartStatus, reference: string | null = null, error: string | null = null): PartResult => ({ kind, name, id, status, reference, error })

// `op` : l'operation suivie. Si le modele a change de version pendant l'examen de Roblox, son import repart de zero : la reponse tardive ne concerne plus ce contenu (l'ancienne
// version garde l'operation et finit son suivi quand on l'ouvre).
function fail(db: Db, table: Table, kind: PartResult['kind'], name: string, id: string, error: string, op?: string | null): PartResult {
  db.prepare(`UPDATE ${table} SET roblox_status = 'failed', roblox_error = ?, roblox_op = NULL WHERE id = ?${op ? ' AND roblox_op = ?' : ''}`).run(error.slice(0, 300), id, ...(op ? [op] : []))
  return result(kind, name, id, 'failed', null, error)
}
function done(db: Db, table: Table, kind: PartResult['kind'], name: string, id: string, assetId: string, op: string): PartResult {
  db.prepare(`UPDATE ${table} SET roblox_status = 'published', roblox_asset_id = ?, roblox_error = NULL, roblox_op = NULL, published_at = COALESCE(published_at, ?) WHERE id = ? AND roblox_op = ?`).run(assetId, Date.now(), id, op)
  return result(kind, name, id, 'published', referenceOfAsset(assetId))
}

const keyOf = (db: Db, userId: number, accountId: number) => {
  const account = getAccount(db, userId, accountId)
  if (!account) throw new RobloxError('Compte Roblox introuvable.', 404)
  return { account, key: usableKey(db, account) }
}

/** Interroge l'operation d'un maillage ou d'une animation en cours de publication. */
async function pollOne(db: Db, client: Client, userId: number, table: Table, kind: PartResult['kind'], name: string, row: Row): Promise<PartResult> {
  const what = kind === 'mesh' ? 'Modele' : kind === 'texture' ? 'Texture' : kind === 'sound' ? 'Son' : 'Animation'
  if (!row.roblox_op || !row.roblox_account_id) return fail(db, table, kind, name, row.id, 'Publication interrompue : relance-la.')
  try {
    const { key } = keyOf(db, userId, row.roblox_account_id)
    const op = await client.getAssetOperation(key, row.roblox_op)
    if (op.error) return fail(db, table, kind, name, row.id, `Refuse par Roblox : ${op.error}`, row.roblox_op)
    if (!op.done) return result(kind, name, row.id, 'publishing')
    if (op.moderation === 'rejected') return fail(db, table, kind, name, row.id, `${what} refuse par la moderation de Roblox.`, row.roblox_op)
    if (op.moderation === 'reviewing' || !op.assetId) return result(kind, name, row.id, 'publishing')
    return done(db, table, kind, name, row.id, op.assetId, row.roblox_op)
  } catch (e) { return e instanceof RobloxError && e.status >= 500 ? result(kind, name, row.id, 'publishing') : fail(db, table, kind, name, row.id, e instanceof Error ? e.message : 'erreur Roblox', row.roblox_op) }
}

/** Le fichier importe pour une animation : sa KeyframeSequence (R15 : poses de structure de poids 0) si elle existe, sinon son FBX. */
function animationFile(id: string): Pick<Item, 'data' | 'contentType' | 'fileName'> {
  const rbxmx = readAnimationRbxmx(id)
  return rbxmx ? { data: rbxmx, contentType: 'model/x-rbxm', fileName: 'animation.rbxmx' } : { data: readAnimation(id), contentType: 'model/fbx', fileName: 'animation.fbx' }
}

export interface Item { table: Table; kind: PartResult['kind']; name: string; id: string; assetType: 'Model' | 'Animation' | 'Image' | 'Audio'; assetName: string; description: string; data: Buffer | null; contentType: string; fileName: string }

const items = (db: Db, m: ModelRow, rows: AnimationRow[], want: WantedParts, textures: TextureRow[] = []): { items: Item[]; missing: PartResult[] } => {
  const out: Item[] = []
  const missing: PartResult[] = []
  if (want.mesh) {
    const fbx = m.fbx_size > 0 ? readFbx(m.id) : null
    const glb = fbx ? null : readModel(m.id)
    out.push({ table: 'models', kind: 'mesh', name: '', id: m.id, assetType: 'Model', assetName: m.title, description: m.description || m.title, data: fbx ?? glb, contentType: fbx ? 'model/fbx' : 'model/gltf-binary', fileName: fbx ? 'model.fbx' : 'model.glb' })
  }
  const names = want.animations.includes('*') ? rows.map((r) => r.name) : [...new Set(want.animations)]
  for (const name of names) {
    const r = rows.find((x) => x.name === name)
    if (!r) { missing.push(result('animation', name, '', 'failed', null, `Animation « ${name} » introuvable pour ce modele (pas de fichier FBX pour Roblox).`)); continue }
    out.push({ table: 'model_animations', kind: 'animation', name, id: r.id, assetType: 'Animation', assetName: `${m.title} - ${name}`, description: `Animation « ${name} » du modele « ${m.title} »`, ...animationFile(r.id) })
  }
  for (const name of [...new Set(want.textures ?? [])]) {
    const t = textures.find((x) => x.name.toLowerCase() === name.toLowerCase())
    if (!t) { missing.push(result('texture', name, '', 'failed', null, `Texture « ${name} » introuvable pour ce modele.`)); continue }
    out.push({ table: 'model_textures', kind: 'texture', name: t.name, id: t.id, assetType: 'Image', assetName: `${m.title} - ${t.name}`, description: `Texture « ${t.name} » du modele « ${m.title} »`, data: readTexture(t.id), contentType: t.mime, fileName: t.mime === 'image/png' ? 'texture.png' : 'texture.jpg' })
  }
  void db
  return { items: out, missing }
}

/**
 * Importe sur Roblox le maillage et/ou des animations d'un modele pour la cible donnee. Ce qui est deja publie n'est jamais renvoye. Les envois se font un par un ;
 * Roblox examine chaque fichier (moderation) : on interroge quelques fois, puis on rend la main (la fenetre du modele poursuit le suivi).
 */
export async function publishModelParts(db: Db, client: Client, userId: number, modelId: string, want: WantedParts, target: PublishTarget, by: string, opts: PublishOpts = {}): Promise<PartResult[]> {
  const m = getModel(db, userId, modelId)
  if (!m) return [result('mesh', '', modelId, 'failed', null, 'Modele introuvable.')]
  if (m.proposal_of) return [result('mesh', '', modelId, 'failed', null, "Modification en attente de validation : l'utilisateur doit la valider dans le chat avant tout import sur Roblox.")]
  if (m.version_of) return [result('mesh', '', modelId, 'failed', null, "Ceci est une ancienne version : restaure-la d'abord pour l'importer.")]
  const { items: todo, missing } = items(db, m, listAnimationRows(db, modelId), want, listTextures(db, modelId))
  return [...missing, ...await publishItems(db, client, userId, todo, target, by, opts)]
}

/** Envoie ces elements un par un (sauf ceux deja publies), puis suit leur moderation un moment. Sert aux modeles et aux sons (sounds.ts). */
export async function publishItems(db: Db, client: Client, userId: number, todo: Item[], target: PublishTarget, by: string, opts: PublishOpts = {}): Promise<PartResult[]> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const results: PartResult[] = []
  let creds: ReturnType<typeof keyOf> | null = null
  let credError = ''
  try {
    creds = keyOf(db, userId, target.accountId)
    if (!canUploadAssets(creds.account.scopes)) credError = "La cle de ce compte Roblox n'a pas la permission asset:write : regenere-la avec cette permission (page Compte)."
  } catch (e) { credError = e instanceof Error ? e.message : 'compte Roblox indisponible' }

  const pending: Item[] = []
  const at = (it: Item, r: PartResult) => { const i = results.findIndex((x) => x.id === it.id && x.kind === it.kind); if (i >= 0) results[i] = r; else results.push(r) }
  for (const it of todo) {
    const row = rowOf(db, it.table, it.id)!
    if (row.roblox_status === 'published' && row.roblox_asset_id) { results.push(result(it.kind, it.name, it.id, 'published', referenceOfAsset(row.roblox_asset_id))); continue }
    if (row.roblox_status === 'publishing') { const r = await pollOne(db, client, userId, it.table, it.kind, it.name, row); results.push(r); if (r.status === 'publishing') pending.push(it); continue }
    if (credError || !creds) { results.push(fail(db, it.table, it.kind, it.name, it.id, credError)); continue }
    if (!it.data) { results.push(fail(db, it.table, it.kind, it.name, it.id, "Le fichier est introuvable sur le Host.")); continue }
    // reservation : une seule publication a la fois par element
    const res = db.prepare(`UPDATE ${it.table} SET roblox_status = 'publishing', roblox_error = NULL, roblox_owner = ?, roblox_account_id = ?, published_by = ? WHERE id = ? AND roblox_status IN ('unpublished', 'failed')`).run(target.owner, target.accountId, by, it.id)
    if (Number(res.changes) !== 1) { results.push(result(it.kind, it.name, it.id, 'publishing')); continue }
    try {
      const { operationId } = await client.createAsset(creds.key, { type: it.assetType, name: it.assetName, description: it.description, creator: target.creator, data: it.data, contentType: it.contentType, fileName: it.fileName })
      db.prepare(`UPDATE ${it.table} SET roblox_op = ? WHERE id = ? AND roblox_status = 'publishing'`).run(operationId, it.id)
      const first = await pollOne(db, client, userId, it.table, it.kind, it.name, rowOf(db, it.table, it.id)!)
      results.push(first)
      if (first.status === 'publishing') pending.push(it)
    } catch (e) { results.push(fail(db, it.table, it.kind, it.name, it.id, e instanceof Error ? `Envoi refuse : ${e.message}` : 'Envoi impossible.')) }
  }
  for (let n = 0; n < (opts.attempts ?? 6) && pending.length; n++) {
    await sleep(opts.delayMs ?? 1500)
    for (const it of [...pending]) {
      const r = await pollOne(db, client, userId, it.table, it.kind, it.name, rowOf(db, it.table, it.id)!)
      if (r.status !== 'publishing') { pending.splice(pending.indexOf(it), 1); at(it, r) }
    }
  }
  return results
}

/** Poursuit le suivi des imports restes « en cours » d'un modele (appelee a l'ouverture de sa fenetre). */
export async function syncModelPublishing(db: Db, client: Client, userId: number, modelId: string): Promise<number> {
  const m = getModel(db, userId, modelId)
  if (!m) return 0
  let n = 0
  if (m.roblox_status === 'publishing' && m.roblox_op) { await pollOne(db, client, userId, 'models', 'mesh', '', rowOf(db, 'models', m.id)!); n++ }
  for (const a of listAnimationRows(db, modelId)) if (a.roblox_status === 'publishing' && a.roblox_op) { await pollOne(db, client, userId, 'model_animations', 'animation', a.name, rowOf(db, 'model_animations', a.id)!); n++ }
  for (const t of listTextures(db, modelId)) if (t.roblox_status === 'publishing' && t.roblox_op) { await pollOne(db, client, userId, 'model_textures', 'texture', t.name, rowOf(db, 'model_textures', t.id)!); n++ }
  return n
}
