// Outils « sons » de l'IA d'un chat (voir tools.ts), via ElevenLabs. Le Host tient la cle d'API et fait les appels (voir host/src/elevenlabs.ts) ; rien n'est ecrit dans l'atelier.
//   sound_generate  cree un effet sonore (1 a 4 variantes) ou une musique ; l'utilisateur les ecoute sous la reponse. L'IA, elle, n'entend rien : elle ne recoit que la duree ;
//   sound_search    cherche dans la bibliotheque de sons de l'utilisateur et parmi les sons du projet, avec leur reference Roblox ;
//   sound_publish   publie des sons sur Roblox (asset Audio) et renvoie leurs rbxassetid://.
// Les erreurs du Host sont ecrites pour l'IA (pas de cle, credits, abonnement...) : on les lui transmet telles quelles.
import type { JobContext } from './jobs.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const MAX_VARIANTS = 4
/** Generations par reponse (garde-fou des credits). */
export const MAX_PER_TURN = { effect: 24, music: 4 } as const

export interface SoundInfo { id: string; kind: 'effect' | 'music'; title: string; prompt: string; duration: number; loop: boolean; credits: number | null; status: string; reference: string | null; error: string | null; description: string; category: string; tags: string; /** dans la bibliotheque de l'utilisateur */ library: boolean; /** publie par un autre proprietaire que celui du projet */ foreign: boolean }
export interface SoundQuery { query?: string; kind?: string; category?: string }
export interface SoundApi {
  generate(o: { kind: 'effect' | 'music'; title: string; prompt: string; duration?: number; loop?: boolean; vocals?: boolean; category?: string; tags?: string[] }): Promise<SoundInfo>
  search(q: SoundQuery): Promise<{ sounds: SoundInfo[]; categories: string[] }>
  publish(ids: string[]): Promise<SoundInfo[]>
}

const ID = /^[0-9a-f]{32}$/
const REF = /^rbxassetid:\/\/\d{1,20}$/

/** Lit un son envoye par le Host ; null s'il est mal forme. */
export function parseSound(raw: unknown): SoundInfo | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  if (typeof o.id !== 'string' || !ID.test(o.id)) return null
  const s = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
  return {
    id: o.id, kind: o.kind === 'music' ? 'music' : 'effect', title: s(o.title, 50), prompt: s(o.prompt, 2000), duration: typeof o.duration === 'number' ? o.duration : 0, loop: o.loop === true,
    credits: typeof o.credits === 'number' ? o.credits : null, status: s(o.status, 30), reference: typeof o.reference === 'string' && REF.test(o.reference) ? o.reference : null, error: s(o.error, 300) || null,
    description: s(o.description, 160), category: s(o.category, 40), tags: s(o.tags, 300), library: o.library === true, foreign: o.foreign === true,
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 700)
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const facts = (x: SoundInfo) => `${x.kind === 'music' ? 'musique' : x.loop ? 'effet en boucle' : 'effet'}, ${x.duration.toFixed(1)} s`
const state = (x: SoundInfo) => (x.status === 'published' && x.reference ? `sur Roblox : ${x.reference}${x.foreign ? " (ATTENTION : publie par un autre compte ou groupe que celui du projet : il peut rester muet dans ce jeu tant que l'utilisateur ne l'a pas autorise dans les permissions de l'asset, Creator Hub ; previens-le)" : ''}`
  : x.status === 'publishing' ? 'moderation Roblox en cours (rappelle sound_publish plus tard avec le meme id)'
    : x.status === 'needs-confirmation' ? "a publier par l'utilisateur (bouton « Publier sur Roblox » sous le son : la publication automatique est desactivee)"
      : x.status === 'failed' ? `ECHEC de la publication : ${x.error ?? 'erreur'}` : 'pas encore publie sur Roblox')

