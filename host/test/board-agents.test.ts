import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const DATA = mkdtempSync(join(tmpdir(), 'board-agents-'))
process.env.DATA_DIR = DATA // avant tout import de config.ts : les images vont dans un dossier temporaire
after(() => rmSync(DATA, { recursive: true, force: true }))

const { AI_BATCH, BoardError, createItem, createItems, deleteItems, listItems, rootBoard, searchBoards } = await import('../src/boards.ts')
const { createChat } = await import('../src/chats.ts')
const { createProject } = await import('../src/projects.ts')
const { createWorker, markJobRunning } = await import('../src/workers.ts')
const { ORIGIN, client, registerAndEnable } = await import('./helpers.ts')

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const mk = (name: string) => createProject(c.db, userId, { name, groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const project = mk('Mon Jeu')
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const job = (projectId: number) => {
    const j = c.hub.enqueue(userId, 'ai.chat', { chatId: createChat(c.db, projectId, 'Test').id }, { requires: [] })
    markJobRunning(c.db, j, w.id)
    return j
  }
  const j1 = job(project.id)
  const wget = (path: string, jobId = j1) => c.app.request(`${ORIGIN}${path}${path.includes('?') ? '&' : '?'}jobId=${jobId}`, { headers: { authorization: `Bearer ${w.token}` } })
  const wpost = (path: string, body: Record<string, unknown>, jobId = j1) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId, ...body }) })
  return { c, db: c.db, userId, mk, project, job, j1, wget, wpost, token: w.token }
}

test('createItems : lot tout ou rien, cles entre elements du lot, rangement en grille, icone d un sous-board', async () => {
  const t = await setup()
  const root = rootBoard(t.db, t.project.id, t.project.name)
  createItem(t.db, t.userId, t.project.id, root.id, { kind: 'note', x: 0, y: 100, w: 280, text: 'deja la' })
  const made = createItems(t.db, t.userId, t.project.id, root.id, [
    { kind: 'column', key: 'todo', text: 'A faire' },
    { kind: 'note', text: '- [ ] boutique', column: 'todo' },
    { kind: 'note', key: 'n', text: 'Idee' },
    { kind: 'board', text: 'Combat', icon: '⚔️' },
    { kind: 'arrow', from: 'n', to: 'todo', text: 'mene a' },
  ])
  const [col, card, note, sub, arrow] = made
  assert.deepEqual([card.column, arrow.from, arrow.to, sub.icon, sub.text], [col.id, note.id, col.id, '⚔️', 'Combat'])
  // grille a droite de l'existant (bord droit 280 + 60), dans l'ordre des elements libres ; la carte de colonne n'a pas pris de place
  assert.deepEqual([[col.x, col.y], [note.x, note.y], [sub.x, sub.y]], [[340, 100], [700, 100], [1060, 100]])
  // tout ou rien : une cle inconnue, ou un element refuse, n'en laisse aucun
  const before = listItems(t.db, t.project.id, root.id).length
  assert.throws(() => createItems(t.db, t.userId, t.project.id, root.id, [{ kind: 'note', text: 'a' }, { kind: 'note', column: 'nulle' }]), (e: unknown) => e instanceof BoardError && /Cle inconnue/.test(e.message))
  assert.throws(() => createItems(t.db, t.userId, t.project.id, root.id, [{ kind: 'board', text: 'X' }, { kind: 'link', url: 'javascript:alert(1)' }]), (e: unknown) => e instanceof BoardError && /Element 2 \(link\)/.test(e.message))
  assert.throws(() => createItems(t.db, t.userId, t.project.id, root.id, [{ kind: 'drawing' }]), /type inconnu/)
  assert.throws(() => createItems(t.db, t.userId, t.project.id, root.id, Array.from({ length: AI_BATCH + 1 }, () => ({ kind: 'note' }))), /de 1 a/)
  assert.equal(listItems(t.db, t.project.id, root.id).length, before)
  assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM boards WHERE title = 'X'").get() as { n: number }).n, 0, 'le sous-board du lot refuse est annule aussi')
})

