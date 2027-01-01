import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MAX_CREATES_PER_TURN, MAX_DELETES_PER_TURN, NOTE_CLIP, boardContext, boardText, boardTools, parseItems, type BoardApi } from '../src/board-tools.ts'
import { hostBoardApi } from '../src/upload.ts'

const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const imagesOf = (r: { content: { type: string }[] }) => r.content.filter((c) => c.type === 'image').length
const signal = new AbortController().signal
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const ITEMS = [
  { id: 1, kind: 'note', x: 400, y: 0, w: 280, column: null, pos: 0, text: 'A droite', color: '' },
  { id: 2, kind: 'note', x: 0, y: 10, w: 280, column: null, pos: 0, text: 'x'.repeat(NOTE_CLIP + 50), color: 'blue' },
  { id: 3, kind: 'column', x: 0, y: 500, w: 300, column: null, pos: 0, text: 'A faire', color: '' },
  { id: 4, kind: 'note', x: 0, y: 0, w: 280, column: 3, pos: 2, text: 'deuxieme', color: '' },
  { id: 5, kind: 'link', x: 0, y: 0, w: 280, column: 3, pos: 1, text: 'Doc', color: '', url: 'https://exemple.fr/' },
  { id: 6, kind: 'image', x: 800, y: 500, w: 320, column: null, pos: 0, text: 'Plan', color: '', source: 'library' },
  { id: 7, kind: 'board', x: 800, y: 0, w: 200, column: null, pos: 0, text: 'Combat', color: '', board: 12, icon: '⚔️', count: 4 },
  { id: 8, kind: 'arrow', x: 0, y: 0, w: 0, column: null, pos: 0, text: 'mene a', color: '', from: 2, to: 3 },
  { id: 9, kind: 'drawing', x: 1200, y: 0, w: 420, column: null, pos: 0, text: '', color: '' },
]

function setup(over: Partial<BoardApi> = {}, atelier = mkdtempSync(join(tmpdir(), 'rpm-board-'))) {
  const calls: { fn: string; arg: unknown }[] = []
  const api: BoardApi = {
    list: async () => ({ root: 1, boards: [{ id: 1, title: 'Accueil', icon: '', path: '', root: true, count: 3 }, { id: 12, title: 'Combat', icon: '⚔️', path: '', root: false, count: 4 }] }),
    read: async (board) => { calls.push({ fn: 'read', arg: board }); return { board: { id: board ?? 1, title: board ? 'Combat' : 'Accueil', root: !board, path: board ? 'Accueil / Combat' : 'Accueil' }, items: ITEMS } },
    search: async (q) => { calls.push({ fn: 'search', arg: q }); return { hits: q === 'rien' ? [] : [{ board: 12, path: 'Accueil / Combat', id: 4, kind: 'note', text: 'deuxieme' }] } },
    image: async (b, i) => { calls.push({ fn: 'image', arg: [b, i] }); return { data: PNG, mime: 'image/png' } },
    create: async (board, items) => { calls.push({ fn: 'create', arg: { board, items } }); return { board: { id: board ?? 1, title: 'Accueil' }, items: items.map((it, n) => ({ id: 100 + n, kind: it.kind, x: 0, y: 0, column: null, pos: 0, text: String(it.text ?? ''), color: '', board: it.kind === 'board' ? 50 : undefined })) } },
    delete: async (board, ids) => { calls.push({ fn: 'delete', arg: { board, ids } }); return { board: { id: board ?? 1, title: 'Accueil' }, items: ITEMS.filter((i) => ids.includes(i.id) || (ids.includes(3) && i.column === 3)) } },
    restore: async (board, ids) => { calls.push({ fn: 'restore', arg: { board, ids } }); return { board: { id: board ?? 1, title: 'Accueil' }, items: ITEMS.filter((i) => ids.includes(i.id)) } },
    upload: async (name, data) => { calls.push({ fn: 'upload', arg: [name, data.length] }); return { source: 'upload', ref: 'f'.repeat(32) } },
    ...over,
  }
  const events: string[] = []
  const [list, read, search, create, remove, restore] = boardTools({ ctx: { signal, event: (_l, t) => { events.push(t) } }, api, atelier })
  return { list, read, search, create, remove, restore, calls, events, atelier }
}

