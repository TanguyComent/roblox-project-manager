import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_IMAGES, MAX_IMAGE_BYTES, MAX_READS_PER_TURN, MAX_SEARCHES_PER_TURN, parseNotes, vaultContext, vaultTools, type VaultApi } from '../src/vault-tools.ts'
import { hostVaultApi } from '../src/upload.ts'

const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const signal = new AbortController().signal
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const IMAGES = [{ id: 1, caption: 'Plan de la map', title: 'Image plan', source: 'library' }, { id: 2, caption: 'Gobelin', title: 'Gobelin', source: 'model' }, { id: 3, caption: 'Arene', title: 'Arene', source: 'library' }, { id: 4, caption: '', title: 'Sans legende', source: 'library' }]
const NOTE = { id: 7, kind: 'mechanic', title: 'Combat : combos', summary: 'Enchainer des coups', aliases: 'coups enchaines', locked: false, stale: false, body: 'Trois coups max.', key_files: [{ path: 'src/Combat.ts' }, { path: 'src/Ancien.ts', stale: true }], images: IMAGES }

function setup(over: Partial<VaultApi> = {}, dir: string | null = null) {
  const calls: { fn: string; arg: unknown }[] = []
  const api: VaultApi = {
    index: async () => ({ index: '', count: 0, state: '' }),
    search: async (q) => { calls.push({ fn: 'search', arg: q }); return { notes: q.id === 7 ? [NOTE] : q.id !== undefined ? [] : [{ ...NOTE, body: undefined }, { id: 'x' }] } },
    write: async (w) => { calls.push({ fn: 'write', arg: w }); return { status: 'created', message: 'Note creee.', note: { id: 9, title: String(w.title ?? 'Combat : combos'), kind: 'mechanic' } } },
    touch: async (t) => { calls.push({ fn: 'touch', arg: t }) },
    image: async (n, i) => { calls.push({ fn: 'image', arg: [n, i] }); return { data: PNG, mime: 'image/png' } },
    attach: async (a) => { calls.push({ fn: 'attach', arg: a }); return { status: 'attached', image: 5 } },
    progress: async (items) => { calls.push({ fn: 'progress', arg: items }); return { items: [{ name: 'Boutique', status: 'doing' }, { name: 'Combat : combos', status: 'done' }] } },
    ...over,
  }
  const events: string[] = []
  const v = vaultTools({ ctx: { signal, event: (_l, t) => { events.push(t) } }, api, projectDir: () => dir })
  const [search, read, write, attach, progress] = v.tools
  return { v, search, read, write, attach, progress, calls, events }
}

