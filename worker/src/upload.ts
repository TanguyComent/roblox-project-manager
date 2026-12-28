// Envoi d'un paquet d'apercu au Host (POST /api/worker/previews, authentifie par le jeton du Worker). Le Host verifie tout (chemins, extensions, tailles).
import { listFiles, readBase64, type PreviewMeta } from './preview.ts'
import { parseSound } from './sound-tools.ts'

export const MAX_FILES = 300
export const MAX_BYTES = 12 * 1024 * 1024

export async function uploadPreview(hostUrl: string, token: string, jobId: number, dir: string | null, meta: PreviewMeta, fetchImpl: typeof fetch = fetch): Promise<string> {
  let files: { path: string; data: string }[] = []
  if (dir) {
    const list = listFiles(dir)
    const total = list.reduce((n, f) => n + f.size, 0)
    if (list.length > MAX_FILES || total > MAX_BYTES) throw new Error(`paquet trop gros (${list.length} fichiers, ${Math.round(total / 1024)} Ko)`)
    files = list.map((f) => ({ path: f.path, data: readBase64(f.abs) }))
  }
  const url = new URL('/api/worker/previews', hostUrl)
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jobId, ...meta, files }),
    signal: AbortSignal.timeout(120_000),
  })
  const body = (await res.json().catch(() => ({}))) as { id?: unknown; error?: unknown }
  if (!res.ok || typeof body.id !== 'string') throw new Error(typeof body.error === 'string' ? body.error : `refuse par le Host (${res.status})`)
  return body.id
}

const hostJson = async (url: URL, token: string, init: { method: string; body?: unknown; timeoutMs: number }, fetchImpl: typeof fetch): Promise<Record<string, unknown>> => {
  const res = await fetchImpl(url, {
    method: init.method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }), signal: AbortSignal.timeout(init.timeoutMs),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : `refuse par le Host (${res.status})`)
  return body
}

/** Compte IA d'une tache : son secret, et ce que le Worker releve (voir ai-account.ts). */
export function hostAiAccountApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./ai-account.ts').AiAccountApi {
  const post = async (path: string, body: object) => { await hostJson(new URL(path, hostUrl), token, { method: 'POST', body: { jobId, ...body }, timeoutMs: 15_000 }, fetchImpl) }
  return {
    async credential(provider) {
      const url = new URL('/api/worker/ai-credential', hostUrl)
      url.searchParams.set('jobId', String(jobId))
      url.searchParams.set('provider', provider)
      return (await hostJson(url, token, { method: 'GET', timeoutMs: 15_000 }, fetchImpl)) as unknown as import('./ai-account.ts').Credential
    },
    usage: (provider, report) => post('/api/worker/ai-usage', { provider, ...report }),
    login: (url, code) => post('/api/worker/ai-login', { url, code }),
  }
}

/** Les envois de modeles 3D au Host (bibliotheque de modeles de l'utilisateur) : le modele, puis ses animations une par une. */
export function hostModelSink(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./models.ts').ModelSink {
  return {
    async upload(m) {
      const body = await hostJson(new URL('/api/worker/models', hostUrl), token, { method: 'POST', body: { jobId, ...m }, timeoutMs: 300_000 }, fetchImpl)
      if (typeof body.id !== 'string') throw new Error('reponse du Host invalide')
      return { id: body.id, ...(typeof body.version === 'number' ? { version: body.version } : {}), proposal: body.proposal === true, unchanged: body.unchanged === true }
    },
    async attach(modelId, n) { await hostJson(new URL('/api/worker/models/attach', hostUrl), token, { method: 'POST', body: { jobId, modelId, n }, timeoutMs: 60_000 }, fetchImpl) },
    async addAnimation(modelId, a) {
      const body = await hostJson(new URL('/api/worker/models/animations', hostUrl), token, { method: 'POST', body: { jobId, modelId, ...a }, timeoutMs: 300_000 }, fetchImpl)
      return typeof body.status === 'string' ? body.status : 'added'
    },
  }
}

