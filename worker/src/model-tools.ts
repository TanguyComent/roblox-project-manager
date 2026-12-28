// Outil de l'IA d'un chat pour creer des modeles 3D (voir tools.ts) :
//   model_build  ecrit un script Blender (Python) ou Sculta (voir sculta.ts ; le reglage « Default 3D software » du compte decide quand rien n'est precise), le fait executer (sans fenetre), recoit statistiques et TROIS RENDUS (l'IA voit son modele), et garde dans l'atelier le GLB (visionneuse),
//                le FBX du maillage et un FBX par animation (pour Roblox : voir blender/runner.py), et le script (pour ajouter une animation plus tard).
// Le modele n'est montre a l'utilisateur (et range dans sa bibliotheque de modeles) que si la reponse contient un bloc ```rpm-model```.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquire } from './limits.ts'
import { VIEWS, buildModel, resolveBlender, type BuildResult } from './blender.ts'
import type { JobContext } from './jobs.ts'
import { MAX_FBX_BYTES, MAX_GLB_BYTES, isSlug, saveModel, type MeshyOrigin, type ModelMeta } from './models.ts'
import { meshyOriginOf } from './meshy-tools.ts'
import { duplicateOf, keptShare, previousVersion, splitOrigin, withOrigin } from './model-lineage.ts'
import { SCULTA_BASE, SOFTWARE_LABEL, buildSculta, isRiggedGlb, resolveSculta, type Software3d } from './sculta.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const MAX_SCRIPT_CHARS = 60_000

export interface ModelToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  /** Dossier de l'atelier de ce chat. */
  atelier: string
  /** Remplacable en test. */
  build?: (o: { script: string; dir: string; signal: AbortSignal; name: string; base?: string | null }) => Promise<BuildResult>
  blender?: () => Promise<string | null>
  /** Logiciel utilise quand l'IA n'en precise pas (reglage du compte) ; Blender par defaut. */
  defaultSoftware?: Software3d
  sculta?: () => Promise<string | null>
  buildSculta?: (o: { script: string; dir: string; signal: AbortSignal; base?: string | null }) => Promise<BuildResult>
  /** GLB de Sculta -> FBX pour Roblox, par Blender (null : pas de FBX). Remplacable en test. */
  toFbx?: (o: { glb: string; dir: string; signal: AbortSignal; name: string }) => Promise<Buffer | null>
  /** Modeles de l'utilisateur qui repondent a ces mots : evite de refaire un modele qui existe deja. */
  find?: (title: string) => Promise<{ id: string; title: string }[]>
}

