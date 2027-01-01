import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.ts'
import { createCharts, placeOfLink } from '../src/roblox-charts.ts'

const game = (id: number, name: string, players: number, over = {}) => ({ universeId: id, rootPlaceId: id * 10, name, playerCount: players, totalUpVotes: 900, totalDownVotes: 100, ...over })
/** Faux Roblox : reponses par morceau d'adresse, et journal des appels. */
function fake(routes: Record<string, (url: URL) => unknown>) {
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    calls.push(url.href)
    const hit = Object.entries(routes).find(([k]) => url.href.includes(k))
    const body = hit?.[1](url)
    if (body instanceof Response) return body
    return body === undefined ? new Response('', { status: 404 }) : Response.json(body)
  }) as typeof fetch
  const waits: number[] = []
  return { calls, waits, charts: (db = openDb(':memory:')) => createCharts(db, { fetchImpl, sleep: async (ms) => { waits.push(ms) } }) }
}
const sorts = { sorts: [{ sortId: 'trending-in-simulation', sortDisplayName: 'Trending in Simulation', games: [game(1, 'Un', 1000), game(2, 'Deux', 50_000), game(3, 'Le mien', 900_000)] }, { sortId: 'top-trending', sortDisplayName: 'Top Trending', games: [game(1, 'Un', 1000)] }, { sortId: 'most-popular', sortDisplayName: 'Most Popular', games: [game(9, 'Hors genre', 999_999)] }] }

test('liens de jeux : identifiant de place, formes acceptees, le reste refuse', () => {
  assert.equal(placeOfLink('https://www.roblox.com/games/2753915549/Blox-Fruits'), 2753915549)
  assert.equal(placeOfLink('roblox.com/fr/games/123456?x=1'), 123456)
  assert.equal(placeOfLink('123456'), 123456)
  for (const bad of ['https://evil.com/roblox.com/games/123', 'https://www.roblox.com/users/123', 'https://roblox.com.evil.com/games/123', 'abc', '']) assert.equal(placeOfLink(bad), null, bad)
})

test('genre principal : classement du genre, sans mes jeux, ni ceux d un autre genre ; les listes sont gardees en memoire', async () => {
  const f = fake({ 'get-sorts': () => sorts })
  const c = f.charts()
  const r = await c.find({ genre: 'simulation', links: [], exclude: [3], limit: 2 })
  assert.deepEqual(r.games.map((g) => g.universeId).sort(), [1, 2])
  assert.deepEqual(r.warnings, [])
  assert.ok(r.games.find((g) => g.universeId === 1)!.why.includes('Top Trending'), 'ce qui monte est signale')
  await c.find({ genre: 'Simulation', links: [], exclude: [], limit: 2 })
  assert.equal(f.calls.filter((u) => u.includes('get-sorts')).length, 1)
})

test('sous-genre : seuls les jeux que Roblox y classe, genres gardes en base ; un jeu sponsorise est ignore', async () => {
  const many = Array.from({ length: 12 }, (_, i) => game(100 + i, `Jeu ${i}`, 1000 - i))
  const f = fake({
    'get-sorts': () => sorts, 'omni-search': () => ({ searchResults: [{ contentGroupType: 'Game', contents: [...many, game(500, 'Pub', 1e6, { isSponsored: true })] }, { contentGroupType: 'User', contents: [game(501, 'x', 1)] }] }),
    'v1/games?': (u) => ({ data: u.searchParams.get('universeIds')!.split(',').map(Number).map((id) => ({ id, genre_l1: 'Simulation', genre_l2: id >= 100 && id < 110 ? 'Tycoon' : 'Idle' })) }),
  })
  const db = openDb(':memory:')
  const r = await f.charts(db).find({ genre: 'Tycoon', links: [], exclude: [], limit: 30 })
  assert.deepEqual(r.games.map((g) => g.universeId).sort((a, b) => a - b), many.slice(0, 10).map((g) => g.universeId))
  const before = f.calls.length
  await f.charts(db).find({ genre: 'Tycoon', links: [], exclude: [], limit: 30 })
  assert.ok(!f.calls.slice(before).some((u) => u.includes('v1/games?')), 'les genres viennent de la base')
})

test('une source en panne n arrete pas les autres ; 429 : on attend puis on reessaie ; les liens passent en premier', async () => {
  let limited = 1
  const f = fake({
    'get-sorts': () => new Response('', { status: 500 }),
    'omni-search': () => (limited-- > 0 ? new Response('', { status: 429 }) : { searchResults: [{ contentGroupType: 'Game', contents: [game(7, 'Peche', 10)] }] }),
    '/places/123456/universe': () => ({ universeId: 42 }), 'v1/games?': () => ({ data: [{ id: 42, rootPlaceId: 123456, name: 'Donne', playing: 5 }] }),
  })
  const r = await f.charts().find({ genre: 'fishing', links: ['https://www.roblox.com/games/123456/x'], exclude: [], limit: 10 })
  assert.deepEqual(r.games.map((g) => [g.universeId, g.why[0] ?? '']), [[42, 'Lien donne'], [7, '']])
  assert.equal(r.warnings.length, 1)
  assert.equal(f.waits.length, 1)
})

test('images : une icone par jeu, deux thumbnails au plus (les premieres d abord) ; telechargement borne aux serveurs d images de Roblox', async () => {
  const t = (u: string) => ({ state: 'Completed', imageUrl: `https://tr.rbxcdn.com/${u}` })
  const f = fake({
    'games/icons': () => ({ data: [{ targetId: 1, ...t('i1') }, { targetId: 2, state: 'Blocked', imageUrl: null }] }),
    'multiget/thumbnails': () => ({ data: [{ universeId: 1, thumbnails: [t('a'), t('b')] }, { universeId: 2, thumbnails: [t('c')] }] }),
    'tr.rbxcdn.com': () => new Response('octets'),
  })
  const c = f.charts()
  const games = [1, 2].map((id) => ({ universeId: id, placeId: null, name: `J${id}`, players: 1, rating: null, why: [] }))
  assert.deepEqual((await c.images(games, 'icon', 10)).map((i) => i.url), ['https://tr.rbxcdn.com/i1'])
  assert.deepEqual((await c.images(games, 'thumbnail', 10)).map((i) => i.url.slice(-1)), ['a', 'c', 'b'])
  assert.equal(String(await c.download('https://tr.rbxcdn.com/a')), 'octets')
  for (const bad of ['http://tr.rbxcdn.com/a', 'https://127.0.0.1/a', 'https://rbxcdn.com.evil.com/a']) await assert.rejects(c.download(bad), /inattendue/)
})