test('searchBoards : mots sans accents ni casse, sous-boards et liens, elements supprimes ignores', async () => {
  const t = await setup()
  const root = rootBoard(t.db, t.project.id, t.project.name)
  const [sub] = createItems(t.db, t.userId, t.project.id, root.id, [{ kind: 'board', text: 'Mécaniques' }])
  const [n1, , n3] = createItems(t.db, t.userId, t.project.id, sub.board!, [{ kind: 'note', text: 'Les COMBOS enchaînés font plus de dégâts' }, { kind: 'link', url: 'https://exemple.fr/combos', text: 'Reference' }, { kind: 'note', text: 'combos annules' }])
  deleteItems(t.db, sub.board!, [n3.id])
  const hits = searchBoards(t.db, t.project.id, 'combos enchaines')
  assert.deepEqual(hits.map((h) => [h.id, h.board, h.path]), [[n1.id, sub.board, 'Accueil / Mécaniques']])
  assert.equal(searchBoards(t.db, t.project.id, 'exemple').length, 1, 'adresse d un lien')
  assert.deepEqual(searchBoards(t.db, t.project.id, 'mecaniques').map((h) => h.id), [sub.id], 'titre d un sous-board')
  deleteItems(t.db, root.id, [sub.id])
  assert.deepEqual(searchBoards(t.db, t.project.id, 'combos'), [], 'contenu d un sous-board supprime')
})

