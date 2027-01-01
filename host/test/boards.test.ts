import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const DATA = mkdtempSync(join(tmpdir(), 'boards-'))
process.env.DATA_DIR = DATA // avant tout import de config.ts : les images vont dans un dossier temporaire
after(() => rmSync(DATA, { recursive: true, force: true }))

const { createUser } = await import('../src/auth.ts')
const { config } = await import('../src/config.ts')
const { BOARD_LIMITS, BoardError, boardPath, createItem, deleteItems, listBoards, listItems, pasteItems, readBoardFile, readDrawing, restoreItems, rootBoard, saveBoardFile, saveDrawing, sweepBoards, transferItems, updateItems } = await import('../src/boards.ts')
const { renderMarkdown } = await import('../src/markdown.ts')
const { createProject } = await import('../src/projects.ts')
const { ORIGIN, client, csrfOf, registerAndEnable } = await import('./helpers.ts')

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

function tinyGlb(tag: string): Buffer {
  const json = { asset: { version: '2.0', generator: tag }, meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }], materials: [{ name: 'm' }] }
  const body = Buffer.from(JSON.stringify(json))
  const chunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12); head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + chunk.length, 8)
  const ch = Buffer.alloc(8); ch.writeUInt32LE(chunk.length, 0); ch.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([head, ch, chunk])
}

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const mk = (owner: number, name: string) => createProject(c.db, owner, { name, groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const project = mk(userId, 'Mon Jeu')
  const root = rootBoard(c.db, project.id, project.name)
  const add = (board: number, f: Record<string, unknown>) => createItem(c.db, userId, project.id, board, f)
  const ids = (board: number) => listItems(c.db, project.id, board).map((i) => i.id).sort((a, b) => a - b)
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), 'x-csrf': csrf, 'content-type': 'application/json', ...headers }, body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body) })
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null }
  }
  return { c, db: c.db, csrf, userId, mk, project, root, add, ids, post }
}
const status = (n: number) => (e: unknown) => e instanceof BoardError && e.status === n

test('elements : accueil unique, note en Markdown, sous-tableau, modification partielle, tout ou rien', async () => {
  const t = await setup()
  assert.equal(rootBoard(t.db, t.project.id, 'x').id, t.root.id, "l'accueil n'est cree qu'une fois")
  const note = t.add(t.root.id, { kind: 'note', x: 10.4, y: -20, text: '**gras** <script>' })
  assert.deepEqual([note.x, note.y, note.w, note.html], [10, -20, 280, '<p><strong>gras</strong> &lt;script&gt;</p>'])
  const sub = t.add(t.root.id, { kind: 'board', text: '  Combat  ' })
  assert.deepEqual([sub.text, sub.count], ['Combat', 0])
  t.add(sub.board!, { kind: 'note', text: 'x' })
  assert.equal(listItems(t.db, t.project.id, t.root.id).find((i) => i.id === sub.id)!.count, 1)
  assert.deepEqual(boardPath(t.db, t.project.id, sub.board!)!.map((b) => b.title), ['Mon Jeu', 'Combat'])
  updateItems(t.db, t.project.id, t.root.id, [{ id: sub.id, text: 'Armes' }, { id: note.id, color: 'blue' }])
  const after = listItems(t.db, t.project.id, t.root.id)
  assert.deepEqual([after.find((i) => i.id === sub.id)!.text, after.find((i) => i.id === note.id)!.text, after.find((i) => i.id === note.id)!.color], ['Armes', '**gras** <script>', 'blue'])
  assert.throws(() => updateItems(t.db, t.project.id, t.root.id, [{ id: note.id, x: 999 }, { id: 123456, x: 1 }]), status(404))
  assert.equal(listItems(t.db, t.project.id, t.root.id).find((i) => i.id === note.id)!.x, 10, 'rien ne change si un element manque')
  assert.throws(() => t.add(t.root.id, { kind: 'note', text: 'x'.repeat(BOARD_LIMITS.note + 1) }), status(413))
  assert.throws(() => t.add(t.root.id, { kind: 'iframe' }), status(400))
})