/** Interrogations des modeles de l'utilisateur et demandes de publication sur Roblox (le Host tient la cle). */
export function hostModelsApi(hostUrl: string, token: string, fetchImpl: typeof fetch = fetch, jobId = 0): import('./model-publish-tools.ts').ModelsApi {
  return {
    search: (q) => {
      const url = new URL('/api/worker/model-search', hostUrl)
      if (q.query) url.searchParams.set('q', q.query)
      if (q.id) { url.searchParams.set('id', q.id); url.searchParams.set('jobId', String(jobId)) }
      return hostJson(url, token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl)
    },
    publish: (req) => hostJson(new URL('/api/worker/model-publish', hostUrl), token, { method: 'POST', body: req, timeoutMs: 180_000 }, fetchImpl),
    async file(id, kind = 'glb') {
      const url = new URL(`/api/worker/models/${id}/file`, hostUrl)
      url.searchParams.set('jobId', String(jobId))
      if (kind !== 'glb') url.searchParams.set('kind', kind)
      const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120_000) })
      if (!res.ok) { const b = (await res.json().catch(() => ({}))) as { error?: unknown }; throw new Error(typeof b.error === 'string' ? b.error : `refuse par le Host (${res.status})`) }
      return Buffer.from(await res.arrayBuffer())
    },
    addTexture: (req) => hostJson(new URL('/api/worker/models/textures', hostUrl), token, { method: 'POST', body: { jobId, ...req }, timeoutMs: 120_000 }, fetchImpl),
  }
}

/** Images generees par Codex : depot au Host (affichage dans le chat), liste des images validees par l'utilisateur, lecture d'une image du chat. Le Host retrouve le chat par la tache (jobId). */
export function hostImageApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./image-tools.ts').ImageApi {
  return {
    async upload(prompt, images) {
      const body = await hostJson(new URL('/api/worker/generated-images', hostUrl), token, { method: 'POST', body: { jobId, prompt, images: images.map((b) => b.toString('base64')) }, timeoutMs: 180_000 }, fetchImpl)
      const list = Array.isArray(body.images) ? body.images : []
      return list.flatMap((i: unknown) => (i && typeof i === 'object' && typeof (i as { id?: unknown }).id === 'string' ? [{ id: (i as { id: string }).id, width: Number((i as { width?: unknown }).width) || 0, height: Number((i as { height?: unknown }).height) || 0 }] : []))
    },
    async listApproved() {
      const url = new URL('/api/worker/generated-images', hostUrl)
      url.searchParams.set('jobId', String(jobId))
      const body = await hostJson(url, token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl)
      const list = Array.isArray(body.images) ? body.images : []
      return list.flatMap((i: unknown) => {
        const o = i as { id?: unknown; prompt?: unknown; width?: unknown; height?: unknown }
        return o && typeof o.id === 'string' ? [{ id: o.id, prompt: typeof o.prompt === 'string' ? o.prompt : '', width: Number(o.width) || 0, height: Number(o.height) || 0 }] : []
      })
    },
    async download(id) {
      const url = new URL(`/api/worker/generated-images/${encodeURIComponent(id)}`, hostUrl)
      url.searchParams.set('jobId', String(jobId))
      const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(`refuse par le Host (${res.status})`)
      return { data: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('x-image-mime') ?? 'image/png' }
    },
  }
}

/** Meshy, par le Host (qui tient la cle) : les erreurs portent le message du Host, ecrit pour l'IA. */
export function hostMeshyApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./meshy-tools.ts').MeshyApi {
  const task = (b: Record<string, unknown>) => {
    const status = b.status
    if (typeof b.id !== 'string' || (status !== 'pending' && status !== 'running' && status !== 'succeeded' && status !== 'failed')) throw new Error('reponse du Host invalide')
    return { id: b.id, status, progress: typeof b.progress === 'number' ? b.progress : 0, error: typeof b.error === 'string' ? b.error : null, credits: typeof b.credits === 'number' ? b.credits : null, ready: b.ready === true } as const
  }
  const withJob = (path: string) => { const u = new URL(path, hostUrl); u.searchParams.set('jobId', String(jobId)); return u }
  return {
    startMesh: async (o) => task(await hostJson(new URL('/api/worker/meshy/mesh', hostUrl), token, { method: 'POST', body: { jobId, ...o }, timeoutMs: 180_000 }, fetchImpl)),
    startTexture: async (o) => task(await hostJson(new URL('/api/worker/meshy/texture', hostUrl), token, { method: 'POST', body: { jobId, ...o }, timeoutMs: 300_000 }, fetchImpl)),
    startRemesh: async (o) => task(await hostJson(new URL('/api/worker/meshy/remesh', hostUrl), token, { method: 'POST', body: { jobId, ...o }, timeoutMs: 180_000 }, fetchImpl)),
    task: async (id) => task(await hostJson(withJob(`/api/worker/meshy/tasks/${encodeURIComponent(id)}`), token, { method: 'GET', timeoutMs: 360_000 }, fetchImpl)),
    async download(id) {
      const res = await fetchImpl(withJob(`/api/worker/meshy/tasks/${encodeURIComponent(id)}/model`), { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(300_000) })
      if (!res.ok) { const b = (await res.json().catch(() => ({}))) as { error?: unknown }; throw new Error(typeof b.error === 'string' ? b.error : `refuse par le Host (${res.status})`) }
      return Buffer.from(await res.arrayBuffer())
    },
  }
}

