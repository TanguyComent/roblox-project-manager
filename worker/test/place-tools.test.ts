import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { placeTools, type PlacesApi } from '../src/place-tools.ts'
import { createStudio, studioUrl, type Studio } from '../src/studio.ts'
import { describeCheck, developCheckCode, parseCheck } from '../src/develop.ts'

const LEASED = { placeId: '9100000003', universeId: '3828411582', label: 'Bench 1', source: 'rogit', status: 'published', branch: 'chat-5', branchCreated: true }

function setup(o: { open?: boolean; commit?: 'created' | 'same' | 'fails'; merge?: Record<string, unknown>; leaseStatus?: string; branchCreated?: boolean; publishFails?: boolean; studioFails?: boolean; alsoOpen?: number; orphans?: number; stuck?: number; sync?: { bridge: string; serveFails?: boolean; compileErrors?: string[]; serverVersion?: string }; develop?: { check?: string[]; save?: string; applyRefused?: string; openFails?: string } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-places-'))
  const calls: string[] = []
  const sent: unknown[] = []
  const api: PlacesApi = {
    async lease(slot) { calls.push(slot ? `lease ${slot}` : 'lease'); return { ...LEASED, branchCreated: o.branchCreated ?? true, status: o.leaseStatus ?? 'published' } },
    async release(state) {
      calls.push(`release ${state}`)
      const released = { label: 'Bench 1', placeId: '9100000003' }
      if (o.commit === 'fails') return { released, state: 'kept', published: false, rogit: { error: 'disque plein' }, error: 'Commit RoGit impossible : disque plein' }
      const rogit = { branch: 'chat-5', commit: 'abcdef0123456789', created: o.commit !== 'same', text: '2 ajouts' }
      return { released, state, rogit, ...(state === 'testing' ? (o.publishFails ? { published: false, error: 'Server is busy' } : { published: true, version: '12' }) : {}) }
    },
    async rogit(action, slot, resolutions) {
      calls.push(`rogit ${action}${slot ? ` ${slot}` : ''}`); sent.push(resolutions ?? null)
      if (action === 'status') return { repo: 'p1-lobby', branch: 'chat-5', exists: true, behind: 1, behindCommits: [{ commit: '1234567890', message: 'Pont' }], commits: [], diffFromMain: '3 ajouts' }
      return o.merge ?? { status: 'merged', branch: 'chat-5', commit: 'fedcba9876543210', text: '1 ajout' }
    },
    async developPropose(p) { calls.push(`propose ${p.title} ${p.slot ?? '-'}`); return { id: 7 } },
    async developApply(id) {
      calls.push(`apply ${id}`)
      if (o.develop?.applyRefused) throw new Error(o.develop.applyRefused)
      return { id, title: 'Pont', slot: null, script: 'workspace.Pont.Parent = workspace', placeId: '9100000001', universeId: '3828411582', robloxUserId: '42' }
    },
    async developDone(id, r) { calls.push(`done ${id} ${r.ok ? 'ok' : r.retry ? 'retry' : 'failed'}${r.version ? ` v${r.version}` : ''}`) },
  }
  const checks = [...(o.develop?.check ?? [])]
  let stuck = o.stuck ?? 0
  const studio: Studio = {
    async open(p, u, x) {
      calls.push(`studio open ${p} ${u}${x?.exclusive ? ' exclusive' : ''}`)
      if (x?.exclusive && o.develop?.openFails) throw new Error(o.develop.openFails)
      if (o.studioFails) throw new Error("Studio n'est pas pret apres 180 s."); return { instanceId: 'inst-1', alsoOpen: o.alsoOpen ?? 0, orphans: o.orphans ?? 0 } },
    // stuck : nombre de fermetures ou Studio reste ouvert (avant de se fermer)
    async close(p) { calls.push(`studio close ${p}`); if (stuck > 0) { stuck--; return { killed: 0, stillOpen: true } } return { killed: 1, stillOpen: false } },
    async luau(id, code) {
      if (code.includes("===== script de l'IA =====")) { calls.push(`luau ${id} develop`); return checks.shift() ?? '{"ok":true,"violations":[],"changed":3,"ms":12}' }
      calls.push(`luau ${id} ${/Invoke, bridge, "(\w+)"(?:, (\d+))?/.exec(code)!.slice(1).filter(Boolean).join(' ')}`); return o.sync?.bridge ?? '' },
    async save(id) { calls.push(`save ${id}`); const st = o.develop?.save ?? 'Saved'; return { status: st, version: st === 'Saved' ? 31 : null, message: '' } },
  }
  let open = o.open ?? true
  const sync = o.sync
  const places = placeTools({
    ctx: { signal: new AbortController().signal, event: () => {} }, api, studio, project: () => ({ open, dir: open ? dir : null }),
    ...(sync ? {
      openBranch: async () => { calls.push('open branch'); open = true; return dir },
      serve: async (d: string, project: string | null) => {
        calls.push(`serve ${d === dir ? 'branche' : d}${project ? ` ${project}` : ''}`)
        if (sync.serveFails) throw new Error("rojo serve s'est arrete (code 1) : projet invalide")
        return { port: 34999, project: project ?? 'default.project.json', version: sync.serverVersion ?? '7.7.1', stop: async () => { calls.push('serve stop') } }
      },
      rojoPluginVersion: '7.7.1',
      compile: async (d: string, slot: string) => {
        calls.push(`compile ${slot}`)
        return { errors: sync.compileErrors ?? [], stop: async () => { calls.push('compile stop') } }
      },
    } : {}),
  })
  const run = async (args: Record<string, unknown>) => { const r = await places.tools[0].run(args, new AbortController().signal); return { text: (r.content[0] as { text: string }).text, error: !!r.isError } }
  return { dir, calls, sent, run, places }
}

test('lease : branche RoGit du chat (creee depuis main ou existante), Studio ouvert sur la place (une seule fois)', async () => {
  const t = setup()
  const r = await t.run({ action: 'lease' })
  assert.match(r.text, /« Bench 1 » reservee, partie de ta nouvelle branche RoGit chat-5, creee depuis main/)
  assert.match(r.text, /La liberation commite la 3D de la place/)
  assert.match(r.text, /Studio est ouvert et PRET sur cette place/)
  assert.equal(t.places.instance(), 'inst-1')
  assert.deepEqual(t.calls, ['lease', 'studio open 9100000003 3828411582'])
  await t.run({ action: 'lease' })
  assert.equal(t.calls.filter((c) => c.startsWith('studio open')).length, 1, 'deja ouvert pendant ce tour')

  assert.match((await setup({ branchCreated: false }).run({ action: 'lease' })).text, /partie de ta branche RoGit chat-5 \(ta 3D, telle que commitee/)
  assert.match((await setup({ leaseStatus: 'resumed' }).run({ action: 'lease' })).text, /Tu reprends ta place en test/)
})

test('release : Studio ferme d\'office, puis place rendue ou mise en test (publiee)', async () => {
  const t = setup()
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release' })
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'studio close 9100000003', 'release available'], 'sauvegarde d office, avant tout')
  assert.match(r.text, /liberee : elle est de nouveau disponible\.\nPlace sauvegardee \(version 31\)\.\nStudio ferme[\s\S]*3D commitee dans RoGit sur ta branche chat-5 \(commit abcdef01 : 2 ajouts\)/)

  const u = setup()
  await u.run({ action: 'lease' })
  const r2 = await u.run({ action: 'release', test: true })
  assert.deepEqual(u.calls.slice(2), ['save inst-1', 'studio close 9100000003', 'release testing'])
  assert.match(r2.text, /mise en TEST : sa derniere sauvegarde est publiee \(version 12\)/)
  const v = setup({ publishFails: true })
  await v.run({ action: 'lease' })
  assert.match((await v.run({ action: 'release', test: true })).text, /publication a echoue : Server is busy/)
})