test('icone d un sous-board : un seul emoji, ou aucun', async () => {
  const t = await setup()
  const sub = t.add(t.root.id, { kind: 'board', text: 'Combat' })
  assert.equal(sub.icon, '')
  const set = (icon: unknown) => updateItems(t.db, t.project.id, t.root.id, [{ id: sub.id, icon }])[0].icon
  for (const i of ['⚔️', '👨‍👩‍👧', '🇫🇷', '1️⃣']) assert.equal(set(i), i)
  for (const bad of ['a', '⚔️⚔️', '<b>', '12', 'x'.repeat(50)]) assert.throws(() => set(bad), status(400), bad)
  assert.equal(boardPath(t.db, t.project.id, sub.board!)!.at(-1)!.icon, '1️⃣', 'un refus ne change rien')
  updateItems(t.db, t.project.id, t.root.id, [{ id: sub.id, text: 'Armes' }])
  assert.equal(listItems(t.db, t.project.id, t.root.id)[0].icon, '1️⃣', "renommer garde l'icone")
  assert.equal(set(''), '')
})

test('liens : http(s) seulement', async () => {
  const t = await setup()
  assert.equal(t.add(t.root.id, { kind: 'link', url: 'example.com/a' }).url, 'https://example.com/a')
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '', 'file:///c:/x']) assert.throws(() => t.add(t.root.id, { kind: 'link', url }), status(400), url)
})

test('suppression recuperable : contenu des colonnes, sous-tableau inaccessible puis retrouve', async () => {
  const t = await setup()
  const col = t.add(t.root.id, { kind: 'column', text: 'A faire' })
  const a = t.add(t.root.id, { kind: 'note', text: 'a', column: col.id })
  const sub = t.add(t.root.id, { kind: 'board', text: 'S', column: col.id })
  const deep = t.add(sub.board!, { kind: 'board', text: 'SS' })
  assert.throws(() => t.add(t.root.id, { kind: 'note', column: a.id }), status(404), 'une note ne contient rien')
  const gone = deleteItems(t.db, t.root.id, [col.id])
  assert.deepEqual(gone.sort(), [col.id, a.id, sub.id].sort())
  assert.deepEqual(t.ids(t.root.id), [])
  assert.equal(boardPath(t.db, t.project.id, deep.board!), undefined)
  restoreItems(t.db, t.project.id, t.root.id, gone)
  assert.deepEqual(t.ids(t.root.id), [col.id, a.id, sub.id])
  assert.equal(listItems(t.db, t.project.id, t.root.id).find((i) => i.id === a.id)!.column, col.id)
  assert.equal(boardPath(t.db, t.project.id, deep.board!)!.length, 3)
})

test('rangement dans un autre tableau : fleches et colonnes suivent, jamais dans soi-meme', async () => {
  const t = await setup()
  const sub = t.add(t.root.id, { kind: 'board', text: 'S' })
  const deep = t.add(sub.board!, { kind: 'board', text: 'SS' })
  const col = t.add(t.root.id, { kind: 'column' })
  const inside = t.add(t.root.id, { kind: 'note', text: 'dedans', column: col.id })
  const b = t.add(t.root.id, { kind: 'note', text: 'b' })
  const arrow = t.add(t.root.id, { kind: 'arrow', from: col.id, to: b.id })
  assert.throws(() => t.add(t.root.id, { kind: 'arrow', from: col.id, to: b.id }), status(409))
  assert.throws(() => t.add(t.root.id, { kind: 'arrow', from: b.id, to: b.id }), status(400))
  assert.throws(() => transferItems(t.db, t.project.id, t.root.id, [sub.id], deep.board), status(409))
  assert.throws(() => transferItems(t.db, t.project.id, t.root.id, [sub.id], sub.board), status(409))
  transferItems(t.db, t.project.id, t.root.id, [col.id, b.id], sub.board)
  assert.deepEqual(t.ids(t.root.id), [sub.id])
  assert.deepEqual(t.ids(sub.board!), [deep.id, col.id, inside.id, b.id, arrow.id])
  assert.equal(listItems(t.db, t.project.id, sub.board!).find((i) => i.id === inside.id)!.column, col.id)
  transferItems(t.db, t.project.id, sub.board!, [inside.id], t.root.id)
  assert.equal(listItems(t.db, t.project.id, t.root.id).find((i) => i.id === inside.id)!.column, null, 'sortie sans sa colonne : element libre')
})

