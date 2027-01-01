// Meilleurs jeux Roblox d'un genre, avec leurs icones ou thumbnails (atelier de visuels, voir art.ts).
//   - classements de la page « Charts » (explore-api) et recherche (omni-search) : publics, sans cle, mais NON documentes par Roblox : tout est verifie, et une source en
//     panne n'arrete pas les autres (l'utilisateur peut aussi donner des liens de jeux) ;
//   - genre d'un jeu (games.roblox.com) : vite limite (429), donc garde en base (table roblox_games).
import { randomUUID } from 'node:crypto'
import type { Db } from './db.ts'

/** Genres et sous-genres de Roblox (ceux que renvoie games.roblox.com). Un autre mot est cherche tel quel. */
export const GENRES: { name: string; subs: string[] }[] = [
  { name: 'Simulation', subs: ['Incremental Simulator', 'Tycoon', 'Idle', 'Sandbox', 'Vehicle Sim', 'Physics Sim'] },
  { name: 'RPG', subs: ['Action RPG', 'Turn-based RPG', 'Open World & Survival RPG'] },
  { name: 'Action', subs: ['Battlegrounds & Fighting', 'Open World Action', 'Music & Rhythm'] },
  { name: 'Shooter', subs: ['Deathmatch Shooter', 'Battle Royale', 'PvE Shooter'] },
  { name: 'Survival', subs: ['Escape', '1 vs All'] },
  { name: 'Obby & Platformer', subs: ['Classic Obby', 'Tower Obby', 'Runner'] },
  { name: 'Strategy', subs: ['Tower Defense', 'Board & Card Games'] },
  { name: 'Roleplay & Avatar Sim', subs: ['Life', 'Pet Care', 'Dress Up', 'Animal Sim', 'Morph Roleplay'] },
  { name: 'Adventure', subs: ['Story', 'Exploration'] },
  { name: 'Party & Casual', subs: ['Minigame', 'Quiz', 'Childhood Game'] },
  { name: 'Sports & Racing', subs: ['Sports', 'Racing'] },
  { name: 'Puzzle', subs: ['Word'] },
  { name: 'Entertainment', subs: ['Music & Audio'] },
  { name: 'Shopping', subs: ['Avatar Shopping'] },
]

export interface ChartGame { universeId: number; placeId: number | null; name: string; players: number; rating: number | null; why: string[] }
export interface ChartImage { game: ChartGame; url: string }
export interface Charts {
  /** Les meilleurs jeux du genre (ou du mot cherche), du plus interessant au moins interessant, apres ceux des liens donnes. */
  find(o: { genre: string; links: string[]; exclude: number[]; limit: number }): Promise<{ games: ChartGame[]; warnings: string[] }>
  /** Leurs icones, ou leurs thumbnails (deux pour les premiers jeux). */
  images(games: ChartGame[], kind: 'icon' | 'thumbnail', limit: number): Promise<ChartImage[]>
  download(url: string): Promise<Buffer>
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : [])
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)
const robloxId = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)
const slugOf = (name: string) => name.toLowerCase().replace(/\s*&\s*/g, '-and-').replace(/\s+/g, '-')
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const MAX_IMAGE = 6 * 1024 * 1024
const CHARTS_TTL = 6 * 3600_000
const GENRE_TTL = 30 * 24 * 3600_000
const RISING = /^(top-trending|up-and-coming|trending-in-)/