test('release : rien de nouveau a commiter ; commit RoGit impossible, la place reste au chat', async () => {
  const t = setup({ commit: 'same' })
  await t.run({ action: 'lease' })
  assert.match((await t.run({ action: 'release' })).text, /RoGit : rien de nouveau a commiter sur chat-5/)

  const u = setup({ commit: 'fails' })
  await u.run({ action: 'lease' })
  const r = await u.run({ action: 'release' })
  assert.equal(r.error, true)
  assert.match(r.text, /Commit RoGit impossible : disque plein\. Studio est ferme ; la place de test .* RESTE A TOI/)
  assert.equal(u.places.instance(), null, 'Studio est ferme')
})

test('fin de tour : une place encore en travail est liberee ; rien a faire sinon', async () => {
  const t = setup()
  await t.places.finish()
  assert.deepEqual(t.calls, [])
  await t.run({ action: 'lease' })
  await t.places.finish()
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'studio close 9100000003', 'release available'])
  await t.places.finish()
  assert.equal(t.calls.length, 5, 'deja liberee')
  // fin de tour : une sauvegarde impossible n'empeche pas la liberation (la place ne doit pas rester en travail)
  const busy = setup({ develop: { save: 'Busy' } })
  await busy.run({ action: 'lease' })
  await busy.places.finish()
  assert.deepEqual(busy.calls.slice(2), ['save inst-1', 'studio close 9100000003', 'release available'])

  const u = setup()
  await u.run({ action: 'lease' })
  await u.run({ action: 'release', test: true })
  await u.places.finish()
  assert.equal(u.calls.filter((c) => c.startsWith('release')).length, 1, 'une place en test n\'est pas rendue en fin de tour')
})