/** Maillage de depart accepte : un modele de l'atelier (_models/<nom>.glb) ou un fichier brut de Meshy (_meshy/<nom>.glb, _meshy/<nom>.texture.glb). */
const BASE = /^_(models|meshy)\/([a-z0-9][a-z0-9-]{0,39})(\.texture|\.final)?\.glb$/
/** Derniere version montree d'un modele de ce chat, ou (.base.glb) le maillage dont son script est parti. */
const VERSION_BASE = /^_versions\/([a-z0-9][a-z0-9-]{0,39}(?:\.base\.glb|\.glb|\.blend))$/
/** Modele joint au message (`_uploads/<nom>.glb` ou `.blend`) ou depose par model_get (`_library/<slug>.glb` ou `.blend`) : nom sans chemin. */
const UPLOAD_BASE = /^_(uploads|library)\/([^/\:*?"<>|\u0000-\u001f]{1,100}\.(?:glb|blend))$/i
/** Un .blend de depart est garde avec le modele (c'est sa source : rig, controleurs) : au plus 50 Mo. */
export const MAX_BLEND_BYTES = 50 * 1024 * 1024

/** Le langage Sculta en bref, pour l'IA (le skill rpm-3d donne la methode et un exemple). */
export const SCULTA_LANGUAGE = "LANGAGE SCULTA (Sculta-Pipe ; Z vers le haut, l'avant regarde vers -Y, comme Blender) : `nom = primitive | operation | operation` ; # = commentaire ; chaque piece nommee est exportee, sauf si son nom commence par _ (piece auxiliaire) ; `def f(a=1) = expr`, listes `[e for i in range(n)]`, maths + - * / // % sqrt sin cos tan pi (sin et cos en radians). "
  + "PRIMITIVES (options at=(x,y,z) ou liste de positions, z0=, rot=(degres)) : box(sx,sy,sz) cyl(r,h,segs=32,axis=z) cone(r0,r1,h,segs=32) sphere(r,segs=32,rings=) icosphere(r,subdiv=1) torus(R,r,segs=32,rings=) pipe(ro,ri,h) revolve([(r,z),...],segs=32) extrude2d([(x,y),...],z0,z1,holes=) loft([(z,[(x,y),...]),...]) sweep(profil2d,chemin3d,scale_end=1,twist=0) tube([(x,y,z),...],r=) gear(dents,module=,h=,bore=) text3d(\"T\",height=,depth=) ; chemins : bezier([...],segs=24). "
  + "OPERATIONS : add(b,at=) cut(b,at=) intersect(b) mirror(x|y|z) array(n,pas) radial(n,r=,axis=z) shell(t,open_top=true) subsurf(levels=1) bevel(aretes,l,segs=1) [vertical|top_rim|bottom_rim|outer_rim|sharp|all] extrude(faces,d) inset(faces,l,depth=0) [top|bottom|front|back|left|right|sides|all] move(x,y,z) rot(rx,ry,rz) en degres, scale(sx,sy,sz) align(x|y|z,min|center|max,val) on(base) deform(\"bend\"|\"twist\"|\"taper\",axis=,angle=,factor=) solidify(t) decimate(ratio=0.5) remesh(voxel_size=) "
  + "mat(\"nom\",color=(r,g,b) de 0 a 1,metallic=0,roughness=0.5,emissive=(r,g,b),alpha=1,faces=) smooth(angle=35) flat() pivot((x,y,z)) ; copies legeres : inst(piece, at=[...], rot=[...], name=\"...\"). Une piece doit etre un volume FERME (sinon erreur). "

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, n) : '')