test('copier-coller : colonnes, sous-boards et fleches, meme apres un couper, jamais d un autre projet', async () => {
  const t = await setup()
  const sub = t.add(t.root.id, { kind: 'board', text: 'Combat' })
  updateItems(t.db, t.project.id, t.root.id, [{ id: sub.id, icon: '⚔️' }])
  const deep = t.add(sub.board!, { kind: 'note', text: 'profond' })
  const col = t.add(t.root.id, { kind: 'column', text: 'A faire' })
  const one = t.add(t.root.id, { kind: 'note', text: 'un', column: col.id, pos: 0 })
  t.add(t.root.id, { kind: 'note', text: 'deux', column: col.id, pos: 1 })
  const old = t.add(t.root.id, { kind: 'note', text: 'deja supprime', column: col.id })
  deleteItems(t.db, t.root.id, [old.id])
  t.add(t.root.id, { kind: 'arrow', from: sub.id, to: col.id, text: 'lie' })
  const at = [{ id: sub.id, x: 500, y: 10 }, { id: col.id, x: 800, y: 10 }]
  const made = pasteItems(t.db, t.project.id, t.root.id, t.root.id, at)
  assert.deepEqual(made.map((i) => i.kind).sort(), ['arrow', 'board', 'column', 'note', 'note'])
  const [b, c, a] = ['board', 'column', 'arrow'].map((k) => made.find((i) => i.kind === k)!)
  assert.deepEqual([b.text, b.icon, b.x, b.count], ['Combat', '⚔️', 500, 1])
  assert.deepEqual([a.from, a.to, a.text], [b.id, c.id, 'lie'])
  assert.deepEqual(made.filter((i) => i.column === c.id).sort((x, y) => x.pos - y.pos).map((i) => i.text), ['un', 'deux'])
  // la copie est independante de l'original
  const copy = listItems(t.db, t.project.id, b.board!)[0]
  updateItems(t.db, t.project.id, b.board!, [{ id: copy.id, text: 'change' }])
  assert.equal(listItems(t.db, t.project.id, sub.board!).find((i) => i.id === deep.id)!.text, 'profond')
  // un sous-board colle dans lui-meme : une seule copie, pas de boucle
  const nested = pasteItems(t.db, t.project.id, sub.board!, t.root.id, [{ id: sub.id, x: 0, y: 0 }])
  assert.deepEqual([nested.length, nested[0].count], [1, 1])
  // couper puis coller ailleurs, puis une carte seule dans une colonne
  deleteItems(t.db, t.root.id, [col.id])
  assert.deepEqual(pasteItems(t.db, t.project.id, sub.board!, t.root.id, [{ id: col.id, x: 0, y: 0 }]).map((i) => i.text).sort(), ['A faire', 'deux', 'un'])
  assert.equal(pasteItems(t.db, t.project.id, t.root.id, t.root.id, [{ id: one.id, x: 0, y: 0, column: c.id }])[0].column, c.id)
  const other = t.mk(t.userId, 'Autre')
  assert.throws(() => pasteItems(t.db, other.id, rootBoard(t.db, other.id, 'x').id, t.root.id, at), status(404))
})

test('copier-coller d un projet a l autre du meme utilisateur : sous-boards, images recopiees, renvois laisses de cote ; jamais le board d un autre compte', async () => {
  const t = await setup()
  const other = t.mk(t.userId, 'Autre Jeu')
  const dest = rootBoard(t.db, other.id, 'Autre Jeu')
  const sub = t.add(t.root.id, { kind: 'board', text: 'Mechaniques' })
  const ref = saveBoardFile(t.db, t.userId, t.project.id, 'plan.png', PNG)
  const img = createItem(t.db, t.userId, t.project.id, sub.board!, { kind: 'image', source: 'upload', ref, text: 'Plan' })
  const target = t.add(t.root.id, { kind: 'board', text: 'Art' })
  const link = t.add(t.root.id, { kind: 'ref', target: target.board })
  t.add(t.root.id, { kind: 'arrow', from: sub.id, to: link.id })
  // sans le projet source : refuse comme avant
  assert.throws(() => pasteItems(t.db, other.id, dest.id, t.root.id, [{ id: sub.id, x: 0, y: 0 }]), status(404))
  const made = pasteItems(t.db, other.id, dest.id, t.root.id, [{ id: sub.id, x: 0, y: 0 }, { id: link.id, x: 300, y: 0 }], t.project.id)
  assert.deepEqual(made.map((i) => [i.kind, i.text]), [['board', 'Mechaniques']], 'le renvoi (et sa fleche) ne sont pas colles')
  assert.deepEqual(boardPath(t.db, other.id, made[0].board!)!.map((b) => b.title), ['Autre Jeu', 'Mechaniques'])
  const [copy] = listItems(t.db, other.id, made[0].board!)
  assert.notEqual(copy.ref, ref, 'image recopiee dans le projet de destination')
  assert.deepEqual(readBoardFile(t.db, other.id, copy.ref!)?.data, PNG)
  assert.equal(readBoardFile(t.db, t.project.id, img.ref!)?.data.length, PNG.length, "l'original reste")
  assert.throws(() => pasteItems(t.db, other.id, dest.id, t.root.id, [{ id: link.id, x: 0, y: 0 }], t.project.id), status(409))
  // par la page : le board copie doit etre a l'utilisateur
  const r = await t.post(`/projects/${other.id}/boards/${dest.id}/paste`, { from: t.root.id, items: [{ id: sub.id, x: 0, y: 0 }] })
  assert.deepEqual([r.status, r.body!.items.map((i: { text: string }) => i.text)], [200, ['Mechaniques']])
  const stranger = await createUser(t.db, 'autre@example.com', 'correct horse battery')
  const theirs = t.mk(stranger.id, 'Pas a moi')
  const theirRoot = rootBoard(t.db, theirs.id, 'Pas a moi')
  const secret = createItem(t.db, stranger.id, theirs.id, theirRoot.id, { kind: 'note', text: 'secret' })
  assert.equal((await t.post(`/projects/${other.id}/boards/${dest.id}/paste`, { from: theirRoot.id, items: [{ id: secret.id, x: 0, y: 0 }] })).status, 404)
})

