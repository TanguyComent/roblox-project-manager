// Outil de l'IA d'un chat pour creer des modeles 3D (voir tools.ts) :
//   model_build  ecrit un script Blender (Python), le fait executer (sans fenetre), recoit statistiques et TROIS RENDUS (l'IA voit son modele), et garde dans l'atelier le GLB (visionneuse),
//                le FBX du maillage et un FBX par animation (pour Roblox : voir blender/runner.py), et le script (pour ajouter une animation plus tard).
// Le modele n'est montre a l'utilisateur (et range dans sa bibliotheque de modeles) que si la reponse contient un bloc ```rpm-model```.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquire } from './limits.ts'
import { VIEWS, buildModel, resolveBlender, type BuildResult } from './blender.ts'
import type { JobContext } from './jobs.ts'
import { MAX_FBX_BYTES, MAX_GLB_BYTES, isSlug, saveModel, type MeshyOrigin, type ModelMeta } from './models.ts'
import { meshyOriginOf } from './meshy-tools.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const MAX_SCRIPT_CHARS = 60_000

export interface ModelToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  /** Dossier de l'atelier de ce chat. */
  atelier: string
  /** Remplacable en test. */
  build?: (o: { script: string; dir: string; signal: AbortSignal; name: string; base?: string | null }) => Promise<BuildResult>
  blender?: () => Promise<string | null>
}

/** Maillage de depart accepte : un modele de l'atelier (_models/<nom>.glb) ou un fichier brut de Meshy (_meshy/<nom>.glb, _meshy/<nom>.texture.glb). */
const BASE = /^_(models|meshy)\/([a-z0-9][a-z0-9-]{0,39})(\.texture|\.final)?\.glb$/
/** Modele joint au message (`_uploads/<nom>.glb` ou `.blend`) ou depose par model_get (`_library/<slug>.glb` ou `.blend`) : nom sans chemin. */
const UPLOAD_BASE = /^_(uploads|library)\/([^/\:*?"<>|\u0000-\u001f]{1,100}\.(?:glb|blend))$/i
/** Un .blend de depart est garde avec le modele (c'est sa source : rig, controleurs) : au plus 50 Mo. */
export const MAX_BLEND_BYTES = 50 * 1024 * 1024

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, n) : '')