test('rogit_status et rogit_merge : etat de la branche, fusion, conflits rendus a l\'IA ; action inconnue', async () => {
  const t = setup()
  const st = await t.run({ action: 'rogit_status', place: 'lobby' })
  assert.match(st.text, /Branche RoGit chat-5 \(depot p1-lobby\)[\s\S]*Difference avec main : 3 ajouts[\s\S]*main \(DEVELOP\) a 1 commit\(s\)[\s\S]*- 12345678 Pont/)
  const m = await t.run({ action: 'rogit_merge', place: 'lobby', resolutions: { 'c-0123abcd': { pick: 'theirs' } } })
  assert.match(m.text, /DEVELOP \(main\) fusionne dans ta branche chat-5 : commit fedcba98 \(1 ajout\)/)
  assert.deepEqual(t.calls, ['rogit status lobby', 'rogit merge lobby'])
  assert.deepEqual(t.sent[1], { 'c-0123abcd': { pick: 'theirs' } })

  const c = setup({ merge: { status: 'conflicts', unknown: ['c-ffffffff'], conflicts: [{ id: 'c-0123abcd', kind: 'property', path: 'Workspace/Maison/Mur', class: 'Part', field: 'Color', base: { Color3: [1, 0, 0] }, ours: { Color3: [0, 1, 0] }, theirs: { Color3: [0, 0, 1] } }] } })
  const r = await c.run({ action: 'rogit_merge' })
  assert.equal(r.error, true)
  assert.match(r.text, /Fusion ANNULEE \(rien n'a change\) : 1 conflit\(s\)[\s\S]*Resolutions ignorees \(aucun conflit de ce nom\) : c-ffffffff[\s\S]*- c-0123abcd \[property\] Workspace\/Maison\/Mur \(Part\) · Color : base=\{"Color3":\[1,0,0\]\} · ours \(ta branche\)=\{"Color3":\[0,1,0\]\} · theirs \(DEVELOP\)=\{"Color3":\[0,0,1\]\}/)
  assert.match((await setup({ merge: { status: 'up-to-date', branch: 'chat-5', commit: 'x' } }).run({ action: 'rogit_merge' })).text, /deja tout ce que DEVELOP/)
  assert.equal((await t.run({ action: 'rogit_merge', place: '../x' })).error, true)
  assert.equal((await t.run({ action: 'autre' })).error, true)
})

test('lease : Studio jamais pret, la place est rendue ; un Studio deja ouvert sur la place est signale', async () => {
  const t = setup({ studioFails: true })
  const r = await t.run({ action: 'lease' })
  assert.equal(r.error, true)
  assert.match(r.text, /Reservation annulee : Studio n'est pas pret .* La place a ete rendue/)
  assert.deepEqual(t.calls, ['lease', 'studio open 9100000003 3828411582', 'release available'])
  assert.equal(t.places.instance(), null)
  await t.places.finish()
  assert.equal(t.calls.length, 3, 'rien a liberer en fin de tour')
  assert.match((await setup({ alsoOpen: 1 }).run({ action: 'lease' })).text, /1 autre\(s\) Studio ouvert\(s\) sur cette place, pas lance\(s\) par toi/)
  assert.match((await setup({ orphans: 1 }).run({ action: 'lease' })).text, /1 processus de Studio reste\(s\) ouvert\(s\) sur cette place depuis une reservation precedente : ferme\(s\)/)
})

test("release : l'instance n'est plus utilisable par les outils Studio", async () => {
  const t = setup()
  await t.run({ action: 'lease' })
  await t.run({ action: 'release' })
  assert.equal(t.places.instance(), null)
})

const CONNECTED = JSON.stringify({ bridge: 1, status: 'Connected', host: 'localhost', port: '34999', projectName: 'slay' })

test('sync : lease ouvre la branche si besoin, lance rojo serve et connecte Studio ; la liberation arrete le serveur', async () => {
  const t = setup({ open: false, sync: { bridge: CONNECTED } })
  const r = await t.run({ action: 'lease' })
  assert.deepEqual(t.calls, ['lease', 'studio open 9100000003 3828411582', 'open branch', 'serve branche', 'luau inst-1 connect 34999'])
  assert.match(r.text, /Rojo est CONNECTE : le code de ta branche \(default\.project\.json\)/)
  await t.run({ action: 'release' })
  assert.deepEqual(t.calls.slice(5), ['save inst-1', 'studio close 9100000003', 'serve stop', 'release available'])
})

test('sync : echecs signales sans annuler la reservation ; action sync pour relancer', async () => {
  const missing = setup({ sync: { bridge: 'ERR:bridge' } })
  const r = await missing.run({ action: 'lease' })
  assert.equal(r.error, false, 'la place reste a l\'agent')
  assert.match(r.text, /Sync Rojo impossible : le plugin Rojo de ce Studio n'a pas RpmBridge/)

  const notYet = setup({ sync: { bridge: JSON.stringify({ status: 'Error', port: '34999', error: 'Could not connect' }) } })
  assert.match((await notYet.run({ action: 'lease' })).text, /Sync Rojo NON connecte \(etat Error : Could not connect\)/)
  const again = await notYet.run({ action: 'sync' })
  assert.equal(again.error, true)
  assert.deepEqual(notYet.calls.filter((c) => c.startsWith('serve')), ['serve branche', 'serve stop', 'serve branche'], 'le serveur precedent est arrete avant d\'en relancer un')

  assert.match((await setup({ sync: { bridge: CONNECTED, serveFails: true } }).run({ action: 'lease' })).text, /Sync Rojo impossible : rojo serve s'est arrete/)
  assert.equal((await setup().run({ action: 'sync' })).error, true, 'sans place reservee')
})


test('emplacement : compilation de places/<emplacement> puis rojo serve de son projet', async () => {
  const t = setup({ sync: { bridge: CONNECTED } })
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(t.dir, 'places', 'lobby'), { recursive: true })
  const r = await t.run({ action: 'lease', place: 'lobby' })
  assert.deepEqual(t.calls, ['lease lobby', 'studio open 9100000003 3828411582', 'compile lobby', 'serve branche places/lobby/lobby.project.json', 'luau inst-1 connect 34999'])
  assert.match(r.text, /Rojo est CONNECTE : le code de ta branche \(places\/lobby\/lobby\.project\.json\)[\s\S]*Compilation sans erreur/)
  await t.run({ action: 'release' })
  assert.deepEqual(t.calls.slice(5), ['save inst-1', 'studio close 9100000003', 'compile stop', 'serve stop', 'release available'])
})

test('emplacement : erreurs de compilation remontees ; dossier absent de la branche ; nom refuse', async () => {
  const t = setup({ sync: { bridge: CONNECTED, compileErrors: ['src/server/main.server.ts(3,1): error TS2304: Cannot find name foo.'] } })
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(t.dir, 'places', 'game'), { recursive: true })
  assert.match((await t.run({ action: 'lease', place: 'game' })).text, /COMPILATION AVEC ERREURS \(1\) : src\/server\/main\.server\.ts\(3,1\): error TS2304/)
  const u = setup({ sync: { bridge: CONNECTED } })
  assert.match((await u.run({ action: 'lease', place: 'tutorial' })).text, /places\/tutorial n'existe pas sur ta branche/)
  assert.equal((await u.run({ action: 'lease', place: '../x' })).error, true)
})

test("release : Studio toujours ouvert apres la fermeture, rien n'est publie ni libere ; un nouvel essai passe", async () => {
  const t = setup({ stuck: 1 })
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release', test: true })
  assert.equal(r.error, true)
  assert.match(r.text, /Studio est TOUJOURS OUVERT sur la place 9100000003.* La place n'est PAS liberee/)
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'studio close 9100000003'], "ni publication, ni liberation")
  assert.equal(t.places.instance(), 'inst-1', 'la place reste en travail')
  const again = await t.run({ action: 'release', test: true })
  assert.equal(again.error, false)
  assert.deepEqual(t.calls.slice(4), ['save inst-1', 'studio close 9100000003', 'release testing'])
})

test("release : sauvegarde impossible (mode Play, Studio occupe...), rien n'est ferme, publie ni libere", async () => {
  const t = setup({ develop: { save: 'Busy' } })
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release', test: true })
  assert.equal(r.error, true)
  assert.match(r.text, /SAUVEGARDE de la place a echoue \(Busy\)\. La place n'est PAS liberee.*studio_save_place/)
  assert.deepEqual(t.calls.slice(2), ['save inst-1'])
  assert.equal(t.places.instance(), 'inst-1', 'la place reste en travail')
  const ok = setup({ develop: { save: 'NotNeeded' } })
  await ok.run({ action: 'lease' })
  assert.match((await ok.run({ action: 'release' })).text, /Place deja sauvegardee/)
})

test('restart : Studio ferme puis rouvert sur la meme place, sans la liberer ; refuse sans place ou si Studio ne se ferme pas', async () => {
  const t = setup()
  assert.equal((await t.run({ action: 'restart' })).error, true)
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'restart' })
  assert.equal(r.error, false)
  assert.match(r.text, /Studio ferme sur la place 9100000003 \(verifie\)\.\nStudio relance sur la place 9100000003, dans l'etat de sa DERNIERE SAUVEGARDE/)
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'studio close 9100000003', 'studio open 9100000003 3828411582'])
  assert.ok(!t.calls.some((c) => c.startsWith('release')), "la place n'est pas liberee")
  assert.equal(t.places.instance(), 'inst-1')

  const u = setup({ stuck: 1 })
  await u.run({ action: 'lease' })
  const r2 = await u.run({ action: 'restart' })
  assert.equal(r2.error, true)
  assert.match(r2.text, /TOUJOURS OUVERT.*n'a pas ete relance/)
  assert.ok(!u.calls.slice(2).some((c) => c.startsWith('studio open')))
})

test('sync : versions de Rojo differentes (serveur de la branche / plugin), dit clairement au lieu de « reessaie »', async () => {
  const t = setup({ sync: { bridge: JSON.stringify({ status: 'Error', port: '34999', error: "ApiContext:28: attempt to index number with 'protocolVersion'" }), serverVersion: '7.7.0-rc.1' } })
  const r = await t.run({ action: 'lease' })
  assert.match(r.text, /Sync Rojo IMPOSSIBLE : versions differentes\. Ta branche sert avec Rojo 7\.7\.0-rc\.1 .*le plugin de Studio est Rojo 7\.7\.1/)
  assert.match(r.text, /rojo = "rojo-rbx\/rojo@7\.7\.1"/)
  const u = setup({ sync: { bridge: JSON.stringify({ status: 'Error', port: '34999', error: 'refused' }) } })
  assert.match((await u.run({ action: 'lease' })).text, /Sync Rojo NON connecte \(etat Error : refused\).*Reessaie/)
})

test('enveloppe Luau : le script est insere dans une fonction protegee ; lecture du compte rendu', () => {
  const code = developCheckCode('workspace.Pont:Destroy()')
  assert.match(code, /pcall\(function\(\)\n-- ===== script de l'IA =====\nworkspace\.Pont:Destroy\(\)\n-- ===== fin du script =====\nend\)/)
  assert.match(code, /Workspace = true, Lighting = true/)
  assert.deepEqual(parseCheck('{"ok":true,"violations":[],"changed":2,"ms":5}'), { ok: true, error: null, violations: [], changed: 2, ms: 5 })
  assert.equal(parseCheck('{"ok":true,"violations":["script modifie : x"]}').ok, false, 'une violation l\'emporte sur ok')
  assert.equal(parseCheck('pas du json').ok, false)
  assert.match(describeCheck(parseCheck('{"ok":true,"violations":[],"changed":2,"ms":5}')), /aucun script ni service hors 3D touche \(\+2 objet/)
})
