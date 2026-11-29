// Client Open Cloud de Roblox construit autour d'UNE cle d'API (celle d'un compte Roblox connecte au site).
// Documentation : https://create.roblox.com/docs/cloud/auth/api-keys  et  https://create.roblox.com/docs/cloud/reference
const BASE = 'https://apis.roblox.com'

export interface KeyScope { name: string; operations: string[]; userIds: string[]; groupIds: string[]; universeIds: string[] }
export interface KeyInfo {
  name: string
  /** Compte Roblox auquel appartient la cle (pour une cle de groupe : le dernier compte qui l'a generee). */
  authorizedUserId: string
  scopes: KeyScope[]
  enabled: boolean
  expired: boolean
  expirationTimeUtc: string | null
}
export interface UniverseInfo { universeId: string; name: string; rootPlaceId: string | null; owner: { type: 'User' | 'Group'; id: string } | null }
export interface PlaceInfo { placeId: string; name: string }
export interface GroupMembership { groupId: string; /** Tous les roles du membre dans le groupe (un membre peut en cumuler plusieurs). */ roleIds: string[] }
/** Un role de groupe ; `permissions` est null quand la cle n'a pas le droit de les lire (il faut alors la permission group:read). */
export interface GroupRole { id: string; name: string; rank: number | null; permissions: Record<string, boolean> | null; /** champs presents dans la reponse (diagnostic) */ fields: string[] }

/** Resultat d'une recherche qui peut etre « introuvable » ou « impossible a savoir » (cle sans la permission de lecture, panne...). */
export type Lookup<T> = { kind: 'found'; value: T } | { kind: 'missing' } | { kind: 'unknown'; /** code HTTP de la reponse (0 : pas de reponse) */ status?: number }

export class RobloxError extends Error {
  status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}

/** Etat d'une operation d'envoi d'asset : tant que `done` est faux, Roblox travaille ; ensuite `assetId` et le resultat de la moderation (asynchrone). */
export interface AssetOperation { done: boolean; assetId: string | null; moderation: 'approved' | 'rejected' | 'reviewing' | 'unknown'; error: string | null }
/** Un fichier envoye comme asset : image (PNG, JPEG), modele (FBX, GLB) ou animation (FBX). */
export interface AssetUpload { type: 'Image' | 'Model' | 'Animation'; name: string; description: string; creator: { userId: string } | { groupId: string }; data: Buffer; contentType: string; fileName: string }
export interface ImageUpload { name: string; description: string; creator: { userId: string } | { groupId: string }; data: Buffer; contentType: 'image/png' | 'image/jpeg' }

export interface RobloxClient {
  /** Envoie une image comme asset de type Image (API Assets : permission asset:write). Renvoie l'identifiant de l'operation a interroger. */
  createImageAsset(apiKey: string, up: ImageUpload): Promise<{ operationId: string }>
  /** Envoie un fichier comme asset du type donne (API Assets : permission asset:write). Renvoie l'identifiant de l'operation a interroger. */
  createAsset(apiKey: string, up: AssetUpload): Promise<{ operationId: string }>
  getAssetOperation(apiKey: string, operationId: string): Promise<AssetOperation>
  /** Informations sur une cle (valide ? expiree ? a qui ? quelles permissions ?). Leve RobloxError si Roblox ne la reconnait pas. */
  introspectKey(apiKey: string): Promise<KeyInfo>
  /** Nom d'utilisateur d'un compte Roblox (API publique) ; null si indisponible. */
  getUsername(userId: string): Promise<string | null>
  getGroup(apiKey: string, groupId: string): Promise<Lookup<{ name: string }>>
  /** Groupes dont le compte est membre. Leve RobloxError si la cle n'a pas le droit de le lire. */
  listMemberships(apiKey: string, userId: string): Promise<GroupMembership[]>
  getRole(apiKey: string, groupId: string, roleId: string): Promise<Lookup<GroupRole>>
  /** Groupes ou le compte peut GERER des experiences (liste de Roblox ; demande la permission legacy-group:manage sur la cle). */
  listManageableGroups(apiKey: string): Promise<Lookup<{ id: string; name: string | null }[]>>
  getUniverse(apiKey: string, universeId: string): Promise<Lookup<UniverseInfo>>
  /** Verifie qu'une place appartient bien a l'experience. */
  getPlace(apiKey: string, universeId: string, placeId: string): Promise<Lookup<PlaceInfo>>
  /** Les places d'une experience (API publique ; liste vide si indisponible). */
  listUniversePlaces(universeId: string): Promise<PlaceInfo[]>
  /** Experiences PUBLIQUES d'un proprietaire (utilisateur ou groupe) ; liste vide si indisponible. */
  listPublicGames(ownerType: 'User' | 'Group', ownerId: string): Promise<UniverseInfo[]>
}