export function modelTools(s: ModelToolsState): ToolDef[] {
  let chain: Promise<unknown> = Promise.resolve() // un seul Blender a la fois
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p }
  let blenderPath: Promise<string | null> | null = null
  const blender = () => (blenderPath ??= (s.blender ?? resolveBlender)())

  const modelBuild: ToolDef = {
    name: 'model_build',
    description: "Construit un modele 3D avec Blender a partir d'un script Python (bpy), l'exporte dans l'atelier (GLB pour la visionneuse, FBX pour Roblox : _models/<name>.*) et te renvoie les statistiques et TROIS RENDUS (3/4, face, cote) : regarde-les vraiment et corrige le script tant que le modele n'est pas bon. "
      + "Le script ne fait que CONSTRUIRE la geometrie (primitives bpy.ops.mesh.*, bmesh, mathutils, math, materiaux simples) : pas d'import de fichiers, pas d'export, pas de reseau, pas d'autres modules ; il est analyse avant d'etre execute. "
      + "SQUELETTE ET ANIMATIONS : chaque piece (maillage ou vide, nommee : Head, Torso, ArmL...) devient un OS du meme nom, place a son pivot (l'origine de l'objet) et parente comme l'objet ; les maillages sont fusionnes en un seul maillage skinne (un os par piece). "
      + "`rig()` (fournie, sans import) demande ce squelette meme sans animation ; il est construit d'office des qu'il y a une animation. `animation(nom, fps=24, interpolation='BEZIER')` declare une animation ; `a.key(piece, image, location=(x,y,z), rotation=(degres x,y,z))` y ajoute une cle sur une piece : `rotation` tourne la piece autour de son pivot, `location` est un DECALAGE depuis la position de repos. Pas d'echelle (Roblox ne l'anime pas). Chaque animation commence a sa premiere cle. Plusieurs animations nommees (Idle, Marche, Attaque...), 12 au plus, 60 s au plus. Chacune devient un fichier FBX a part. Tu recois une planche de 4 instants par animation (les quatre premieres) : verifie le mouvement. "
      + "MAILLAGE DE DEPART : `base` (ex. _models/chevalier.glb, un modele genere par meshy_generate) est importe AVANT ton script ; ton script le trouve dans `base_mesh` (le plus gros maillage) et `base` (objets importes) et peut le modifier ; sans script, le modele est simplement reimporte. "
      + "Un `base` .blend est OUVERT tel quel (rig, contraintes et controleurs compris ; `armature` = son armature) et devient la source du modele. RIG R15 (armature avec les os HumanoidRootPart, LowerTorso, UpperTorso, Head, bras, mains, jambes, pieds) : voir la consigne ANIMATIONS R15. "
      + "SQUELETTE A LA MAIN (maillage organique d'une seule piece, comme un modele Meshy) : cree UNE armature (bpy.data.armatures.new, os en mode EDIT places d'apres les mesures du maillage : epaules, coudes, hanches, genoux...), lie-la (maillage puis armature selectionnes, armature active, bpy.ops.object.parent_set(type='ARMATURE_AUTO')) ; le runner la garde telle quelle, et `a.key('NomDeLOs', image, rotation=...)` vise alors les os par leur NOM (rotation dans les axes de l'os, Y = le long de l'os). Les sommets sans poids te sont signales. "
      + "TEXTURES : `import numpy` est permis ; image.pixels.foreach_get / foreach_set pour retoucher une texture (ex. changer la teinte d'une zone rouge en vert) : la version modifiee est exportee. "
      + "Ne cree ni camera, ni lumiere : le rendu s'en charge. Garde un nombre de triangles raisonnable (moins de 20 000 pour un objet de jeu Roblox). `name` : identifiant court (minuscules, chiffres, tirets), reutilise-le pour REMPLACER une version. "
      + "Pour MONTRER le modele a l'utilisateur et l'ajouter a sa bibliotheque, termine ta reponse par un bloc ```rpm-model {\"file\": \"_models/<name>.glb\", \"title\": \"...\"}```. Pour l'importer sur Roblox, voir l'outil model_publish.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Identifiant court : minuscules, chiffres et tirets (ex. epee-acier).' },
        title: { type: 'string', description: "Titre lisible (ex. « Epee en acier »)." },
        description: { type: 'string', description: 'Une phrase : ce que represente le modele.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Mots-cles (5 au plus), francais et anglais.' },
        script: { type: 'string', description: 'Script Python Blender (bpy) qui construit le modele dans une scene vide (ou qui modifie le maillage de depart).' },
        base: { type: 'string', description: "Maillage de depart de l'atelier, importe avant le script : _models/<nom>.glb, _meshy/<nom>.glb, _meshy/<nom>.texture.glb, _uploads/<fichier>.glb ou .blend (modele joint par l'utilisateur), _library/<slug>.glb ou .blend (depose par model_get)." },
      },
      required: ['name'],
    },
    run: (args, signal) => serial(async (): Promise<ToolResult> => {
      const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      if (!isSlug(name)) return text("Nom invalide : minuscules, chiffres et tirets, 40 caracteres au plus (ex. epee-acier).", true)
      const script = typeof args.script === 'string' ? args.script : ''
      const baseRel = typeof args.base === 'string' ? args.base.trim().replace(/\\/g, '/') : ''
      const baseMatch = baseRel ? BASE.exec(baseRel) : null
      const uploadMatch = baseRel && !baseMatch ? UPLOAD_BASE.exec(baseRel) : null
      if (baseRel && ((!baseMatch && !uploadMatch) || (uploadMatch && /^\.|\.\./.test(uploadMatch[2])))) return text("base invalide : _models/<nom>.glb, _meshy/<nom>.glb, _meshy/<nom>.texture.glb, _uploads/<fichier>.glb ou .blend, _library/<fichier>.glb ou .blend (un fichier de l'atelier).", true)
      const base = baseMatch ? join(s.atelier, baseMatch[1] === 'models' ? '_models' : '_meshy', `${baseMatch[2]}${baseMatch[3] ?? ''}.glb`) : uploadMatch ? join(s.atelier, `_${uploadMatch[1]}`, uploadMatch[2]) : null
      if (base && !existsSync(base)) return text(`Maillage de depart introuvable dans l'atelier : ${baseRel}.`, true)
      const blendBase = base && /\.blend$/i.test(base) ? base : null
      if (blendBase && statSync(blendBase).size > MAX_BLEND_BYTES) return text(`Fichier .blend trop gros (${MAX_BLEND_BYTES / 1048576} Mo au plus).`, true)
      // un modele Meshy FINAL (reduit) le reste ; une etape intermediaire retouchee dans Blender sort des etapes Meshy (qui repartent des fichiers de Meshy)
      const origin = baseMatch ? meshyOriginOf(s.atelier, baseMatch[2]) : null
      const meshy: MeshyOrigin | null = origin && origin.stage === 'remesh' ? origin : null
      if (!script.trim() && !base) return text('Script vide.', true)
      if (script.length > MAX_SCRIPT_CHARS) return text(`Script trop long (${MAX_SCRIPT_CHARS} caracteres au plus) : simplifie-le.`, true)
      const exe = await blender()
      if (!exe) return text("Blender n'est pas installe sur ce Worker : impossible de construire un modele 3D ici.", true)
      const work = mkdtempSync(join(tmpdir(), 'rpm-model-'))
      try {
        s.ctx.event('info', `Construction du modele « ${name} » dans Blender…`)
        let release: () => void
        try { release = await acquire('blender', signal, () => s.ctx.event('info', 'Blender est occupe sur cette machine : en attente d une place…')) } catch { return text('Annule.', true) }
        let r: BuildResult
        try { r = await (s.build ?? ((o) => buildModel({ blender: exe, ...o })))({ script, dir: work, signal, name, ...(base ? { base } : {}) }) } finally { release() }
        if (signal.aborted) return text('Annule.', true)
        if (!r.ok || !r.stats) return text(`Construction impossible :\n${r.error ?? 'erreur inconnue'}\n\nCorrige le script (le modele precedent, s'il existe, est inchange).`, true)
        const glb = readFileSync(join(work, r.files.glb ?? 'model.glb'))
        if (glb.length > MAX_GLB_BYTES) return text(`Modele trop gros (${Math.round(glb.length / 1048576)} Mo, ${Math.round(MAX_GLB_BYTES / 1048576)} Mo au plus) : simplifie la geometrie.`, true)
        const fbx = r.files.fbx ? readFileSync(join(work, r.files.fbx)) : null
        const animFiles = (r.animations ?? []).map((a) => (a.fbx ? readFileSync(join(work, a.fbx)) : null))
        const animRbx = (r.animations ?? []).map((a) => (a.rbxmx ? readFileSync(join(work, a.rbxmx)) : null))
        const tooBig = [['le maillage', fbx] as const, ...(r.animations ?? []).map((a, i) => [`l'animation « ${a.name} »`, animFiles[i]] as const)].find(([, b]) => b && b.length > MAX_FBX_BYTES)
        if (tooBig) return text(`Fichier FBX trop gros pour Roblox (${tooBig[0]} : plus de ${MAX_FBX_BYTES / 1048576} Mo) : simplifie la geometrie.`, true)
        const meta: ModelMeta = {
          slug: name, title: str(args.title, 60) || name, description: str(args.description, 300),
          tags: (Array.isArray(args.tags) ? args.tags : []).map((t) => str(t, 30)).filter(Boolean).slice(0, 8), stats: r.stats, blender: r.blender,
          animations: (r.animations ?? []).map((a) => ({ name: a.name, duration: a.duration, fps: a.fps ?? 24 })), rig: r.rig ?? null, ...(meshy ? { meshy } : {}),
        }
        const iso = r.files.iso ? readFileSync(join(work, r.files.iso)) : null
        saveModel(s.atelier, meta, { glb, thumb: iso, fbx, script, animations: animFiles.map((b) => b ?? Buffer.alloc(0)), animRbx, blend: blendBase ? readFileSync(blendBase) : null })
        const st = r.stats
        const strips = Object.keys(r.files).filter((k) => /^anim_\d+$/.test(k)).sort()
        const images = [...VIEWS, ...strips].flatMap((v) => (r.files[v] ? [{ type: 'image' as const, data: readFileSync(join(work, r.files[v])).toString('base64'), mimeType: 'image/png' }] : []))
        const anims = (r.animations ?? []).map((a) => `${a.name} (${a.duration} s${a.bones ? `, os animes : ${a.bones.join(', ')}` : ''})`)
        const still = Object.entries(r.motion ?? {}).filter(([, v]) => v < 0.0005).map(([k]) => k)
        return {
          content: [
            { type: 'text', text: `Modele « ${name} » construit (${r.seconds ?? '?'} s) : ${st.objects} objet(s), ${st.triangles} triangles, ${st.vertices} sommets, ${st.materials} materiau(x), dimensions ${st.size.join(' × ')} (unites Blender, Z vers le haut). `
              + `Fichier : _models/${name}.glb. ${r.rig ? `Squelette : ${r.rig.bones.length} os (${r.rig.bones.map((b) => b.name).join(', ')}). ` : "Pas de squelette (appelle rig() ou declare une animation pour en construire un : necessaire pour animer le modele dans Roblox). "}${anims.length ? `Animations (un FBX chacune) : ${anims.join(', ')}. ` : 'Aucune animation. '}`
              + `Voici ${3} rendus (3/4, face, cote)${strips.length ? ` puis ${strips.length} planche(s) de 4 instants (${(r.strips ?? []).join(', ')}), de gauche a droite dans le temps` : ''} : verifie les proportions, la symetrie, les parties manquantes ou flottantes${strips.length ? ' et que le mouvement est le bon' : ''}${still.length ? `. ATTENTION : aucun mouvement visible dans ${still.map((x) => `« ${x} »`).join(', ')} (les cles ne changent rien de visible : verifie les objets animes, les valeurs et le pivot)` : ''}${r.warnings?.length ? `. ATTENTION : ${r.warnings.join(' ; ')}` : ''}, puis corrige le script ou montre le modele avec un bloc rpm-model.` },
            ...images,
          ],
        }
      } finally { rmSync(work, { recursive: true, force: true }) }
    }),
  }
  return [modelBuild]
}