test('references : kanban de boards ranges ailleurs, toujours a jour, jamais deplaces ni effaces avec la reference', async () => {
  const t = await setup()
  const tracking = t.add(t.root.id, { kind: 'board', text: 'Avancements' }).board!
  const mech = t.add(t.root.id, { kind: 'board', text: 'Mecaniques' }).board!
  const combat = t.add(mech, { kind: 'board', text: 'Combat' })
  const deep = t.add(combat.board!, { kind: 'board', text: 'Combos' })
  assert.deepEqual(listBoards(t.db, t.project.id).map((b) => [b.title, b.path]), [['Accueil', ''], ['Avancements', 'Accueil'], ['Mecaniques', 'Accueil'], ['Combat', 'Mecaniques'], ['Combos', 'Mecaniques / Combat']])
  const todo = t.add(tracking, { kind: 'column', text: 'A faire' })
  const done = t.add(tracking, { kind: 'column', text: 'Fini' })
  const ref = t.add(tracking, { kind: 'ref', target: combat.board, column: todo.id, text: 'ignore' })
  assert.deepEqual([ref.text, ref.board, ref.path, ref.missing], ['Combat', combat.board, 'Mecaniques', false])
  assert.equal(updateItems(t.db, t.project.id, tracking, [{ id: ref.id, column: done.id, pos: 0 }])[0].column, done.id)
  // renommer le board d'origine se voit sur la reference ; l'inverse est impossible
  updateItems(t.db, t.project.id, mech, [{ id: combat.id, text: 'Baston', icon: '⚔️' }])
  updateItems(t.db, t.project.id, tracking, [{ id: ref.id, text: 'Autre nom' }])
  const now = () => listItems(t.db, t.project.id, tracking).find((i) => i.id === ref.id)!
  assert.deepEqual([now().text, now().icon], ['Baston', '⚔️'])
  // copier la reference pointe vers le meme board
  assert.equal(pasteItems(t.db, t.project.id, t.root.id, tracking, [{ id: ref.id, x: 0, y: 0 }])[0].board, combat.board)
  // supprimer la reference laisse le board ; supprimer le board se voit sur la reference, et se rattrape
  deleteItems(t.db, tracking, [ref.id])
  assert.equal(boardPath(t.db, t.project.id, deep.board!)!.length, 4)
  restoreItems(t.db, t.project.id, tracking, [ref.id])
  deleteItems(t.db, mech, [combat.id])
  assert.deepEqual([now().missing, now().text], [true, 'Baston'])
  restoreItems(t.db, t.project.id, mech, [combat.id])
  assert.equal(now().missing, false)
  // efface pour de bon : la reference part avec
  deleteItems(t.db, mech, [combat.id])
  sweepBoards(t.db, Date.now() + 31 * 24 * 3600_000)
  assert.equal(listItems(t.db, t.project.id, tracking).some((i) => i.id === ref.id), false)
  assert.throws(() => t.add(tracking, { kind: 'ref', target: tracking }), status(400))
  const other = rootBoard(t.db, t.mk(t.userId, 'Autre').id, 'x')
  assert.throws(() => t.add(tracking, { kind: 'ref', target: other.id }), status(404), 'jamais un board d un autre projet')
})

