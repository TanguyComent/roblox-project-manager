// Lancement : double-clic sur start.vbs / start.cmd / start.command (ou `npm start`). Ouvre l'interface locale ; le jumelage est dans .env.
// Options : --no-open (ne pas ouvrir le navigateur : utilise par le demarrage automatique).
import { spawn } from 'node:child_process'
import { hostname, platform, arch } from 'node:os'
import { createAgent } from './agent.ts'
import { createAutostart } from './autostart.ts'
import { uiPort } from './config.ts'
import { fileLog, installSafetyNet } from './log-file.ts'
import { createUi } from './ui.ts'

const VERSION = '0.2.0'
const noOpen = process.argv.includes('--no-open')
const port = uiPort()
const address = `http://127.0.0.1:${port}/`

function openBrowser(url: string) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref() } catch { /* pas de navigateur : l'adresse est affichee */ }
}

const toFile = fileLog()
const agent = createAgent({
  version: VERSION,
  info: { hostname: hostname(), platform: platform(), arch: arch(), node: process.version },
  echo: (line) => { console.log(`[worker] ${line}`); toFile(line) },
})
installSafetyNet((m) => agent.log(m))

let shuttingDown = false
const quit = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await agent.stop()
  process.exit(0)
}

const server = createUi({ agent, autostart: createAutostart(), port, quit })
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') {
    // Deja lance : on montre simplement l'interface existante.
    console.log(`Le Worker tourne deja : ${address}`)
    if (!noOpen) openBrowser(address)
    process.exit(0)
  }
  console.error(e)
  process.exit(1)
})
server.listen(port, '127.0.0.1', () => {
  console.log(`Interface du Worker : ${address}`)
  agent.log(`Worker ${VERSION} demarre (processus ${process.pid}, Node ${process.version})`)
  // absente du journal : le processus a ete tue de l'exterieur (ou la machine s'est eteinte)
  process.on('exit', (code) => agent.log(`Worker arrete (code ${code})`))
  agent.start()
  void agent.rescan()
  void agent.cleanup()
  void agent.cleanupCompilers()
  setInterval(() => void agent.cleanup(), 6 * 3600_000).unref() // dossiers de travail inutilises depuis plus de 3 jours
  setInterval(() => void agent.rescan(), 10 * 60_000).unref() // un outil installe plus tard apparait sans relancer
  if (!noOpen) openBrowser(address)
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void quit())