test('boardText : ordre de lecture, cartes des colonnes dans leur ordre, notes longues tronquees, fleches a la fin', () => {
  const v = boardText(parseItems({ items: ITEMS }))
  const order = [...v.text.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))
  assert.deepEqual(order.slice(0, 8), [2, 1, 7, 9, 3, 5, 4, 6])
  assert.match(v.text, /#2 note \[bleu\] :\n {4}x+… \(tronquee : board_read item=2/)
  assert.match(v.text, /#3 colonne « A faire »  @\(0, 500\)\n {2}- #5 lien « Doc » https:\/\/exemple.fr\/\n {2}- #4 note :/)
  assert.match(v.text, /#7 sous-board ⚔️ « Combat » → board 12 \(4 element\(s\)\)/)
  assert.match(v.text, /#9 dessin a la main/)
  assert.match(v.text, /Fleches :\n {2}#8 fleche #2 → #3 « mene a »$/)
  assert.deepEqual(v.images.map((i) => i.id), [6])
})

test('board_read : accueil par defaut, images montrees, element en entier, refus clairs', async () => {
  const t = setup()
  const r = await t.read.run({}, signal)
  assert.match(textOf(r), /^Board 1 « Accueil » — 8 element\(s\)/)
  assert.equal(imagesOf(r), 1)
  assert.match(textOf(r), /Images jointes dans l'ordre : 1\. #6 « Plan »/)
  assert.deepEqual(t.calls.slice(0, 2), [{ fn: 'read', arg: undefined }, { fn: 'image', arg: [1, 6] }])
  assert.equal(imagesOf(await t.read.run({ board: 12, images: 0 }, signal)), 0)
  assert.match(textOf(await t.read.run({ board: 12, images: 0 }, signal)), /^Board 12 « Combat » \(Accueil \/ Combat\)/)
  const full = textOf(await t.read.run({ item: 2 }, signal))
  assert.ok(full.includes('x'.repeat(NOTE_CLIP + 50)) && !full.includes('tronquee'), 'texte entier')
  assert.match(full, /Fleches :\n {2}#8 fleche #2 → #3/)
  assert.match(textOf(await t.read.run({ item: 3 }, signal)), /Cartes :\n {2}#5 lien[\s\S]*#4 note/)
  assert.equal(imagesOf(await t.read.run({ item: 6 }, signal)), 1)
  assert.match(textOf(await t.read.run({ item: 999 }, signal)), /introuvable sur ce board/)
  assert.match(textOf(await t.read.run({ board: 'abc' }, signal)), /`board` invalide/)
  const down = setup({ read: async () => { throw new Error('Board introuvable : verifie son id avec board_list.') } })
  assert.match(textOf(await down.read.run({ board: 5 }, signal)), /Lecture impossible : Board introuvable/)
  const noImg = setup({ image: async () => ({ data: Buffer.from('x'), mime: 'image/svg+xml' }) })
  assert.match(textOf(await noImg.read.run({}, signal)), /Non jointes : #6 \(format ou taille non pris en charge\)/)
})

test('board_list et board_search', async () => {
  const t = setup()
  assert.equal(textOf(await t.list.run({}, signal)), '- board 1 « Accueil » (accueil) — 3 element(s)\n- board 12 ⚔️ « Combat » — 4 element(s)')
  assert.match(textOf(await t.search.run({ query: 'deux' }, signal)), /- board 12 \(Accueil \/ Combat\) #4 note : deuxieme/)
  assert.match(textOf(await t.search.run({ query: 'rien' }, signal)), /Rien ne correspond/)
  assert.match(textOf(await t.search.run({ query: ' ' }, signal)), /Donne `query`/)
})

test('board_create : champs transmis, sources d images (atelier televersee), refus avant tout envoi, limite par tour', async () => {
  const t = setup()
  mkdirSync(join(t.atelier, '_images'))
  writeFileSync(join(t.atelier, '_images', 'plan.png'), PNG)
  const out = await t.create.run({ board: 12, items: [
    { kind: 'column', key: 'c', text: 'A faire', color: 'green', junk: 1 },
    { kind: 'note', text: '- [ ] x', column: 'c' },
    { kind: 'image', file: '_images/plan.png', text: 'Plan' },
    { kind: 'image', library_image: 'ABC' },
    { kind: 'arrow', from: 'c', to: 7 },
  ] }, signal)
  assert.ok(!out.isError, textOf(out))
  assert.deepEqual(t.calls.find((c) => c.fn === 'upload')!.arg, ['plan.png', PNG.length])
  assert.deepEqual(t.calls.find((c) => c.fn === 'create')!.arg, { board: 12, items: [
    { kind: 'column', key: 'c', text: 'A faire', color: 'green' },
    { kind: 'note', text: '- [ ] x', column: 'c' },
    { kind: 'image', text: 'Plan', source: 'upload', ref: 'f'.repeat(32) },
    { kind: 'image', source: 'library', ref: 'abc' },
    { kind: 'arrow', from: 'c', to: 7 },
  ] })
  assert.match(textOf(out), /^5 element\(s\) pose\(s\) sur le board 12 « Accueil » :\n- #100 colonne « A faire » \(cle c\)/)
  assert.deepEqual(t.events, ['Contexte : 5 element(s) pose(s) sur « Accueil »'])
  // refus avant tout envoi au Host
  const u = setup()
  for (const [items, msg] of [
    [[{ kind: 'drawing' }], /type inconnu/],
    [[{ kind: 'image' }], /exactement une source/],
    [[{ kind: 'image', model: 'a', library_image: 'b' }], /exactement une source/],
    [[{ kind: 'image', file: '../secret.png' }], /hors de l'atelier/],
    [[{ kind: 'image', file: 'absent.png' }], /introuvable dans l'atelier/],
    [[], /de 1 a 50/],
  ] as const) assert.match(textOf(await u.create.run({ items: items as unknown as unknown[] }, signal)), msg)
  assert.equal(u.calls.length, 0)
  // refus du Host : rien n'est pose
  const no = setup({ create: async () => { throw new Error('Element 2 (link) : Adresse invalide : indique un lien http(s).') } })
  assert.match(textOf(await no.create.run({ items: [{ kind: 'link', url: 'x' }] }, signal)), /^Rien n'a ete pose : Element 2 \(link\)/)
  for (let i = 1; i < MAX_CREATES_PER_TURN; i++) await t.create.run({ items: [{ kind: 'note' }] }, signal)
  assert.match(textOf(await t.create.run({ items: [{ kind: 'note' }] }, signal)), /Limite atteinte/)
})

test('board_delete et board_restore : ids transmis, cartes de colonne signalees, ids a restaurer donnes, refus clairs, limite par tour', async () => {
  const t = setup()
  const out = textOf(await t.remove.run({ board: 12, ids: [3, '1', 'x'] }, signal))
  assert.deepEqual(t.calls[0], { fn: 'delete', arg: { board: 12, ids: [3, 1] } })
  assert.match(out, /^4 element\(s\) supprime\(s\) du board 12 « Accueil » \(dont 2 carte\(s\) de colonne\) :\n- #1 note : A droite\n- #3 colonne « A faire »/)
  assert.match(out, /Recuperable : board_restore avec ids \[1, 3, 4, 5\]\.$/)
  assert.deepEqual(t.events, ['Contexte : 4 element(s) supprime(s) de « Accueil »'])
  const back = textOf(await t.restore.run({ ids: [1] }, signal))
  assert.deepEqual(t.calls[1], { fn: 'restore', arg: { board: undefined, ids: [1] } })
  assert.match(back, /^1 element\(s\) remis sur le board 1 « Accueil » :\n- #1 note/)
  assert.match(textOf(await t.remove.run({ ids: [] }, signal)), /Donne `ids`/)
  assert.match(textOf(await t.remove.run({ board: 'x', ids: [1] }, signal)), /`board` invalide/)
  const no = setup({ delete: async () => { throw new Error('Element introuvable.') } })
  assert.match(textOf(await no.remove.run({ ids: [9] }, signal)), /^Rien n'a ete supprime : Element introuvable\./)
  for (let i = 1; i < MAX_DELETES_PER_TURN; i++) await t.remove.run({ ids: [1] }, signal)
  assert.match(textOf(await t.remove.run({ ids: [1] }, signal)), /Limite atteinte/)
})

test('boardContext : arborescence stable (sans nombres) et regles ; accueil vide', () => {
  const ctx = boardContext({ boards: [{ id: 1, title: 'Accueil', icon: '', path: '', root: true, count: 3 }, { id: 12, title: 'Combat', icon: '', path: 'Mecaniques', count: 4 }] })
  assert.match(ctx, /^CONTEXTE DU PROJET .*2 board\(s\)\)\. Quand l'utilisateur dit « le contexte », c'est CECI.*board_\*\.\n- board 1 « Accueil » \(accueil\)\n- board 12 « Combat » \(dans Mecaniques\)\n- Quand/)
  assert.match(ctx, /board_create/)
  assert.match(boardContext({ boards: [{ id: 1, title: 'Accueil', root: true, count: 0 }] }), /vides pour l'instant\)\. Quand l'utilisateur dit « le contexte »[^\n]*\n- Quand/)
  assert.equal(boardContext(null), '')
})

test('hostBoardApi : adresses, jobId, corps, image brute', async () => {
  const seen: { url: string; method: string; body: unknown }[] = []
  const fake = (async (input: URL | string, init: RequestInit = {}) => {
    const url = String(input)
    seen.push({ url, method: init.method ?? 'GET', body: init.body instanceof Uint8Array ? `octets:${init.body.length}` : init.body ? JSON.parse(String(init.body)) : undefined })
    if (url.includes('board-image')) return new Response(PNG, { headers: { 'x-image-mime': 'image/png' } })
    if (url.includes('board-upload')) return Response.json({ source: 'upload', ref: 'r' })
    if (url.includes('/board?')) return Response.json({ error: 'Board introuvable.' }, { status: 404 })
    return Response.json({ ok: true })
  }) as typeof fetch
  const api = hostBoardApi('http://host', 'tok', 7, fake)
  await api.list()
  await api.search('a b')
  await api.create(undefined, [{ kind: 'note' }])
  await api.create(3, [])
  await api.delete(undefined, [4])
  await api.restore(3, [4])
  assert.deepEqual(await api.image(3, 9), { data: PNG, mime: 'image/png' })
  assert.deepEqual(await api.upload('p.png', PNG), { source: 'upload', ref: 'r' })
  await assert.rejects(api.read(4), /Board introuvable/)
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.body]), [
    ['GET', 'http://host/api/worker/boards?jobId=7', undefined],
    ['GET', 'http://host/api/worker/board-search?jobId=7&q=a+b', undefined],
    ['POST', 'http://host/api/worker/board-create', { jobId: 7, items: [{ kind: 'note' }] }],
    ['POST', 'http://host/api/worker/board-create', { jobId: 7, board: 3, items: [] }],
    ['POST', 'http://host/api/worker/board-delete', { jobId: 7, ids: [4] }],
    ['POST', 'http://host/api/worker/board-restore', { jobId: 7, board: 3, ids: [4] }],
    ['GET', 'http://host/api/worker/board-image?jobId=7&board=3&item=9', undefined],
    ['POST', 'http://host/api/worker/board-upload?jobId=7&name=p.png', `octets:${PNG.length}`],
    ['GET', 'http://host/api/worker/board?jobId=7&board=4', undefined],
  ])
})
