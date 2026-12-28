// Bibliotheque de modeles 3D de l'utilisateur (par COMPTE, pas par projet) : fichiers GLB dans DATA_DIR/models/<id>.glb (+ <id>.png : vignette), metadonnees en base.
// Un modele arrive de deux facons : construit par une IA dans un chat (Blender ou Sculta sur un Worker, bloc `rpm-model`) ou depose par l'utilisateur (.glb).
//
// SECURITE : un GLB est une donnee non fiable. Il est verifie (en-tete, longueur, bloc JSON) et refuse s'il reference des ressources EXTERNES (adresses http, fichiers) :
// la visionneuse ne charge que ce qui est contenu dans le fichier. Il n'est jamais servi comme page (type model/gltf-binary, nosniff, CSP sandbox) ; la visionneuse
// est une page du site a part (/models/<id>/embed) dont la politique de securite n'autorise que le script du site.
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanName, sniff } from './attachments.ts'
import { config } from './config.ts'
import type { Db } from './db.ts'
import { fingerprint, sameMesh, type Fingerprint } from './model-fingerprint.ts'
import { isSoftware3d, type Software3d } from './model-settings.ts'

export interface ModelRow {
  id: string; user_id: number; title: string; description: string; tags: string
  triangles: number; vertices: number; objects: number; materials: number; dims: string
  size: number; sha256: string; source: 'ai' | 'upload'; /** logiciel qui a construit le modele (langage de son script) */ software: Software3d; /** version de ce logiciel */ blender: string | null; job_id: number | null; block_n: number | null; has_thumb: number; created_at: number
  /** 0 : montre dans un chat mais pas (encore) valide par l'utilisateur ; 1 : dans sa bibliotheque. */
  in_library: number
  /** JSON : [{ name, duration }] */
  animations: string
  /** JSON : { bones: [{ name, parent }] } (vide : pas de squelette) */
  rig: string
  /** Script (Blender ou Sculta) qui a construit le modele (vide : depose par l'utilisateur) */
  script: string
  /** Taille du FBX du maillage pour Roblox (0 : pas de FBX) */
  fbx_size: number
  roblox_status: string; roblox_asset_id: string | null; roblox_op: string | null; roblox_error: string | null; roblox_owner: string | null; roblox_account_id: number | null; published_by: string | null; published_at: number | null
  /** Tache Meshy dont vient ce modele (null : construit dans Blender ou depose) */
  meshy_task: string | null
  /** 1 : l'utilisateur a valide CE maillage pour une texture Meshy (remis a 0 des que le fichier change) */
  meshy_approved: number
  /** Etape Meshy du modele (tache liee) : maillage brut, texture (non reduit), ou reduction (modele final) ; null hors Meshy. */
  meshy_kind?: 'mesh' | 'texture' | 'remesh' | null
  /** Taille du fichier .blend dont le modele est construit (0 : aucun) : un rig d'animation, avec ses contraintes et controleurs. */
  blend_size: number
  /** Modification PROPOSEE (par une IA) de ce modele de la bibliotheque : elle ne s'applique qu'une fois validee par l'utilisateur. */
  proposal_of: string | null
  /** Empreinte (sha256) du modele vise au moment de la proposition : s'il a change depuis, la proposition est perimee. */
  proposal_base: string | null
  /** Numero de version (la version actuelle, ou celle que fige cette ligne si `version_of`). */
  version: number
  /** Cette ligne est une ANCIENNE VERSION, figee, de ce modele : jamais modifiee, hors de la bibliotheque. */
  version_of: string | null
  /** Ce qui a change dans cette version (vide : inconnu, ou premiere version). */
  note: string
  updated_at: number | null
}

export interface AnimationRow {
  id: string; model_id: string; user_id: number; name: string; duration: number; fps: number; size: number; sha256: string; created_at: number
  roblox_status: string; roblox_asset_id: string | null; roblox_op: string | null; roblox_error: string | null; roblox_owner: string | null; roblox_account_id: number | null; published_by: string | null; published_at: number | null
  /** Empreinte du mouvement (lue dans le GLB) : une animation inchangee garde son fichier et son import sur Roblox. */
  motion: string
}
export interface RigBone { name: string; parent: string | null }

export interface ModelAnimation { name: string; duration: number }
export function animationsOf(m: Pick<ModelRow, 'animations'>): ModelAnimation[] {
  try {
    const list = JSON.parse(m.animations) as unknown
    return Array.isArray(list) ? list.flatMap((a) => (a && typeof a === 'object' && typeof (a as ModelAnimation).name === 'string' && typeof (a as ModelAnimation).duration === 'number' ? [{ name: (a as ModelAnimation).name.slice(0, 40), duration: (a as ModelAnimation).duration }] : [])).slice(0, 12) : []
  } catch { return [] }
}

export class ModelError extends Error {
  status: 400 | 404 | 409 | 413
  constructor(message: string, status: 400 | 404 | 409 | 413 = 400) { super(message); this.status = status }
}

const ID = /^[0-9a-f]{32}$/
export const isModelId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const dir = () => join(resolve(config.dataDir), 'models')
const glbOf = (id: string) => join(dir(), `${id}.glb`)
const thumbOf = (id: string) => join(dir(), `${id}.png`)
const fbxOf = (id: string) => join(dir(), `${id}.fbx`)
const animOf = (id: string) => join(dir(), `${id}.anim.fbx`)
/** Version Roblox (KeyframeSequence XML) d'une animation R15 : importee a la place du FBX, car elle porte le poids des poses (os non animes sans effet). */
const animRbxOf = (id: string) => join(dir(), `${id}.anim.rbxmx`)
export const MAX_RBXMX_BYTES = 20 * 1024 * 1024
/** Une KeyframeSequence au format XML de Roblox (le seul contenu accepte : pas de script ni d'autre instance). */
export function checkRbxmx(data: Buffer): void {
  if (data.length > MAX_RBXMX_BYTES) throw new ModelError("Le fichier Roblox de l'animation est trop lourd.", 413)
  const text = data.toString('utf8')
  if (!text.startsWith('<roblox') || !/^<roblox[^>]*><Item class="KeyframeSequence"/.test(text)) throw new ModelError("Le fichier Roblox de l'animation n'est pas une KeyframeSequence.")
  for (const m of text.matchAll(/<Item class="([^"]+)"/g)) if (!['KeyframeSequence', 'Keyframe', 'Pose'].includes(m[1])) throw new ModelError(`Le fichier Roblox de l'animation contient un objet interdit (${m[1]}).`)
}
const blendOf = (id: string) => join(dir(), `${id}.blend`)
/** Ecrit un fichier en REMPLACANT l'ancien (jamais sur place : une ancienne version peut partager son contenu par un lien physique). */
function put(path: string, data: Buffer) { rmSync(path, { force: true }); writeFileSync(path, data) }
/** Donne a `to` le fichier de `from` : un lien physique (aucune place prise), une copie si le disque n'en fait pas. */
function share(from: string, to: string) {
  rmSync(to, { force: true })
  if (!existsSync(from)) return
  try { linkSync(from, to) } catch { copyFileSync(from, to) }
}
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')
export const MAX_BLEND_BYTES = 50 * 1024 * 1024