/** Identifiant de place d'un lien roblox.com/games/<id> (ou un identifiant seul). */
export const placeOfLink = (raw: string): number | null => {
  const s = raw.trim()
  const m = /^(\d{3,16})$/.exec(s) ?? /^(?:https?:\/\/)?(?:www\.|web\.)?roblox\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?games\/(\d{3,16})(?:[/?#]|$)/i.exec(s)
  return m ? Number(m[1]) : null
}

export function createCharts(db: Db, o: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Charts {
  const doFetch = o.fetchImpl ?? fetch
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms) }))
  const session = randomUUID()
  let charts: { at: number; sorts: Map<string, ChartGame[]> } | null = null

  async function json(url: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
      if (res.status === 429 && attempt < 2) { await sleep(attempt ? 12_000 : 4_000); continue }
      if (!res.ok) throw new Error(res.status === 429 ? 'Roblox limite les requetes : reessaie dans une minute' : `Roblox repond ${res.status}`)
      const body = (await res.json()) as unknown
      if (!isObj(body)) throw new Error('reponse de Roblox illisible')
      return body
    }
  }

  const gameOf = (g: Record<string, unknown>, why: string[]): ChartGame | null => {
    const universeId = robloxId(g.universeId)
    if (!universeId || g.isSponsored === true || typeof g.name !== 'string') return null
    const up = count(g.totalUpVotes), down = count(g.totalDownVotes)
    return { universeId, placeId: robloxId(g.rootPlaceId), name: g.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 100), players: count(g.playerCount), rating: up + down >= 50 ? up / (up + down) : null, why }
  }

  /** Toutes les listes de la page Charts : « top-trending », « trending-in-simulation »... */
  async function loadCharts(): Promise<Map<string, ChartGame[]>> {
    if (charts && Date.now() - charts.at < CHARTS_TTL) return charts.sorts
    const sorts = new Map<string, ChartGame[]>()
    let token = ''
    for (let page = 0; page < 8; page++) {
      const b = await json(`https://apis.roblox.com/explore-api/v1/get-sorts?sessionId=${session}&device=all&country=all${token ? `&sortsPageToken=${encodeURIComponent(token)}` : ''}`)
      for (const s of arr(b.sorts)) {
        if (typeof s.sortId !== 'string') continue
        const list = arr(s.games).flatMap((g) => gameOf(g, [typeof s.sortDisplayName === 'string' ? s.sortDisplayName.slice(0, 60) : '']) ?? [])
        if (list.length) sorts.set(s.sortId, list)
      }
      token = typeof b.nextSortsPageToken === 'string' ? b.nextSortsPageToken : ''
      if (!token) break
    }
    if (sorts.size) charts = { at: Date.now(), sorts }
    return sorts
  }

  async function search(query: string, pages = 3): Promise<ChartGame[]> {
    const out: ChartGame[] = []
    let token = ''
    for (let page = 0; page < pages; page++) {
      const b = await json(`https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(query)}&sessionId=${session}&pageType=all${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`)
      for (const group of arr(b.searchResults)) if (group.contentGroupType === 'Game') for (const g of arr(group.contents)) { const x = gameOf(g, []); if (x) out.push(x) }
      token = typeof b.nextPageToken === 'string' ? b.nextPageToken : ''
      if (!token) break
    }
    return out
  }

  /** Genre et sous-genre de ces jeux : ceux deja connus viennent de la base, les autres de Roblox (50 par requete). */
  async function genresOf(ids: number[]): Promise<Map<number, { l1: string; l2: string }>> {
    const out = new Map<number, { l1: string; l2: string }>()
    const read = db.prepare('SELECT genre_l1, genre_l2 FROM roblox_games WHERE universe_id = ? AND fetched_at > ?')
    const missing = ids.filter((id) => {
      const r = read.get(id, Date.now() - GENRE_TTL) as { genre_l1: string; genre_l2: string } | undefined
      if (r) out.set(id, { l1: r.genre_l1, l2: r.genre_l2 })
      return !r
    })
    const save = db.prepare('INSERT INTO roblox_games (universe_id, genre_l1, genre_l2, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(universe_id) DO UPDATE SET genre_l1 = excluded.genre_l1, genre_l2 = excluded.genre_l2, fetched_at = excluded.fetched_at')
    for (let i = 0; i < missing.length; i += 50) {
      const b = await json(`https://games.roblox.com/v1/games?universeIds=${missing.slice(i, i + 50).join(',')}`)
      for (const g of arr(b.data)) {
        const id = robloxId(g.id)
        if (!id) continue
        const v = { l1: String(g.genre_l1 ?? '').slice(0, 60), l2: String(g.genre_l2 ?? '').slice(0, 60) }
        save.run(id, v.l1, v.l2, Date.now())
        out.set(id, v)
      }
    }
    return out
  }

  async function fromLinks(links: string[]): Promise<ChartGame[]> {
    const ids: number[] = []
    for (const l of links.slice(0, 20)) {
      const place = placeOfLink(l)
      if (!place) continue
      const id = robloxId((await json(`https://apis.roblox.com/universes/v1/places/${place}/universe`)).universeId)
      if (id && !ids.includes(id)) ids.push(id)
    }
    if (!ids.length) return []
    return arr((await json(`https://games.roblox.com/v1/games?universeIds=${ids.join(',')}`)).data)
      .flatMap((g) => gameOf({ universeId: g.id, rootPlaceId: g.rootPlaceId, name: g.name, playerCount: g.playing }, ['Lien donne']) ?? [])
  }

  return {
    async find({ genre, links, exclude, limit }) {
      const warnings: string[] = []
      const attempt = async <T>(what: string, run: () => Promise<T>, fallback: T): Promise<T> => {
        try { return await run() } catch (e) { warnings.push(`${what} : ${e instanceof Error ? e.message.slice(0, 120) : 'erreur'}`); return fallback }
      }
      const given = links.length ? await attempt('Liens donnes', () => fromLinks(links), []) : []
      if (links.length && !given.length) warnings.push("Aucun des liens donnes n'a ete reconnu.")

      // le meilleur de chaque source : un jeu vu deux fois cumule ses raisons
      const pool = new Map<number, ChartGame & { rank: number }>()
      const add = (list: ChartGame[], ranked: boolean) => list.forEach((g, i) => {
        const known = pool.get(g.universeId)
        if (known) { known.why = [...new Set([...known.why, ...g.why])]; known.rating ??= g.rating; known.players = Math.max(known.players, g.players); if (ranked) known.rank = Math.min(known.rank, i) }
        else pool.set(g.universeId, { ...g, why: [...g.why], rank: ranked ? i : 0 })
      })
      const main = GENRES.find((g) => same(g.name, genre))
      const parent = main ?? GENRES.find((g) => g.subs.some((s) => same(s, genre)))
      const sub = main ? undefined : parent?.subs.find((s) => same(s, genre))

      const sorts = await attempt('Classements Roblox', loadCharts, new Map<string, ChartGame[]>())
      if (parent) add(sorts.get(`trending-in-${slugOf(parent.name)}`) ?? [], false)
      if (!main || pool.size < limit) add(await attempt('Recherche Roblox', () => search(genre), []), !parent)
      if (sub || (main && pool.size > (sorts.get(`trending-in-${slugOf(main.name)}`)?.length ?? 0))) {
        // un (sous-)genre connu : on ne garde que les jeux que Roblox y classe ; s'ils sont trop peu, les autres resultats completent
        const ids = [...pool.values()].sort((a, b) => b.players - a.players).slice(0, 200).map((g) => g.universeId)
        const genres = await attempt('Genres des jeux', () => genresOf(ids), new Map<number, { l1: string; l2: string }>())
        const fits = ids.filter((id) => { const g = genres.get(id); return !!g && (sub ? same(g.l2, sub) : same(g.l1, main!.name)) })
        if (fits.length >= 8) for (const id of [...pool.keys()]) if (!fits.includes(id)) pool.delete(id)
      }
      // ce qui monte en ce moment passe devant : un tres gros jeu attire des joueurs meme avec une image moyenne
      for (const [id, list] of sorts) if (RISING.test(id)) for (const g of list) { const p = pool.get(g.universeId); if (p) p.why = [...new Set([...p.why, ...g.why])] }
      const score = (g: ChartGame & { rank: number }) => Math.log10(g.players + 10) + (g.why.length ? 0.7 : 0) + (g.rating === null ? 0 : Math.max(-0.5, (g.rating - 0.8) * 2)) - g.rank / 50
      const best = [...pool.values()].filter((g) => !exclude.includes(g.universeId) && !given.some((x) => x.universeId === g.universeId)).sort((a, b) => score(b) - score(a))
        .map(({ rank: _, ...g }): ChartGame => g)
      return { games: [...given, ...best].slice(0, limit), warnings }
    },

    async images(games, kind, limit) {
      const byId = new Map(games.map((g) => [g.universeId, g]))
      const ids = games.map((g) => g.universeId)
      const ok = (t: Record<string, unknown>) => (t.state === 'Completed' && typeof t.imageUrl === 'string' ? t.imageUrl : null)
      if (!ids.length) return []
      if (kind === 'icon') {
        const b = await json(`https://thumbnails.roblox.com/v1/games/icons?universeIds=${ids.join(',')}&size=512x512&format=Png&isCircular=false`)
        const urls = new Map(arr(b.data).map((t) => [t.targetId, ok(t)]))
        return games.flatMap((game) => { const url = urls.get(game.universeId); return url ? [{ game, url }] : [] }).slice(0, limit)
      }
      const b = await json(`https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${ids.join(',')}&countPerUniverse=2&defaults=true&size=768x432&format=Png`)
      const found = new Map(arr(b.data).map((x) => [x.universeId, arr(x.thumbnails).flatMap((t) => ok(t) ?? [])]))
      const out: ChartImage[] = []
      for (const i of [0, 1]) for (const id of ids) { const url = found.get(id)?.[i]; if (url) out.push({ game: byId.get(id)!, url }) }
      return out.slice(0, limit)
    },

    async download(url) {
      const u = new URL(url)
      if (u.protocol !== 'https:' || !/(^|\.)rbxcdn\.com$/.test(u.hostname)) throw new Error("adresse d'image inattendue")
      const res = await doFetch(u, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (!res.ok) throw new Error(`image indisponible (${res.status})`)
      if (Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE) throw new Error('image trop grosse')
      const data = Buffer.from(await res.arrayBuffer())
      if (data.length > MAX_IMAGE) throw new Error('image trop grosse')
      return data
    },
  }
}
