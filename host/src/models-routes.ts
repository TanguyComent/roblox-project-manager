// Routes des modeles 3D : page de la bibliotheque, depot, fichiers, visionneuse, modification, et depot par un Worker (modele construit par une IA).
import { createHash } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { isSoftware3d, setDefaultSoftware } from './model-settings.ts'
import { ModelError, type ModelRow, addAnimation, addModel, addToLibrary, addUpload, bonesOf, deleteModel, currentModel, editModel, getAnimationRow, getModel, isModelId, listAnimationRows, listModels, listVersions, mergeAsVersion, pendingProposals, proposalOfChat, proposeChange, readAnimation, readBlend, readFbx, readModel, readThumb, resolveModel, restoreVersion, sameContent, showModel, updateModel } from './models.ts'
import { modelEmbedHtml, modelInfoHtml, modelsPage, matchesModel } from './models-views.ts'
import { autoPublishOf, publishTargets, resolveTarget, targetForProject } from './library-publish.ts'
import { publishModelParts, syncModelPublishing, type PartResult } from './models-publish.ts'
import type { RobloxClient } from './roblox.ts'
import { findWorkerByToken } from './workers.ts'
import { linkModelToTask } from './meshy.ts'
import { addTexture, baseColorImage, deleteTexture, getTexture, listTextures, originalTexture, readTexture } from './model-textures.ts'

type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  roblox: RobloxClient
  html: (c: Context, body: string, status?: 200 | 400 | 403 | 404 | 409) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

const wantsJson = (c: Context) => (c.req.header('accept') ?? '').includes('application/json')
const asciiName = (n: string) => n.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
const pageOf = (c: Context) => Math.max(1, Math.min(100000, Number.parseInt(c.req.query('p') ?? '1', 10) || 1))

// Politique de la page de la visionneuse : seul le script du site, rien d'externe ; peut etre affichee dans un cadre de CE site (chat, fenetre d'un modele).
const EMBED_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob: data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"