// --- valeurs saisies ---------------------------------------------------------------------------------------------------------------------------

const clean = (s: unknown, n: number) => (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
export const cleanTitle = (s: unknown, fallback = 'Modele') => clean(s, 60) || fallback
export const cleanDescription = (s: unknown) => clean(s, 300)
const slug = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '')
/** Mots-cles : 8 au plus, minuscules, sans doublon, separes par des virgules. */
export function cleanTags(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;\n]/) : []
  const out: string[] = []
  for (const t of list) { const s = typeof t === 'string' ? slug(t) : ''; if (s && !out.includes(s)) out.push(s); if (out.length >= 8) break }
  return out.join(',')
}

// --- lecture d'un GLB -------------------------------------------------------------------------------------------------------------------------------

export interface GlbStats { vertices: number; triangles: number; objects: number; materials: number; size: number[] | null; animations: ModelAnimation[] }
export type GlbCheck = { ok: true; stats: GlbStats } | { ok: false; error: string }

/** Verifie un fichier GLB (glTF binaire 2.0) et en tire des statistiques. Refuse les ressources externes. */
export function parseGlb(buf: Buffer): GlbCheck {
  if (buf.length < 28 || buf.toString('latin1', 0, 4) !== 'glTF') return { ok: false, error: "Ce fichier n'est pas un modele GLB (glTF binaire)." }
  if (buf.readUInt32LE(4) !== 2) return { ok: false, error: 'Seul le format glTF 2.0 est pris en charge.' }
  const total = buf.readUInt32LE(8)
  if (total > buf.length || total < 28) return { ok: false, error: 'Fichier GLB tronque ou corrompu.' }
  const jsonLen = buf.readUInt32LE(12)
  if (buf.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLen > total || jsonLen > 8 * 1024 * 1024) return { ok: false, error: 'Fichier GLB corrompu (bloc JSON illisible).' }
  let j: { buffers?: { uri?: string }[]; images?: { uri?: string }[]; accessors?: { count?: number; min?: number[]; max?: number[] }[]; meshes?: { primitives?: { attributes?: Record<string, number>; indices?: number; mode?: number }[] }[]; materials?: unknown[]; animations?: { name?: string; samplers?: { input?: number }[] }[] }
  try { j = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen)) } catch { return { ok: false, error: 'Fichier GLB corrompu (JSON invalide).' } }
  if (!j || typeof j !== 'object') return { ok: false, error: 'Fichier GLB corrompu.' }
  for (const r of [...(j.buffers ?? []), ...(j.images ?? [])]) {
    if (typeof r?.uri === 'string' && !r.uri.startsWith('data:')) return { ok: false, error: 'Ce modele reference des fichiers ou adresses externes : exporte-le en GLB autonome (tout dans un seul fichier).' }
  }
  const acc = j.accessors ?? []
  const acc_ = (i: number) => acc[i]
  let vertices = 0
  let tris = 0
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (const mesh of j.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      if (p.mode !== undefined && p.mode !== 4) continue
      const pos = typeof p.attributes?.POSITION === 'number' ? acc[p.attributes.POSITION] : undefined
      if (!pos || typeof pos.count !== 'number') continue
      vertices += pos.count
      const idx = typeof p.indices === 'number' ? acc[p.indices] : undefined
      tris += Math.floor((idx && typeof idx.count === 'number' ? idx.count : pos.count) / 3)
      if (Array.isArray(pos.min) && Array.isArray(pos.max)) for (let i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], Number(pos.min[i])); mx[i] = Math.max(mx[i], Number(pos.max[i])) }
    }
  }
  const animations: ModelAnimation[] = []
  for (const a of (j.animations ?? []).slice(0, 12)) {
    let duration = 0
    for (const sm of a.samplers ?? []) { const acc = typeof sm.input === 'number' ? acc_(sm.input) : undefined; if (acc && Array.isArray(acc.max) && typeof acc.max[0] === 'number') duration = Math.max(duration, acc.max[0]) }
    animations.push({ name: clean(a.name, 40) || `Animation ${animations.length + 1}`, duration: Math.round(duration * 1000) / 1000 })
  }
  const finite = mn.every(Number.isFinite) && mx.every(Number.isFinite)
  return { ok: true, stats: { vertices, triangles: tris, objects: (j.meshes ?? []).length, materials: (j.materials ?? []).length, size: finite ? mx.map((v, i) => Math.round((v - mn[i]) * 1e4) / 1e4) : null, animations } }
}

// --- ajout, lecture, modification, suppression ------------------------------------------------------------------------------------------------

const COLS = 'id, user_id, title, description, tags, triangles, vertices, objects, materials, dims, size, sha256, source, software, blender, job_id, block_n, has_thumb, created_at, in_library, animations, rig, script, fbx_size, roblox_status, roblox_asset_id, roblox_op, roblox_error, roblox_owner, roblox_account_id, published_by, published_at, meshy_task, meshy_approved, blend_size, proposal_of, proposal_base, version, version_of, note, updated_at, (SELECT kind FROM meshy_tasks WHERE meshy_tasks.id = meshy_task) AS meshy_kind'
const ACOLS = 'id, model_id, user_id, name, duration, fps, size, sha256, created_at, roblox_status, roblox_asset_id, roblox_op, roblox_error, roblox_owner, roblox_account_id, published_by, published_at, motion'
const num = (v: unknown, max = 1e9) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), max) : 0)

export interface NewModel {
  title: unknown; description?: unknown; tags?: unknown; glb: Buffer; thumb?: Buffer | null; source: 'ai' | 'upload'
  /** Par defaut : un depot de l'utilisateur entre dans sa bibliotheque ; un modele construit par une IA attend sa validation. */
  inLibrary?: boolean
  /** Logiciel qui a construit le modele (absent : Blender) et sa version. */
  software?: unknown; blender?: unknown; jobId?: number | null; n?: number | null; stats?: { objects?: unknown; vertices?: unknown; triangles?: unknown; materials?: unknown; size?: unknown } | null
  /** Le maillage pour Roblox (FBX, avec son squelette s'il y en a un). */
  fbx?: Buffer | null
  /** Squelette : { bones: [{ name, parent }] } ; nettoye et borne ici. */
  rig?: unknown
  /** Script Blender (pour reconstruire le modele et lui ajouter une animation). */
  script?: unknown
  /** Fichier .blend dont le modele est construit (sa source : rig, contraintes, controleurs). */
  blend?: Buffer | null
  /** Ce qui change dans cette version, en une phrase. */
  note?: unknown
  /** Tache Meshy dont vient ce fichier : une etape Meshy remplace la precedente sans faire de version. */
  meshyTask?: unknown
}

