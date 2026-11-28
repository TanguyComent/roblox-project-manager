// Outil de l'IA d'un chat pour creer des modeles 3D (voir tools.ts) :
//   model_build  ecrit un script Blender (Python), le fait executer (sans fenetre), recoit statistiques et TROIS RENDUS (l'IA voit son modele), et garde le GLB dans l'atelier.
// Le modele n'est montre a l'utilisateur (et range dans sa bibliotheque de modeles) que si la reponse contient un bloc ```rpm-model```.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VIEWS, buildModel, resolveBlender, type BuildResult } from './blender.ts'
import type { JobContext } from './jobs.ts'
import { MAX_GLB_BYTES, isSlug, saveModel, type ModelMeta } from './models.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const MAX_BUILDS_PER_TURN = 8
export const MAX_SCRIPT_CHARS = 60_000

export interface ModelToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  /** Dossier de l'atelier de ce chat. */
  atelier: string
  /** Remplacable en test. */
  build?: (o: { script: string; dir: string; signal: AbortSignal }) => Promise<BuildResult>
  blender?: () => Promise<string | null>
}

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, n) : '')

export function modelTools(s: ModelToolsState): ToolDef[] {
  let builds = 0
  let chain: Promise<unknown> = Promise.resolve() // un seul Blender a la fois
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p }
  let blenderPath: Promise<string | null> | null = null
  const blender = () => (blenderPath ??= (s.blender ?? resolveBlender)())

  const modelBuild: ToolDef = {
    name: 'model_build',
    description: "Construit un modele 3D avec Blender a partir d'un script Python (bpy), l'exporte en GLB dans l'atelier (_models/<name>.glb) et te renvoie les statistiques et TROIS RENDUS (3/4, face, cote) : regarde-les vraiment et corrige le script tant que le modele n'est pas bon. "
      + "Le script ne fait que CONSTRUIRE la geometrie (primitives bpy.ops.mesh.*, bmesh, mathutils, math, materiaux simples) : pas d'import de fichiers, pas d'export, pas de reseau, pas d'autres modules ; il est analyse avant d'etre execute. "
      + "ANIMATIONS : dans le script, `animation(nom, fps=24, interpolation='BEZIER')` (fournie, sans import) declare une animation ; `a.key(objet, image, location=(x,y,z), rotation=(degres x,y,z), scale=(x,y,z))` y ajoute une cle sur un objet (animation par PARTIES : chaque piece mobile est un objet). Plusieurs animations nommees possibles (Idle, Marche, Attaque...), 12 au plus, 60 s au plus. Tu recois une planche de 4 instants par animation (les quatre premieres) : verifie le mouvement. "
      + "Ne cree ni camera, ni lumiere : le rendu s'en charge. Garde un nombre de triangles raisonnable (moins de 20 000 pour un objet de jeu Roblox). `name` : identifiant court (minuscules, chiffres, tirets), reutilise-le pour REMPLACER une version. "
      + "Pour MONTRER le modele a l'utilisateur et l'ajouter a sa bibliotheque, termine ta reponse par un bloc ```rpm-model {\"file\": \"_models/<name>.glb\", \"title\": \"...\"}```.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Identifiant court : minuscules, chiffres et tirets (ex. epee-acier).' },
        title: { type: 'string', description: "Titre lisible (ex. « Epee en acier »)." },
        description: { type: 'string', description: 'Une phrase : ce que represente le modele.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Mots-cles (5 au plus), francais et anglais.' },
        script: { type: 'string', description: 'Script Python Blender (bpy) qui construit le modele dans une scene vide.' },
      },
      required: ['name', 'script'],
    },
    run: (args, signal) => serial(async (): Promise<ToolResult> => {
      const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
      if (!isSlug(name)) return text("Nom invalide : minuscules, chiffres et tirets, 40 caracteres au plus (ex. epee-acier).", true)
      const script = typeof args.script === 'string' ? args.script : ''
      if (!script.trim()) return text('Script vide.', true)
      if (script.length > MAX_SCRIPT_CHARS) return text(`Script trop long (${MAX_SCRIPT_CHARS} caracteres au plus) : simplifie-le.`, true)
      if (builds >= MAX_BUILDS_PER_TURN) return text(`Limite atteinte : ${MAX_BUILDS_PER_TURN} constructions par reponse. Montre le meilleur modele obtenu avec un bloc rpm-model.`, true)
      const exe = await blender()
      if (!exe) return text("Blender n'est pas installe sur ce Worker : impossible de construire un modele 3D ici.", true)
      builds++
      const work = mkdtempSync(join(tmpdir(), 'rpm-model-'))
      try {
        s.ctx.event('info', `Construction du modele « ${name} » dans Blender…`)
        const r = await (s.build ?? ((o) => buildModel({ blender: exe, ...o })))({ script, dir: work, signal })
        if (signal.aborted) return text('Annule.', true)
        if (!r.ok || !r.stats) return text(`Construction impossible :\n${r.error ?? 'erreur inconnue'}\n\nCorrige le script (le modele precedent, s'il existe, est inchange).`, true)
        const glb = readFileSync(join(work, r.files.glb ?? 'model.glb'))
        if (glb.length > MAX_GLB_BYTES) return text(`Modele trop gros (${Math.round(glb.length / 1048576)} Mo, ${Math.round(MAX_GLB_BYTES / 1048576)} Mo au plus) : simplifie la geometrie.`, true)
        const meta: ModelMeta = {
          slug: name, title: str(args.title, 60) || name, description: str(args.description, 300),
          tags: (Array.isArray(args.tags) ? args.tags : []).map((t) => str(t, 30)).filter(Boolean).slice(0, 8), stats: r.stats, blender: r.blender,
        }
        const iso = r.files.iso ? readFileSync(join(work, r.files.iso)) : null
        meta.animations = r.animations ?? []
        saveModel(s.atelier, meta, glb, iso)
        const st = r.stats
        const strips = Object.keys(r.files).filter((k) => /^anim_\d+$/.test(k)).sort()
        const images = [...VIEWS, ...strips].flatMap((v) => (r.files[v] ? [{ type: 'image' as const, data: readFileSync(join(work, r.files[v])).toString('base64'), mimeType: 'image/png' }] : []))
        const anims = (r.animations ?? []).map((a) => `${a.name} (${a.duration} s)`)
        const still = Object.entries(r.motion ?? {}).filter(([, v]) => v < 0.0005).map(([k]) => k)
        return {
          content: [
            { type: 'text', text: `Modele « ${name} » construit (${r.seconds ?? '?'} s) : ${st.objects} objet(s), ${st.triangles} triangles, ${st.vertices} sommets, ${st.materials} materiau(x), dimensions ${st.size.join(' × ')} (unites Blender, Z vers le haut). `
              + `Fichier : _models/${name}.glb. ${anims.length ? `Animations : ${anims.join(', ')}. ` : "Aucune animation (utilise animation(...) pour en ajouter si on t'en demande). "}`
              + `Voici ${3} rendus (3/4, face, cote)${strips.length ? ` puis ${strips.length} planche(s) de 4 instants (${(r.strips ?? []).join(', ')}), de gauche a droite dans le temps` : ''} : verifie les proportions, la symetrie, les parties manquantes ou flottantes${strips.length ? ' et que le mouvement est le bon' : ''}${still.length ? `. ATTENTION : aucun mouvement visible dans ${still.map((x) => `« ${x} »`).join(', ')} (les cles ne changent rien de visible : verifie les objets animes, les valeurs et le pivot)` : ''}, puis corrige le script ou montre le modele avec un bloc rpm-model.` },
            ...images,
          ],
        }
      } finally { rmSync(work, { recursive: true, force: true }) }
    }),
  }
  return [modelBuild]
}