test('vault_search : titres, resumes, etat ; entrees mal formees ignorees ; limite par tour', async () => {
  const t = setup()
  const out = textOf(await t.search.run({ query: 'coups enchaines' }, signal))
  assert.match(out, /1 note\(s\) :\n- #7 Combat : combos \[mecanique\] — Enchainer des coups/)
  assert.match(out, /vault_read \(id\)/)
  assert.deepEqual(t.calls[0], { fn: 'search', arg: { query: 'coups enchaines' } })
  const none = setup({ search: async () => ({ notes: [] }) })
  assert.match(textOf(await none.search.run({ query: 'zzz' }, signal)), /Aucune note ne correspond/)
  for (let i = 1; i < MAX_SEARCHES_PER_TURN; i++) await t.search.run({ query: 'x' }, signal)
  assert.match(textOf(await t.search.run({ query: 'x' }, signal)), /Limite atteinte/)
  const down = setup({ search: async () => { throw new Error('refuse par le Host (403)') } })
  assert.match(textOf(await down.search.run({ query: 'x' }, signal)), /Recherche impossible : refuse par le Host/)
  assert.match(textOf(await modelless().search.run({ query: 'x' }, signal)), /pas disponible/)
})
const modelless = () => { const [search, read, write, attach] = vaultTools({ ctx: { signal, event: () => {} } }).tools; return { search, read, write, attach } }

test('vault_read : texte, fichiers cles (introuvables signales), note suivie pour le tour ; 25 lectures au plus ; refus clairs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-vault-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'Combat.ts'), 'x')
  const t = setup({}, dir)
  const out = textOf(await t.read.run({ id: 7 }, signal))
  assert.match(out, /^#7 Combat : combos \[mecanique\]\nMots-cles : coups enchaines\nResume : Enchainer des coups\n\nTrois coups max\./)
  assert.match(out, /  - src\/Combat\.ts\n/)
  assert.match(out, /  - src\/Ancien\.ts \(INTROUVABLE : a verifier\)/)
  assert.match(out, /peut etre perimee/)
  assert.deepEqual([...t.v.turn.touched], [7])
  assert.deepEqual([...t.v.turn.missing], [[7, ['src/Ancien.ts']]], 'le fichier absent du projet est signale pour la fin de tour')
  assert.equal((await t.read.run({ id: 'abc' }, signal)).isError, true)
  assert.match(textOf(await t.read.run({ id: 999 }, signal)), /Note introuvable/)
  for (let i = 3; i <= MAX_READS_PER_TURN; i++) await t.read.run({ id: 7 }, signal)
  assert.match(textOf(await t.read.run({ id: 7 }, signal)), /25 lectures de notes par tour/)
  // sans dossier de projet : seuls les fichiers deja marques par le Host sont signales
  const nodir = setup()
  assert.match(textOf(await nodir.read.run({ id: '7' }, signal)), /Ancien\.ts \(INTROUVABLE/)
  assert.equal(nodir.v.turn.missing.size, 0)
})

test('vault_write : creation et mise a jour, notes touchees, refus du Host rendus a l IA', async () => {
  const t = setup()
  const ok = await t.write.run({ title: 'Combat : combos', kind: 'mechanic', summary: 'Enchainer des coups', aliases: 'combo', body: 'Trois coups.' }, signal)
  assert.ok(!ok.isError)
  assert.match(textOf(ok), /Note creee\. Note #9 « Combat : combos »\./)
  assert.deepEqual([...t.v.turn.touched], [9])
  assert.deepEqual([...t.v.turn.wrote], [9])
  assert.ok(t.events.some((e) => /Contexte du projet : « Combat : combos » cree/.test(e)))
  assert.deepEqual(t.calls[0].arg, { title: 'Combat : combos', kind: 'mechanic', summary: 'Enchainer des coups', aliases: 'combo', body: 'Trois coups.', mode: '' })
  await t.write.run({ id: 7, body: 'Texte', mode: 'replace' }, signal)
  assert.equal((t.calls[1].arg as { id: number }).id, 7)
  assert.equal((await t.write.run({}, signal)).isError, true)
  const refused = setup({ write: async () => { throw new Error('Une ligne de resume est obligatoire') } })
  assert.match(textOf(await refused.write.run({ title: 'X', kind: 'tech', body: 'y' }, signal)), /Ecriture refusee : Une ligne de resume est obligatoire/)
  assert.equal(refused.v.turn.wrote.size, 0)
})

test('lecture de la reponse du Host et bloc de contexte', () => {
  assert.deepEqual(parseNotes({ notes: [NOTE, { id: 'x' }, null, { id: 1.5 }] }).map((n) => [n.id, n.keyFiles, n.staleFiles]), [[7, ['src/Combat.ts', 'src/Ancien.ts'], ['src/Ancien.ts']]])
  assert.deepEqual(parseNotes({ notes: [{ ...NOTE, images: [...IMAGES, { id: 'x' }, null, { id: 9, caption: 5 }] }] })[0].images.map((i) => i.id), [1, 2, 3, 4, 9])
  assert.deepEqual(parseNotes({ notes: [{ id: 1 }] })[0].images, [])
  assert.deepEqual(parseNotes('pas un objet'), [])
  const ctx = vaultContext({ index: 'Mecaniques :\n- #7 Combat : combos — Enchainer des coups', count: 1 })
  assert.match(ctx, /^CONTEXTE DU PROJET, aussi appele « contexte v1 » \(.*1 note\(s\)\)/)
  assert.match(ctx, /- #7 Combat : combos — Enchainer des coups/)
  assert.match(ctx, /Lis la note \(vault_read\) SEULEMENT si elle change ta decision/)
  assert.match(ctx, /lis toujours le vrai fichier avant de le modifier/)
  assert.match(ctx, /\[3 images\]/)
  assert.match(ctx, /vault_attach/)
  assert.match(vaultContext({ index: '', count: 0 }), /aucune note pour l'instant/)
  assert.doesNotMatch(ctx, /REGLES DU PROJET/, 'sans note epinglee : pas de section')
  const pinned = vaultContext({ index: '- #7 Combat', count: 1, pinned: '### Regles de code\nEnum + data.' })
  assert.match(pinned, /^REGLES DU PROJET \(notes epinglees par l'utilisateur : a respecter TOUJOURS[^)]*\) :\n### Regles de code\nEnum \+ data\.\n\nCONTEXTE DU PROJET/)
  assert.equal(vaultContext(null), '')
})

test('client du Host : adresses, jeton, jobId, erreur du Host', async () => {
  const seen: string[] = []
  const f = (async (u: URL, init: RequestInit) => { seen.push(`${init.method} ${u.pathname}${u.search} ${new Headers(init.headers).get('authorization')} ${init.body ? JSON.stringify(JSON.parse(String(init.body))) : '-'}`); return Response.json({ index: 'I', count: 3, state: 'S', notes: [] }) }) as unknown as typeof fetch
  const api = hostVaultApi('http://h:3000', 'rpmw_t', 12, f)
  assert.deepEqual(await api.index(), { index: 'I', count: 3, state: 'S', pinned: '' })
  await api.search({ query: 'combos' })
  await api.search({ id: 7 })
  await api.write({ title: 'X' })
  await api.touch({ noteIds: [1], files: ['a.ts'], missing: [] })
  await api.progress([{ name: 'Boutique', status: 'doing' }])
  await api.attach({ note: 7, source: 'model', ref: 'ab'.repeat(16), caption: 'c' })
  assert.deepEqual(seen, [
    'GET /api/worker/vault?jobId=12 Bearer rpmw_t -',
    'GET /api/worker/vault-search?jobId=12&q=combos Bearer rpmw_t -',
    'GET /api/worker/vault-search?jobId=12&id=7 Bearer rpmw_t -',
    'POST /api/worker/vault-write Bearer rpmw_t {"jobId":12,"title":"X"}',
    'POST /api/worker/vault-touch Bearer rpmw_t {"jobId":12,"noteIds":[1],"files":["a.ts"],"missing":[]}',
    'POST /api/worker/vault-progress Bearer rpmw_t {"jobId":12,"items":[{"name":"Boutique","status":"doing"}]}',
    `POST /api/worker/vault-attach Bearer rpmw_t {"jobId":12,"note":7,"source":"model","ref":"${'ab'.repeat(16)}","caption":"c"}`,
  ])
  const img = hostVaultApi('http://h:3000', 'rpmw_t', 12, (async (u: URL) => { seen.push(`GET ${u.pathname}${u.search}`); return new Response(new Uint8Array([1, 2, 3]), { headers: { 'x-image-mime': 'image/png' } }) }) as unknown as typeof fetch)
  const got = await img.image(7, 3)
  assert.deepEqual([got.mime, [...got.data]], ['image/png', [1, 2, 3]])
  assert.equal(seen.at(-1), 'GET /api/worker/vault-image?jobId=12&note=7&image=3')
  await assert.rejects(hostVaultApi('http://h', 't', 1, (async () => new Response('x', { status: 404 })) as unknown as typeof fetch).image(1, 1), /refuse par le Host \(404\)/)
  await assert.rejects(hostVaultApi('http://h', 't', 1, (async () => Response.json({ error: 'Aucune conversation en cours sur ce Worker.' }, { status: 403 })) as unknown as typeof fetch).index(), /Aucune conversation en cours/)
})

test('vault_read : les images de la note sont jointes (3 par defaut, 6 au plus, 0 : texte seulement), taille et format controles', async () => {
  const t = setup()
  const r = await t.read.run({ id: 7 }, signal)
  const images = r.content.filter((c) => c.type === 'image')
  assert.equal(images.length, DEFAULT_IMAGES, 'trois images par defaut')
  assert.deepEqual([(images[0] as { mimeType: string }).mimeType, (images[0] as { data: string }).data], ['image/png', PNG.toString('base64')])
  assert.match(textOf(r), /Images \(4\) : les 3 suivantes sont jointes dans l'ordre : 1\. Plan de la map \(Image plan\) ; 2\. Gobelin ; 3\. Arene\. 1 autre\(s\) : relis avec images=4\./)
  assert.deepEqual(t.calls.filter((c) => c.fn === 'image').map((c) => c.arg), [[7, 1], [7, 2], [7, 3]])
  const all = await t.read.run({ id: 7, images: 99 }, signal)
  assert.equal(all.content.filter((c) => c.type === 'image').length, 4)
  assert.match(textOf(all), /4\. Sans legende/)
  const none = await t.read.run({ id: 7, images: 0 }, signal)
  assert.equal(none.content.filter((c) => c.type === 'image').length, 0)
  assert.match(textOf(none), /Images \(4\) : aucune jointe\. 4 autre\(s\)/)
  // une note sans image : rien de plus ; une image trop grosse, d'un format inconnu ou introuvable est signalee, pas envoyee
  const plain = setup({ search: async () => ({ notes: [{ ...NOTE, images: [] }] }) })
  const p = await plain.read.run({ id: 7 }, signal)
  assert.deepEqual([p.content.length, /Images/.test(textOf(p))], [1, false])
  const odd = setup({ image: async (_n, i) => { if (i === 1) return { data: Buffer.alloc(MAX_IMAGE_BYTES + 1), mime: 'image/png' }; if (i === 2) return { data: PNG, mime: 'application/pdf' }; throw new Error('refuse par le Host (404)') } })
  const o = await odd.read.run({ id: 7, images: 3 }, signal)
  assert.equal(o.content.filter((c) => c.type === 'image').length, 0)
  assert.match(textOf(o), /Non jointes : « Plan de la map » \(format ou taille non pris en charge\), « Gobelin » \(format ou taille non pris en charge\), « Arene » \(indisponible\)/)
})

test('vault_attach : image triee ou modele valide attache a une note ; refus du Host rendus a l IA ; note suivie', async () => {
  const t = setup()
  const lib = 'ab'.repeat(16)
  const ok = await t.attach.run({ note: 7, library_image: lib.toUpperCase(), caption: 'Plan de la map' }, signal)
  assert.ok(!ok.isError)
  assert.match(textOf(ok), /Image attachee a la note #7/)
  assert.deepEqual(t.calls.at(-1)!.arg, { note: 7, source: 'library', ref: lib, caption: 'Plan de la map' })
  assert.deepEqual([...t.v.turn.touched], [7])
  assert.ok(t.events.some((e) => /image attachee a la note #7/.test(e)))
  await t.attach.run({ note: 7, model: 'cd'.repeat(16) }, signal)
  assert.deepEqual(t.calls.at(-1)!.arg, { note: 7, source: 'model', ref: 'cd'.repeat(16), caption: '' })
  const upd = setup({ attach: async () => ({ status: 'updated' }) })
  assert.match(textOf(await upd.attach.run({ note: 7, model: lib }, signal)), /deja attachee/)
  for (const bad of [{}, { note: 7 }, { note: 7, library_image: lib, model: lib }, { library_image: lib }, { note: 'x', model: lib }]) assert.equal((await t.attach.run(bad, signal)).isError, true, JSON.stringify(bad))
  const refused = setup({ attach: async () => { throw new Error("Cette image n'est pas encore triee") } })
  assert.match(textOf(await refused.attach.run({ note: 7, library_image: lib }, signal)), /Ajout refuse : Cette image n'est pas encore triee/)
  assert.equal(refused.v.turn.touched.size, 0)
  assert.match(textOf(await modelless().attach.run({ note: 7, model: lib }, signal)), /pas disponible/)
})

test('progress_update : liste a jour, erreurs du Host, rien sans items', async () => {
  const t = setup()
  const out = textOf(await t.progress.run({ items: [{ name: 'Boutique', status: 'doing' }, { name: 'Combat : combos', status: 'done' }, 'x'] }, signal))
  assert.equal(out, 'Avancement a jour :\nEn cours : Boutique\nFait : Combat : combos')
  assert.deepEqual(t.calls.at(-1), { fn: 'progress', arg: [{ name: 'Boutique', status: 'doing' }, { name: 'Combat : combos', status: 'done' }] })
  assert.match(t.events.at(-1)!, /Avancement : Boutique → En cours, Combat : combos → Fait/)
  assert.equal((await t.progress.run({ items: [] }, signal)).isError, true)
  const bad = setup({ progress: async () => { throw new Error('Nom trop long') } })
  const r = await bad.progress.run({ items: [{ name: 'x', status: 'done' }] }, signal)
  assert.equal(r.isError, true)
  assert.match(textOf(r), /Avancement refuse : Nom trop long/)
  assert.match(vaultContext({ index: '', count: 0 }), /AVANCEMENT : une simple liste fait \/ en cours \/ a faire/)
  assert.match(vaultContext({ index: '', count: 0 }), /aucune note de fin de chat/)
})
