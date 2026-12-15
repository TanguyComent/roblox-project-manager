import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TEMPLATE_FILE, placeTools, type PlacesApi } from '../src/place-tools.ts'
import { createStudio, studioUrl, type Studio } from '../src/studio.ts'
import { describeCheck, developCheckCode, parseCheck } from '../src/develop.ts'

const place = (tag: string) => Buffer.concat([Buffer.from('<roblox!'), Buffer.from(tag)])
const LEASED = { placeId: '9100000003', universeId: '3828411582', label: 'Bench 1', source: 'develop', status: 'published' }

function setup(o: { open?: boolean; snapshot?: Buffer | null; snapshotSlot?: string; leaseStatus?: string; publishFails?: boolean; studioFails?: boolean; alsoOpen?: number; orphans?: number; stuck?: number; sync?: { bridge: string; serveFails?: boolean; compileErrors?: string[]; serverVersion?: string }; develop?: { check?: string[]; save?: string; applyRefused?: string; openFails?: string } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-places-'))
  const calls: string[] = []
  const sent: (Buffer | null)[] = []
  const api: PlacesApi = {
    async lease(t, slot) { calls.push(slot ? `lease ${slot}` : 'lease'); sent.push(t); return { ...LEASED, source: t ? 'template' : 'develop', status: o.leaseStatus ?? 'published' } },
    async snapshot() { calls.push('snapshot'); return o.snapshot ? { data: o.snapshot, slot: o.snapshotSlot ?? null } : null },
    async release(state) {
      calls.push(`release ${state}`)
      return { released: { label: 'Bench 1', placeId: '9100000003' }, state, ...(state === 'testing' ? (o.publishFails ? { published: false, error: 'Server is busy' } : { published: true, version: '12' }) : {}) }
    },
    async mark3d() { calls.push('mark3d') },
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

test('lease : DEVELOP ou Template.rbxl de la branche, Studio ouvert sur la place (une seule fois)', async () => {
  const t = setup()
  const r = await t.run({ action: 'lease' })
  assert.equal(t.sent[0], null)
  assert.match(r.text, /« Bench 1 » reservee, partie de la place DEVELOP/)
  assert.match(r.text, /Studio est ouvert et PRET sur cette place/)
  assert.equal(t.places.instance(), 'inst-1')
  assert.deepEqual(t.calls, ['lease', 'studio open 9100000003 3828411582'])
  await t.run({ action: 'lease' })
  assert.equal(t.calls.filter((c) => c.startsWith('studio open')).length, 1, 'deja ouvert pendant ce tour')

  const u = setup()
  writeFileSync(join(u.dir, TEMPLATE_FILE), place('decor'))
  assert.match((await u.run({ action: 'lease' })).text, /partie de ton Template\.rbxl/)
  assert.deepEqual(u.sent[0], place('decor'))
  assert.match((await setup({ leaseStatus: 'resumed' }).run({ action: 'lease' })).text, /Tu reprends ta place en test/)
})

test('release : Studio ferme d\'office, puis place rendue ou mise en test (publiee)', async () => {
  const t = setup()
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release' })
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'snapshot', 'studio close 9100000003', 'release available'], 'sauvegarde d office, avant tout')
  assert.match(r.text, /liberee : elle est de nouveau disponible\.\nPlace sauvegardee \(version 31\)\.\nStudio ferme/)

  const u = setup()
  await u.run({ action: 'lease' })
  const r2 = await u.run({ action: 'release', test: true })
  assert.deepEqual(u.calls.slice(2), ['save inst-1', 'snapshot', 'studio close 9100000003', 'release testing'])
  assert.match(r2.text, /mise en TEST : sa derniere sauvegarde est publiee \(version 12\)/)
  const v = setup({ publishFails: true })
  await v.run({ action: 'lease' })
  assert.match((await v.run({ action: 'release', test: true })).text, /publication a echoue : Server is busy/)
})

test('release d\'un chat 3D : Template.rbxl ecrit ; sans branche ouverte, rien n\'est ferme ni libere', async () => {
  const t = setup({ snapshot: place('etat 3D') })
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'release' })
  assert.deepEqual(readFileSync(join(t.dir, TEMPLATE_FILE)), place('etat 3D'))
  assert.match(r.text, /Etat 3D de la place ecrit dans .*Template\.rbxl/)

  const u = setup({ open: false, snapshot: place('etat 3D') })
  await u.run({ action: 'lease' })
  const r2 = await u.run({ action: 'release' })
  assert.equal(r2.error, true)
  assert.match(r2.text, /open_branch/)
  assert.deepEqual(u.calls.slice(2), ['save inst-1', 'snapshot'], 'Studio reste ouvert, la place reste en travail')
})