/** Un fichier .blend de Blender (en-tete BLENDER, ou compresse : zstd, gzip), de taille raisonnable. */
export function checkBlend(b: Buffer): void {
  if (b.length > MAX_BLEND_BYTES) throw new ModelError(`Fichier .blend trop gros (${MAX_BLEND_BYTES / 1048576} Mo maximum).`, 413)
  const zstd = b.length > 4 && b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd
  const gzip = b.length > 2 && b[0] === 0x1f && b[1] === 0x8b
  if (b.length < 32 || !(b.toString('latin1', 0, 7) === 'BLENDER' || zstd || gzip)) throw new ModelError("La source du modele n'est pas un fichier .blend.")
}

/** Un FBX binaire de Blender, de taille raisonnable (Roblox en refuse plus de 20 Mo). */
export function checkFbx(b: Buffer, what = 'Le maillage'): void {
  if (b.length > config.models.maxFbx) throw new ModelError(`${what} est trop gros pour Roblox (${Math.round(config.models.maxFbx / 1048576)} Mo maximum).`, 413)
  if (b.length < 64 || b.toString('latin1', 0, 18) !== 'Kaydara FBX Binary') throw new ModelError(`${what} n'est pas un fichier FBX binaire.`)
}

const BONE = /^[A-Za-z0-9_]{1,40}$/
/** Squelette recu d'un Worker : au plus 60 os, noms simples, parents existants ; sinon vide. */
export function cleanRig(raw: unknown): string {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { bones?: unknown }).bones) ? (raw as { bones: unknown[] }).bones : []
  const bones: RigBone[] = []
  for (const b of list.slice(0, 60)) {
    if (!b || typeof b !== 'object') continue
    const { name, parent } = b as { name?: unknown; parent?: unknown }
    if (typeof name !== 'string' || !BONE.test(name) || bones.some((x) => x.name === name)) continue
    bones.push({ name, parent: typeof parent === 'string' && BONE.test(parent) ? parent : null })
  }
  const names = new Set(bones.map((b) => b.name))
  return bones.length ? JSON.stringify({ bones: bones.map((b) => ({ name: b.name, parent: b.parent && names.has(b.parent) ? b.parent : null })) }) : ''
}
export const bonesOf = (m: Pick<ModelRow, 'rig'>): RigBone[] => { try { return (JSON.parse(m.rig) as { bones: RigBone[] }).bones } catch { return [] } }

/** Octets occupes par les modeles d'un utilisateur : GLB, FBX, animations et variantes de texture (voir model-textures.ts). */
export const modelBytesUsed = (db: Db, userId: number) => {
  // les versions d'un modele partagent leurs fichiers identiques (voir share) : ils ne comptent qu'une fois
  const a = db.prepare('SELECT COALESCE(SUM(size + blend_size), 0) + (SELECT COALESCE(SUM(s), 0) FROM (SELECT MAX(fbx_size) AS s FROM models WHERE user_id = ?1 GROUP BY CASE fbx_sha WHEN \'\' THEN COALESCE(version_of, id) || fbx_size ELSE COALESCE(version_of, id) || fbx_sha END)) AS b FROM models WHERE user_id = ?1').get(userId) as { b: number }
  const b = db.prepare('SELECT COALESCE(SUM(s), 0) AS b FROM (SELECT MAX(a.size) AS s FROM model_animations a JOIN models m ON m.id = a.model_id WHERE a.user_id = ? GROUP BY COALESCE(m.version_of, m.id), a.sha256)').get(userId) as { b: number }
  const t = db.prepare('SELECT COALESCE(SUM(size), 0) AS b FROM model_textures WHERE user_id = ?').get(userId) as { b: number }
  return a.b + b.b + t.b
}
const usedBytes = modelBytesUsed
export const cleanNote = (v: unknown) => clean(v, 200)
const cleanScript = (v: unknown) => (typeof v === 'string' ? v.slice(0, 60_000) : '')

/** Ajoute un modele a la bibliotheque de l'utilisateur. Toutes les limites sont verifiees ici. */
export function addModel(db: Db, userId: number, m: NewModel): ModelRow {
  const l = config.models
  if (m.glb.length > l.maxFile) throw new ModelError(`Modele trop gros (${Math.round(l.maxFile / 1048576)} Mo maximum).`, 413)
  const check = parseGlb(m.glb)
  if (!check.ok) throw new ModelError(check.error)
  let thumb: Buffer | null = null
  if (m.thumb && m.thumb.length) {
    const s = sniff(m.thumb, 'vignette.png')
    if (m.thumb.length > 2 * 1024 * 1024 || !s.ok || s.mime !== 'image/png') throw new ModelError('Vignette invalide (PNG de 2 Mo au plus).')
    thumb = m.thumb
  }
  if (m.fbx) checkFbx(m.fbx)
  if (m.blend) checkBlend(m.blend)
  const t = db.prepare('SELECT COUNT(*) AS n FROM models WHERE user_id = ? AND version_of IS NULL').get(userId) as { n: number }
  if (t.n >= l.maxModels) throw new ModelError(`Bibliotheque de modeles pleine (${l.maxModels} modeles maximum).`, 413)
  if (usedBytes(db, userId) + m.glb.length + (m.fbx?.length ?? 0) + (m.blend?.length ?? 0) > l.userQuota) throw new ModelError('Espace des modeles plein : supprime des modeles.', 413)
  const id = randomBytes(16).toString('hex')
  mkdirSync(dir(), { recursive: true })
  writeFileSync(glbOf(id), m.glb)
  if (thumb) writeFileSync(thumbOf(id), thumb)
  if (m.fbx) writeFileSync(fbxOf(id), m.fbx)
  if (m.blend) writeFileSync(blendOf(id), m.blend)
  const st = check.stats
  // les statistiques de Blender (si fournies) priment sur celles lues dans le fichier ; elles sont bornees et converties en nombres
  const given = m.stats ?? {}
  const size = Array.isArray(given.size) && given.size.length === 3 && given.size.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (given.size as number[]) : st.size
  db.prepare('INSERT INTO models (id, user_id, title, description, tags, triangles, vertices, objects, materials, dims, size, sha256, source, software, blender, job_id, block_n, has_thumb, created_at, in_library, animations, rig, script, fbx_size, blend_size, fbx_sha, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, userId, cleanTitle(m.title), cleanDescription(m.description), cleanTags(m.tags),
    num(given.triangles) || st.triangles, num(given.vertices) || st.vertices, num(given.objects) || st.objects, num(given.materials) || st.materials,
    size ? size.map((x) => Math.round(Math.abs(x) * 1e4) / 1e4).join(',') : '', m.glb.length, createHash('sha256').update(m.glb).digest('hex'),
    m.source, isSoftware3d(m.software) ? m.software : 'blender', typeof m.blender === 'string' ? m.blender.slice(0, 20) : null, m.jobId ?? null, m.n ?? null, thumb ? 1 : 0, Date.now(),
    (m.inLibrary ?? m.source === 'upload') ? 1 : 0, JSON.stringify(st.animations), cleanRig(m.rig), cleanScript(m.script), m.fbx?.length ?? 0, m.blend?.length ?? 0, m.fbx ? sha256(m.fbx) : '', cleanNote(m.note),
  )
  if (m.jobId && m.n !== null && m.n !== undefined) showModel(db, m.jobId, m.n, id)
  return getModel(db, userId, id)!
}