export function modelsRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, roblox, html, form, csrfOk, requireFull } = ctx
  const viewer = (a: Auth) => ({ email: a.user.email, csrf: a.session.csrf })

  app.get('/models', (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    return html(c, modelsPage({ ...viewer(a), models: listModels(db, a.user.id), q: (c.req.query('q') ?? '').slice(0, 100), page: pageOf(c) }))
  })

  // Depot d'un .glb : corps brut, nom dans X-File-Name, jeton CSRF dans X-CSRF.
  app.post('/models/upload', async (c) => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    if (!csrfOk(c, c.req.header('x-csrf') ?? '')) return c.json({ error: 'Session expiree : recharge la page.' }, 403)
    let name = ''
    try { name = decodeURIComponent(c.req.header('x-file-name') ?? '') } catch { return c.json({ error: 'Nom de fichier invalide.' }, 400) }
    try {
      const m = addUpload(db, a.user.id, name, Buffer.from(await c.req.arrayBuffer()))
      return c.json({ id: m.id, title: m.title })
    } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
  })

  const owned = (c: Context): Response | { a: Auth; m: ModelRow } => {
    const a = requireFull(c)
    if (a instanceof Response) return a
    const m = resolveModel(db, a.user.id, c.req.param('id') ?? '') // une page ouverte peut connaitre l'identifiant d'une modification validee depuis
    return m ? { a, m } : c.text('Introuvable', 404)
  }

  // Le fichier : proprietaire seulement ; jamais interprete comme une page.
  app.get('/models/:id{[0-9a-f]{32}}/file', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    // revalide a chaque affichage (304 si inchange) : un modele mis a jour (modification validee, retouche) garde la meme adresse
    const etag = `"${o.m.sha256}"`
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, { ETag: etag, 'Cache-Control': 'private, no-cache' })
    const data = readModel(o.m.id)
    if (!data) return c.text('Introuvable', 404)
    return c.body(new Uint8Array(data), 200, {
      ETag: etag,
      'Content-Type': 'model/gltf-binary',
      'Content-Disposition': `${c.req.query('download') ? 'attachment' : 'inline'}; filename="${asciiName(o.m.title) || 'modele'}.glb"`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-cache',
    })
  })

  const download = (c: Context, data: Buffer | null, name: string) => data
    ? c.body(new Uint8Array(data), 200, {
      'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${asciiName(name) || 'modele'}.fbx"`, 'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, no-store',
    })
    : c.text('Introuvable', 404)

  // Le FBX du maillage (pour Roblox) et le FBX de chaque animation.
  app.get('/models/:id{[0-9a-f]{32}}/fbx', (c) => {
    const o = owned(c)
    return o instanceof Response ? o : download(c, o.m.fbx_size > 0 ? readFbx(o.m.id) : null, o.m.title)
  })
  app.get('/models/:id{[0-9a-f]{32}}/animations/:aid{[0-9a-f]{32}}/file', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    const a = getAnimationRow(db, o.a.user.id, o.m.id, c.req.param('aid') ?? '')
    return download(c, a ? readAnimation(a.id) : null, `${o.m.title} - ${a?.name ?? ''}`)
  })

  app.get('/models/:id{[0-9a-f]{32}}/thumb', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    const data = readThumb(o.m.id)
    if (!data) return c.text('Introuvable', 404)
    const etag = `"${createHash('sha256').update(data).digest('hex').slice(0, 32)}"`
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, { ETag: etag, 'Cache-Control': 'private, no-cache' })
    return c.body(new Uint8Array(data), 200, {
      ETag: etag, 'Content-Type': 'image/png', 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, no-cache',
    })
  })

  // La visionneuse 3D (page a part, affichee dans un cadre).
  app.get('/models/:id{[0-9a-f]{32}}/embed', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    return c.html(modelEmbedHtml(o.m, c.req.query('controls') === '1', listTextures(db, o.m.id)), 200, {
      'Content-Security-Policy': EMBED_CSP, 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    })
  })

  app.get('/models/:id{[0-9a-f]{32}}/info', async (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    c.header('Cache-Control', 'no-store')
    await syncModelPublishing(db, roblox, o.a.user.id, o.m.id).catch(() => 0) // les imports restes « en cours » avancent a l'ouverture de la fenetre
    const m = getModel(db, o.a.user.id, o.m.id) ?? o.m
    const glb = readModel(m.id)
    const target = m.proposal_of ? getModel(db, o.a.user.id, m.proposal_of) : undefined
    return c.json({ html: modelInfoHtml(m, o.a.session.csrf, {
      targets: publishTargets(db, o.a.user.id), rows: listAnimationRows(db, m.id), textures: listTextures(db, m.id), baseTextures: glb ? baseColorImage(glb).count : 0,
      target: m.proposal_of ? (target ? { id: target.id, title: target.title } : null) : undefined,
      pending: m.in_library ? pendingProposals(db, o.a.user.id, m.id).map((r) => ({ id: r.id, created_at: r.created_at })) : undefined,
      versions: m.version_of ? undefined : listVersions(db, m.id),
      current: m.version_of ? getModel(db, o.a.user.id, m.version_of) : undefined,
      others: m.version_of || m.proposal_of ? undefined : listModels(db, o.a.user.id).filter((x) => x.id !== m.id).map((x) => ({ id: x.id, title: x.title })),
    }) })
  })

  // Texture d'un modele : « original » (extraite de son GLB) ou une variante. Images verifiees (PNG / JPEG) seulement.
  app.get('/models/:id{[0-9a-f]{32}}/textures/:tid{original|[0-9a-f]{32}}', (c) => {
    const o = owned(c)
    if (o instanceof Response) return o
    const tid = c.req.param('tid')
    const t = tid === 'original' ? null : getTexture(db, o.a.user.id, o.m.id, tid)
    const img = tid === 'original' ? originalTexture(o.m.id) : t ? { mime: t.mime, data: readTexture(t.id) } : null
    if (!img || !img.data) return c.text('Introuvable', 404)
    const dl = c.req.query('download') === '1'
    return c.body(new Uint8Array(img.data), 200, {
      'Content-Type': img.mime, 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, no-cache',
      ...(dl ? { 'Content-Disposition': `attachment; filename="texture-${tid === 'original' ? 'originale' : t!.name.replace(/[^A-Za-z0-9_-]+/g, '_')}.${img.mime === 'image/png' ? 'png' : 'jpg'}"` } : {}),
    })
  })

  const post = async (c: Context) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = await form(c)
    if (!csrfOk(c, f.s('csrf'))) return { res: wantsJson(c) ? c.json({ error: 'Session expiree : recharge la page.' }, 403) : c.text('Jeton invalide', 403) } as const
    return { a, f } as const
  }

  // Page Compte : logiciel 3D que les agents utilisent quand l'utilisateur n'en precise pas.
  app.post('/account/models3d', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    const software = p.f.s('software')
    if (!isSoftware3d(software)) return c.text('Logiciel inconnu', 400)
    setDefaultSoftware(db, p.a.user.id, software)
    return c.redirect('/account?d=saved#models3d', 303)
  })

  app.post('/models/:id{[0-9a-f]{32}}/edit', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    try { editModel(db, p.a.user.id, c.req.param('id'), { title: p.f.s('title'), description: p.f.s('description'), tags: p.f.s('tags') }) } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect('/models', 303)
  })

  // L'utilisateur valide un modele montre dans un chat : il entre dans sa bibliotheque.
  app.post('/models/:id{[0-9a-f]{32}}/add', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    let m: ModelRow
    try { m = addToLibrary(db, p.a.user.id, c.req.param('id')) } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
    // une modification validee : la fenetre affiche ensuite le modele de la bibliotheque (id)
    return wantsJson(c) ? c.json({ ok: true, id: m.id }) : c.redirect('/models', 303)
  })

  // Historique : revenir a une ancienne version (id : celui de la version), ou regrouper un doublon comme nouvelle version d'un autre modele (champ target).
  const versioning = (path: string, act: (userId: number, id: string, f: { s: (k: string) => string }) => ModelRow) => app.post(`/models/:id{[0-9a-f]{32}}/${path}`, async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    try {
      const m = act(p.a.user.id, c.req.param('id') ?? '', p.f)
      return wantsJson(c) ? c.json({ ok: true, id: m.id }) : c.redirect('/models', 303)
    } catch (e) {
      if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
      throw e
    }
  })
  versioning('restore', (userId, id) => restoreVersion(db, userId, id))
  versioning('merge', (userId, id, f) => mergeAsVersion(db, userId, id, f.s('target')))

  // Import manuel sur Roblox : le maillage (champ mesh) ou UNE animation (champ anim), sur le compte ou le groupe choisi.
  app.post('/models/:id{[0-9a-f]{32}}/publish', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    const id = c.req.param('id')
    const m = getModel(db, p.a.user.id, id)
    if (!m) return c.json({ error: 'Modele introuvable.' }, 404)
    const target = resolveTarget(db, p.a.user.id, p.f.s('target'))
    if ('error' in target) return c.json({ error: target.error }, 400)
    const anim = p.f.s('anim')
    const texture = p.f.s('texture')
    const want = texture ? { mesh: false, animations: [] as string[], textures: [texture] } : anim ? { mesh: false, animations: [anim] } : { mesh: p.f.s('mesh') === '1', animations: [] as string[] }
    if (!want.mesh && !want.animations.length && !texture) return c.json({ error: 'Choisis ce qu\'il faut importer.' }, 400)
    const results = await publishModelParts(db, roblox, p.a.user.id, id, want, target, 'manuel').catch((e: unknown): PartResult[] => [{ kind: texture ? 'texture' : anim ? 'animation' : 'mesh', name: texture || anim, id, status: 'failed', reference: null, error: e instanceof Error ? e.message : 'Envoi impossible.' }])
    if (wantsJson(c)) return c.json({ results })
    return c.redirect('/models', 303)
  })

  app.post('/models/:id{[0-9a-f]{32}}/textures/:tid{[0-9a-f]{32}}/delete', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    if (!deleteTexture(db, p.a.user.id, c.req.param('id'), c.req.param('tid'))) return c.json({ error: 'Texture introuvable.' }, 404)
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect('/models', 303)
  })

  app.post('/models/:id{[0-9a-f]{32}}/delete', async (c) => {
    const p = await post(c)
    if ('res' in p) return p.res
    if (!deleteModel(db, p.a.user.id, c.req.param('id'))) return c.json({ error: 'Modele introuvable.' }, 404)
    return wantsJson(c) ? c.json({ ok: true }) : c.redirect('/models', 303)
  })

  // --- appels d'un Worker (jeton du Worker en Authorization: Bearer) ----------------------------------------------------------------------------
  const workerOf = (c: Context) => {
    const token = /^Bearer\s+(\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    return token ? findWorkerByToken(db, token) : undefined
  }
  const b64 = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? Buffer.from(v, 'base64') : null)
  /** Corps JSON + tache EN COURS de ce Worker pour ce meme utilisateur (un Worker n'agit que pendant une tache qu'on lui a confiee). */
  const workerJob = async (c: Context) => {
    const worker = workerOf(c)
    if (!worker) return { res: c.json({ error: 'Jeton invalide.' }, 403) } as const
    let b: Record<string, unknown>
    try { b = (await c.req.json()) as Record<string, unknown> } catch { return { res: c.json({ error: 'Corps JSON invalide.' }, 400) } as const }
    if (!b || typeof b !== 'object') return { res: c.json({ error: 'Corps JSON invalide.' }, 400) } as const
    const jobId = typeof b.jobId === 'number' && Number.isInteger(b.jobId) ? b.jobId : 0
    if (!db.prepare("SELECT 1 FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running'").get(jobId, worker.id, worker.user_id)) return { res: c.json({ error: 'Aucune tache en cours de ce Worker.' }, 403) } as const
    return { worker, b, jobId } as const
  }
  const rank = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100 ? v : null)
  const failure = (c: Context, e: unknown) => {
    if (e instanceof ModelError) return c.json({ error: e.message }, e.status)
    throw e
  }

  // Depot d'un modele construit par l'IA d'un chat : un NOUVEAU modele, ou (modelId) une nouvelle version d'un modele existant. n : rang du bloc rpm-model qui le montre.
  app.post('/api/worker/models', async (c) => {
    const w = await workerJob(c)
    if ('res' in w) return w.res
    const { worker, b, jobId } = w
    const n = b.n === null || b.n === undefined ? null : rank(b.n)
    if ((b.n !== null && b.n !== undefined && n === null) || typeof b.glb !== 'string') return c.json({ error: 'Modele invalide.' }, 400)
    const glb = b64(b.glb)
    if (!glb) return c.json({ error: 'Fichier GLB invalide.' }, 400)
    const thumb = b.thumb === null || b.thumb === undefined ? null : b64(b.thumb)
    if (b.thumb && !thumb) return c.json({ error: 'Vignette invalide.' }, 400)
    const fbx = b.fbx === null || b.fbx === undefined ? null : b64(b.fbx)
    if (b.fbx && !fbx) return c.json({ error: 'Fichier FBX invalide.' }, 400)
    const modelId = typeof b.modelId === 'string' ? b.modelId : null
    if (modelId !== null && !isModelId(modelId)) return c.json({ error: 'Identifiant de modele invalide.' }, 400)
    const blend = b.blend === null || b.blend === undefined ? null : b64(b.blend)
    if (b.blend && !blend) return c.json({ error: 'Fichier .blend invalide.' }, 400)
    const common = { glb, thumb, fbx, blend, rig: b.rig, script: b.script, software: b.software, blender: b.blender, note: b.note, meshyTask: b.meshyTask, stats: b.stats && typeof b.stats === 'object' ? (b.stats as Record<string, unknown>) : null }
    try {
      // un modele de la BIBLIOTHEQUE n'est jamais modifie directement par une IA : sa nouvelle version est une modification proposee, que l'utilisateur valide
      const target = modelId ? currentModel(db, worker.user_id, modelId) : undefined
      // identifiant garde dans l'atelier d'un chat (`saved`) dont le modele a ete supprime depuis : c'est un nouveau modele
      if (modelId && !target && b.saved !== true) return c.json({ error: 'Modele introuvable.' }, 404)
      // remontre sans changement (le modele de la bibliotheque, ou l'une de ses versions) : rien a proposer ni a versionner
      // (reconstruit a l'identique d'une ancienne version : un retour en arriere demande, donc une nouvelle version)
      const same = target && [target, ...(b.rebuilt === true ? [] : listVersions(db, target.id))].find((v) => sameContent(v, glb, b.script))
      if (same && (same.version_of || target.in_library === 1)) {
        if (n !== null) showModel(db, jobId, n, same.id)
        return c.json({ id: target.id, version: same.version, unchanged: true })
      }
      const m = target && target.in_library === 1 && !target.proposal_of
        ? proposeChange(db, worker.user_id, target.id, { ...common, title: b.title, source: 'ai', jobId, n })
        : target
          ? updateModel(db, worker.user_id, target.id, { ...common, title: b.title, source: 'ai' })
          : addModel(db, worker.user_id, { ...common, title: b.title, description: b.description, tags: b.tags, source: 'ai', jobId, n })
      if (n !== null) showModel(db, jobId, n, m.id)
      linkModelToTask(db, worker.user_id, m.id, b.meshyTask) // modele issu de Meshy (maillage ou texture) : validation puis texture possibles
      return c.json({ id: m.id, version: m.version, proposal: !!m.proposal_of })
    } catch (e) { return failure(c, e) }
  })

  // Montre un modele deja envoye (par l'outil model_publish) dans le bloc de rang n de cette reponse.
  app.post('/api/worker/models/attach', async (c) => {
    const w = await workerJob(c)
    if ('res' in w) return w.res
    const n = rank(w.b.n)
    const id = typeof w.b.modelId === 'string' ? w.b.modelId : ''
    const m = n === null ? undefined : resolveModel(db, w.worker.user_id, id)
    if (n === null || !m) return c.json({ error: 'Modele introuvable.' }, 404)
    showModel(db, w.jobId, n, m.id)
    return c.json({ ok: true })
  })

  // Une animation (FBX, et pour un personnage R15 sa KeyframeSequence .rbxmx, importee a la place du FBX) d'un modele : ajoutee, remplacee, ou conservee telle quelle si elle est deja importee sur Roblox.
  app.post('/api/worker/models/animations', async (c) => {
    const w = await workerJob(c)
    if ('res' in w) return w.res
    const id = typeof w.b.modelId === 'string' ? w.b.modelId : ''
    const fbx = b64(w.b.fbx)
    const rbxmx = w.b.rbxmx === undefined || w.b.rbxmx === null ? null : b64(w.b.rbxmx)
    if (!isModelId(id) || !fbx || (w.b.rbxmx != null && !rbxmx)) return c.json({ error: 'Animation invalide.' }, 400)
    const target = getModel(db, w.worker.user_id, id)
    if (target && target.in_library === 1) return c.json({ error: "Ce modele est dans la bibliotheque : une nouvelle animation passe par une modification proposee (renvoie le modele avec model_build, l'utilisateur la valide)." }, 409)
    try { return c.json({ status: addAnimation(db, w.worker.user_id, id, { name: w.b.name, duration: w.b.duration, fps: w.b.fps, fbx, rbxmx }) }) } catch (e) { return failure(c, e) }
  })

  // Fichier GLB d'un modele de l'utilisateur, pour qu'une IA reparte de lui (model_get) : tache EN COURS de ce Worker exigee.
  app.get('/api/worker/models/:id{[0-9a-f]{32}}/file', (c) => {
    const worker = workerOf(c)
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    const jobId = Number(c.req.query('jobId'))
    if (!Number.isInteger(jobId) || !db.prepare("SELECT 1 FROM jobs WHERE id = ? AND worker_id = ? AND user_id = ? AND status = 'running'").get(jobId, worker.id, worker.user_id)) return c.json({ error: 'Aucune tache en cours de ce Worker.' }, 403)
    const m = resolveModel(db, worker.user_id, c.req.param('id'))
    const blend = c.req.query('kind') === 'blend'
    if (m && c.req.query('kind') === 'thumb') { const png = readThumb(m.id); return png ? c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }) : c.json({ error: "Ce modele n'a pas de vignette." }, 404) }
    const data = m ? (blend ? readBlend(m.id) : readModel(m.id)) : null
    if (!data) return c.json({ error: blend ? "Ce modele n'a pas de fichier .blend." : 'Modele introuvable.' }, 404)
    return c.body(new Uint8Array(data), 200, { 'Content-Type': blend ? 'application/octet-stream' : 'model/gltf-binary', 'Cache-Control': 'no-store' })
  })

  // Une variante de texture d'un modele (meme maillage, autre image) : ajoutee, ou remplacee a nom egal.
  app.post('/api/worker/models/textures', async (c) => {
    const w = await workerJob(c)
    if ('res' in w) return w.res
    const id = typeof w.b.modelId === 'string' ? w.b.modelId : ''
    const data = b64(w.b.data)
    if (!isModelId(id) || !data) return c.json({ error: 'Texture invalide.' }, 400)
    try {
      const r = addTexture(db, w.worker.user_id, currentModel(db, w.worker.user_id, id)?.id ?? id, { name: w.b.name, data })
      return c.json({ id: r.row.id, name: r.row.name, replaced: r.replaced, warning: r.warning, width: r.row.width, height: r.row.height })
    } catch (e) { return failure(c, e) }
  })

  const assetJson = (status: string, id: string | null, error: string | null) => ({ status, reference: status === 'published' && id ? 'rbxassetid://' + id : null, error })
  const modelJson = (m: ModelRow, withScript: boolean) => ({
    id: m.id, title: m.title, description: m.description, tags: m.tags ? m.tags.split(',') : [], in_library: m.in_library === 1, rigged: !!m.rig, bones: bonesOf(m).map((x) => x.name), triangles: m.triangles,
    mesh: assetJson(m.roblox_status, m.roblox_asset_id, m.roblox_error),
    animations: listAnimationRows(db, m.id).map((a) => ({ name: a.name, duration: a.duration, ...assetJson(a.roblox_status, a.roblox_asset_id, a.roblox_error) })),
    textures: listTextures(db, m.id).map((t) => ({ name: t.name, width: t.width, height: t.height, ...assetJson(t.roblox_status, t.roblox_asset_id, t.roblox_error) })),
    blend: m.blend_size > 0, proposal_of: m.proposal_of, version: m.version, version_of: m.version_of, note: m.note,
    ...(withScript ? { script: m.script, software: m.software } : {}),
  })

  // Recherche parmi les modeles de l'utilisateur du Worker (bibliotheque et brouillons), pour un Worker qui execute un chat.
  app.get('/api/worker/model-search', (c) => {
    const worker = workerOf(c)
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    if (!db.prepare("SELECT 1 FROM jobs WHERE worker_id = ? AND status = 'running' AND kind = 'ai.chat'").get(worker.id)) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
    const id = c.req.query('id')
    if (id) {
      const m = isModelId(id) ? resolveModel(db, worker.user_id, id) : undefined
      if (!m) return c.json({ models: [] })
      // l'historique, et la modification de ce modele que CE chat a deja proposee (la suivante doit partir d'elle, pas du modele de la bibliotheque)
      const jobId = Number(c.req.query('jobId'))
      return c.json({ models: [{
        ...modelJson(m, true),
        versions: listVersions(db, m.id).map((v) => ({ id: v.id, version: v.version, note: v.note, software: v.software, triangles: v.triangles, date: new Date(v.created_at).toISOString().slice(0, 10), mesh: assetJson(v.roblox_status, v.roblox_asset_id, v.roblox_error) })),
        pending: m.in_library === 1 && Number.isInteger(jobId) ? proposalOfChat(db, worker.user_id, m.id, jobId) : null,
      }] })
    }
    const q = (c.req.query('q') ?? '').slice(0, 200)
    const rows = db.prepare('SELECT id FROM models WHERE user_id = ? AND version_of IS NULL ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 300').all(worker.user_id) as unknown as { id: string }[]
    const out: ModelRow[] = []
    for (const r of rows) { const m = getModel(db, worker.user_id, r.id)!; if (!q || matchesModel(m, q)) out.push(m); if (out.length >= 20) break }
    return c.json({ models: out.map((m) => modelJson(m, false)) })
  })

  // Import sur Roblox demande par l'IA d'un chat. Le Host publie : la cle Roblox ne va jamais au Worker. Garde-fous comme pour les images : un chat de CE Worker est en cours, il
  // appartient a un projet de l'utilisateur (qui fixe le compte et le proprietaire), le modele est le sien, et le reglage « publication automatique » est actif (sinon l'utilisateur confirme).
  app.post('/api/worker/model-publish', async (c) => {
    const worker = workerOf(c)
    if (!worker) return c.json({ error: 'Jeton invalide.' }, 403)
    let b: { modelId?: unknown; mesh?: unknown; animations?: unknown; textures?: unknown }
    try { b = (await c.req.json()) as typeof b } catch { return c.json({ error: 'Corps JSON invalide.' }, 400) }
    const modelId = currentModel(db, worker.user_id, typeof b.modelId === 'string' ? b.modelId : '')?.id
    if (!modelId) return c.json({ error: 'Modele introuvable.' }, 404)
    const animations = Array.isArray(b.animations) ? b.animations.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 12) : []
    const textures = Array.isArray(b.textures) ? b.textures.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 20) : []
    const want = { mesh: b.mesh === true, animations, textures }
    if (!want.mesh && !want.animations.length && !textures.length) return c.json({ error: 'Rien a importer.' }, 400)
    const jobs = db.prepare("SELECT payload_json FROM jobs WHERE worker_id = ? AND status = 'running' AND kind = 'ai.chat'").all(worker.id) as unknown as { payload_json: string }[]
    let chat: { id: number; project_id: number } | undefined
    for (const j of jobs) {
      try {
        const chatId = (JSON.parse(j.payload_json) as { chatId?: unknown }).chatId
        const row = typeof chatId === 'number' ? db.prepare('SELECT c.id, c.project_id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ? AND p.owner_id = ?').get(chatId, worker.user_id) as { id: number; project_id: number } | undefined : undefined
        if (row) { chat = row; break }
      } catch { /* charge illisible */ }
    }
    if (!chat) return c.json({ error: 'Aucune conversation en cours sur ce Worker.' }, 403)
    const target = targetForProject(db, worker.user_id, chat.project_id)
    if ('error' in target) return c.json({ error: target.error }, 409)
    if (!autoPublishOf(db, worker.user_id)) {
      const names = want.animations.includes('*') ? listAnimationRows(db, modelId).map((a) => a.name) : want.animations
      return c.json({ results: [...(want.mesh ? [{ kind: 'mesh', name: '', id: modelId, status: 'needs-confirmation', reference: null, error: null }] : []), ...names.map((name) => ({ kind: 'animation', name, id: '', status: 'needs-confirmation', reference: null, error: null })), ...textures.map((name) => ({ kind: 'texture', name, id: '', status: 'needs-confirmation', reference: null, error: null }))] })
    }
    const results = await publishModelParts(db, roblox, worker.user_id, modelId, want, target, 'chat ' + chat.id).catch((e: unknown): PartResult[] => [{ kind: 'mesh', name: '', id: modelId, status: 'failed', reference: null, error: e instanceof Error ? e.message : 'Envoi impossible.' }])
    return c.json({ results })
  })

  void isModelId
}