export function modelTools(s: ModelToolsState): ToolDef[] {
  let chain: Promise<unknown> = Promise.resolve() // un seul Blender a la fois
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p }
  let blenderPath: Promise<string | null> | null = null
  const blender = () => (blenderPath ??= (s.blender ?? resolveBlender)())
  let scultaPath: Promise<string | null> | null = null
  const sculta = () => (scultaPath ??= (s.sculta ?? resolveSculta)())
  const byDefault: Software3d = s.defaultSoftware ?? 'blender'
  const distinct = new Set<string>() // noms que l'IA a declares distincts pendant cette reponse
  /** Attend une place « blender » sur cette machine, puis construit. */
  const withBlender = async <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T | null> => {
    let release: () => void
    try { release = await acquire('blender', signal, () => s.ctx.event('info', 'Blender est occupe sur cette machine : en attente d une place…')) } catch { return null }
    try { return await fn() } finally { release() }
  }
  const toFbx = s.toFbx ?? (async (o: { glb: string; dir: string; signal: AbortSignal; name: string }) => {
    const exe = await blender()
    if (!exe) return null
    const r = await withBlender(o.signal, () => buildModel({ blender: exe, script: '', dir: o.dir, signal: o.signal, name: o.name, base: o.glb, convertOnly: true }))
    return r?.ok && r.files.fbx ? readFileSync(join(o.dir, r.files.fbx)) : null
  })

  const modelBuild: ToolDef = {
    name: 'model_build',
    description: `Construit un modele 3D avec Blender (script Python bpy) ou Sculta (script Sculta-Pipe). CHOIX DU LOGICIEL (software) : si l'utilisateur nomme un logiciel, passe-le ; sinon n'indique rien : son reglage s'applique, actuellement ${SOFTWARE_LABEL[byDefault]}. Le script doit etre ecrit dans le langage de ce logiciel. Seul Blender sait faire squelettes, animations, retouches de texture et fichiers .blend : pour cela passe software="blender" (si le modele est fait dans Sculta, avec base=son .glb). Un modele existant se modifie dans le logiciel de son script. `
      + "L'outil exporte le modele dans l'atelier (GLB pour la visionneuse, FBX pour Roblox : _models/<name>.*) et te renvoie les statistiques et TROIS RENDUS (3/4, face, cote) : regarde-les vraiment et corrige le script tant que le modele n'est pas bon. "
      + SCULTA_LANGUAGE
      + `Avec Sculta, \`base\` (.glb sans squelette) se lit par load("${SCULTA_BASE}") (une piece) ou load_scene("${SCULTA_BASE}") (pieces separees). `
      + "TOUT CE QUI SUIT CONCERNE BLENDER. Le script ne fait que CONSTRUIRE la geometrie (primitives bpy.ops.mesh.*, bmesh, mathutils, math, materiaux simples) : pas d'import de fichiers, pas d'export, pas de reseau, pas d'autres modules ; il est analyse avant d'etre execute. "
      + "SQUELETTE ET ANIMATIONS : chaque piece (maillage ou vide, nommee : Head, Torso, ArmL...) devient un OS du meme nom, place a son pivot (l'origine de l'objet) et parente comme l'objet ; les maillages sont fusionnes en un seul maillage skinne (un os par piece). "
      + "`rig()` (fournie, sans import) demande ce squelette meme sans animation ; il est construit d'office des qu'il y a une animation. `animation(nom, fps=24, interpolation='BEZIER')` declare une animation ; `a.key(piece, image, location=(x,y,z), rotation=(degres x,y,z))` y ajoute une cle sur une piece : `rotation` tourne la piece autour de son pivot, `location` est un DECALAGE depuis la position de repos. Pas d'echelle (Roblox ne l'anime pas). Chaque animation commence a sa premiere cle. Plusieurs animations nommees (Idle, Marche, Attaque...), 12 au plus, 60 s au plus. Chacune devient un fichier FBX a part. Tu recois une planche de 4 instants par animation (les quatre premieres) : verifie le mouvement. "
      + "MAILLAGE DE DEPART : `base` (ex. _models/chevalier.glb, un modele genere par meshy_generate) est importe AVANT ton script ; ton script le trouve dans `base_mesh` (le plus gros maillage) et `base` (objets importes) et peut le modifier ; sans script, le modele est simplement reimporte. "
      + "Un `base` .blend est OUVERT tel quel (rig, contraintes et controleurs compris ; `armature` = son armature) et devient la source du modele. RIG R15 (armature avec les os HumanoidRootPart, LowerTorso, UpperTorso, Head, bras, mains, jambes, pieds) : voir la consigne ANIMATIONS R15. "
      + "SQUELETTE A LA MAIN (maillage organique d'une seule piece, comme un modele Meshy) : cree UNE armature (bpy.data.armatures.new, os en mode EDIT places d'apres les mesures du maillage : epaules, coudes, hanches, genoux...), lie-la (maillage puis armature selectionnes, armature active, bpy.ops.object.parent_set(type='ARMATURE_AUTO')) ; le runner la garde telle quelle, et `a.key('NomDeLOs', image, rotation=...)` vise alors les os par leur NOM (rotation dans les axes de l'os, Y = le long de l'os). Les sommets sans poids te sont signales. "
      + "TEXTURES : `import numpy` est permis ; image.pixels.foreach_get / foreach_set pour retoucher une texture (ex. changer la teinte d'une zone rouge en vert) : la version modifiee est exportee. "
      + "Ne cree ni camera, ni lumiere : le rendu s'en charge. Garde un nombre de triangles raisonnable (moins de 20 000 pour un objet de jeu Roblox). `name` : identifiant court (minuscules, chiffres, tirets). "
      + "MODIFIER UN MODELE EXISTANT (retouche, couleurs, piece ajoutee, animation, correction) = une nouvelle VERSION du meme modele, jamais un nouveau modele : garde le MEME `name` (celui de ce chat, ou celui que donne model_get) et remplis `changes`. Pars de son script ACTUEL (_versions/<name>.py ou .sculta, ou celui de model_get) et ne change que ce qui est demande : tout le reste doit rester identique. "
      + "Maillage de depart d'une modification : `_versions/<name>.glb` (la derniere version montree, stable pendant tes essais) ou `_versions/<name>.base.glb` (le maillage dont son script est parti). L'historique est garde, l'utilisateur peut revenir en arriere. `separate: true` : seulement si l'utilisateur veut un AUTRE modele en plus de l'existant, ou pour un fichier intermediaire que tu ne montres pas. "
      + "Pour MONTRER le modele a l'utilisateur et l'ajouter a sa bibliotheque, termine ta reponse par un bloc ```rpm-model {\"file\": \"_models/<name>.glb\", \"title\": \"...\"}```. Pour l'importer sur Roblox, voir l'outil model_publish.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Identifiant court : minuscules, chiffres et tirets (ex. epee-acier).' },
        title: { type: 'string', description: "Titre lisible (ex. « Epee en acier »)." },
        description: { type: 'string', description: 'Une phrase : ce que represente le modele.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Mots-cles (5 au plus), francais et anglais.' },
        software: { type: 'string', enum: ['blender', 'sculta'], description: `Logiciel a utiliser. Seulement si l'utilisateur l'a precise, si le modele existant en depend, ou "blender" pour un squelette, une animation ou une texture. Absent : le reglage de l'utilisateur (${SOFTWARE_LABEL[byDefault]}).` },
        script: { type: 'string', description: 'Script qui construit le modele dans une scene vide (ou qui modifie le maillage de depart) : Python bpy pour Blender, Sculta-Pipe pour Sculta.' },
        base: { type: 'string', description: "Maillage de depart de l'atelier, importe avant le script : _models/<nom>.glb, _meshy/<nom>.glb, _meshy/<nom>.texture.glb, _uploads/<fichier>.glb ou .blend (modele joint par l'utilisateur), _library/<slug>.glb ou .blend (depose par model_get), _versions/<name>.glb, .base.glb ou .blend (derniere version montree dans ce chat)." },
        changes: { type: 'string', description: 'Modification d\'un modele existant : ce qui change, en une phrase courte (affichee dans l\'historique du modele). Ex. « socle allonge, barre jaune retiree ».' },
        separate: { type: 'boolean', description: "true : un modele DISTINCT, meme s'il ressemble a un modele existant. Seulement a la demande de l'utilisateur, ou pour un fichier intermediaire non montre." },
      },
      required: ['name'],
    },
    run: (args, signal) => serial(async (): Promise<ToolResult> => {
      const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      if (!isSlug(name)) return text("Nom invalide : minuscules, chiffres et tirets, 40 caracteres au plus (ex. epee-acier).", true)
      const { body: script, origin: madeFrom } = splitOrigin(typeof args.script === 'string' ? args.script : '')
      const baseRel = typeof args.base === 'string' ? args.base.trim().replace(/\\/g, '/') : ''
      const baseMatch = baseRel ? BASE.exec(baseRel) : null
      const versionMatch = baseRel ? VERSION_BASE.exec(baseRel) : null
      const uploadMatch = baseRel && !baseMatch && !versionMatch ? UPLOAD_BASE.exec(baseRel) : null
      if (baseRel && ((!baseMatch && !versionMatch && !uploadMatch) || (uploadMatch && /^\.|\.\./.test(uploadMatch[2])))) return text("base invalide : _models/<nom>.glb, _meshy/<nom>.glb, _meshy/<nom>.texture.glb, _uploads/<fichier>.glb ou .blend, _library/<fichier>.glb ou .blend, _versions/<nom>.glb, .base.glb ou .blend (un fichier de l'atelier).", true)
      const base = baseMatch ? join(s.atelier, baseMatch[1] === 'models' ? '_models' : '_meshy', `${baseMatch[2]}${baseMatch[3] ?? ''}.glb`) : versionMatch ? join(s.atelier, '_versions', versionMatch[1]) : uploadMatch ? join(s.atelier, `_${uploadMatch[1]}`, uploadMatch[2]) : null
      if (base && !existsSync(base)) return text(`Maillage de depart introuvable dans l'atelier : ${baseRel}.`, true)
      const blendBase = base && /\.blend$/i.test(base) ? base : null
      if (blendBase && statSync(blendBase).size > MAX_BLEND_BYTES) return text(`Fichier .blend trop gros (${MAX_BLEND_BYTES / 1048576} Mo au plus).`, true)
      // un modele Meshy FINAL (reduit) le reste ; une etape intermediaire retouchee dans Blender sort des etapes Meshy (qui repartent des fichiers de Meshy)
      const origin = baseMatch ? meshyOriginOf(s.atelier, baseMatch[2]) : null
      const meshy: MeshyOrigin | null = origin && origin.stage === 'remesh' ? origin : null
      if (!script.trim() && !base) return text('Script vide.', true)
      if (script.length > MAX_SCRIPT_CHARS) return text(`Script trop long (${MAX_SCRIPT_CHARS} caracteres au plus) : simplifie-le.`, true)
      if (args.separate === true) distinct.add(name)
      const twin = distinct.has(name) ? null : await duplicateOf({ atelier: s.atelier, name, title: str(args.title, 60), base: baseRel, find: s.find })
      if (twin) {
        const how = twin.slug
          ? `reprends name="${twin.slug}" avec son script actuel (${twin.slug.startsWith('m-') ? `celui de model_get` : `_versions/${twin.slug}.py ou .sculta`}), et base="${twin.slug.startsWith('m-') ? baseRel || `_library/${twin.slug}.glb` : `_versions/${twin.slug}.glb`}" si tu pars de son maillage`
          : `appelle model_get${twin.id ? ` avec id="${twin.id}"` : " (id donne par model_search)"}, puis model_build avec le name qu'il donne et son script`
        return text(`Rien n'a ete construit : « ${name} » serait un NOUVEAU modele, alors que ${twin.why} (« ${twin.title} »). Si c'est une modification (retouche, couleurs, animation, correction), ${how} : ce sera une nouvelle version du meme modele. Si l'utilisateur veut vraiment un modele distinct en plus, ou si c'est un fichier intermediaire que tu ne montreras pas (variante de texture...), ajoute separate: true.`, true)
      }
      if (args.software !== undefined && args.software !== 'blender' && args.software !== 'sculta') return text('software invalide : « blender » ou « sculta » (ou rien : le reglage de l\'utilisateur).', true)
      // rien de precise : le reglage de l'utilisateur, sauf pour ce que seul Blender sait faire (ouvrir un .blend, reimporter un maillage sans script)
      const asked = args.software as Software3d | undefined
      const software: Software3d = asked ?? (blendBase || !script.trim() ? 'blender' : byDefault)
      if (software === 'sculta') {
        if (!script.trim()) return text('Script vide : Sculta a besoin d\'un script.', true)
        if (blendBase) return text('Sculta ne sait pas ouvrir un fichier .blend : passe software="blender".', true)
        if (/^\s*(import|from)\s+(bpy|bmesh|mathutils)\b|\bbpy\./m.test(script)) return text(`Ce script est en Python Blender, mais ${asked ? 'tu as choisi Sculta' : "le logiciel 3D par defaut de l'utilisateur est Sculta"}. Reecris-le en Sculta-Pipe. Passe software="blender" seulement si l'utilisateur a demande Blender, si tu modifies un modele dont le script est en Blender, ou pour un squelette, une animation ou une texture.`, true)
        if (base && isRiggedGlb(readFileSync(base))) return text('Ce maillage de depart a un squelette ou des animations, que Sculta supprimerait : passe software="blender".', true)
      }
      const exe = software === 'sculta' ? await sculta() : await blender()
      if (!exe) {
        const other: Software3d = software === 'sculta' ? 'blender' : 'sculta'
        const there = !!(await (other === 'sculta' ? sculta() : blender()))
        return text(`${SOFTWARE_LABEL[software]} n'est pas installe sur ce Worker : impossible de construire ce modele avec.${there ? ` ${SOFTWARE_LABEL[other]} l'est : ${asked ? `demande a l'utilisateur s'il veut l'utiliser a la place` : `utilise-le (software="${other}") s'il convient, et DIS a l'utilisateur que son logiciel par defaut n'est pas installe`}.` : " Aucun autre logiciel 3D n'est disponible ici : dis-le a l'utilisateur."}`, true)
      }
      const baseData = base && !blendBase ? readFileSync(base) : null // lu avant d'ecrire : la base peut etre la version precedente de ce meme nom
      const work = mkdtempSync(join(tmpdir(), 'rpm-model-'))
      try {
        s.ctx.event('info', `Construction du modele « ${name} » dans ${SOFTWARE_LABEL[software]}…`)
        const r = software === 'sculta'
          ? await (s.buildSculta ?? ((o) => buildSculta({ sculta: exe, ...o })))({ script, dir: work, signal, ...(base ? { base } : {}) })
          : await withBlender(signal, () => (s.build ?? ((o) => buildModel({ blender: exe, ...o })))({ script, dir: work, signal, name, ...(base ? { base } : {}) }))
        if (!r || signal.aborted) return text('Annule.', true)
        if (!r.ok || !r.stats) return text(`Construction impossible :\n${r.error ?? 'erreur inconnue'}\n\nCorrige le script (le modele precedent, s'il existe, est inchange).`, true)
        const glb = readFileSync(join(work, r.files.glb ?? 'model.glb'))
        if (glb.length > MAX_GLB_BYTES) return text(`Modele trop gros (${Math.round(glb.length / 1048576)} Mo, ${Math.round(MAX_GLB_BYTES / 1048576)} Mo au plus) : simplifie la geometrie.`, true)
        let fbx: Buffer | null = r.files.fbx ? readFileSync(join(work, r.files.fbx)) : null
        if (software === 'sculta') {
          const dir = join(work, 'fbx')
          mkdirSync(dir)
          fbx = await toFbx({ glb: join(work, r.files.glb ?? 'model.glb'), dir, signal, name }).catch(() => null)
          if (signal.aborted) return text('Annule.', true)
        }
        const animFiles = (r.animations ?? []).map((a) => (a.fbx ? readFileSync(join(work, a.fbx)) : null))
        const animRbx = (r.animations ?? []).map((a) => (a.rbxmx ? readFileSync(join(work, a.rbxmx)) : null))
        const tooBig = [['le maillage', fbx] as const, ...(r.animations ?? []).map((a, i) => [`l'animation « ${a.name} »`, animFiles[i]] as const)].find(([, b]) => b && b.length > MAX_FBX_BYTES)
        if (tooBig) return text(`Fichier FBX trop gros pour Roblox (${tooBig[0]} : plus de ${MAX_FBX_BYTES / 1048576} Mo) : simplifie la geometrie.`, true)
        const meta: ModelMeta = {
          slug: name, title: str(args.title, 60) || name, description: str(args.description, 300),
          tags: (Array.isArray(args.tags) ? args.tags : []).map((t) => str(t, 30)).filter(Boolean).slice(0, 8), stats: r.stats, software, blender: r.blender,
          animations: (r.animations ?? []).map((a) => ({ name: a.name, duration: a.duration, fps: a.fps ?? 24 })), rig: r.rig ?? null, ...(meshy ? { meshy } : {}),
          ...(str(args.changes, 200) ? { note: str(args.changes, 200) } : {}), ...(distinct.has(name) ? { separate: true } : {}),
        }
        const iso = r.files.iso ? readFileSync(join(work, r.files.iso)) : null
        const prev = previousVersion(s.atelier, name)
        const saved = withOrigin({ atelier: s.atelier, name, body: script, given: madeFrom, base: baseRel, software, max: MAX_SCRIPT_CHARS })
        saveModel(s.atelier, meta, { glb, thumb: iso, fbx, script: saved, animations: animFiles.map((b) => b ?? Buffer.alloc(0)), animRbx, blend: blendBase ? readFileSync(blendBase) : null, base: base && !blendBase && script.trim() ? baseData : null })
        const st = r.stats
        const strips = Object.keys(r.files).filter((k) => /^anim_\d+$/.test(k)).sort()
        const images = [...VIEWS, ...strips].flatMap((v) => (r.files[v] ? [{ type: 'image' as const, data: readFileSync(join(work, r.files[v])).toString('base64'), mimeType: 'image/png' }] : []))
        if (prev?.png) images.push({ type: 'image' as const, data: prev.png.toString('base64'), mimeType: 'image/png' })
        const kept = prev && !base && prev.software === software ? keptShare(prev.script, script) : null
        const versionNote = !prev ? '' : `\nMODIFICATION d'un modele existant (nouvelle version de « ${name} »).${prev.png ? " La DERNIERE image est la version ACTUELLE (3/4) : compare. Tout ce que l'utilisateur n'a pas demande de changer doit etre identique (forme, proportions, couleurs, pieces) ; sinon corrige." : ''}${prev.triangles !== null ? ` Avant : ${prev.triangles} triangles${prev.size ? `, dimensions ${prev.size.join(' × ')}` : ''}.` : ''}${kept !== null && kept < 0.3 ? ` ATTENTION : ton script ne reprend que ${Math.round(kept * 100)} % des lignes du script actuel : tu as REFAIT le modele au lieu de le modifier. Sauf si l'utilisateur a demande de tout refaire, repars de _versions/${name}.${software === 'sculta' ? 'sculta' : 'py'} (ou du script de model_get).` : ''}${meta.note ? '' : ' Pense a remplir `changes`.'}`
        const anims = (r.animations ?? []).map((a) => `${a.name} (${a.duration} s${a.bones ? `, os animes : ${a.bones.join(', ')}` : ''})`)
        const still = Object.entries(r.motion ?? {}).filter(([, v]) => v < 0.0005).map(([k]) => k)
        return {
          content: [
            { type: 'text', text: `Modele « ${name} » construit avec ${SOFTWARE_LABEL[software]} (${r.seconds ?? '?'} s) : ${st.objects} objet(s), ${st.triangles} triangles, ${st.vertices} sommets, ${st.materials} materiau(x), dimensions ${st.size.join(' × ')} (unites ${SOFTWARE_LABEL[software]}, Z vers le haut). `
              + `Fichier : _models/${name}.glb. ${software === 'sculta' ? `${fbx ? '' : 'Pas de FBX (Blender absent ou conversion impossible) : Roblox recevra le GLB. '}Pas de squelette ni d'animation : pour en ajouter, model_build avec software="blender" et base="_models/${name}.glb" (chaque piece nommee devient un objet). ` : r.rig ? `Squelette : ${r.rig.bones.length} os (${r.rig.bones.map((b) => b.name).join(', ')}). ` : "Pas de squelette (appelle rig() ou declare une animation pour en construire un : necessaire pour animer le modele dans Roblox). "}${anims.length ? `Animations (un FBX chacune) : ${anims.join(', ')}. ` : 'Aucune animation. '}`
              + `Voici ${VIEWS.filter((v) => r.files[v]).length} rendus (3/4, face, cote)${strips.length ? ` puis ${strips.length} planche(s) de 4 instants (${(r.strips ?? []).join(', ')}), de gauche a droite dans le temps` : ''} : verifie les proportions, la symetrie, les parties manquantes ou flottantes${strips.length ? ' et que le mouvement est le bon' : ''}${still.length ? `. ATTENTION : aucun mouvement visible dans ${still.map((x) => `« ${x} »`).join(', ')} (les cles ne changent rien de visible : verifie les objets animes, les valeurs et le pivot)` : ''}${r.warnings?.length ? `. ATTENTION : ${r.warnings.join(' ; ')}` : ''}, puis corrige le script ou montre le modele avec un bloc rpm-model.${versionNote}` },
            ...images,
          ],
        }
      } finally { rmSync(work, { recursive: true, force: true }) }
    }),
  }
  return [modelBuild]
}