test('fin de tour : une place encore en travail est liberee ; rien a faire sinon', async () => {
  const t = setup()
  await t.places.finish()
  assert.deepEqual(t.calls, [])
  await t.run({ action: 'lease' })
  await t.places.finish()
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'snapshot', 'studio close 9100000003', 'release available'])
  await t.places.finish()
  assert.equal(t.calls.length, 6, 'deja liberee')
  // fin de tour : une sauvegarde impossible n'empeche pas la liberation (la place ne doit pas rester en travail)
  const busy = setup({ develop: { save: 'Busy' } })
  await busy.run({ action: 'lease' })
  await busy.places.finish()
  assert.deepEqual(busy.calls.slice(2), ['save inst-1', 'snapshot', 'studio close 9100000003', 'release available'])

  const u = setup()
  await u.run({ action: 'lease' })
  await u.run({ action: 'release', test: true })
  await u.places.finish()
  assert.equal(u.calls.filter((c) => c.startsWith('release')).length, 1, 'une place en test n\'est pas rendue en fin de tour')
})

test('mark_3d et action inconnue', async () => {
  const t = setup()
  assert.match((await t.run({ action: 'mark_3d' })).text, /Modifications 3D/)
  assert.deepEqual(t.calls, ['mark3d'])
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
  assert.deepEqual(t.calls.slice(5), ['save inst-1', 'snapshot', 'studio close 9100000003', 'serve stop', 'release available'])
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


test('emplacement : compilation de places/<emplacement> puis rojo serve de son projet ; Template.rbxl dans son dossier', async () => {
  const t = setup({ snapshot: place('etat 3D lobby'), snapshotSlot: 'lobby', sync: { bridge: CONNECTED } })
  const { mkdirSync, existsSync } = await import('node:fs')
  mkdirSync(join(t.dir, 'places', 'lobby'), { recursive: true })
  writeFileSync(join(t.dir, 'places', 'lobby', TEMPLATE_FILE), place('decor lobby'))
  const r = await t.run({ action: 'lease', place: 'lobby' })
  assert.deepEqual(t.sent[0], place('decor lobby'), 'le Template.rbxl de l\'emplacement')
  assert.deepEqual(t.calls, ['lease lobby', 'studio open 9100000003 3828411582', 'compile lobby', 'serve branche places/lobby/lobby.project.json', 'luau inst-1 connect 34999'])
  assert.match(r.text, /Rojo est CONNECTE : le code de ta branche \(places\/lobby\/lobby\.project\.json\)[\s\S]*Compilation sans erreur/)
  await t.run({ action: 'release' })
  assert.deepEqual(t.calls.slice(5), ['save inst-1', 'snapshot', 'studio close 9100000003', 'compile stop', 'serve stop', 'release available'])
  assert.deepEqual(readFileSync(join(t.dir, 'places', 'lobby', TEMPLATE_FILE)), place('etat 3D lobby'))
  assert.ok(!existsSync(join(t.dir, TEMPLATE_FILE)), 'rien a la racine')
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
  assert.deepEqual(t.calls.slice(2), ['save inst-1', 'snapshot', 'studio close 9100000003'], "ni publication, ni liberation")
  assert.equal(t.places.instance(), 'inst-1', 'la place reste en travail')
  const again = await t.run({ action: 'release', test: true })
  assert.equal(again.error, false)
  assert.deepEqual(t.calls.slice(5), ['save inst-1', 'snapshot', 'studio close 9100000003', 'release testing'])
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

test('develop_propose : repete sur la place de test (enveloppe de verification) puis propose ; refuse sans place ou si le script deborde la 3D', async () => {
  const none = setup()
  const r0 = await none.run({ action: 'develop_propose', title: 'Pont', script: 'x()' })
  assert.ok(r0.error)
  assert.match(r0.text, /reserve-la/)
  assert.deepEqual(none.calls, [])

  const t = setup()
  await t.run({ action: 'lease' })
  const r = await t.run({ action: 'develop_propose', title: '  Pont   sur la riviere ', script: 'local p = Instance.new("Part")' })
  assert.equal(r.error, false)
  assert.match(r.text, /Changement DEVELOP n°7 PROPOSE/)
  assert.deepEqual(t.calls.slice(2), ['luau inst-1 develop', 'propose Pont sur la riviere -'])

  const bad = setup({ develop: { check: ['{"ok":false,"violations":["script ajoute : Workspace.Porte.Script"],"changed":1,"ms":3}'] } })
  await bad.run({ action: 'lease' })
  const rb = await bad.run({ action: 'develop_propose', title: 'Porte', script: 'x()' })
  assert.ok(rb.error)
  assert.match(rb.text, /ne fait pas que de la 3D :\n- script ajoute : Workspace\.Porte\.Script/)
  assert.ok(!bad.calls.some((c) => c.startsWith('propose')), "rien n'est envoye au Host")
})

test('develop_apply : DEVELOP ouvert en exclusif, script valide execute, sauvegarde, Studio ferme, compte rendu', async () => {
  const t = setup()
  const r = await t.run({ action: 'develop_apply', patch: 7 })
  assert.equal(r.error, false, r.text)
  assert.match(r.text, /APPLIQUE sur DEVELOP, place 9100000001/)
  assert.match(r.text, /version 31/)
  assert.deepEqual(t.calls, ['apply 7', 'studio open 9100000001 3828411582 exclusive', 'luau inst-1 develop', 'save inst-1', 'studio close 9100000001', 'done 7 ok v31'])
  assert.equal(t.places.instance(), null, "l'IA n'a jamais la main sur DEVELOP")
})

test('develop_apply : script qui echoue ou deborde -> ferme SANS sauvegarder ; DEVELOP deja ouvert -> rien lance, reste valide', async () => {
  const bad = setup({ develop: { check: ['{"ok":false,"error":"Workspace.Pont is not a valid member","violations":[],"changed":0,"ms":1}'] } })
  const r = await bad.run({ action: 'develop_apply', patch: 7 })
  assert.ok(r.error)
  assert.match(r.text, /DEVELOP n'a PAS ete modifie/)
  assert.ok(!bad.calls.some((c) => c.startsWith('save')))
  assert.deepEqual(bad.calls.slice(-2), ['studio close 9100000001', 'done 7 failed'])

  const busy = setup({ develop: { openFails: 'la place 9100000001 est deja ouverte dans un autre Studio' } })
  const rb = await busy.run({ action: 'develop_apply', patch: 7 })
  assert.ok(rb.error)
  assert.match(rb.text, /reste valide/)
  assert.deepEqual(busy.calls, ['apply 7', 'studio open 9100000001 3828411582 exclusive', 'done 7 retry'])

  const unsaved = setup({ develop: { save: 'NeedsUserAction' } })
  assert.match((await unsaved.run({ action: 'develop_apply', patch: 7 })).text, /SAUVEGARDE de DEVELOP a echoue \(NeedsUserAction/)
  assert.deepEqual(unsaved.calls.slice(-2), ['studio close 9100000001', 'done 7 failed'])

  const refused = setup({ develop: { applyRefused: "n'est pas encore valide par l'utilisateur" } })
  const rr = await refused.run({ action: 'develop_apply', patch: 7 })
  assert.ok(rr.error)
  assert.deepEqual(refused.calls, ['apply 7'], "sans validation, Studio ne s'ouvre meme pas")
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
