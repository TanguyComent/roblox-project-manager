// Outils Meshy de l'IA d'un chat (voir tools.ts). Le Host tient la cle d'API et fait les appels a Meshy (voir host/src/meshy.ts) ; ici on lance, on suit, on importe.
//   meshy_generate  maillage SEUL (sans texture : moins de credits) a partir d'une image que l'utilisateur a VALIDEE ; le resultat passe par Blender (rendus pour l'IA, GLB et FBX
//                   dans l'atelier : _models/<name>.*, fichier brut _meshy/<name>.glb) ;
//   meshy_texture   texture Meshy d'un maillage que l'utilisateur a valide (bouton dans la fenetre du modele) ; le Host refuse sinon.
// Le rig et les animations ne passent PAS par Meshy : l'IA les fait dans Blender (model_build avec base=...), sans credits.
// Les erreurs du Host sont ecrites pour l'IA (Meshy non configure, credits, moderation...) : on les lui transmet telles quelles, avec la consigne de ne pas insister.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VIEWS, buildModel, resolveBlender, type BuildResult } from './blender.ts'
import { JobCancelled, type JobContext } from './jobs.ts'
import { acquire } from './limits.ts'
import { MAX_FBX_BYTES, MAX_GLB_BYTES, isSlug, modelPaths, persistedModelId, saveModel, type MeshyOrigin, type ModelMeta, type ModelSync } from './models.ts'
import { baseColorImage } from './glb-texture.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

const glbHasTexture = (file: string) => { try { return baseColorImage(readFileSync(file)).count > 0 } catch { return false } }

export const MESHY_DIR = '_meshy'
export const MAX_MESHY_STARTS_PER_TURN = 2
export const POLL_MS = 8000
export const MAX_WAIT_MS = 15 * 60_000

export interface MeshyTaskInfo { id: string; status: 'pending' | 'running' | 'succeeded' | 'failed'; progress: number; error: string | null; credits: number | null; ready: boolean }
export interface MeshyApi {
  startMesh(o: { imageId: string; pose?: string }): Promise<MeshyTaskInfo>
  startTexture(o: { modelId: string; prompt?: string }): Promise<MeshyTaskInfo>
  startRemesh(o: { modelId: string; polycount?: number }): Promise<MeshyTaskInfo>
  task(id: string): Promise<MeshyTaskInfo>
  download(id: string): Promise<Buffer>
}

export interface MeshyToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'> & { meshyApi?: MeshyApi }
  /** Dossier de l'atelier de ce chat. */
  atelier: string
  /** Etat partage des envois de modeles au Host (identifiant du modele valide). */
  sync?: ModelSync
  /** Remplacables en test. */
  build?: (o: { script: string; dir: string; signal: AbortSignal; name: string; base: string; maxTriangles?: number; timeoutMs?: number }) => Promise<BuildResult>
  blender?: () => Promise<string | null>
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  pollMs?: number
  maxWaitMs?: number
}

/** Un maillage Meshy non reduit peut avoir des centaines de milliers de triangles : Blender l'importe quand meme (visionneuse, validation). */
export const MAX_DRAFT_TRIANGLES = 3_000_000
/** Fichier brut de chaque etape dans _meshy/ : <name>.glb (maillage), <name>.texture.glb, <name>.final.glb (reduit). */
export const rawName = (name: string, stage: MeshyOrigin['stage']) => (stage === 'mesh' ? `${name}.glb` : stage === 'texture' ? `${name}.texture.glb` : `${name}.final.glb`)
const ID = /^[0-9a-f]{32}$/
const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, n) : '')
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600)

const sleepFor = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new JobCancelled())
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
  const onAbort = () => { clearTimeout(t); reject(new JobCancelled()) }
  signal.addEventListener('abort', onAbort, { once: true })
})

