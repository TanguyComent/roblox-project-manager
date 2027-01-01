// Faux CLI `claude` pour l'atelier de visuels. FAKE_ART_MODE : ok (defaut) | same (premier essai : briefs tous pareils ; corrige ensuite) | stubborn (ne corrige jamais) | none (n'ecrit rien)
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const prompt = Buffer.concat(chunks).toString('utf8')
const cwd = process.cwd()
const ls = (d) => (existsSync(join(cwd, d)) ? readdirSync(join(cwd, d)) : [])
const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'))
appendFileSync(process.env.FAKE_ART_LOG, JSON.stringify({ args, cwd, prompt, settings, refs: ls('refs'), elements: ls('elements'), images: ls('images'), root: ls('.'), context: existsSync(join(cwd, 'context.md')) ? readFileSync(join(cwd, 'context.md'), 'utf8') : '' }) + '\n')
const mode = process.env.FAKE_ART_MODE ?? 'ok'
const retry = args.includes('--resume')
const AXES = JSON.parse(process.env.FAKE_ART_AXES)
// pas differents par axe : deux briefs n'ont presque jamais les memes valeurs
const brief = (n, same) => ({ n, title: `Idee ${n}`, fantasy: same ? 'riche' : ['riche', 'fort', 'libre'][n % 3], pattern: same ? 'contraste' : `p${n % 5}`, subject: same ? 'coffre' : `sujet ${n}`, axes: Object.fromEntries(AXES.map((a, k) => [a.id, a.values[same ? 0 : (n * (1 + (k % 3)) + k * k) % a.values.length].id])), overlay: '', refs: [], prompt: same ? 'The same golden chest again and again in the middle of the picture.' : Array.from({ length: 14 }, (_, k) => `word${String.fromCharCode(97 + n)}${String.fromCharCode(97 + k)}x`).join(' ') })
const analysis = { summary: 's', fantasies: ['riche', 'fort', 'libre'].map((key) => ({ key, name: key, why: 'w' })), patterns: ['contraste', 'p0', 'p1', 'p2', 'p3', 'p4'].map((key) => ({ key, name: key, why: 'w', examples: [1] })) }
if (mode !== 'none') {
  if (/flags\.json/.test(prompt)) writeFileSync(join(cwd, 'flags.json'), JSON.stringify({ flags: [{ n: 2, reason: 'Trop proche de 1', brief: brief(20) }, { n: 99, reason: 'inconnue', brief: brief(21) }] }))
  else {
    const count = Number(/prepares (\d+)/.exec(prompt)?.[1] ?? process.env.FAKE_ART_COUNT)
    if (!/seed\./.test(prompt) && !retry) writeFileSync(join(cwd, 'analyse.json'), JSON.stringify(analysis))
    mkdirSync(join(cwd, 'briefs'), { recursive: true })
    const same = mode === 'stubborn' || (mode === 'same' && !retry)
    writeFileSync(join(cwd, 'briefs', '01.json'), JSON.stringify(Array.from({ length: count }, (_, k) => brief(k + 1, same))))
  }
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fini.', session_id: '11111111-2222-3333-4444-555555555555', total_cost_usd: 0.01, duration_ms: 5, num_turns: 2 }))