test('dessins : versions, proportions, copie independante, contenu verifie', async () => {
  const t = await setup()
  const d = t.add(t.root.id, { kind: 'drawing' })
  assert.deepEqual([d.rev, d.ratio, d.w], [0, 0.6, 420])
  assert.deepEqual(readDrawing(t.db, t.root.id, d.id), { rev: 0, data: { bg: 'dark', strokes: [] } })
  const stroke = { t: 'pen', c: 'ink', s: 4, p: [0, 0, 50, 10000, 4600, 80] } // de (0, 0) a (1000, 460)
  const save = (rev: number, strokes: unknown[], item = d.id) => saveDrawing(t.db, t.project.id, t.root.id, { item, rev, data: { bg: 'light', strokes, extra: 1 } })
  const v = save(0, [{ ...stroke, box: { x0: 1 } }])
  assert.deepEqual([v.rev, v.ratio], [1, Math.round((460 + 8 + 28) / (1000 + 8 + 28) * 1000) / 1000])
  assert.deepEqual(readDrawing(t.db, t.root.id, d.id), { rev: 1, data: { bg: 'light', strokes: [stroke] } }, 'seuls les champs connus sont gardes')
  assert.throws(() => save(0, []), status(409), 'un autre appareil a enregistre entre-temps')
  const copy = pasteItems(t.db, t.project.id, t.root.id, t.root.id, [{ id: d.id, x: 0, y: 0 }])[0]
  save(1, [])
  assert.equal(readDrawing(t.db, t.root.id, copy.id).data.strokes.length, 1)
  for (const bad of [{ ...stroke, c: 'red;' }, { ...stroke, t: 'x' }, { ...stroke, p: [1, 2] }, { ...stroke, p: [] }, { ...stroke, p: [1, 2, 'x'] }, { ...stroke, s: 1000 }, null]) assert.throws(() => save(2, [bad]), status(400))
  const note = t.add(t.root.id, { kind: 'note' })
  assert.throws(() => save(0, [stroke], note.id), status(404))
  // par HTTP : un gros dessin passe, au-dela de la limite des autres appels
  const base = `/projects/${t.project.id}/boards/${t.root.id}`
  const big = { t: 'pen', c: '#ff5468', s: 2, p: Array.from({ length: 300_000 }, () => 1) }
  assert.equal((await t.post(`${base}/drawing`, { item: d.id, rev: 2, data: { bg: 'dark', strokes: [big] } })).body!.item.rev, 3)
  assert.equal((await t.post(`${base}/drawing`, { item: d.id, rev: 3, data: { bg: 'dark', strokes: [] } }, { 'x-csrf': 'x' })).status, 403)
  const read = await t.c.call('GET', `${base}/drawing/${d.id}`)
  assert.equal(JSON.parse(read.text).data.strokes[0].p.length, 300_000)
  // efface pour de bon : ses traits partent avec
  deleteItems(t.db, t.root.id, [d.id])
  sweepBoards(t.db, Date.now() + 31 * 24 * 3600_000)
  assert.equal((t.db.prepare('SELECT COUNT(*) AS n FROM board_drawings').get() as { n: number }).n, 1)
})

