// Journal du Worker dans un fichier (worker/worker.log, ignore par git) : sans fenetre, rien d'autre ne garde la trace d'un arret.
// Filet de securite : une promesse rejetee que personne n'attend est notee, et le Worker continue (par defaut, Node arrete le processus).
import { appendFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_DIR } from './config.ts'

export const LOG_PATH = join(WORKER_DIR, 'worker.log')
const MAX_BYTES = 2 * 1024 * 1024

/** Ajoute des lignes datees a `path` ; au-dela de `maxBytes`, le fichier devient <nom>.1.log (un seul ancien garde). N'echoue jamais. */
export function fileLog(path = LOG_PATH, maxBytes = MAX_BYTES): (line: string) => void {
  return (line) => {
    try {
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
      if (size > maxBytes) { try { renameSync(path, path.replace(/(\.log)?$/, '.1.log')) } catch { /* fichier ouvert ailleurs : on continue dans le meme */ } }
      // ecriture synchrone : la derniere ligne avant un arret brutal doit etre sur le disque
      appendFileSync(path, `${new Date().toLocaleDateString('sv-SE')} ${line}\n`, { mode: 0o600 })
    } catch { /* disque plein, droits : le journal ne doit jamais arreter le Worker */ }
  }
}

const detail = (e: unknown) => (e instanceof Error ? e.stack ?? e.message : String(e))

/** `log` recoit les erreurs oubliees (le Worker continue) et les erreurs fatales (il s'arrete quand meme : son etat n'est plus sur). */
export function installSafetyNet(log: (message: string) => void) {
  process.on('unhandledRejection', (e) => log(`ERREUR OUBLIEE (le Worker continue) : ${detail(e)}`))
  process.on('uncaughtExceptionMonitor', (e) => log(`ERREUR FATALE (le Worker s'arrete) : ${detail(e)}`))
}