/** Origine Meshy d'un modele de l'atelier (fichier de metadonnees), ou null. */
export function meshyOriginOf(atelier: string, slug: string): MeshyOrigin | null {
  try { const m = JSON.parse(readFileSync(modelPaths(atelier, slug).json, 'utf8')) as ModelMeta; return m.meshy && typeof m.meshy.task === 'string' ? m.meshy : null } catch { return null }
}

export function meshyTools(s: MeshyToolsState): ToolDef[] {
  let starts = 0
  const api = () => s.ctx.meshyApi
  const sleep = s.sleep ?? sleepFor
  let blenderPath: Promise<string | null> | null = null
  const blender = () => (blenderPath ??= (s.blender ?? resolveBlender)())
  const unavailable = () => text("Meshy n'est pas disponible sur ce Worker (pas de liaison avec le Host). Ne reessaie pas ; propose a l'utilisateur de construire le modele avec model_build.", true)
  const refused = (e: unknown) => text(`Meshy : ${msg(e)}`, true)

  /** Attend la fin d'une tache. Renvoie la tache finie, ou null si elle tourne encore apres le delai (l'IA reprendra avec `task`). */
  async function wait(a: MeshyApi, id: string, signal: AbortSignal): Promise<MeshyTaskInfo | null> {
    const end = Date.now() + (s.maxWaitMs ?? MAX_WAIT_MS)
    let lastStep = -1
    let errors = 0
    for (;;) {
      let t: MeshyTaskInfo
      try { t = await a.task(id); errors = 0 } catch (e) {
        if (++errors >= 3) throw e // le Host ou Meshy ne repond plus : on rend la main a l'IA avec le message
        await sleep((s.pollMs ?? POLL_MS) * 2, signal); continue
      }
      if (t.status === 'failed' || (t.status === 'succeeded' && t.ready)) return t
      const step = Math.floor(t.progress / 25)
      if (step !== lastStep) { lastStep = step; s.ctx.event('info', t.status === 'pending' ? 'Meshy : en file d attente…' : `Meshy : ${t.progress} %`) }
      if (Date.now() > end) return null
      await sleep(s.pollMs ?? POLL_MS, signal)
    }
  }

  /** Telecharge le GLB d'une tache reussie, le fait passer par Blender (rendus, FBX) et l'enregistre dans l'atelier sous `name`. */
  async function importResult(a: MeshyApi, o: { taskId: string; name: string; stage: MeshyOrigin['stage']; title: string; description: string; signal: AbortSignal }): Promise<ToolResult & { triangles?: number }> {
    const data = await a.download(o.taskId)
    if (data.length > MAX_GLB_BYTES) return text(`Le modele genere par Meshy est trop gros (${Math.round(data.length / 1048576)} Mo).`, true)
    const dir = join(s.atelier, MESHY_DIR)
    mkdirSync(dir, { recursive: true })
    const rawRel = `${MESHY_DIR}/${rawName(o.name, o.stage)}`
    const raw = join(s.atelier, rawRel)
    writeFileSync(raw, data)
    const exe = await blender()
    if (!exe) return text(`Modele Meshy telecharge dans l'atelier (${rawRel}), mais Blender n'est pas installe sur ce Worker : impossible de le preparer pour la visionneuse et Roblox.`, true)
    const work = mkdtempSync(join(tmpdir(), 'rpm-meshy-'))
    const draft = o.stage !== 'remesh' // maillage non reduit : beaucoup de triangles, pas de FBX (rien a envoyer a Roblox a ce stade)
    try {
      let release: () => void
      try { release = await acquire('blender', o.signal, () => s.ctx.event('info', 'Blender est occupe sur cette machine : en attente d une place…')) } catch { return text('Annule.', true) }
      let r: BuildResult
      try {
        r = await (s.build ?? ((b) => buildModel({ blender: exe, ...b })))({ script: '', dir: work, signal: o.signal, name: o.name, base: raw, ...(draft ? { maxTriangles: MAX_DRAFT_TRIANGLES, timeoutMs: 900_000 } : {}) })
      } finally { release() }
      if (o.signal.aborted) throw new JobCancelled()
      if (!r.ok || !r.stats) return text(`Le modele Meshy n'a pas pu etre importe dans Blender : ${r.error ?? 'erreur inconnue'}`, true)
      const glb = readFileSync(join(work, r.files.glb ?? 'model.glb'))
      const fbx = !draft && r.files.fbx ? readFileSync(join(work, r.files.fbx)) : null
      if (fbx && fbx.length > MAX_FBX_BYTES) return text(`Le FBX du modele reduit depasse ${MAX_FBX_BYTES / 1048576} Mo (limite de Roblox) : relance la reduction avec moins de triangles.`, true)
      const meta: ModelMeta = { slug: o.name, title: o.title || o.name, description: o.description, tags: [], stats: r.stats, blender: r.blender, animations: [], rig: null, meshy: { task: o.taskId, stage: o.stage } }
      saveModel(s.atelier, meta, { glb, thumb: r.files.iso ? readFileSync(join(work, r.files.iso)) : null, fbx, script: '', animations: [] })
      const images = VIEWS.flatMap((v) => (r.files[v] ? [{ type: 'image' as const, data: readFileSync(join(work, r.files[v])).toString('base64'), mimeType: 'image/png' }] : []))
      const st = r.stats
      return { triangles: st.triangles, content: [{ type: 'text', text: `${st.triangles} triangles, ${st.vertices} sommets, dimensions ${st.size.join(' × ')} (unites Blender, Z vers le haut).` }, ...images] }
    } finally { rmSync(work, { recursive: true, force: true }) }
  }

  /** Montre la suite a l'IA apres une etape importee. */
  const resume = (r: ToolResult, head: string) => ({ content: [{ type: 'text' as const, text: `${head} ${(r.content[0] as { text: string }).text}` }, ...r.content.slice(1)] })
  const modelIdOf = (name: string) => s.sync?.idOf(name) ?? persistedModelId(s.atelier, name)
  const metaOf = (name: string): ModelMeta | null => { try { return JSON.parse(readFileSync(modelPaths(s.atelier, name).json, 'utf8')) as ModelMeta } catch { return null } }
  const taskArg = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '')

  const PIPELINE = "Les modeles Meshy se font en TROIS etapes, chacune validee par l'utilisateur dans la fenetre du modele (bouton Agrandir sous le bloc rpm-model) : "
    + "1) meshy_generate : maillage SANS texture et SANS limite de triangles (le plus de details possible, environ 20 credits) ; "
    + "2) apres sa validation, meshy_texture (environ 10 credits) ; 3) apres validation du modele texture, meshy_reduce (environ 5 credits) : reduction vers un nombre de triangles utilisable sur Roblox (20 000 au plus). "
    + "Ne modifie PAS le modele avant la reduction (Meshy repart de ses propres fichiers) ; le rig, les animations et les variantes de couleur se font APRES, dans Blender, sur le modele reduit. "
    + "Si Meshy n'est pas configure ou refuse, NE REESSAIE PAS : dis-le a l'utilisateur. "

  const generate: ToolDef = {
    name: 'meshy_generate',
    description: PIPELINE + "Cet outil fait l'etape 1, a partir d'une image de CE CHAT : fichier image joint par l'utilisateur (son id est indique avec le fichier), image de sa bibliotheque jointe (son id), ou image generee (image_reference). "
      + "N'appelle cet outil que si l'utilisateur demande un modele Meshy (ou accepte ta proposition), une seule fois par image, jamais en boucle. Sa demande explicite VAUT validation de l'image : ne lui demande pas de la valider en plus. "
      + "La generation prend 1 a 5 minutes ; l'outil attend la fin, importe le maillage dans Blender (atelier : _models/<name>.glb, fichier brut _meshy/<name>.glb) et te renvoie trois rendus : regarde-les. "
      + "`pose` : « a-pose » ou « t-pose » pour un personnage que tu devras rigger (bras ecartes : bien plus facile a rigger), omis pour un objet. "
      + "ENSUITE : montre le maillage avec un bloc ```rpm-model {\"file\": \"_models/<name>.glb\", \"title\": \"...\"}``` et demande a l'utilisateur de le verifier puis de cliquer « Valider ce maillage » dans la fenetre du modele. "
      + "Si l'outil dit que la generation tourne encore, rappelle-le avec `task` (meme name) au lieu d'en relancer une.",
    inputSchema: {
      type: 'object',
      properties: {
        image_id: { type: 'string', description: "Identifiant d'une image de ce chat : fichier joint (id indique avec le fichier), image de la bibliotheque jointe, ou image generee (image_reference)." },
        name: { type: 'string', description: 'Identifiant court du modele : minuscules, chiffres et tirets (ex. chevalier). Garde le meme name pour les trois etapes.' },
        title: { type: 'string', description: 'Titre lisible.' },
        description: { type: 'string', description: 'Une phrase : ce que represente le modele.' },
        pose: { type: 'string', enum: ['a-pose', 't-pose'], description: "Pose de reference pour un personnage a rigger (omis : pose de l'image)." },
        task: { type: 'string', description: "Reprendre une generation deja lancee (identifiant donne par un appel precedent) au lieu d'en payer une nouvelle." },
      },
      required: ['name'],
    },
    async run(args, signal): Promise<ToolResult> {
      const a = api()
      if (!a) return unavailable()
      const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      if (!isSlug(name)) return text('Nom invalide : minuscules, chiffres et tirets, 40 caracteres au plus (ex. chevalier).', true)
      let taskId = taskArg(args.task)
      if (taskId && !ID.test(taskId)) return text('Identifiant de tache invalide.', true)
      try {
        if (!taskId) {
          const imageId = typeof args.image_id === 'string' ? args.image_id.trim().toLowerCase() : ''
          if (!ID.test(imageId)) return text("image_id manquant ou invalide : passe l'identifiant d'une image de ce chat (fichier joint, image de la bibliotheque jointe, ou image generee : image_reference les liste).", true)
          if (starts >= MAX_MESHY_STARTS_PER_TURN) return text(`Limite atteinte : ${MAX_MESHY_STARTS_PER_TURN} generations Meshy par reponse (les credits coutent cher). Montre ce que tu as et laisse l'utilisateur decider.`, true)
          const pose = args.pose === 'a-pose' || args.pose === 't-pose' ? args.pose : undefined
          s.ctx.event('info', 'Meshy : lancement de la generation du maillage…')
          const t = await a.startMesh({ imageId, ...(pose ? { pose } : {}) })
          starts++
          taskId = t.id
        }
        const done = await wait(a, taskId, signal)
        if (!done) return text(`La generation Meshy tourne encore (tache ${taskId}). Rappelle meshy_generate avec task="${taskId}" et name="${name}" pour la reprendre, SANS en relancer une autre.`)
        if (done.status === 'failed') return text(`La generation Meshy a echoue : ${done.error ?? 'raison inconnue'} (pas de credits consommes pour un echec). Explique-le a l'utilisateur ; ne relance qu'avec son accord (une autre image, peut-etre).`, true)
        s.ctx.event('info', 'Meshy : maillage pret, import dans Blender…')
        const r = await importResult(a, { taskId, name, stage: 'mesh', title: str(args.title, 60), description: str(args.description, 300), signal })
        if (r.isError) return r
        return resume(r, `Etape 1/3 : maillage Meshy SANS texture ni reduction importe${done.credits !== null ? ` (${done.credits} credits Meshy)` : ''} : _models/${name}.glb (brut : ${MESHY_DIR}/${rawName(name, 'mesh')}).`
          + ` Verifie la forme sur les trois rendus, puis montre-le avec un bloc rpm-model et demande a l'utilisateur de cliquer « Valider ce maillage » dans la fenetre du modele. Ne le modifie pas. Ensuite seulement : meshy_texture.\n`)
      } catch (e) {
        if (e instanceof JobCancelled || signal.aborted) return text('Annule.', true)
        return refused(e)
      }
    },
  }

  /** Etapes 2 et 3 : partent du modele valide de l'atelier (meme name). */
  async function nextStage(stage: 'texture' | 'remesh', args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const a = api()
    if (!a) return unavailable()
    const tool = stage === 'texture' ? 'meshy_texture' : 'meshy_reduce'
    const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
    if (!isSlug(name)) return text('Nom invalide.', true)
    const origin = meshyOriginOf(s.atelier, name)
    if (!origin || !existsSync(modelPaths(s.atelier, name).glb)) return text(`Aucun modele Meshy « ${name} » dans l'atelier : passe le name donne a meshy_generate.`, true)
    const want = stage === 'texture' ? 'mesh' : 'texture'
    let taskId = taskArg(args.task)
    if (taskId && !ID.test(taskId)) return text('Identifiant de tache invalide.', true)
    if (!taskId && origin.stage !== want) {
      return text(origin.stage === 'mesh' ? `« ${name} » n'a pas encore sa texture : l'ordre est maillage, texture (meshy_texture), puis reduction.`
        : origin.stage === 'texture' ? `« ${name} » a deja sa texture : l'etape suivante est la reduction (meshy_reduce), apres validation par l'utilisateur.`
          : `« ${name} » est deja le modele final reduit.`, true)
    }
    const modelId = modelIdOf(name)
    if (!modelId) return text(`« ${name} » n'a pas encore ete montre a l'utilisateur : montre-le avec un bloc rpm-model et attends qu'il le valide (fenetre du modele) avant ${tool}.`, true)
    try {
      if (!taskId) {
        if (starts >= MAX_MESHY_STARTS_PER_TURN) return text(`Limite atteinte : ${MAX_MESHY_STARTS_PER_TURN} etapes Meshy par reponse.`, true)
        if (stage === 'texture') {
          const prompt = str(args.prompt, 800)
          s.ctx.event('info', 'Meshy : lancement de la texture…')
          taskId = (await a.startTexture({ modelId, ...(prompt ? { prompt } : {}) })).id
        } else {
          const polycount = args.polycount === undefined ? undefined : Number(args.polycount)
          if (polycount !== undefined && (!Number.isInteger(polycount) || polycount < 1000 || polycount > 20000)) return text('polycount : un entier entre 1000 et 20000 (limite de Roblox par maillage).', true)
          s.ctx.event('info', 'Meshy : lancement de la reduction…')
          taskId = (await a.startRemesh({ modelId, ...(polycount ? { polycount } : {}) })).id
        }
        starts++
      }
      const done = await wait(a, taskId, signal)
      const what = stage === 'texture' ? 'La texture Meshy' : 'La reduction Meshy'
      if (!done) return text(`${what} tourne encore (tache ${taskId}). Rappelle ${tool} avec task="${taskId}" et name="${name}", SANS en relancer une autre.`)
      if (done.status === 'failed') return text(`${what} a echoue : ${done.error ?? 'raison inconnue'} (pas de credits consommes pour un echec). Explique-le a l'utilisateur ; ne relance qu'avec son accord.`, true)
      s.ctx.event('info', `Meshy : ${stage === 'texture' ? 'texture prete' : 'modele reduit'}, import dans Blender…`)
      const meta = metaOf(name)
      const r = await importResult(a, { taskId, name, stage, title: meta?.title ?? name, description: meta?.description ?? '', signal })
      if (r.isError) return r
      s.sync?.register(name, modelId) // le bloc rpm-model mettra a jour le meme modele de la bibliotheque
      const credits = done.credits !== null ? ` (${done.credits} credits Meshy)` : ''
      if (stage === 'texture') {
        return resume(r, `Etape 2/3 : texture Meshy appliquee${credits} : _models/${name}.glb (brut : ${MESHY_DIR}/${rawName(name, 'texture')}), toujours non reduit.`
          + ` Verifie la texture sur les rendus, montre le modele avec un bloc rpm-model et demande a l'utilisateur de cliquer « Valider ce modele texture » dans la fenetre du modele. Ensuite seulement : meshy_reduce.\n`)
      }
      const textured = glbHasTexture(join(s.atelier, MESHY_DIR, rawName(name, 'remesh')))
      return resume(r, `Etape 3/3 : modele reduit${credits} : _models/${name}.glb (brut : ${MESHY_DIR}/${rawName(name, 'remesh')}). C'est le modele FINAL : montre-le avec un bloc rpm-model.`
        + (textured ? '' : ` ATTENTION : la reduction Meshy n'a pas garde la texture (aucune image de couleur dans le fichier). Dis-le a l'utilisateur ; propose de reduire plutot dans Blender, sans credits (model_build avec software="blender", base="${MESHY_DIR}/${rawName(name, 'texture')}" et un modificateur Decimate, qui garde les UV et la texture).`)
        + ` Pour le rigger et l'animer : model_build avec software="blender" et base="_models/${name}.glb" (le skill rpm-3d detaille la methode) ; variantes de couleur : model_texture.\n`)
    } catch (e) {
      if (e instanceof JobCancelled || signal.aborted) return text('Annule.', true)
      return refused(e)
    }
  }

  const texture: ToolDef = {
    name: 'meshy_texture',
    description: PIPELINE + "Cet outil fait l'etape 2 : la TEXTURE du maillage genere par meshy_generate (meme name), UNIQUEMENT apres que l'utilisateur l'a valide (« Valider ce maillage » dans la fenetre du modele) : sinon l'outil refuse. "
      + "Le style vient de l'image d'origine ; `prompt` la remplace par une description (800 caracteres au plus). Le resultat remplace le modele dans l'atelier (_models/<name>.glb) ; montre-le de nouveau avec un bloc rpm-model. "
      + "Pour une simple variante de couleur d'un modele deja fini, ne paie pas une texture : model_texture (Blender, sans credits). Si l'outil dit que la texture tourne encore, rappelle-le avec `task`.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "Nom du modele dans l'atelier (celui passe a meshy_generate)." },
        prompt: { type: 'string', description: "Description de la texture (optionnel ; par defaut : le style de l'image d'origine)." },
        task: { type: 'string', description: 'Reprendre une texture deja lancee (identifiant donne par un appel precedent).' },
      },
      required: ['name'],
    },
    run: (args, signal) => nextStage('texture', args, signal),
  }

  const reduce: ToolDef = {
    name: 'meshy_reduce',
    description: PIPELINE + "Cet outil fait l'etape 3 : la REDUCTION (remesh Meshy) du modele texture (meme name) vers `polycount` triangles, UNIQUEMENT apres que l'utilisateur a valide le modele texture (« Valider ce modele texture » dans la fenetre du modele). "
      + "`polycount` : 1000 a 20000 (limite de Roblox), 10000 par defaut ; un objet de decor : 2000 a 10000 ; un personnage : 5000 a 15000. Le resultat est le modele FINAL (_models/<name>.glb, avec son FBX pour Roblox) : montre-le avec un bloc rpm-model. "
      + "Si l'outil dit que la reduction tourne encore, rappelle-le avec `task`.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "Nom du modele dans l'atelier (celui passe a meshy_generate)." },
        polycount: { type: 'integer', minimum: 1000, maximum: 20000, description: 'Nombre de triangles vise (10000 par defaut).' },
        task: { type: 'string', description: 'Reprendre une reduction deja lancee (identifiant donne par un appel precedent).' },
      },
      required: ['name'],
    },
    run: (args, signal) => nextStage('remesh', args, signal),
  }

  return [generate, texture, reduce]
}
