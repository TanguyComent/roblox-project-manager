// Tache « place.build » : construction de DEVELOP (voir host/src/place-build.ts). Pour chaque emplacement demande, dans la copie de reference du
// projet (branche principale a jour, projet verrouille le temps de la construction) :
//   1. compilation : « npm run build -- <emplacement> » (template multi-places roblox-ts), « npm run build » sans emplacement ; rien si le depot n'a
//      pas de script « build » (projet Luau) ;
//   2. « rojo build <fichier projet> » : une place qui ne contient que le code ;
//   3. envoi au Host (code + fichier projet), qui l'assemble avec la 3D de RoGit main et publie le resultat sur DEVELOP.
// Le contenu de la tache peut viser une autre branche (`branch`, la branche « balancing ») et une autre place que DEVELOP (`target`, choisie et verifiee par
// le Host, qui publie) : la branche construite est renvoyee avec le code, le Host refuse un code d'une autre branche que celle demandee.
// Avec `check` (un commit), la tache compile seulement, sans rien publier.
// Un emplacement qui echoue n'empeche pas les suivants ; la tache echoue si aucun n'a ete publie.
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDependencies } from './compile.ts'
import type { Git } from './git.ts'
import { JobCancelled, type JobContext, type JobHandler } from './jobs.ts'
import { npmScript, runNpm, scriptEnv } from './scripts.ts'

/** Ce que le Host repond a l'envoi du code d'un emplacement. */
export interface BuildReply { ok: boolean; message?: string; error?: string; version?: string | null }
export type BuildUpload = (b: { slot: string | null; commit: string; branch: string | null; projectJson: string; code: Buffer }) => Promise<BuildReply>

export interface PlaceBuildOptions {
  git: Pick<Git, 'withReference'>
  /** Compilation d'un emplacement (remplacable en test). */
  compile?: (dir: string, slot: string | null, ctx: Pick<JobContext, 'signal' | 'event'>) => Promise<void>
  /** « rojo build » (remplacable en test) : ecrit la place `out`. */
  rojoBuild?: (dir: string, project: string, out: string, ctx: Pick<JobContext, 'signal'>) => Promise<void>
  /** Envoi au Host (par defaut : ctx.placesApi.developBuild). */
  upload?: (ctx: JobContext) => BuildUpload | undefined
}

const SLOT = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Fichier projet Rojo d'un emplacement (le meme chemin que le Host : places/<nom>/<nom>.project.json, default.project.json sans emplacement). */
export const rojoProjectFile = (slot: string | null) => (slot ? `places/${slot}/${slot}.project.json` : 'default.project.json')

async function defaultCompile(dir: string, slot: string | null, ctx: Pick<JobContext, 'signal' | 'event'>) {
  if (!npmScript(dir, 'build')) { ctx.event('info', 'Pas de script npm « build » : pas de compilation (code Luau construit tel quel).'); return }
  await ensureDependencies(dir, ctx)
  ctx.event('info', `Compilation : npm run build${slot ? ` -- ${slot}` : ''}…`)
  await runNpm(dir, slot ? ['run', 'build', '--', slot] : ['run', 'build'], ctx, 900_000)
}

async function defaultRojoBuild(dir: string, project: string, out: string, ctx: Pick<JobContext, 'signal'>) {
  // « rojo » du PATH : aftman / rokit choisissent la version du projet d'apres le dossier
  const env = await scriptEnv()
  await new Promise<void>((resolve, reject) => {
    execFile('rojo', ['build', project, '-o', out], { cwd: dir, env, signal: ctx.signal, timeout: 300_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve()
      if (ctx.signal.aborted) return reject(new JobCancelled())
      const why = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'rojo est introuvable sur cette machine' : String(stderr || stdout).trim().slice(-600) || err.message
      reject(new Error(`rojo build a echoue : ${why}`))
    })
  })
}