interface Options { fetchImpl?: typeof fetch }

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : [])

export function createRobloxClient(opts: Options = {}): RobloxClient {
  const doFetch = opts.fetchImpl ?? fetch
  const get = (url: string, apiKey?: string) =>
    doFetch(url, { headers: { accept: 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) }, signal: AbortSignal.timeout(8000) })

  return {
    async introspectKey(apiKey) {
      const res = await doFetch(`${BASE}/api-keys/v1/introspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ apiKey }),
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw await failure(res)
      const j = (await res.json()) as {
        name?: string; authorizedUserId?: number | string; enabled?: boolean; expired?: boolean; expirationTimeUtc?: string | null
        scopes?: { name?: string; operations?: string[]; userIds?: unknown; groupIds?: unknown; universeIds?: unknown; universes?: { universeId?: string | number }[]; universeDatastores?: { universeId?: string | number }[] }[]
      }
      if (j.authorizedUserId === undefined || j.authorizedUserId === null) throw new RobloxError("Roblox n'a pas reconnu cette cle.", 404)
      return {
        name: j.name ?? '',
        authorizedUserId: String(j.authorizedUserId),
        enabled: j.enabled !== false,
        expired: j.expired === true,
        expirationTimeUtc: j.expirationTimeUtc ?? null,
        scopes: (j.scopes ?? []).map((s) => ({
          name: s.name ?? '',
          operations: ids(s.operations),
          userIds: ids(s.userIds),
          groupIds: ids(s.groupIds),
          universeIds: [...ids(s.universeIds), ...(s.universes ?? []).map((u) => String(u.universeId ?? '')), ...(s.universeDatastores ?? []).map((u) => String(u.universeId ?? ''))].filter(Boolean),
        })),
      }
    },

    async createAsset(apiKey, up) {
      const creator = 'userId' in up.creator ? { userId: up.creator.userId } : { groupId: up.creator.groupId }
      const request = { assetType: up.type, displayName: up.name.slice(0, 50), description: up.description.slice(0, 1000), creationContext: { creator } }
      const form = new FormData()
      form.append('request', JSON.stringify(request))
      form.append('fileContent', new Blob([new Uint8Array(up.data)], { type: up.contentType }), up.fileName)
      const res = await doFetch(`${BASE}/assets/v1/assets`, { method: 'POST', headers: { 'x-api-key': apiKey, accept: 'application/json' }, body: form, signal: AbortSignal.timeout(120_000) })
      if (!res.ok) throw await failure(res)
      const j = (await res.json()) as { path?: string; operationId?: string }
      const id = /operations\/([\w-]+)/.exec(j.path ?? '')?.[1] ?? (typeof j.operationId === 'string' ? j.operationId : '')
      if (!id) throw new RobloxError("Roblox n'a pas renvoye d'operation pour cet envoi.", 502)
      return { operationId: id }
    },

    createImageAsset(apiKey, up) {
      return this.createAsset(apiKey, { type: 'Image', name: up.name, description: up.description, creator: up.creator, data: up.data, contentType: up.contentType, fileName: `image.${up.contentType === 'image/png' ? 'png' : 'jpg'}` })
    },

    async getAssetOperation(apiKey, operationId) {
      if (!/^[\w-]{1,100}$/.test(operationId)) throw new RobloxError('Operation invalide.', 400)
      const res = await doFetch(`${BASE}/assets/v1/operations/${operationId}`, { headers: { 'x-api-key': apiKey, accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
      if (!res.ok) throw await failure(res)
      const j = (await res.json()) as { done?: boolean; error?: { message?: string }; response?: { assetId?: string | number; moderationResult?: { moderationState?: string } } }
      const state = String(j.response?.moderationResult?.moderationState ?? '').toLowerCase()
      const moderation = state.includes('reject') ? 'rejected' : state.includes('approv') ? 'approved' : state.includes('review') ? 'reviewing' : 'unknown'
      const assetId = j.response?.assetId !== undefined && /^\d{1,20}$/.test(String(j.response.assetId)) ? String(j.response.assetId) : null
      return { done: j.done === true, assetId, moderation, error: j.error?.message ? String(j.error.message).slice(0, 300) : null }
    },

    async getUsername(userId) {
      if (!/^\d+$/.test(userId)) return null
      try {
        const res = await get(`https://users.roblox.com/v1/users/${userId}`)
        if (!res.ok) return null
        return ((await res.json()) as { name?: string }).name ?? null
      } catch { return null }
    },

    async getGroup(apiKey, groupId) {
      if (!/^\d+$/.test(groupId)) return { kind: 'missing' }
      try {
        const res = await get(`${BASE}/cloud/v2/groups/${groupId}`, apiKey)
        if (res.status === 404) return { kind: 'missing' }
        if (!res.ok) return { kind: 'unknown' }
        return { kind: 'found', value: { name: ((await res.json()) as { displayName?: string }).displayName ?? `Groupe ${groupId}` } }
      } catch { return { kind: 'unknown' } }
    },

    async listMemberships(apiKey, userId) {
      if (!/^\d+$/.test(userId)) return []
      const out: GroupMembership[] = []
      let pageToken = ''
      for (let page = 0; page < 3; page++) {
        const filter = encodeURIComponent(`user == 'users/${userId}'`)
        const res = await get(`${BASE}/cloud/v2/groups/-/memberships?maxPageSize=100&filter=${filter}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, apiKey)
        if (!res.ok) throw await failure(res)
        const j = (await res.json()) as { groupMemberships?: { path?: string; role?: string; roles?: string[] }[]; nextPageToken?: string }
        for (const m of j.groupMemberships ?? []) {
          const g = /groups\/(\d+)/.exec(m.path ?? '')?.[1]
          const roleIds = [...new Set([...(m.roles ?? []), ...(m.role ? [m.role] : [])].map((r) => /roles\/(\d+)/.exec(r)?.[1]).filter((x): x is string => !!x))]
          if (g) out.push({ groupId: g, roleIds })
        }
        if (!j.nextPageToken) break
        pageToken = j.nextPageToken
      }
      return out
    },

    // Role d'un groupe : ses permissions ne sont visibles que si la cle a la permission group:read (et que son proprietaire a ce role).
    async getRole(apiKey, groupId, roleId) {
      if (!/^\d+$/.test(groupId) || !/^\d+$/.test(roleId)) return { kind: 'missing' }
      try {
        const res = await get(`${BASE}/cloud/v2/groups/${groupId}/roles/${roleId}`, apiKey)
        if (res.status === 404) return { kind: 'missing' }
        if (!res.ok) return { kind: 'unknown', status: res.status }
        const j = (await res.json()) as { displayName?: string; rank?: number; permissions?: Record<string, unknown> }
        const permissions = j.permissions && typeof j.permissions === 'object'
          ? Object.fromEntries(Object.entries(j.permissions).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean> : null
        return { kind: 'found', value: { id: roleId, name: j.displayName ?? `Role ${roleId}`, rank: typeof j.rank === 'number' ? j.rank : null, permissions, fields: Object.keys(j) } }
      } catch { return { kind: 'unknown', status: 0 } }
    },

    // « Groupes que l'utilisateur peut gerer » : l'ancienne API de developpement, exposee a Open Cloud sous le prefixe /legacy-develop.
    async listManageableGroups(apiKey) {
      try {
        const res = await get(`${BASE}/legacy-develop/v1/user/groups/canmanage`, apiKey)
        if (!res.ok) return { kind: 'unknown', status: res.status }
        const j = (await res.json()) as { data?: { id?: number | string; name?: string }[] }
        return { kind: 'found', value: (j.data ?? []).filter((g) => g.id !== undefined).map((g) => ({ id: String(g.id), name: g.name ?? null })) }
      } catch { return { kind: 'unknown', status: 0 } }
    },

    async getUniverse(apiKey, universeId) {
      if (!/^\d+$/.test(universeId)) return { kind: 'missing' }
      try {
        const res = await get(`${BASE}/cloud/v2/universes/${universeId}`, apiKey)
        if (res.status === 404) return { kind: 'missing' }
        if (!res.ok) return { kind: 'unknown' }
        const j = (await res.json()) as { displayName?: string; rootPlace?: string; user?: string; group?: string }
        const owner = j.group ? { type: 'Group' as const, id: /(\d+)/.exec(j.group)?.[1] ?? '' } : j.user ? { type: 'User' as const, id: /(\d+)/.exec(j.user)?.[1] ?? '' } : null
        return {
          kind: 'found',
          value: { universeId, name: j.displayName ?? `Experience ${universeId}`, rootPlaceId: /places\/(\d+)/.exec(j.rootPlace ?? '')?.[1] ?? null, owner: owner && owner.id ? owner : null },
        }
      } catch { return { kind: 'unknown' } }
    },

    async getPlace(apiKey, universeId, placeId) {
      if (!/^\d+$/.test(universeId) || !/^\d+$/.test(placeId)) return { kind: 'missing' }
      try {
        const res = await get(`${BASE}/cloud/v2/universes/${universeId}/places/${placeId}`, apiKey)
        if (res.status === 404) return { kind: 'missing' }
        if (!res.ok) return { kind: 'unknown' }
        return { kind: 'found', value: { placeId, name: ((await res.json()) as { displayName?: string }).displayName ?? `Place ${placeId}` } }
      } catch { return { kind: 'unknown' } }
    },

    async listUniversePlaces(universeId) {
      if (!/^\d+$/.test(universeId)) return []
      try {
        const res = await get(`https://develop.roblox.com/v1/universes/${universeId}/places?limit=100`)
        if (!res.ok) return []
        const j = (await res.json()) as { data?: { id: number | string; name?: string }[] }
        return (j.data ?? []).map((p) => ({ placeId: String(p.id), name: p.name ?? `Place ${p.id}` }))
      } catch { return [] }
    },

    async listPublicGames(ownerType, ownerId) {
      if (!/^\d+$/.test(ownerId)) return []
      try {
        const res = await get(`https://games.roblox.com/v2/${ownerType === 'Group' ? 'groups' : 'users'}/${ownerId}/games?limit=50`)
        if (!res.ok) return []
        const j = (await res.json()) as { data?: { id: number | string; name?: string; rootPlace?: { id?: number | string } }[] }
        return (j.data ?? []).map((g) => ({
          universeId: String(g.id), name: g.name ?? `Experience ${g.id}`, rootPlaceId: g.rootPlace?.id !== undefined ? String(g.rootPlace.id) : null,
          owner: { type: ownerType, id: ownerId },
        }))
      } catch { return [] }
    },
  }
}

async function failure(res: Response): Promise<RobloxError> {
  let detail = ''
  try {
    const j = (await res.json()) as { error?: string; error_description?: string; message?: string }
    detail = j.message ?? j.error_description ?? j.error ?? ''
  } catch { /* corps non JSON */ }
  const hint = res.status === 400 || res.status === 404 ? 'cle non reconnue par Roblox' : res.status === 401 ? 'cle refusee par Roblox' : res.status === 403 ? 'acces refuse par Roblox' : res.status === 429 ? 'trop de requetes vers Roblox' : 'erreur Roblox'
  return new RobloxError(`${hint}${detail ? ` (${detail})` : ''}`, res.status)
}
