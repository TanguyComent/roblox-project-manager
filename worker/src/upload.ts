// Envoi d'un paquet d'apercu au Host (POST /api/worker/previews, authentifie par le jeton du Worker). Le Host verifie tout (chemins, extensions, tailles).
import { listFiles, readBase64, type PreviewMeta } from './preview.ts'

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

/** Les envois de modeles 3D au Host (bibliotheque de modeles de l'utilisateur) : le modele, puis ses animations une par une. */
export function hostModelSink(hostUrl: string, token: string, jobId: number, fetchImpl: typeof fetch = fetch): import('./models.ts').ModelSink {
  return {
    async upload(m) {
      const body = await hostJson(new URL('/api/worker/models', hostUrl), token, { method: 'POST', body: { jobId, ...m }, timeoutMs: 300_000 }, fetchImpl)
      if (typeof body.id !== 'string') throw new Error('reponse du Host invalide')
      return body.id
    },
    async attach(modelId, n) { await hostJson(new URL('/api/worker/models/attach', hostUrl), token, { method: 'POST', body: { jobId, modelId, n }, timeoutMs: 60_000 }, fetchImpl) },
    async addAnimation(modelId, a) {
      const body = await hostJson(new URL('/api/worker/models/animations', hostUrl), token, { method: 'POST', body: { jobId, modelId, ...a }, timeoutMs: 300_000 }, fetchImpl)
      return typeof body.status === 'string' ? body.status : 'added'
    },
  }
}

/** Interrogations des modeles de l'utilisateur et demandes de publication sur Roblox (le Host tient la cle). */
export function hostModelsApi(hostUrl: string, token: string, fetchImpl: typeof fetch = fetch): import('./model-publish-tools.ts').ModelsApi {
  return {
    search: (q) => {
      const url = new URL('/api/worker/model-search', hostUrl)
      if (q.query) url.searchParams.set('q', q.query)
      if (q.id) url.searchParams.set('id', q.id)
      return hostJson(url, token, { method: 'GET', timeoutMs: 30_000 }, fetchImpl)
    },
    publish: (req) => hostJson(new URL('/api/worker/model-publish', hostUrl), token, { method: 'POST', body: req, timeoutMs: 180_000 }, fetchImpl),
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
