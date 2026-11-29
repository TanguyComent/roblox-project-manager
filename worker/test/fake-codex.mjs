// Faux CLI `codex` : `exec --json ... -` (prompt sur stdin). FAKE_CODEX_MODE : ok (defaut) | none (aucune image) | fail | hang | big | noid
// Ecrit l'image dans $CODEX_HOME/generated_images/<fil>/ comme le vrai Codex ; FAKE_CODEX_LOG : journal JSON des appels.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0) }
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const prompt = Buffer.concat(chunks).toString('utf8')
if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, prompt, cwd: process.cwd() }) + '\n')
const mode = process.env.FAKE_CODEX_MODE ?? 'ok'
const thread = `01a2${Math.random().toString(16).slice(2, 10)}-0000-7000-8000-000000000001`
if (mode !== 'noid') console.log(JSON.stringify({ type: 'thread.started', thread_id: thread }))
console.log(JSON.stringify({ type: 'turn.started' }))
if (mode === 'hang') setInterval(() => {}, 1000)
else if (mode === 'fail') {
  console.log(JSON.stringify({ type: 'error', message: 'usage limit reached' }))
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }))
  process.exit(1)
} else {
  if (mode !== 'none') {
    const dir = join(process.env.CODEX_HOME, 'generated_images', mode === 'noid' ? 'orphan' : thread)
    mkdirSync(dir, { recursive: true })
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 8, 0, 0, 0, 6, 8, 6, 0, 0, 0]), Buffer.alloc(mode === 'big' ? 20 * 1024 * 1024 : 40, 7)])
    writeFileSync(join(dir, 'exec-test.png'), png)
  }
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: mode === 'none' ? 'The built-in image_gen tool is not available.' : 'Generated one image.' } }))
  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }))
}