test('images : octets verifies, reservees au projet, effacees quand plus rien ne les utilise', async () => {
  assert.equal(config.dataDir, DATA)
  const t = await setup()
  const other = t.mk(t.userId, 'Autre')
  assert.throws(() => saveBoardFile(t.db, t.userId, t.project.id, 'x.png', Buffer.from('<svg onload=alert(1)>')), status(400))
  const used = saveBoardFile(t.db, t.userId, t.project.id, 'a.png', PNG)
  const lost = saveBoardFile(t.db, t.userId, t.project.id, 'b.png', PNG)
  assert.equal(readBoardFile(t.db, other.id, used), undefined)
  assert.throws(() => createItem(t.db, t.userId, other.id, rootBoard(t.db, other.id, 'x').id, { kind: 'image', source: 'upload', ref: used }), status(404))
  const img = t.add(t.root.id, { kind: 'image', source: 'upload', ref: used })
  assert.equal(img.src, `/projects/${t.project.id}/boards/files/${used}`)
  const sub = t.add(t.root.id, { kind: 'board', text: 'S' })
  const deep = t.add(sub.board!, { kind: 'board', text: 'SS' })
  const day = 24 * 3600_000
  sweepBoards(t.db, Date.now() + 2 * day)
  assert.deepEqual(readdirSync(join(DATA, 'boards')), [used])
  assert.equal(readBoardFile(t.db, t.project.id, lost), undefined)
  deleteItems(t.db, t.root.id, [img.id, sub.id])
  sweepBoards(t.db, Date.now() + 2 * day)
  assert.equal(restoreItems(t.db, t.project.id, t.root.id, [img.id, sub.id]).length, 2, 'encore recuperable apres 2 jours')
  deleteItems(t.db, t.root.id, [img.id, sub.id])
  sweepBoards(t.db, Date.now() + 31 * day)
  assert.deepEqual(readdirSync(join(DATA, 'boards')), [])
  assert.equal(t.db.prepare('SELECT 1 FROM boards WHERE id IN (?, ?)').get(sub.board!, deep.board!), undefined, 'sous-tableaux effaces en profondeur')
})

test('pages et API : proprietaire seulement, jeton CSRF, donnees de page sures, anciennes adresses du contexte', async () => {
  const t = await setup()
  const base = `/projects/${t.project.id}/boards`
  const made = await t.post(`${base}/${t.root.id}/create`, { kind: 'note', text: '</script><script>alert(1)</script>' })
  assert.equal(made.status, 200)
  const page = await t.c.call('GET', base)
  assert.equal(page.res.status, 200)
  assert.ok(!page.text.includes('<script>alert(1)'), 'le texte des notes ne peut pas sortir du bloc JSON')
  const data = JSON.parse(/<script type="application\/json" id="bd-data">(.*)<\/script>/.exec(page.text)![1]) as { items: { text: string }[] }
  assert.equal(data.items[0].text, '</script><script>alert(1)</script>')
  assert.equal((await t.post(`${base}/${t.root.id}/create`, { kind: 'note' }, { 'x-csrf': 'faux' })).status, 403)
  const long = await t.post(`${base}/${t.root.id}/update`, { items: [{ id: made.body!.item.id, text: 'é'.repeat(BOARD_LIMITS.note) }] })
  assert.equal(long.status, 200, 'une note de la longueur maximale passe la limite de taille des requetes')
  const up = await t.post(`${base}/${t.root.id}/upload?name=a.png`, new Uint8Array(PNG), { 'content-type': 'application/octet-stream' })
  assert.equal(up.status, 200)
  const file = await t.c.call('GET', `${base}/files/${up.body!.ref}`)
  assert.deepEqual([file.res.status, file.res.headers.get('content-type'), file.res.headers.get('x-content-type-options')], [200, 'image/png', 'nosniff'])
  // un autre utilisateur
  const other = await createUser(t.db, 'autre@example.com', 'correct horse battery')
  const theirs = t.mk(other.id, 'Prive')
  const root = rootBoard(t.db, theirs.id, 'Prive')
  assert.equal((await t.c.call('GET', `/projects/${theirs.id}/boards`)).res.status, 404)
  assert.equal((await t.post(`/projects/${theirs.id}/boards/${root.id}/create`, { kind: 'note' })).status, 404)
  assert.equal((await t.post(`${base}/${root.id}/create`, { kind: 'note' })).status, 404, "tableau d'un autre projet")
  // l'onglet s'appelle « Contexte » ; les anciennes adresses y menent
  assert.match(page.text, new RegExp(`<a href="${base}" class="active" aria-current="page">Contexte</a>`))
  assert.doesNotMatch(page.text, /Contexte v2/)
  for (const old of ['context', 'context?note=3', 'context/graph']) {
    const r = await t.c.call('GET', `/projects/${t.project.id}/${old}`)
    assert.deepEqual([r.res.status, r.res.headers.get('location')], [302, base], old)
  }
  // la suppression du projet emporte ses tableaux
  t.db.prepare('DELETE FROM projects WHERE id = ?').run(t.project.id)
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM boards WHERE project_id = ?').get(t.project.id)!.n, 0)
})