test('Worker : arborescence, lecture, recherche, image, pose ; garde-fous (jeton, tache, projet du chat)', async () => {
  const t = await setup()
  const list = (await (await t.wget('/api/worker/boards')).json()) as { root: number; boards: { id: number; root: boolean; count: number }[] }
  assert.deepEqual(list.boards, [{ id: list.root, title: 'Accueil', icon: '', path: '', root: true, count: 0 }], "l'accueil est cree a la premiere lecture")
  // pose sur l'accueil (sans board), dont une image televersee depuis l'atelier
  const upload = (jobId: number) => t.c.app.request(`${ORIGIN}/api/worker/board-upload?jobId=${jobId}&name=plan.png`, { method: 'POST', headers: { authorization: `Bearer ${t.token}` }, body: PNG })
  assert.equal((await upload(99999)).status, 403, 'tache inconnue')
  const ref = (await (await upload(t.j1)).json()) as { source: string; ref: string }
  assert.equal(ref.source, 'upload')
  const created = (await (await t.wpost('/api/worker/board-create', { items: [{ kind: 'board', key: 's', text: 'Art' }, { kind: 'image', text: 'Plan', ...ref }, { kind: 'note', text: '**Style** cartoon' }] })).json()) as { board: { id: number; title: string }; items: { id: number; kind: string; board?: number; html?: string }[] }
  assert.deepEqual([created.board.title, created.items.map((i) => i.kind), created.items[2].html], ['Accueil', ['board', 'image', 'note'], undefined])
  const subBoard = created.items[0].board!
  // pose dans le sous-board, puis lecture
  assert.equal((await t.wpost('/api/worker/board-create', { board: subBoard, items: [{ kind: 'ref', target: list.root }] })).status, 200)
  const read = (await (await t.wget(`/api/worker/board?board=${subBoard}`)).json()) as { board: { title: string; path: string }; items: { kind: string; board: number }[] }
  assert.deepEqual([read.board.title, read.board.path, read.items.map((i) => [i.kind, i.board])], ['Art', 'Accueil / Art', [['ref', list.root]]])
  const home = (await (await t.wget('/api/worker/board')).json()) as { board: { id: number; root: boolean }; items: unknown[] }
  assert.deepEqual([home.board.id, home.board.root, home.items.length], [list.root, true, 3])
  // image : seulement celle d'un element image de ce board
  const img = await t.wget(`/api/worker/board-image?board=${list.root}&item=${created.items[1].id}`)
  assert.deepEqual([img.status, img.headers.get('x-image-mime'), (await img.arrayBuffer()).byteLength], [200, 'image/png', PNG.length])
  assert.equal((await t.wget(`/api/worker/board-image?board=${list.root}&item=${created.items[2].id}`)).status, 404, 'une note n est pas une image')
  assert.equal((await t.wget(`/api/worker/board-image?item=${created.items[1].id}`)).status, 404, 'board obligatoire')
  // recherche
  const hits = (await (await t.wget('/api/worker/board-search?q=cartoon')).json()) as { hits: { id: number }[] }
  assert.deepEqual(hits.hits.map((h) => h.id), [created.items[2].id])
  // refus clairs
  const bad = await t.wpost('/api/worker/board-create', { items: [{ kind: 'image', source: 'library', ref: '0'.repeat(32) }] })
  assert.deepEqual([bad.status, ((await bad.json()) as { error: string }).error], [404, 'Element 1 (image) : Image introuvable.'])
  assert.equal((await t.wpost('/api/worker/board-create', { board: 999999, items: [{ kind: 'note' }] })).status, 404)
  assert.equal((await t.wget('/api/worker/board?board=999999')).status, 404)
  // garde-fous : jeton, et projet de la tache (une autre tache ne voit pas ces boards)
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/boards?jobId=1`, { headers: { authorization: 'Bearer faux' } })).status, 403)
  const other = t.mk('Autre Jeu')
  const j2 = t.job(other.id)
  assert.equal((await t.wget(`/api/worker/board?board=${subBoard}`, j2)).status, 404)
  assert.equal((await t.wget(`/api/worker/board-image?board=${list.root}&item=${created.items[1].id}`, j2)).status, 404)
  assert.deepEqual(((await (await t.wget('/api/worker/board-search?q=cartoon', j2)).json()) as { hits: unknown[] }).hits, [])
  assert.equal((await t.wpost('/api/worker/board-create', { board: subBoard, items: [{ kind: 'note' }] }, j2)).status, 404)
})

test('Worker : suppression recuperable (colonne avec ses cartes), restauration ; garde-fous', async () => {
  const t = await setup()
  const made = (await (await t.wpost('/api/worker/board-create', { items: [{ kind: 'column', key: 'c', text: 'A faire' }, { kind: 'note', text: 'carte', column: 'c' }, { kind: 'note', text: 'seule' }] })).json()) as { board: { id: number }; items: { id: number }[] }
  const [col, card, solo] = made.items.map((i) => i.id)
  const del = await t.wpost('/api/worker/board-delete', { ids: [col] })
  const body = (await del.json()) as { board: { title: string }; items: { id: number; kind: string; text: string; html?: string }[] }
  assert.deepEqual([del.status, body.board.title, body.items.map((i) => [i.id, i.kind, i.text]).sort(), body.items[0].html], [200, 'Accueil', [[col, 'column', 'A faire'], [card, 'note', 'carte']], undefined])
  const left = (await (await t.wget('/api/worker/board')).json()) as { items: { id: number }[] }
  assert.deepEqual(left.items.map((i) => i.id), [solo])
  assert.equal((await t.wpost('/api/worker/board-delete', { ids: [col] })).status, 404, 'deja supprime')
  const back = (await (await t.wpost('/api/worker/board-restore', { ids: [col, card] })).json()) as { items: { id: number }[] }
  assert.deepEqual(back.items.map((i) => i.id).sort((a, b) => a - b), [col, card])
  assert.equal(((await (await t.wget('/api/worker/board')).json()) as { items: unknown[] }).items.length, 3)
  assert.equal((await t.wpost('/api/worker/board-delete', { ids: Array.from({ length: AI_BATCH + 1 }, (_, i) => i + 1) })).status, 400)
  // une autre tache (autre projet) ne touche pas a ces elements
  const j2 = t.job(t.mk('Autre Jeu').id)
  assert.equal((await t.wpost('/api/worker/board-delete', { board: made.board.id, ids: [solo] }, j2)).status, 404)
  assert.equal((await t.wpost('/api/worker/board-delete', { ids: [solo] }, j2)).status, 404, 'pas sur l accueil de l autre projet')
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/board-delete`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
})