/** Sons (ElevenLabs et bibliotheque), par le Host (qui tient la cle) : les erreurs portent le message du Host, ecrit pour l'IA. */
export function hostSoundApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./sound-tools.ts').SoundApi {
  const list = (b: Record<string, unknown>) => (Array.isArray(b.sounds) ? b.sounds : []).flatMap((x) => parseSound(x) ?? [])
  return {
    async generate(o) {
      const s = parseSound(await hostJson(new URL('/api/worker/sounds', hostUrl), token, { method: 'POST', body: { jobId, ...o }, timeoutMs: 290_000 }, fetchImpl))
      if (!s) throw new Error('reponse du Host invalide')
      return s
    },
    async search(o) {
      const url = new URL('/api/worker/sounds', hostUrl)
      url.searchParams.set('jobId', String(jobId))
      for (const [k, v] of [['q', o.query], ['kind', o.kind], ['category', o.category]] as const) if (v) url.searchParams.set(k, v)
      const b = await hostJson(url, token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl)
      return { sounds: list(b), categories: (Array.isArray(b.categories) ? b.categories : []).filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 60) }
    },
    publish: async (ids) => list(await hostJson(new URL('/api/worker/sounds/publish', hostUrl), token, { method: 'POST', body: { jobId, ids }, timeoutMs: 290_000 }, fetchImpl)),
  }
}

/** Le nom d'un chat choisi par l'IA au premier message : le Host le garde (sauf si l'utilisateur a deja renomme le chat) et renvoie le titre et la branche. */
export function hostChatTitleApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): (title: string) => Promise<{ title: string; branch: string }> {
  return async (title) => {
    const b = await hostJson(new URL('/api/worker/chat-title', hostUrl), token, { method: 'POST', body: { jobId, title }, timeoutMs: 30_000 }, fetchImpl)
    if (typeof b.title !== 'string' || typeof b.branch !== 'string') throw new Error('reponse du Host invalide')
    return { title: b.title, branch: b.branch }
  }
}

/** Le contexte du projet (vault) : titres, recherche, lecture, ecriture, fin de tour. Le Host retrouve le projet par la tache (jobId). */
export function hostVaultApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./vault-tools.ts').VaultApi {
  const get = (path: string, params: Record<string, string>) => {
    const url = new URL(path, hostUrl)
    url.searchParams.set('jobId', String(jobId))
    for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v)
    return hostJson(url, token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl)
  }
  const post = (path: string, body: Record<string, unknown>) => hostJson(new URL(path, hostUrl), token, { method: 'POST', body: { jobId, ...body }, timeoutMs: 30_000 }, fetchImpl)
  return {
    async index() {
      const b = await get('/api/worker/vault', {})
      return { index: typeof b.index === 'string' ? b.index : '', count: typeof b.count === 'number' ? b.count : 0, state: typeof b.state === 'string' ? b.state : '', pinned: typeof b.pinned === 'string' ? b.pinned.slice(0, 3400) : '' }
    },
    search: (q) => get('/api/worker/vault-search', { q: q.query ?? '', id: q.id === undefined ? '' : String(q.id) }),
    write: (w) => post('/api/worker/vault-write', w),
    touch: (t) => post('/api/worker/vault-touch', t),
    progress: (items) => post('/api/worker/vault-progress', { items }),
    attach: (a) => post('/api/worker/vault-attach', a),
    async image(noteId, imageId) {
      const url = new URL('/api/worker/vault-image', hostUrl)
      url.searchParams.set('jobId', String(jobId)); url.searchParams.set('note', String(noteId)); url.searchParams.set('image', String(imageId))
      const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(`refuse par le Host (${res.status})`)
      return { data: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('x-image-mime') ?? '' }
    },
  }
}

