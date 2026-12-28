import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { JobContext } from '../src/jobs.ts'
import { placeBuildHandlers, type BuildUpload } from '../src/place-build.ts'

// Copie de reference simulee : un dossier avec places/<nom>/<nom>.project.json
function setup(o: { slots?: string[]; failSlot?: string; hostRefuses?: string; commit?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-build-test-'))
  for (const s of o.slots ?? ['lobby', 'game']) { mkdirSync(join(dir, 'places', s), { recursive: true }); writeFileSync(join(dir, 'places', s, `${s}.project.json`), `{"name":"${s}"}`) }
  const log: string[] = []
  const events: string[] = []
  const uploads: Parameters<BuildUpload>[0][] = []
  let locked = 0
  const handlers = placeBuildHandlers({
    git: {
      async withReference(project, url, _ctx, fn, _token, branch) {
        log.push(`ref ${project} ${url}${branch ? ` ${branch}` : ''}`)
        locked++
        try { return await fn({ path: dir, defaultBranch: 'main', commit: o.commit ?? '0123456789abcdef' }) } finally { locked-- }
      },
    },
    async compile(_d, slot) { log.push(`compile ${slot}`); if (slot === o.failSlot) throw new Error('Found 3 errors.') },
    async rojoBuild(_d, project, out) { assert.equal(locked, 1, 'rojo build pendant que le projet est verrouille'); log.push(`rojo ${project}`); writeFileSync(out, `code ${project}`) },
    upload: () => async (b) => {
      uploads.push(b)
      if (o.hostRefuses && b.slot === o.hostRefuses) throw new Error('Publication de DEVELOP impossible : Server is busy')
      return { ok: true, message: `DEVELOP (${b.slot}) publiee (version 7)`, version: '7' }
    },
  })
  const ctx = (payload: unknown): JobContext => ({ jobId: 1, payload, signal: new AbortController().signal, event: (_l, t) => { events.push(t) } })
  const run = (payload: unknown) => handlers['place.build'](ctx(payload))
  return { dir, log, events, uploads, run, done: () => rmSync(dir, { recursive: true, force: true }) }
}
const payload = (slots: string[]) => ({ projectId: 1, project: 'p1-jeu', url: 'https://github.com/acme/jeu.git', slots, reason: 'test' })

test('place.build : chaque emplacement est compile, construit par Rojo et envoye au Host avec son fichier projet', async () => {
  const t = setup()
  try {
    const r = await t.run(payload(['lobby', 'game']))
    assert.deepEqual(r, { built: ['lobby', 'game'], failed: [] })
    assert.deepEqual(t.log, ['ref p1-jeu https://github.com/acme/jeu.git', 'compile lobby', 'rojo places/lobby/lobby.project.json', 'ref p1-jeu https://github.com/acme/jeu.git', 'compile game', 'rojo places/game/game.project.json'])
    assert.deepEqual(t.uploads.map((u) => [u.slot, u.commit, u.projectJson, u.code.toString()]), [
      ['lobby', '0123456789abcdef', '{"name":"lobby"}', 'code places/lobby/lobby.project.json'],
      ['game', '0123456789abcdef', '{"name":"game"}', 'code places/game/game.project.json'],
    ])
    assert.ok(t.events.some((e) => /lobby : DEVELOP \(lobby\) publiee/.test(e)))
  } finally { t.done() }
})

test('place.build : un emplacement en echec (compilation, Host) n\'empeche pas les autres ; tout en echec = tache en echec', async () => {
  let t = setup({ failSlot: 'lobby' })
  try {
    const r = await t.run(payload(['lobby', 'game']))
    assert.deepEqual(r, { built: ['game'], failed: [{ slot: 'lobby', error: 'Found 3 errors.' }] })
    assert.deepEqual(t.uploads.map((u) => u.slot), ['game'], 'un code qui ne compile pas n\'est pas envoye')
  } finally { t.done() }
  t = setup({ hostRefuses: 'game', slots: ['game'] })
  try {
    await assert.rejects(t.run(payload(['game'])), /Aucune place DEVELOP construite : game : Publication de DEVELOP impossible/)
  } finally { t.done() }
})

test('place.build : sans emplacement, default.project.json ; fichier projet absent ou contenu invalide refuses', async () => {
  const t = setup({ slots: [] })
  try {
    writeFileSync(join(t.dir, 'default.project.json'), '{"name":"jeu"}')
    assert.deepEqual(await t.run(payload([''])), { built: ['DEVELOP'], failed: [] })
    assert.equal(t.uploads[0].slot, null)
    await assert.rejects(t.run(payload(['lobby'])), /places\/lobby\/lobby\.project\.json introuvable sur main/)
    await assert.rejects(t.run(payload(['../x'])), /Emplacements invalides/)
    await assert.rejects(t.run({ ...payload(['']), project: '../x' }), /Nom de projet invalide/)
  } finally { t.done() }
})

test('place.build : une autre branche et une autre place (balancing) ; la branche construite est renvoyee au Host', async () => {
  const t = setup()
  try {
    const target = { label: 'Bench 1', experienceId: 3, places: { lobby: 12 } }
    assert.deepEqual(await t.run({ ...payload(['lobby']), branch: 'balancing', target }), { built: ['lobby'], failed: [] })
    assert.equal(t.uploads[0].branch, 'balancing')
    assert.deepEqual(t.log[0], 'ref p1-jeu https://github.com/acme/jeu.git balancing')
    assert.ok(t.events.some((e) => /code de balancing@01234567/.test(e)) && t.events.some((e) => /publication sur Bench 1/.test(e)))
    await assert.rejects(t.run({ ...payload(['absent']), branch: 'balancing', target }), /Aucune place Bench 1 construite : absent : .* introuvable sur balancing/)
    for (const branch of ['--upload-pack=x', '../x', 3]) await assert.rejects(t.run({ ...payload(['lobby']), branch }), /Nom de branche invalide/)
  } finally { t.done() }
})

test('place.build : verification seule (check) : compile tous les emplacements au commit demande, sans rien construire ni envoyer', async () => {
  const check = '0123456789abcdef0123456789abcdef01234567'
  let t = setup({ commit: check })
  try {
    assert.deepEqual(await t.run({ ...payload(['lobby', 'game']), branch: 'balancing', check }), { checked: check })
    assert.deepEqual(t.log, ['ref p1-jeu https://github.com/acme/jeu.git balancing', 'compile lobby', 'compile game'])
    assert.equal(t.uploads.length, 0)
    await assert.rejects(t.run({ ...payload(['lobby']), branch: 'balancing', check: 'f'.repeat(40) }), /La branche a change/)
    await assert.rejects(t.run({ ...payload(['lobby']), check: 'main' }), /Commit a verifier invalide/)
  } finally { t.done() }
  t = setup({ commit: check, failSlot: 'game' })
  try { await assert.rejects(t.run({ ...payload(['lobby', 'game']), branch: 'balancing', check }), /Found 3 errors/) } finally { t.done() }
})