test('selecteur d images : images triees et rendus de modeles valides, par mots ; proprietaire seulement', async () => {
  const t = await setup()
  const { addImage } = await import('../src/library.ts')
  const { addModel } = await import('../src/models.ts')
  const img = addImage(t.db, t.userId, 'plan.png', PNG)
  const picker = async (q: string, project = t.project.id) => (JSON.parse((await t.c.call('GET', `/projects/${project}/boards/picker.json?${q}`)).text) as { items: { source: string; id: string; title: string; url: string }[] }).items
  assert.deepEqual(await picker('source=library'), [], 'image pas encore triee')
  t.db.prepare("UPDATE library_images SET status = 'sorted', scope = 'decoration', title = 'Image plan' WHERE id = ?").run(img.id)
  assert.deepEqual((await picker('source=library')).map((i) => [i.source, i.title, i.url]), [['library', 'Image plan', `/library/${img.id}/file`]])
  assert.deepEqual(await picker('source=library&q=zzz'), [])
  addModel(t.db, t.userId, { title: 'Gobelin', glb: tinyGlb('Gobelin'), thumb: PNG, source: 'ai', inLibrary: true })
  assert.deepEqual((await picker('source=model&q=gobelin')).map((i) => i.title), ['Gobelin'])
  assert.deepEqual(await picker('source=model&q=zzz'), [])
  const other = await createUser(t.db, 'autre@example.com', 'correct horse battery')
  assert.equal((await t.c.call('GET', `/projects/${t.mk(other.id, 'Prive').id}/boards/picker.json`)).res.status, 404)
})

test('Markdown des notes : listes imbriquees et cases a cocher, sans changer celui des chats', () => {
  const src = 'Intro\n- [ ] un\n  - [x] **deux**\n  - trois\n- quatre\n1. cinq'
  assert.equal(renderMarkdown(src, { tasks: true }), '<p>Intro</p>\n<ul><li class="task"><input type="checkbox" data-line="1"><span>un</span><ul><li class="task"><input type="checkbox" data-line="2" checked><span><strong>deux</strong></span></li><li>trois</li></ul></li><li>quatre</li></ul><ol><li>cinq</li></ol>')
  assert.equal(renderMarkdown('- [ ] <b>'), '<ul><li>[ ] &lt;b&gt;</li></ul>')
  assert.ok(!renderMarkdown('- [ ] <img src=x>', { tasks: true }).includes('<img'))
})

test('fleches : points d inflexion valides, modifies, effaces et copies avec la fleche', async () => {
  const t = await setup()
  const a = t.add(t.root.id, { kind: 'note', text: 'a' })
  const b = t.add(t.root.id, { kind: 'note', text: 'b', x: 400 })
  const arrow = t.add(t.root.id, { kind: 'arrow', from: a.id, to: b.id, points: [[0.5, 0.123456]] })
  assert.deepEqual(arrow.points, [[0.5, 0.1235]], 'arrondi')
  assert.deepEqual(t.add(t.root.id, { kind: 'arrow', from: b.id, to: a.id }).points, [], 'droite par defaut')
  for (const bad of [[[1]], [[1, 'x']], [[1, Infinity]], [[0, 500]], 'x', Array.from({ length: BOARD_LIMITS.points + 1 }, () => [0, 0])]) {
    assert.throws(() => updateItems(t.db, t.project.id, t.root.id, [{ id: arrow.id, points: bad }]), status(400))
  }
  assert.deepEqual(updateItems(t.db, t.project.id, t.root.id, [{ id: arrow.id, points: [[0.25, -0.2], [0.75, 0.2]] }])[0].points, [[0.25, -0.2], [0.75, 0.2]])
  assert.deepEqual(updateItems(t.db, t.project.id, t.root.id, [{ id: arrow.id, text: 'lie' }])[0].points, [[0.25, -0.2], [0.75, 0.2]], 'inchanges si absents')
  updateItems(t.db, t.project.id, t.root.id, [{ id: a.id, points: [[1, 1]] }]) // ignore hors des fleches
  const made = pasteItems(t.db, t.project.id, t.root.id, t.root.id, [{ id: a.id, x: 0, y: 500 }, { id: b.id, x: 400, y: 500 }])
  assert.deepEqual(made.filter((i) => i.kind === 'arrow').map((i) => i.points ?? []).sort((x, y) => y.length - x.length), [[[0.25, -0.2], [0.75, 0.2]], []])
  assert.deepEqual(updateItems(t.db, t.project.id, t.root.id, [{ id: arrow.id, points: [] }])[0].points, [], 'redressee')
})
