// Faux RoGit pour les tests : des depots en memoire. Une « place » exportee est `<roblox!rogit <depot> <branche> <contenu du dernier commit>` ;
// un commit garde le contenu du fichier tel quel.
import { readFileSync, writeFileSync } from 'node:fs'
import type { MergeOutcome, Rogit } from '../src/rogit.ts'

export function fakeRogit(o: { installed?: boolean } = {}) {
  const repos = new Map<string, Map<string, { hash: string; data: string }[]>>()
  const log: string[] = []
  const state: { merge: MergeOutcome | null; commitFails: string | null } = { merge: null, commitFails: null }
  const ignores = new Map<string, string>()
  let n = 0
  const hash = () => `${String(++n).padStart(4, '0')}abcdef0123456789`
  const repo = (name: string) => { const r = repos.get(name); if (!r) throw new Error(`depot inconnu : ${name}`); return r }
  const head = (r: string, b: string) => { const c = repo(r).get(b); if (!c) throw new Error(`branche inconnue : ${b}`); return c[c.length - 1] }
  const rogit: Rogit = {
    bin: o.installed === false ? null : 'rogit',
    async repos() { return [...repos.keys()] },
    async init(name, place) {
      log.push(`init ${name}`)
      const data = readFileSync(place, 'latin1')
      const stamped = data.endsWith(' +ids') ? data : `${data} +ids` // les RoGitId sont poses dans le fichier
      writeFileSync(place, stamped, 'latin1')
      const h = hash(); repos.set(name, new Map([['main', [{ hash: h, data: stamped }]]])); return { commit: h }
    },
    async drop(name) { log.push(`drop ${name}`); repos.delete(name); ignores.delete(name) },
    async writeIgnore(name, text) { log.push(`ignore ${name}`); ignores.set(name, text) },
    async branches(name) { return [...repo(name).entries()].map(([b, c]) => ({ name: b, commit: c[c.length - 1]?.hash ?? null })) },
    async ensureBranch(name, branch, from) {
      if (repo(name).has(branch)) return { created: false }
      log.push(`branch ${name} ${branch}`); repo(name).set(branch, [...repo(name).get(from)!]); return { created: true }
    },
    async exportPlace(name, rev, out) { log.push(`export ${name} ${rev}`); writeFileSync(out, `<roblox!rogit ${name} ${rev} ${head(name, rev).data}`, 'latin1'); return { commit: head(name, rev).hash, objects: 1, warnings: [] } },
    async commit(name, branch, place, message) {
      if (state.commitFails) throw new Error(state.commitFails)
      const data = readFileSync(place, 'latin1')
      log.push(`commit ${name} ${branch} ${data}`)
      const list = repo(name).get(branch)!
      if (list[list.length - 1].data === data) return { commit: list[list.length - 1].hash, created: false, summary: null }
      const h = hash(); list.push({ hash: h, data }); void message
      return { commit: h, created: true, summary: { added: 2, removed: 0, moved: 0, properties: 0, tags: 0 } }
    },
    async log(name, rev, max = 10) { return [...repo(name).get(rev)!].reverse().slice(0, max).map((c) => ({ commit: c.hash, message: `m ${c.data}`, author: 'x', time: 0 })) },
    async diff() { return { added: 1, removed: 0, moved: 0, properties: 0, tags: 0 } },
    async merge(name, into, from, resolutions) {
      log.push(`merge ${name} ${from}->${into} ${JSON.stringify(resolutions)}`)
      if (state.merge) return state.merge
      // fusion sans conflit : `into` recoit les commits de `from` qu'elle n'a pas
      const target = repo(name).get(into)!
      const known = new Set(target.map((c) => c.hash))
      target.push(...repo(name).get(from)!.filter((c) => !known.has(c.hash)))
      return { status: 'merged', commit: head(name, from).hash, summary: { added: 1, removed: 0, moved: 0, properties: 0, tags: 0 } }
    },
  }
  return { rogit, repos, ignores, log, state }
}