/** Le bloc rpm-model de rang n de la reponse de cette tache montre ce modele. */
export function showModel(db: Db, jobId: number, n: number, modelId: string) {
  db.prepare('INSERT INTO model_shows (job_id, block_n, model_id) VALUES (?, ?, ?) ON CONFLICT(job_id, block_n) DO UPDATE SET model_id = excluded.model_id').run(jobId, n, modelId)
}

const inUse = (status: string) => status === 'published' || status === 'publishing'

/** Le nouveau contenu est-il celui que ce modele a deja (meme fichier, meme script) ? */
export const sameContent = (m: Pick<ModelRow, 'sha256' | 'script'>, glb: Buffer, script: unknown) => m.sha256 === sha256(glb) && (!cleanScript(script) || cleanScript(script) === m.script)

/**
 * Nouvelle version d'un modele existant. L'ancienne est FIGEE dans l'historique (fichiers, script, animations, etat sur Roblox) : elle peut etre consultee et restauree.
 *  - maillage inchange (seule une animation est ajoutee, par exemple) : son import sur Roblox reste valable, il est garde ;
 *  - maillage modifie : la nouvelle version repart « pas encore importee » ;
 *  - de meme pour chaque animation : gardee si son mouvement est identique, a renvoyer sinon.
 */
export function updateModel(db: Db, userId: number, id: string, m: NewModel): ModelRow {
  const old = getModel(db, userId, id)
  if (!old) throw new ModelError('Modele introuvable.', 404)
  if (old.version_of) throw new ModelError('Une ancienne version ne se modifie pas : restaure-la d\'abord.', 409)
  if (m.glb.length > config.models.maxFile) throw new ModelError(`Modele trop gros (${Math.round(config.models.maxFile / 1048576)} Mo maximum).`, 413)
  const check = parseGlb(m.glb)
  if (!check.ok) throw new ModelError(check.error)
  const rig = cleanRig(m.rig)
  checkSameRig(db, old, rig)
  let thumb: Buffer | null = null
  if (m.thumb && m.thumb.length) {
    const s = sniff(m.thumb, 'vignette.png')
    if (m.thumb.length > 2 * 1024 * 1024 || !s.ok || s.mime !== 'image/png') throw new ModelError('Vignette invalide (PNG de 2 Mo au plus).')
    thumb = m.thumb
  }
  if (m.fbx) checkFbx(m.fbx)
  if (m.blend) checkBlend(m.blend)
  const oldGlb = readModel(id)
  const changed = !sameContent(old, m.glb, m.script)
  const before = oldGlb ? fingerprint(oldGlb) : null
  const after = m.glb.equals(oldGlb ?? Buffer.alloc(0)) ? before : fingerprint(m.glb)
  const meshKept = inUse(old.roblox_status) && (!changed || sameMesh(before, after))
  const newFbx = m.fbx && !meshKept ? m.fbx : null
  const builtWith: Software3d = isSoftware3d(m.software) ? m.software : 'blender'
  const software = cleanScript(m.script) ? builtWith : old.software // sans nouveau script, l'ancien est garde : son langage aussi
  // pas de FBX pour ce nouveau maillage (Sculta sans Blender) : celui de l'ancienne version ne doit pas partir sur Roblox a sa place (le GLB sera importe)
  const staleFbx = !m.fbx && !meshKept && old.fbx_size > 0 && (builtWith === 'sculta' || !sameMesh(before, after))
  const keepOld = changed && !(m.meshyTask && (old.meshy_kind === 'mesh' || old.meshy_kind === 'texture'))
  makeRoom(db, userId, id, m.glb.length + (newFbx?.length ?? 0) + (m.blend?.length ?? 0) - (keepOld ? 0 : old.size + (newFbx ? old.fbx_size : 0) + (m.blend ? old.blend_size : 0)))
  if (keepOld) { freezeVersion(db, old); pruneVersions(db, id) }
  put(glbOf(id), m.glb)
  if (thumb) put(thumbOf(id), thumb)
  if (newFbx) put(fbxOf(id), newFbx)
  else if (staleFbx) rmSync(fbxOf(id), { force: true })
  // la source .blend : remplacee si la nouvelle version en a une, gardee sinon
  if (m.blend) { put(blendOf(id), m.blend); db.prepare('UPDATE models SET blend_size = ? WHERE id = ?').run(m.blend.length, id) }
  const st = check.stats
  const given = m.stats ?? {}
  const size = Array.isArray(given.size) && given.size.length === 3 && given.size.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (given.size as number[]) : st.size
  db.prepare('UPDATE models SET triangles = ?, vertices = ?, objects = ?, materials = ?, dims = ?, size = ?, sha256 = ?, software = ?, blender = ?, has_thumb = ?, animations = ?, rig = ?, script = ?, fbx_size = ?, updated_at = ? WHERE id = ?').run(
    num(given.triangles) || st.triangles, num(given.vertices) || st.vertices, num(given.objects) || st.objects, num(given.materials) || st.materials,
    size ? size.map((x) => Math.round(Math.abs(x) * 1e4) / 1e4).join(',') : '', m.glb.length, sha256(m.glb), software, typeof m.blender === 'string' ? m.blender.slice(0, 20) : old.blender,
    thumb || old.has_thumb ? 1 : 0, JSON.stringify(st.animations), rig, cleanScript(m.script) || old.script, newFbx ? newFbx.length : staleFbx ? 0 : old.fbx_size, Date.now(), id,
  )
  if (newFbx || staleFbx) db.prepare('UPDATE models SET fbx_sha = ? WHERE id = ?').run(newFbx ? sha256(newFbx) : '', id)
  if (keepOld) db.prepare('UPDATE models SET version = version + 1, note = ? WHERE id = ?').run(cleanNote(m.note), id)
  // le maillage deja importe sur Roblox n'est plus celui-ci : son identifiant reste avec l'ancienne version
  if (inUse(old.roblox_status) && !meshKept) db.prepare(`UPDATE models SET ${NOT_IMPORTED} WHERE id = ?`).run(id)
  // la validation d'un maillage Meshy porte sur CE fichier : une nouvelle version doit etre validee de nouveau avant d'etre texturee
  if (sha256(m.glb) !== old.sha256) db.prepare('UPDATE models SET meshy_approved = 0 WHERE id = ?').run(id)
  // Animations : une animation dont le mouvement a change est retiree (le Worker envoie la nouvelle juste apres ; l'ancienne est dans l'historique). Une animation absente de
  // cette version disparait, sauf si elle est importee sur Roblox et que le squelette n'a pas change (elle marche encore).
  const [was, now] = [motionsOf(before), motionsOf(after)]
  const names = new Set(st.animations.map((a) => a.name))
  for (const a of listAnimationRows(db, id)) {
    const motion = a.motion || (was.get(a.name) ?? '')
    if (names.has(a.name) ? !changed || !motion || motion === now.get(a.name) : inUse(a.roblox_status) && rigExtends(old, rig)) db.prepare('UPDATE model_animations SET motion = ? WHERE id = ?').run(motion, a.id)
    else removeAnimation(db, a)
  }
  return getModel(db, userId, id)!
}
const NOT_IMPORTED = "roblox_status = 'unpublished', roblox_asset_id = NULL, roblox_op = NULL, roblox_error = NULL, roblox_owner = NULL, roblox_account_id = NULL, published_by = NULL, published_at = NULL"
const motionsOf = (f: Fingerprint | null) => new Map([...(f?.animations ?? [])].map(([name, v]) => [clean(name, 40), v]))