export function placeBuildHandlers(o: PlaceBuildOptions): Record<string, JobHandler> {
  const compile = o.compile ?? defaultCompile
  const rojoBuild = o.rojoBuild ?? defaultRojoBuild
  return {
    async 'place.build'(ctx) {
      const p = (ctx.payload ?? {}) as { project?: unknown; url?: unknown; slots?: unknown; reason?: unknown; check?: unknown; branch?: unknown; target?: unknown }
      if (typeof p.project !== 'string' || !PROJECT.test(p.project)) throw new Error('Nom de projet invalide.')
      if (typeof p.url !== 'string') throw new Error('Adresse du depot manquante.')
      if (!Array.isArray(p.slots) || !p.slots.length || p.slots.some((s) => typeof s !== 'string' || (s !== '' && !SLOT.test(s)))) throw new Error('Emplacements invalides.')
      if (p.branch !== undefined && (typeof p.branch !== 'string' || !BRANCH.test(p.branch))) throw new Error('Nom de branche invalide.')
      const branch = p.branch ?? null
      // place visee : son nom ne sert qu'aux messages (le Host sait ou publier)
      const label = (p.target as { label?: unknown } | undefined)?.label
      const dest = typeof label === 'string' && label ? label.slice(0, 60) : 'DEVELOP'
      const slots = (p.slots as string[]).map((s) => s || null)
      if (p.check !== undefined) {
        // seulement compiler ce commit de la branche (avant d'envoyer le balancing sur la branche principale) : ni rojo build ni publication
        if (typeof p.check !== 'string' || !/^[0-9a-f]{40}$/.test(p.check)) throw new Error('Commit a verifier invalide.')
        const want = p.check
        await o.git.withReference(p.project, p.url, ctx, async ({ path, commit }) => {
          if (commit !== want) throw new Error('La branche a change depuis la demande : relance la verification.')
          for (const slot of slots) {
            if (ctx.signal.aborted) throw new JobCancelled()
            ctx.event('info', `${slot ?? 'Le jeu'} : compilation de ${branch ?? 'la branche principale'}@${commit.slice(0, 8)}…`)
            await compile(path, slot, ctx)
          }
        }, null, branch)
        return { checked: want }
      }
      const upload = o.upload ? o.upload(ctx) : ctx.placesApi?.developBuild?.bind(ctx.placesApi)
      if (!upload) throw new Error("Ce Worker ne sait pas envoyer le code au Host.")
      if (typeof p.reason === 'string') ctx.event('info', p.reason.slice(0, 200))

      const results: { slot: string | null; ok: boolean; message: string }[] = []
      for (const slot of slots) {
        const name = slot ?? dest
        if (ctx.signal.aborted) throw new JobCancelled()
        const tmp = mkdtempSync(join(tmpdir(), 'rpm-build-'))
        try {
          // le projet reste verrouille pendant la compilation et le build : la copie de reference ne bouge pas en cours de route
          const built = await o.git.withReference(p.project, p.url, ctx, async ({ path, defaultBranch, commit }) => {
            const project = rojoProjectFile(slot)
            if (!existsSync(join(path, project))) throw new Error(`${project} introuvable sur ${branch ?? defaultBranch}`)
            ctx.event('info', `${name} : construction du code de ${branch ?? defaultBranch}@${commit.slice(0, 8)}…`)
            await compile(path, slot, ctx)
            const out = join(tmp, 'code.rbxl')
            ctx.event('info', `${name} : rojo build ${project}…`)
            await rojoBuild(path, project, out, ctx)
            return { commit, projectJson: readFileSync(join(path, project), 'utf8'), code: readFileSync(out) }
          }, null, branch)
          ctx.event('info', `${name} : code construit (${Math.round(built.code.length / 1024)} Ko) ; assemblage avec la 3D et publication sur ${dest} par le Host…`)
          const r = await upload({ slot, branch, ...built })
          const message = r.ok ? r.message ?? `${dest} publiee.` : r.error ?? 'refuse par le Host'
          ctx.event(r.ok ? 'info' : 'error', `${name} : ${message}`)
          results.push({ slot, ok: r.ok, message })
        } catch (e) {
          if (e instanceof JobCancelled || ctx.signal.aborted) throw new JobCancelled()
          const message = e instanceof Error ? e.message.slice(0, 1000) : 'erreur'
          ctx.event('error', `${name} : ${message}`)
          results.push({ slot, ok: false, message })
        } finally { rmSync(tmp, { recursive: true, force: true }) }
      }
      const failed = results.filter((r) => !r.ok)
      if (failed.length === results.length) throw new Error(`Aucune place ${dest} construite : ${failed.map((r) => `${r.slot ?? dest} : ${r.message}`).join(' | ')}`.slice(0, 2000))
      return { built: results.filter((r) => r.ok).map((r) => r.slot ?? dest), failed: failed.map((r) => ({ slot: r.slot ?? dest, error: r.message })) }
    },
  }
}