export function soundTools(s: { ctx: Pick<JobContext, 'event'>; api: SoundApi }): ToolDef[] {
  const made = { effect: 0, music: 0 }

  const generate: ToolDef = {
    name: 'sound_generate',
    description: "Cree un effet sonore ou une musique avec ElevenLabs ; l'utilisateur l'ecoute sous ta reponse. A utiliser quand le jeu a besoin d'un son (coup, pas, clic d'interface, ambiance, jingle, musique de fond) ou quand l'utilisateur en demande un. "
      + "Cherche D'ABORD avec sound_search : la bibliotheque de l'utilisateur en a peut-etre deja un qui convient. Pas besoin de demander l'accord, mais chaque son consomme des credits de l'utilisateur : ne cree que ce qui sert, a la duree utile. "
      + "TU N'ENTENDS PAS le resultat : ne pretends jamais l'avoir ecoute ni qu'il est reussi, c'est l'utilisateur qui juge. Quand le choix compte, propose 2 ou 3 variantes (`count`). "
      + "`prompt`, de preference en anglais. Effet : la source, l'action, la matiere, le lieu, puis un terme de metier (« short punchy sword slash hitting metal armor, one-shot, dry, no music ») ; un seul evenement par son. "
      + "Musique : genre, tempo, instruments, humeur, usage (« cheerful 120 BPM marimba and ukulele, casual game lobby background »), sans nom d'artiste ni d'oeuvre.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['effect', 'music'] },
        title: { type: 'string', description: "Nom court du son (50 caracteres au plus) : c'est aussi le nom de l'asset sur Roblox." },
        prompt: { type: 'string', description: 'Description du son : 450 caracteres au plus pour un effet, 2000 pour une musique.' },
        duration: { type: 'number', description: 'Duree en secondes. Effet : 0.5 a 30. Musique : 3 a 240. Sans valeur, ElevenLabs choisit : donne-la des que tu la connais (un clic : 0.5, un coup : 1, une ambiance : 15 a 30).' },
        loop: { type: 'boolean', description: 'Effet seulement : son qui boucle sans raccord (ambiance, moteur, feu). Mets aussi Looped = true sur le Sound.' },
        vocals: { type: 'boolean', description: 'Musique seulement : autorise le chant. Sans lui, instrumental.' },
        category: { type: 'string', description: "Situation d'usage, un mot (interface, combat, pas, impact, ambiance, nature, creature, vehicule, magie, recompense, musique...) : elle range le son dans la bibliotheque. Reutilise les categories donnees par sound_search." },
        tags: { type: 'array', items: { type: 'string' }, description: '3 a 6 mots-cles en francais ET en anglais (epee, sword, metal), pour le retrouver plus tard.' },
        count: { type: 'integer', minimum: 1, maximum: MAX_VARIANTS, description: 'Effet seulement : nombre de variantes (1 par defaut).' },
      },
      required: ['kind', 'title', 'prompt'],
    },
    async run(args, signal): Promise<ToolResult> {
      const kind = args.kind
      if (kind !== 'effect' && kind !== 'music') return text('kind : « effect » ou « music ».', true)
      const title = str(args.title)
      const prompt = str(args.prompt)
      if (!title || !prompt) return text('Donne un titre et une description.', true)
      if (kind === 'music' && args.loop === true) return text("`loop` ne vaut que pour un effet : pour une musique de fond, decris une musique qui boucle et mets Looped = true sur le Sound.", true)
      const count = args.count === undefined ? 1 : Number(args.count)
      if (!Number.isInteger(count) || count < 1 || count > (kind === 'music' ? 1 : MAX_VARIANTS)) return text(kind === 'music' ? 'Une musique a la fois.' : `count : entre 1 et ${MAX_VARIANTS}.`, true)
      if (made[kind] + count > MAX_PER_TURN[kind]) return text(`Limite atteinte : ${MAX_PER_TURN[kind]} ${kind === 'music' ? 'musiques' : 'effets'} par reponse (${made[kind]} deja crees). Montre ce que tu as et laisse l'utilisateur choisir.`, true)
      made[kind] += count
      const done: SoundInfo[] = []
      let error = ''
      // une variante apres l'autre : le nombre de generations simultanees est limite par l'abonnement
      for (let i = 0; i < count && !signal.aborted; i++) {
        s.ctx.event('info', kind === 'music' ? 'ElevenLabs compose la musique…' : `ElevenLabs cree l'effet${count > 1 ? ` (${i + 1}/${count})` : ''}…`)
        try {
          done.push(await s.api.generate({ kind, title: count > 1 ? `${title.slice(0, 47)} ${i + 1}` : title, prompt, ...(typeof args.duration === 'number' ? { duration: args.duration } : {}), ...(args.loop === true ? { loop: true } : {}), ...(args.vocals === true ? { vocals: true } : {}), ...(str(args.category) ? { category: str(args.category).slice(0, 40) } : {}), ...(Array.isArray(args.tags) ? { tags: args.tags.map(str).filter(Boolean).slice(0, 8) } : {}) }))
        } catch (e) { error = msg(e); break }
      }
      made[kind] -= count - done.length // une generation ratee ne compte pas dans la limite
      if (!done.length) return text(error || 'Annule.', true)
      const credits = done.reduce((n, x) => n + (x.credits ?? 0), 0)
      return text(`${done.length} son(s) cree(s), que l'utilisateur peut ecouter sous ta reponse${credits ? ` (${credits} credits)` : ''} :\n${done.map((x) => `- « ${x.title} » : id ${x.id} (${facts(x)})`).join('\n')}${error ? `\nLa suite a echoue : ${error}` : ''}\n`
        + "Pour t'en servir dans le jeu, appelle sound_publish avec l'id : il te donne le rbxassetid:// a mettre dans SoundId. "
        + (done.length > 1 ? "Il y a plusieurs variantes : laisse l'utilisateur choisir, ne publie que la sienne." : "Dis a l'utilisateur de l'ecouter : tu ne l'as pas entendu."))
    },
  }

  const search: ToolDef = {
    name: 'sound_search',
    description: "Cherche dans la bibliotheque de sons de l'utilisateur (tous projets confondus : sons qu'il a deposes, sons gardes) et parmi les sons deja crees dans ce projet : id, description, duree, et reference rbxassetid:// s'ils sont sur Roblox. A appeler avant d'en creer un nouveau. "
      + "`query` : quelques mots-cles, essaie en francais puis en anglais ; un identifiant complet retrouve ce son ; sans rien, les plus recents. `category` et `kind` filtrent.",
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, kind: { type: 'string', enum: ['effect', 'music'] }, category: { type: 'string', description: 'Une des categories existantes (listees dans la reponse).' } } },
    async run(args): Promise<ToolResult> {
      try {
        const q = { query: str(args.query).slice(0, 200), kind: str(args.kind), category: str(args.category).slice(0, 40) }
        const { sounds: list, categories } = await s.api.search(q)
        const known = categories.length ? `\nCategories de la bibliotheque : ${categories.join(', ')}.` : ''
        if (!list.length) return text(`${q.query || q.kind || q.category ? "Aucun son ne correspond : essaie d'autres mots (francais, anglais), ou sans filtre." : 'Aucun son pour le moment.'}${known}`)
        return text(`${list.length} son(s) :\n${list.map((x) => `- « ${x.title} » : id ${x.id} (${facts(x)}${x.category ? `, ${x.category}` : ''}${x.library ? ', bibliotheque' : ''}), ${state(x)}${x.description || x.prompt || x.tags ? `\n    ${[x.description || x.prompt.slice(0, 160), x.tags.replaceAll(',', ', ')].filter(Boolean).join(' — ')}` : ''}`).join('\n')}${known}`)
      } catch (e) { return text(`Recherche impossible : ${msg(e)}`, true) }
    },
  }

  const publish: ToolDef = {
    name: 'sound_publish',
    description: "Publie sur Roblox (compte et groupe du projet) des sons de sound_search ou sound_generate, et te donne leurs rbxassetid:// a ecrire dans SoundId. N'invente jamais un rbxassetid:// toi-meme. "
      + "Roblox limite le nombre de sons envoyes par mois et un son publie ne se remplace pas : ne publie que les sons gardes, jamais toutes les variantes. La moderation peut prendre du temps : si un son est « en cours », rappelle l'outil plus tard avec le meme id (il n'est pas renvoye).",
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, description: 'Identifiants des sons (10 au plus).' } }, required: ['ids'] },
    async run(args): Promise<ToolResult> {
      const ids = Array.isArray(args.ids) ? [...new Set(args.ids.map((x) => str(x).toLowerCase()))] : []
      if (!ids.length || ids.some((x) => !ID.test(x))) return text('Donne les identifiants renvoyes par sound_generate ou sound_search.', true)
      try {
        const list = await s.api.publish(ids)
        return text(list.map((x) => `- « ${x.title} » (${x.id}) : ${state(x)}`).join('\n'), list.length > 0 && list.every((x) => x.status === 'failed'))
      } catch (e) { return text(`Publication impossible : ${msg(e)}`, true) }
    },
  }

  return [generate, search, publish]
}