// --- animations : un FBX par animation, importe sur Roblox a part ---------------------------------------------------------------------------------

export const MAX_MODEL_ANIMATIONS = 12
export const listAnimationRows = (db: Db, modelId: string) => db.prepare(`SELECT ${ACOLS} FROM model_animations WHERE model_id = ? ORDER BY created_at, rowid`).all(modelId) as unknown as AnimationRow[]
export const getAnimationRow = (db: Db, userId: number, modelId: string, animId: string) =>
  isModelId(animId) ? (db.prepare(`SELECT ${ACOLS} FROM model_animations WHERE id = ? AND model_id = ? AND user_id = ?`).get(animId, modelId, userId) as unknown as AnimationRow | undefined) : undefined
function removeAnimation(db: Db, a: Pick<AnimationRow, 'id'>) { rmSync(animOf(a.id), { force: true }); rmSync(animRbxOf(a.id), { force: true }); db.prepare('DELETE FROM model_animations WHERE id = ?').run(a.id) }

/** Ajoute (ou remplace) l'animation d'un modele. Une animation deja importee sur Roblox est conservee telle quelle (« kept »). */
export function addAnimation(db: Db, userId: number, modelId: string, a: { name: unknown; duration: unknown; fps: unknown; fbx: Buffer; rbxmx?: Buffer | null }): 'added' | 'replaced' | 'kept' {
  const m = getModel(db, userId, modelId)
  if (!m) throw new ModelError('Modele introuvable.', 404)
  const name = clean(a.name, 40)
  if (!name) throw new ModelError("Nom d'animation invalide.")
  checkFbx(a.fbx, "Le fichier de l'animation")
  const rbxmx = a.rbxmx ?? null
  if (rbxmx) checkRbxmx(rbxmx)
  const duration = typeof a.duration === 'number' && Number.isFinite(a.duration) ? Math.min(Math.max(a.duration, 0), 60) : 0
  const fps = typeof a.fps === 'number' && Number.isInteger(a.fps) && a.fps >= 1 && a.fps <= 60 ? a.fps : 24
  const hash = createHash('sha256').update(a.fbx)
  if (rbxmx) hash.update(rbxmx)
  const sha = hash.digest('hex')
  const size = a.fbx.length + (rbxmx?.length ?? 0)
  const rows = listAnimationRows(db, modelId)
  const same = rows.find((r) => r.name === name)
  if (same && inUse(same.roblox_status)) return 'kept'
  const glb = readModel(modelId)
  const motion = motionsOf(glb ? fingerprint(glb) : null).get(name) ?? ''
  if (same && motion && same.motion === motion && (!rbxmx || existsSync(animRbxOf(same.id)))) return 'kept' // meme mouvement : son fichier reste partage avec les versions precedentes
  if (!same && rows.length >= MAX_MODEL_ANIMATIONS) throw new ModelError(`Trop d'animations pour ce modele (${MAX_MODEL_ANIMATIONS} au plus).`, 413)
  if (usedBytes(db, userId) - (same?.size ?? 0) + size > config.models.userQuota) throw new ModelError('Espace des modeles plein : supprime des modeles.', 413)
  mkdirSync(dir(), { recursive: true })
  if (same) {
    put(animOf(same.id), a.fbx)
    if (rbxmx) put(animRbxOf(same.id), rbxmx)
    else rmSync(animRbxOf(same.id), { force: true })
    db.prepare("UPDATE model_animations SET duration = ?, fps = ?, size = ?, sha256 = ?, motion = ?, roblox_status = 'unpublished', roblox_error = NULL, roblox_op = NULL WHERE id = ?").run(duration, fps, size, sha, motion, same.id)
    return 'replaced'
  }
  const id = randomBytes(16).toString('hex')
  writeFileSync(animOf(id), a.fbx)
  if (rbxmx) writeFileSync(animRbxOf(id), rbxmx)
  db.prepare('INSERT INTO model_animations (id, model_id, user_id, name, duration, fps, size, sha256, created_at, motion) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, modelId, userId, name, duration, fps, size, sha, Date.now(), motion)
  return 'added'
}
export const readAnimation = (id: string): Buffer | null => (isModelId(id) && existsSync(animOf(id)) ? readFileSync(animOf(id)) : null)
export const readAnimationRbxmx = (id: string): Buffer | null => (isModelId(id) && existsSync(animRbxOf(id)) ? readFileSync(animRbxOf(id)) : null)
export const readFbx = (id: string): Buffer | null => (isModelId(id) && existsSync(fbxOf(id)) ? readFileSync(fbxOf(id)) : null)

export const getModel = (db: Db, userId: number, id: string) =>
  isModelId(id) ? (db.prepare(`SELECT ${COLS} FROM models WHERE id = ? AND user_id = ?`).get(id, userId) as unknown as ModelRow | undefined) : undefined
/** La bibliotheque : les modeles valides par l'utilisateur (pas les brouillons montres dans un chat). */
export const listModels = (db: Db, userId: number) => db.prepare(`SELECT ${COLS} FROM models WHERE user_id = ? AND in_library = 1 ORDER BY created_at DESC, id`).all(userId) as unknown as ModelRow[]
export const countModels = (db: Db, userId: number) => (db.prepare('SELECT COUNT(*) AS n FROM models WHERE user_id = ? AND in_library = 1').get(userId) as { n: number }).n

/** Modeles montres dans les reponses de ces taches (un bloc `rpm-model` de rang n = le modele de rang n). */
export function modelsForJobs(db: Db, jobIds: number[]): Map<number, ModelRow[]> {
  const out = new Map<number, ModelRow[]>()
  if (!jobIds.length) return out
  const cols = COLS.slice(0, COLS.indexOf(', (SELECT')).split(', ').filter((c) => c !== 'job_id' && c !== 'block_n').map((c) => `m.${c}`).join(', ') + ', (SELECT kind FROM meshy_tasks t WHERE t.id = m.meshy_task) AS meshy_kind'
  for (const r of db.prepare(`SELECT ${cols}, s.job_id AS job_id, s.block_n AS block_n FROM model_shows s JOIN models m ON m.id = s.model_id WHERE s.job_id IN (${jobIds.map(() => '?').join(',')}) ORDER BY s.block_n, m.created_at`).all(...jobIds) as unknown as ModelRow[]) {
    if (!out.has(r.job_id!)) out.set(r.job_id!, [])
    out.get(r.job_id!)!.push(r)
  }
  return out
}

export function editModel(db: Db, userId: number, id: string, f: { title?: unknown; description?: unknown; tags?: unknown }): ModelRow {
  const m = getModel(db, userId, id)
  if (!m) throw new ModelError('Modele introuvable.', 404)
  db.prepare('UPDATE models SET title = ?, description = ?, tags = ? WHERE id = ?').run(cleanTitle(f.title, m.title), cleanDescription(f.description ?? m.description), f.tags !== undefined ? cleanTags(f.tags) : m.tags, id)
  return getModel(db, userId, id)!
}

/** Supprime les fichiers de ces modeles : GLB, vignette, FBX, .blend et fichiers de leurs animations. */
function removeFiles(db: Db, ids: string[]) {
  for (const id of ids) {
    rmSync(glbOf(id), { force: true }); rmSync(thumbOf(id), { force: true }); rmSync(fbxOf(id), { force: true }); rmSync(blendOf(id), { force: true })
    for (const a of listAnimationRows(db, id)) { rmSync(animOf(a.id), { force: true }); rmSync(animRbxOf(a.id), { force: true }) }
    for (const t of db.prepare('SELECT id FROM model_textures WHERE model_id = ?').all(id) as unknown as { id: string }[]) rmSync(join(dir(), 'textures', t.id), { force: true })
  }
}

/** Supprime ces modeles, avec leurs anciennes versions et les modifications proposees qui les visent. Renvoie le nombre de modeles demandes. */
function removeModels(db: Db, roots: string[]): number {
  const ids = [...roots]
  const attached = db.prepare('SELECT id FROM models WHERE proposal_of = ? OR version_of = ?')
  for (let i = 0; i < ids.length; i++) for (const r of attached.all(ids[i], ids[i]) as unknown as { id: string }[]) if (!ids.includes(r.id)) ids.push(r.id)
  removeFiles(db, ids)
  if (ids.length) db.prepare(`DELETE FROM models WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids)
  return roots.length
}

/** `id` disparait au profit de `to` : ceux qui le connaissent encore (atelier d'un chat, page ouverte) retrouvent le bon modele. A appeler avant de supprimer `id`. */
function alias(db: Db, id: string, to: string) {
  db.prepare('UPDATE model_aliases SET model_id = ? WHERE model_id = ?').run(to, id)
  db.prepare('INSERT INTO model_aliases (id, model_id) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET model_id = excluded.model_id').run(id, to)
}
/** Le modele de cet identifiant, ou celui qui l'a remplace. */
export function resolveModel(db: Db, userId: number, id: string): ModelRow | undefined {
  const m = getModel(db, userId, id)
  if (m || !isModelId(id)) return m
  const a = db.prepare('SELECT model_id FROM model_aliases WHERE id = ?').get(id) as { model_id: string } | undefined
  return a && getModel(db, userId, a.model_id)
}
/** Comme resolveModel, mais une ancienne version mene au modele lui-meme : c'est lui qu'on modifie. */
export function currentModel(db: Db, userId: number, id: string): ModelRow | undefined {
  const m = resolveModel(db, userId, id)
  return m?.version_of ? getModel(db, userId, m.version_of) : m
}

export function deleteModel(db: Db, userId: number, id: string): boolean {
  const m = getModel(db, userId, id)
  if (!m) return false
  if (m.version_of) dropVersion(db, m)
  else {
    if (m.proposal_of && getModel(db, userId, m.proposal_of)) alias(db, id, m.proposal_of) // modification refusee : la suivante partira du modele vise
    removeModels(db, [id])
  }
  return true
}

export const readModel = (id: string): Buffer | null => (isModelId(id) && existsSync(glbOf(id)) ? readFileSync(glbOf(id)) : null)
export const readThumb = (id: string): Buffer | null => (isModelId(id) && existsSync(thumbOf(id)) ? readFileSync(thumbOf(id)) : null)
export const readBlend = (id: string): Buffer | null => (isModelId(id) && existsSync(blendOf(id)) ? readFileSync(blendOf(id)) : null)

/** Depot d'un .glb par l'utilisateur : le titre vient du nom du fichier. */
export function addUpload(db: Db, userId: number, rawName: unknown, data: Buffer): ModelRow {
  const name = cleanName(rawName).replace(/\.glb$/i, '')
  return addModel(db, userId, { title: name.replace(/[-_]+/g, ' '), glb: data, source: 'upload' })
}

export function deleteUserModels(db: Db, userId: number) {
  removeFiles(db, (db.prepare('SELECT id FROM models WHERE user_id = ?').all(userId) as unknown as { id: string }[]).map((r) => r.id))
  db.prepare('DELETE FROM models WHERE user_id = ?').run(userId)
}

/** L'utilisateur valide un modele montre dans un chat : il entre dans sa bibliotheque. Une modification proposee, elle, s'applique au modele qu'elle vise (voir applyProposal). */
export function addToLibrary(db: Db, userId: number, id: string): ModelRow {
  const m = getModel(db, userId, id)
  if (!m) throw new ModelError('Modele introuvable.', 404)
  if (m.version_of) throw new ModelError('Une ancienne version ne s\'ajoute pas a la bibliotheque : restaure-la.', 409)
  if (m.proposal_of) return applyProposal(db, userId, id)
  db.prepare('UPDATE models SET in_library = 1 WHERE id = ?').run(id)
  return getModel(db, userId, id)!
}

// --- modifications proposees ------------------------------------------------------------------------------------------------------------------------
// N'importe quelle IA peut modifier n'importe quel modele de la bibliotheque, mais le modele ne change qu'une fois la modification VALIDEE par l'utilisateur :
// une nouvelle version d'un modele de la bibliotheque devient un brouillon a part (proposal_of = le modele vise), avec ses fichiers et ses animations, montre dans le chat.
// Valider l'applique au modele (fichiers, script, animations) et supprime le brouillon ; le refuser = le supprimer. Une proposition faite sur une version du modele qui a
// change depuis (une autre modification validee entre-temps) est refusee : appliquee telle quelle, elle effacerait cette autre modification.

/** Le nouveau squelette garde-t-il tous les anciens os (memes noms, memes parents) ? Des os peuvent s'ajouter : les animations deja faites marchent toujours. */
function rigExtends(old: Pick<ModelRow, 'rig'>, rig: string): boolean {
  const now = new Map(bonesOf({ rig }).map((b) => [b.name, b.parent]))
  return bonesOf(old).every((b) => now.has(b.name) && now.get(b.name) === b.parent)
}
/** Des qu'une animation est importee sur Roblox, elle depend des os existants : on peut en ajouter, pas en retirer, renommer ou deplacer. Sans import, le squelette est libre. */
function checkSameRig(db: Db, old: Pick<ModelRow, 'id' | 'rig'>, rig: string) {
  if (!old.rig || rigExtends(old, rig)) return
  const names = listAnimationRows(db, old.id).filter((a) => inUse(a.roblox_status)).map((a) => a.name)
  if (names.length) throw new ModelError(`Le squelette a change (noms ou parentes des pieces) : les animations deja importees sur Roblox (${names.join(', ')}) ne marcheraient plus. Garde les pieces existantes (memes noms, memes parents) ; tu peux en ajouter, et pour en retirer une, mets un vide (empty) du meme nom a sa place. Ne construis pas un autre modele.`, 409)
}

/** La modification de ce modele deja proposee par le chat de cette tache (toutes ses reponses confondues), encore en attente. */
export function proposalOfChat(db: Db, userId: number, targetId: string, jobId: number): string | null {
  const r = db.prepare(`SELECT m.id FROM models m LEFT JOIN jobs j ON j.id = m.job_id WHERE m.proposal_of = ? AND m.user_id = ?
    AND (m.job_id = ? OR json_extract(j.payload_json, '$.chatId') = (SELECT json_extract(payload_json, '$.chatId') FROM jobs WHERE id = ?)) ORDER BY m.created_at DESC LIMIT 1`).get(targetId, userId, jobId, jobId) as { id: string } | undefined
  return r?.id ?? null
}

/** Nouvelle version d'un modele de la bibliotheque envoyee par l'IA d'une tache : la proposition de ce CHAT pour ce modele est mise a jour, ou creee. */
export function proposeChange(db: Db, userId: number, targetId: string, m: NewModel & { jobId: number; n?: number | null }): ModelRow {
  const target = getModel(db, userId, targetId)
  if (!target) throw new ModelError('Modele introuvable.', 404)
  if (target.proposal_of || !target.in_library) throw new ModelError("Ce modele n'est pas dans la bibliotheque : il se modifie directement.", 409)
  checkSameRig(db, target, cleanRig(m.rig))
  const mine = proposalOfChat(db, userId, targetId, m.jobId)
  if (mine) {
    updateModel(db, userId, mine, m)
    db.prepare('UPDATE models SET proposal_base = ? WHERE id = ?').run(target.sha256, mine)
    return getModel(db, userId, mine)!
  }
  const row = addModel(db, userId, { ...m, title: target.title, description: target.description, tags: target.tags, source: 'ai', inLibrary: false, n: m.n ?? null })
  db.prepare('UPDATE models SET proposal_of = ?, proposal_base = ? WHERE id = ?').run(targetId, target.sha256, row.id)
  return getModel(db, userId, row.id)!
}

/** L'utilisateur valide une modification proposee : le modele vise prend ses fichiers, son script et ses animations ; la proposition disparait. */
export function applyProposal(db: Db, userId: number, id: string): ModelRow {
  const p = getModel(db, userId, id)
  if (!p || !p.proposal_of) throw new ModelError('Modification introuvable.', 404)
  const target = getModel(db, userId, p.proposal_of)
  if (!target) {
    // le modele vise a ete supprime : la proposition devient un modele de la bibliotheque a part entiere
    db.prepare('UPDATE models SET in_library = 1, proposal_of = NULL, proposal_base = NULL WHERE id = ?').run(id)
    return getModel(db, userId, id)!
  }
  if (p.proposal_base && p.proposal_base !== target.sha256) throw new ModelError("Ce modele a change depuis cette proposition (une autre modification a ete validee) : demande a l'IA de refaire la sienne a partir de la version actuelle.", 409)
  const glb = readModel(id)
  if (!glb) throw new ModelError('Fichier de la modification introuvable.', 404)
  let rig: unknown = null
  try { rig = p.rig ? JSON.parse(p.rig) : null } catch { /* squelette illisible : aucun */ }
  const dims = p.dims ? p.dims.split(',').map(Number) : null
  db.exec('BEGIN')
  try {
    updateModel(db, userId, target.id, {
      title: target.title, glb, thumb: readThumb(id), fbx: readFbx(id), rig, script: p.script, software: p.software, blender: p.blender, source: 'ai', blend: readBlend(id), note: p.note, meshyTask: p.meshy_task,
      stats: { triangles: p.triangles, vertices: p.vertices, objects: p.objects, materials: p.materials, size: dims && dims.length === 3 && dims.every(Number.isFinite) ? dims : undefined },
    })
    for (const a of listAnimationRows(db, id)) {
      const fbx = readAnimation(a.id)
      if (fbx) addAnimation(db, userId, target.id, { name: a.name, duration: a.duration, fps: a.fps, fbx, rbxmx: readAnimationRbxmx(a.id) })
    }
    db.prepare('UPDATE models SET meshy_task = ?, meshy_approved = ? WHERE id = ?').run(p.meshy_task, p.meshy_approved, target.id)
    db.prepare('UPDATE model_shows SET model_id = ?1 WHERE model_id = ?2 OR model_id IN (SELECT id FROM models WHERE version_of = ?2)').run(target.id, id)
    alias(db, id, target.id)
    removeModels(db, [id])
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
  return getModel(db, userId, target.id)!
}

/** Modifications en attente de validation, par modele vise. */
export const pendingProposals = (db: Db, userId: number, targetId: string) => db.prepare(`SELECT ${COLS} FROM models WHERE user_id = ? AND proposal_of = ? ORDER BY created_at DESC`).all(userId, targetId) as unknown as ModelRow[]

// --- versions ---------------------------------------------------------------------------------------------------------------------------------------
// Le modele garde son identifiant d'une version a l'autre. Une ancienne version est une ligne figee de `models` (version_of), avec ses propres fichiers : la visionneuse, les
// telechargements et model_get marchent sur elle comme sur un modele. Les fichiers identiques d'une version a l'autre (FBX d'animations surtout) sont partages sur le disque.

/** Copie les lignes d'animation (et leurs fichiers, partages) d'un modele vers un autre. */
function copyAnimations(db: Db, from: string, to: string) {
  for (const a of listAnimationRows(db, from)) {
    const id = randomBytes(16).toString('hex')
    share(animOf(a.id), animOf(id))
    share(animRbxOf(a.id), animRbxOf(id))
    const cols = ACOLS.split(', ').filter((c) => c !== 'id' && c !== 'model_id').join(', ')
    db.prepare(`INSERT INTO model_animations (id, model_id, ${cols}) SELECT ?, ?, ${cols} FROM model_animations WHERE id = ?`).run(id, to, a.id)
  }
}
function shareFiles(from: string, to: string) { for (const f of [glbOf, thumbOf, fbxOf, blendOf]) share(f(from), f(to)) }
/** Colonnes qui decrivent le CONTENU d'un modele (pas son identite : titre, mots-cles, bibliotheque...). */
const CONTENT = 'triangles, vertices, objects, materials, dims, size, sha256, software, blender, has_thumb, animations, rig, script, fbx_size, fbx_sha, blend_size, roblox_status, roblox_asset_id, roblox_op, roblox_error, roblox_owner, roblox_account_id, published_by, published_at, meshy_task, meshy_approved'

/** Fige l'etat actuel du modele dans son historique. Les reponses de chat qui le montraient montrent desormais cette version-la : une conversation garde ce qu'elle affichait. */
function freezeVersion(db: Db, m: ModelRow): string {
  const id = randomBytes(16).toString('hex')
  shareFiles(m.id, id)
  db.prepare(`INSERT INTO models (id, user_id, title, description, tags, source, created_at, in_library, version, version_of, note, ${CONTENT})
    SELECT ?, user_id, title, description, tags, source, COALESCE(updated_at, created_at), 0, version, id, note, ${CONTENT} FROM models WHERE id = ?`).run(id, m.id)
  copyAnimations(db, m.id, id)
  db.prepare('UPDATE model_shows SET model_id = ? WHERE model_id = ?').run(id, m.id)
  return id
}
const pruneVersions = (db: Db, modelId: string) => { for (const v of listVersions(db, modelId).slice(config.models.maxVersions)) dropVersion(db, v) }

/** Supprime une ancienne version ; les reponses de chat qui la montraient montrent le modele actuel. */
function dropVersion(db: Db, v: ModelRow) {
  db.prepare('UPDATE model_shows SET model_id = ? WHERE model_id = ?').run(v.version_of, v.id)
  removeModels(db, [v.id])
}

/** Anciennes versions d'un modele, la plus recente d'abord. */
export const listVersions = (db: Db, modelId: string) => db.prepare(`SELECT ${COLS} FROM models WHERE version_of = ? ORDER BY version DESC, created_at DESC`).all(modelId) as unknown as ModelRow[]

/** Verifie qu'il reste `extra` octets ; sinon, les plus anciennes versions de CE modele laissent la place. */
function makeRoom(db: Db, userId: number, modelId: string, extra: number, keep = '') {
  const full = () => usedBytes(db, userId) + extra > config.models.userQuota
  if (!full()) return
  for (const v of listVersions(db, modelId).reverse()) if (v.id !== keep) { dropVersion(db, v); if (!full()) return }
  throw new ModelError('Espace des modeles plein : supprime des modeles.', 413)
}

/** Le modele `to` prend le contenu EXACT de `from` (fichiers, script, animations, imports Roblox), comme une nouvelle version. */
function takeContent(db: Db, to: ModelRow, from: ModelRow, note: string) {
  freezeVersion(db, to)
  shareFiles(from.id, to.id)
  db.prepare(`UPDATE models SET (${CONTENT}) = (SELECT ${CONTENT} FROM models WHERE id = ?), version = version + 1, note = ?, updated_at = ? WHERE id = ?`).run(from.id, cleanNote(note), Date.now(), to.id)
  for (const a of listAnimationRows(db, to.id)) removeAnimation(db, a)
  copyAnimations(db, from.id, to.id)
}

/** Revient a une ancienne version : elle devient la nouvelle version actuelle ; celle qu'elle remplace reste dans l'historique. */
export function restoreVersion(db: Db, userId: number, versionId: string): ModelRow {
  const v = getModel(db, userId, versionId)
  const target = v?.version_of ? getModel(db, userId, v.version_of) : undefined
  if (!v || !target) throw new ModelError('Version introuvable.', 404)
  if (!existsSync(glbOf(v.id))) throw new ModelError('Fichier de cette version introuvable.', 404)
  makeRoom(db, userId, target.id, v.size + v.blend_size, v.id)
  db.exec('BEGIN')
  try { takeContent(db, target, v, `Retour a la version ${v.version}`); pruneVersions(db, target.id); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e }
  return getModel(db, userId, target.id)!
}

/** Regroupe un doublon : ce modele (brouillon ou de la bibliotheque) devient la derniere version de `targetId`, precedee de son propre historique, et disparait en tant que modele a part. */
export function mergeAsVersion(db: Db, userId: number, id: string, targetId: string): ModelRow {
  const m = getModel(db, userId, id)
  const target = getModel(db, userId, targetId)
  if (!m || !target) throw new ModelError('Modele introuvable.', 404)
  if (m.id === target.id || m.version_of || m.proposal_of || target.version_of || target.proposal_of || !target.in_library) throw new ModelError('Choisis un autre modele de ta bibliotheque.', 409)
  if (!existsSync(glbOf(id))) throw new ModelError('Fichier du modele introuvable.', 404)
  makeRoom(db, userId, targetId, target.size + target.blend_size)
  db.exec('BEGIN')
  try {
    takeContent(db, target, m, m.note || (m.title === target.title ? '' : m.title))
    const mine = listVersions(db, id).reverse()
    // son historique s'intercale entre l'ancienne version actuelle de la cible et la nouvelle
    mine.forEach((v, i) => db.prepare('UPDATE models SET version_of = ?, version = ? WHERE id = ?').run(targetId, target.version + 1 + i, v.id))
    db.prepare('UPDATE models SET version = ? WHERE id = ?').run(target.version + 1 + mine.length, targetId)
    db.prepare('UPDATE model_shows SET model_id = ? WHERE model_id = ?').run(targetId, id)
    db.prepare('UPDATE OR IGNORE model_textures SET model_id = ? WHERE model_id = ?').run(targetId, id)
    db.prepare("UPDATE OR IGNORE note_images SET ref_id = ? WHERE source = 'model' AND ref_id = ?").run(targetId, id)
    db.prepare("UPDATE board_items SET ref = ? WHERE source = 'model' AND ref = ?").run(targetId, id)
    alias(db, id, targetId)
    removeModels(db, [id])
    pruneVersions(db, targetId)
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
  return getModel(db, userId, targetId)!
}

/** Les brouillons (modeles jamais valides) de ces taches : supprimes avec le chat. Les modeles de la bibliotheque restent. */
export function deleteDraftsOfJobs(db: Db, jobIds: number[]): number {
  if (!jobIds.length) return 0
  return removeModels(db, (db.prepare(`SELECT id FROM models WHERE in_library = 0 AND version_of IS NULL AND job_id IN (${jobIds.map(() => '?').join(',')})`).all(...jobIds) as unknown as { id: string }[]).map((r) => r.id))
}

export const DRAFT_TTL_MS = 48 * 3600_000
/** Modeles hors bibliotheque (brouillons et propositions jamais validees) sans changement depuis 48 h : supprimes, fichiers et versions compris. */
export function sweepDrafts(db: Db, now = Date.now()): number {
  return removeModels(db, (db.prepare('SELECT id FROM models WHERE in_library = 0 AND version_of IS NULL AND COALESCE(updated_at, created_at) < ?').all(now - DRAFT_TTL_MS) as unknown as { id: string }[]).map((r) => r.id))
}