/** Le contexte v2 (boards) : arborescence, lecture, recherche, images, pose, suppression et restauration d'elements. Le Host retrouve le projet par la tache (jobId). */
export function hostBoardApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./board-tools.ts').BoardApi {
  const url = (path: string, params: Record<string, string> = {}) => {
    const u = new URL(path, hostUrl)
    u.searchParams.set('jobId', String(jobId))
    for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v)
    return u
  }
  const fail = async (res: Response) => { const b = (await res.json().catch(() => ({}))) as { error?: unknown }; return new Error(typeof b.error === 'string' ? b.error : `refuse par le Host (${res.status})`) }
  return {
    list: () => hostJson(url('/api/worker/boards'), token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl),
    read: (board) => hostJson(url('/api/worker/board', { board: board === undefined ? '' : String(board) }), token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl),
    search: (q) => hostJson(url('/api/worker/board-search', { q }), token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl),
    create: (board, items) => hostJson(new URL('/api/worker/board-create', hostUrl), token, { method: 'POST', body: { jobId, ...(board === undefined ? {} : { board }), items }, timeoutMs: 60_000 }, fetchImpl),
    delete: (board, ids) => hostJson(new URL('/api/worker/board-delete', hostUrl), token, { method: 'POST', body: { jobId, ...(board === undefined ? {} : { board }), ids }, timeoutMs: 30_000 }, fetchImpl),
    restore: (board, ids) => hostJson(new URL('/api/worker/board-restore', hostUrl), token, { method: 'POST', body: { jobId, ...(board === undefined ? {} : { board }), ids }, timeoutMs: 30_000 }, fetchImpl),
    async image(board, item) {
      const res = await fetchImpl(url('/api/worker/board-image', { board: String(board), item: String(item) }), { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw await fail(res)
      return { data: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('x-image-mime') ?? '' }
    },
    async upload(name, data) {
      const res = await fetchImpl(url('/api/worker/board-upload', { name }), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(data), signal: AbortSignal.timeout(120_000) })
      if (!res.ok) throw await fail(res)
      const b = (await res.json()) as { source?: unknown; ref?: unknown }
      if (typeof b.source !== 'string' || typeof b.ref !== 'string') throw new Error('reponse du Host invalide')
      return { source: b.source, ref: b.ref }
    },
  }
}

/** Places de test (outil test_place) : reservation (le Host y publie la branche RoGit du chat), liberation (le Host la commite), 3D dans RoGit. */
export function hostPlacesApi(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./place-tools.ts').PlacesApi {
  const withJob = (path: string) => { const u = new URL(path, hostUrl); u.searchParams.set('jobId', String(jobId)); return u }
  const fail = async (res: Response) => {
    const body = (await res.json().catch(() => ({}))) as { error?: unknown }
    return new Error(typeof body.error === 'string' ? body.error : `refuse par le Host (${res.status})`)
  }
  return {
    async lease(slot) {
      // la publication sur Roblox peut prendre un moment (telechargement de DEVELOP, export RoGit, envoi, traitement)
      const url = withJob('/api/worker/place-lease')
      if (slot) url.searchParams.set('slot', slot)
      const res = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(600_000) })
      if (!res.ok) throw await fail(res)
      return (await res.json()) as Record<string, unknown>
    },
    // le Host telecharge la place, la commite dans RoGit et, en test, la publie (en attendant que Roblox voie Studio ferme) : jusqu'a quelques minutes
    release: (state) => hostJson(new URL('/api/worker/place-release', hostUrl), token, { method: 'POST', body: { jobId, state }, timeoutMs: 600_000 }, fetchImpl),
    // le Host telecharge DEVELOP, exporte la 3D de RoGit, assemble, publie (en attendant qu'un Studio tout juste ferme soit vu comme tel) : quelques minutes
    async developBuild(b) {
      const r = await hostJson(new URL('/api/worker/develop-build', hostUrl), token, { method: 'POST', body: { jobId, slot: b.slot ?? '', commit: b.commit, branch: b.branch, projectJson: b.projectJson, code: b.code.toString('base64') }, timeoutMs: 900_000 }, fetchImpl)
      return { ok: r.ok === true, message: typeof r.message === 'string' ? r.message : undefined, error: typeof r.error === 'string' ? r.error : undefined, version: typeof r.version === 'string' ? r.version : null }
    },
    rogit: (action, slot, resolutions) => hostJson(new URL('/api/worker/rogit', hostUrl), token, { method: 'POST', body: { jobId, action, slot: slot ?? '', ...(resolutions ? { resolutions } : {}) }, timeoutMs: 600_000 }, fetchImpl),
    async developPropose(p) {
      const r = await hostJson(new URL('/api/worker/develop-propose', hostUrl), token, { method: 'POST', body: { jobId, ...p }, timeoutMs: 30_000 }, fetchImpl)
      if (typeof r.id !== 'number') throw new Error('reponse inattendue du Host')
      return { id: r.id }
    },
    developApply: (patchId) => hostJson(new URL('/api/worker/develop-apply', hostUrl), token, { method: 'POST', body: { jobId, patchId }, timeoutMs: 30_000 }, fetchImpl),
    async developDone(patchId, r) { await hostJson(new URL('/api/worker/develop-done', hostUrl), token, { method: 'POST', body: { jobId, patchId, ...r }, timeoutMs: 30_000 }, fetchImpl) },
  }
}
