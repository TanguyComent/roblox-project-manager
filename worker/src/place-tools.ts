// Outil « places de test » de l'IA d'un chat (voir tools.ts) : test_place.
//   lease    reserver une place de test pour un EMPLACEMENT du jeu (`place` : lobby, game...) et y ouvrir Studio sur ce Worker, synchronise. Le Host y
//            publie la branche RoGit du chat (sa 3D ; creee depuis main, la 3D de DEVELOP, a la premiere reservation) ; si ce chat a une place en test
//            (Testing), il la reprend telle quelle (l'utilisateur lui a fait un retour).
//   release  liberer : Studio est ferme d'office et sa fermeture VERIFIEE (sinon rien n'est libere : une place ouverte dans Studio ne peut pas etre
//            telechargee ni publiee), le compilateur et rojo serve sont arretes, puis le Host COMMITE la place sur la branche RoGit du chat et la met en
//            Testing (publiee pour que l'utilisateur teste, `test: true`) ou la rend (Available).
//   sync     relancer la compilation et le sync Rojo (faits automatiquement par lease).
//   restart  fermer puis rouvrir Studio sur la place (bloque, rendu 3D noir...) sans la liberer, puis resynchroniser.
//   rogit_status / rogit_merge  la 3D du chat dans RoGit (voir host/src/rogit.ts) : sa branche face a main (DEVELOP), et la fusion de main dans sa
//            branche, Studio ferme (conflits resolus d'avance par l'IA, sinon la fusion est annulee et les conflits lui sont rendus).
//            L'IA n'a acces qu'a SA branche (chat-<id>, choisie par le Host d'apres la tache) et seulement dans le sens main -> sa branche : c'est
//            l'utilisateur qui fusionne sa 3D dans main (bouton « Merger dans main » du chat, case « 3D »), puis DEVELOP est reconstruite.
// Sync : dans le dossier de la branche (ouverte au besoin), « npm run dev -- <emplacement> » (compilateur roblox-ts du template, en continu) puis
// « rojo serve places/<emplacement>/<emplacement>.project.json » sur un port libre ; le Worker connecte le Studio de la place a ce serveur via le
// plugin Rojo patche (CoreGui.RpmRojoBridge, voir rojo.ts). Un projet sans emplacements : rojo serve du projet a la racine, sans compilation.
// Un tour qui se termine avec une place encore en travail la libere (Available) : voir finish().
// La cle Roblox reste sur le Host : seuls des fichiers de place transitent.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Compiler } from './compile.ts'
import type { JobContext } from './jobs.ts'
import { bridgeCode, parseBridge, rojoVersionsMatch, type RojoServer } from './rojo.ts'
import type { Studio } from './studio.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

const SLOT = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/

/** Ce que le Worker demande au Host (voir upload.ts) ; remplacable en test. */
export interface PlacesApi {
  lease(slot: string | null): Promise<Record<string, unknown>>
  /** Le Host commite la place (Studio ferme) sur la branche RoGit du chat, puis la met en test ou la rend. */
  release(state: 'testing' | 'available'): Promise<Record<string, unknown>>
  /** La 3D du chat dans RoGit : « status » ou « merge » (main dans sa branche, avec des resolutions de conflits donnees d'avance). */
  rogit(action: 'status' | 'merge', slot: string | null, resolutions?: Record<string, unknown>): Promise<Record<string, unknown>>
  /** Changement 3D de DEVELOP repete sur la place de test : le Host le garde pour validation par l'utilisateur. */
  developPropose(p: { title: string; script: string; slot: string | null; rehearsal: string }): Promise<{ id: number }>
  /** Verrou de DEVELOP pour un changement valide, et de quoi l'appliquer (le script valide, tel quel). */
  developApply(patchId: number): Promise<Record<string, unknown>>
  developDone(patchId: number, r: { ok: boolean; retry?: boolean; error?: string | null; version?: number | null }): Promise<void>
  /** Construction de DEVELOP (tache place.build) : le code construit par Rojo, que le Host assemble avec la 3D de RoGit main et publie. */
  developBuild?: import('./place-build.ts').BuildUpload
}

export interface PlaceToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  api?: PlacesApi
  studio?: Studio
  /** Branche de travail : ouverte ? et son dossier. */
  project: () => { open: boolean; dir: string | null }
  /** Ouvre la branche de travail du chat si besoin ; renvoie son dossier (null : pas de depot). */
  openBranch?: () => Promise<string | null>
  /** Lance « rojo serve » dans un dossier, sur le projet donne (voir rojo.ts) ; absent : pas de sync. */
  serve?: (dir: string, project: string | null) => Promise<RojoServer>
  /** Version du plugin Rojo patche installe dans Studio (voir rojo.ts), pour expliquer un echec de connexion. */
  rojoPluginVersion?: string | null
  /** Lance le compilateur d'un emplacement (voir compile.ts). */
  compile?: (dir: string, slot: string) => Promise<Compiler>
}

const s = (v: unknown, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '')
const msg = (e: unknown) => (e instanceof Error ? e.message.slice(0, 400) : 'erreur')

export function placeTools(st: PlaceToolsState): { tools: ToolDef[]; finish(): Promise<void>; instance(): string | null } {
  /** La place sur laquelle l'IA travaille pendant ce tour : instance de Studio (outils studio_*), compilateur et serveur Rojo. */
  let working: { placeId: string; universeId: string; userId: string | null; label: string; slot: string | null; instanceId: string | null; server: RojoServer | null; compiler: Compiler | null } | null = null
  const branchDir = () => { const p = st.project(); return p.open && p.dir ? p.dir : null }

  const stopSync = async () => {
    if (working?.compiler) { await working.compiler.stop().catch(() => {}); working.compiler = null }
    if (working?.server) { await working.server.stop().catch(() => {}); working.server = null }
  }

  /**
   * Sauvegarde la place de travail dans Studio (sur Roblox) : sans elle, ce que l'IA a fait dans Studio est perdu a la fermeture, et une place publiee pour un test
   * n'a rien de son travail. Faite d'office a la liberation et a la relance, que l'IA y ait pense ou non.
   */
  async function saveWorking(why: string): Promise<{ ok: boolean; note: string }> {
    if (!working?.instanceId || !st.studio) return { ok: true, note: '' }
    st.ctx.event('info', `Sauvegarde de la place ${working.label}…`)
    const r = await st.studio.save(working.instanceId, `Agent : ${why}`).catch((e: unknown) => ({ status: 'Failed', version: null, message: msg(e) }))
    if (r.status === 'Saved') return { ok: true, note: `Place sauvegardee${r.version ? ` (version ${r.version})` : ''}.` }
    if (r.status === 'NotNeeded') return { ok: true, note: 'Place deja sauvegardee (aucun changement depuis).' }
    return { ok: false, note: `La SAUVEGARDE de la place a echoue (${r.status}${r.message ? ` : ${s(r.message, 200)}` : ''}).` }
  }

  /** Liberation : sauvegarde, fermeture de Studio et du sync, puis le Host commite la place dans RoGit et la met en test ou la rend. */
  async function release(state: 'testing' | 'available', o: { mustSave: boolean } = { mustSave: true }): Promise<ToolResult> {
    const api = st.api!
    const saved = await saveWorking(state === 'testing' ? 'a tester' : 'liberation')
    if (!saved.ok && o.mustSave) return text(`${saved.note} La place n'est PAS liberee : commitee ou publiee maintenant, elle n'aurait pas ton travail. Arrete le mode Play s'il tourne (studio_start_stop_play), sauvegarde avec studio_save_place, puis rappelle test_place(action="release").`, true)
    const notes: string[] = saved.note ? [saved.note] : []
    if (!saved.ok) st.ctx.event('warn', `${saved.note} La place est liberee quand meme (fin du tour).`)
    if (working && st.studio) {
      // fermer AVANT de publier, et verifier : Roblox refuse de publier une place ouverte dans Studio
      const closed = await closeStudio()
      if (!closed.ok) return text(`${closed.note} La place n'est PAS liberee (elle ne pourrait pas etre publiee tant que Studio est ouvert dessus). Rappelle test_place(action="release") dans une minute ; si ca persiste, previens l'utilisateur.`, true)
      notes.push(closed.note)
    }
    await stopSync()
    st.ctx.event('info', 'Commit de la place dans RoGit…')
    let r: Record<string, unknown>
    try { r = await api.release(state) } catch (e) { return text(`Liberation impossible : ${msg(e)}${notes.length ? `\n${notes.join('\n')}` : ''}`, true) }
    working = null
    const released = r.released && typeof r.released === 'object' ? (r.released as Record<string, unknown>) : null
    if (!released) return text(`Ce chat n'avait pas de place de test.${notes.length ? `\n${notes.join('\n')}` : ''}`)
    const where = `« ${s(released.label, 60)} »${released.slot ? ` (${s(released.slot, 32)})` : ''}, place ${s(released.placeId, 20)}`
    const rg = r.rogit && typeof r.rogit === 'object' ? (r.rogit as Record<string, unknown>) : null
    if (r.state === 'kept') {
      st.ctx.event('warn', `Commit RoGit impossible : ${s(r.error, 200)}`)
      return text(`${s(r.error, 400)}. Studio est ferme ; la place de test ${where} RESTE A TOI (marquee « a tester » pour que rien ne l'ecrase) : sa sauvegarde n'est pas perdue, mais ta 3D n'est pas versionnee. Previens l'utilisateur ; rappelle test_place(action="release") plus tard pour recommiter.${notes.length ? `\n${notes.join('\n')}` : ''}`, true)
    }
    if (rg) {
      const commitNote = rg.created === true ? `3D commitee dans RoGit sur ta branche ${s(rg.branch, 40)} (commit ${s(rg.commit, 64).slice(0, 8)} : ${s(rg.text, 200)}).` : `RoGit : rien de nouveau a commiter sur ${s(rg.branch, 40)} (la 3D n'a pas change).`
      notes.push(commitNote)
      st.ctx.event('info', commitNote)
    }
    const head = state === 'available' ? `Place de test ${where} liberee : elle est de nouveau disponible.`
      : r.published ? `Place de test ${where} mise en TEST : sa derniere sauvegarde est publiee${typeof r.version === 'string' ? ` (version ${r.version})` : ''}. Dis a l'utilisateur qu'il peut tester sur la place ${s(released.placeId, 20)} ; elle reste a toi, rappelle lease (meme emplacement) pour y retourner apres son retour.`
      : `Place de test ${where} mise en TEST, mais sa publication a echoue : ${s(r.error, 300) || 'erreur'}. Previens l'utilisateur (il peut la publier depuis l'onglet Experiences du projet).`
    st.ctx.event('info', state === 'available' ? `Place de test liberee : ${s(released.label, 60)}` : `Place de test a tester : ${s(released.label, 60)}`)
    return text([head, ...notes].join('\n'))
  }

  /** Ferme le Studio de la place de travail et verifie qu'il l'est ; renvoie une phrase pour l'IA. */
  async function closeStudio(): Promise<{ ok: boolean; note: string }> {
    if (!working || !st.studio) return { ok: true, note: '' }
    let r: { killed: number; stillOpen: boolean }
    try { r = await st.studio.close(working.placeId) } catch (e) { return { ok: false, note: `Fermeture de Studio impossible sur la place ${working.placeId} (${msg(e)}).` } }
    if (r.stillOpen) return { ok: false, note: `Studio est TOUJOURS OUVERT sur la place ${working.placeId} malgre l'arret de ${r.killed} processus.` }
    working.instanceId = null
    return { ok: true, note: r.killed ? `Studio ferme sur la place ${working.placeId} (verifie).` : `Aucun Studio ouvert par toi sur la place ${working.placeId}.` }
  }

  /** Ouvre Studio sur la place de travail puis la synchronise ; renvoie une phrase pour l'IA (null : Studio n'a pas demarre, erreur dans `error`). */
  async function openStudio(): Promise<{ note: string } | { error: string }> {
    if (!working) return { error: 'Aucune place de test reservee.' }
    if (!st.studio) return { note: "Studio n'est pas disponible sur ce Worker : la place n'a pas ete ouverte." }
    st.ctx.event('info', `Ouverture de Studio sur ${working.label}…`)
    let o: Awaited<ReturnType<Studio['open']>>
    try { o = await st.studio.open(working.placeId, working.universeId, { signal: st.ctx.signal, userId: working.userId }) } catch (e) { return { error: msg(e) } }
    working.instanceId = o.instanceId
    let note = o.instanceId ? `Roblox Studio est ouvert et PRET sur cette place${working.userId ? ` (compte ${working.userId}, celui du projet)` : ''} : les outils studio_* agissent sur lui.` : "Studio a ete lance, mais ce Worker ne peut pas verifier qu'il est pret (MCP de Studio absent) : les outils studio_* ne sont pas disponibles."
    if (o.orphans) note += ` (${o.orphans} processus de Studio reste(s) ouvert(s) sur cette place depuis une reservation precedente : ferme(s).)`
    if (o.alsoOpen) note += ` (${o.alsoOpen} autre(s) Studio ouvert(s) sur cette place, pas lance(s) par toi, sans doute par l'utilisateur : tu ne les touches pas.)`
    if (o.instanceId) note += `\n${(await sync()).note}`
    return { note }
  }

  /** Compilation de l'emplacement puis sync Rojo de la branche vers le Studio de la place. Renvoie une phrase pour l'IA. */
  async function sync(): Promise<{ ok: boolean; note: string }> {
    if (!working?.instanceId || !st.studio) return { ok: false, note: 'Pas de sync Rojo : aucun Studio pret sur la place.' }
    if (!st.serve) return { ok: false, note: 'Pas de sync Rojo : ce Worker ne sait pas lancer rojo serve.' }
    let dir = branchDir()
    if (!dir && st.openBranch) { try { dir = await st.openBranch() } catch (e) { return { ok: false, note: `Pas de sync Rojo : ouverture de la branche impossible (${msg(e)}).` } } }
    if (!dir) return { ok: false, note: "Pas de sync Rojo : ce chat n'a pas de branche de travail (projet sans depot)." }
    await stopSync()
    const slot = working.slot
    let compileNote = ''
    try {
      if (slot) {
        if (!st.compile) return { ok: false, note: 'Pas de sync Rojo : ce Worker ne sait pas compiler un emplacement.' }
        if (!existsSync(join(dir, 'places', slot))) return { ok: false, note: `Pas de sync Rojo : places/${slot} n'existe pas sur ta branche (elle date peut-etre d'avant l'ajout de cet emplacement : recupere la branche principale).` }
        st.ctx.event('info', `Compilation de ${slot}…`)
        working.compiler = await st.compile(dir, slot)
        compileNote = working.compiler.errors.length
          ? `\nCOMPILATION AVEC ERREURS (${working.compiler.errors.length}) : ${working.compiler.errors.slice(0, 8).join(' | ')}`
          : '\nCompilation sans erreur ; le compilateur reste lance : chaque fichier que tu modifies est recompile puis synchronise.'
      }
      st.ctx.event('info', 'Sync Rojo de la branche…')
      working.server = await st.serve(dir, slot ? `places/${slot}/${slot}.project.json` : null)
      const r = parseBridge(await st.studio.luau(working.instanceId, bridgeCode('connect', working.server.port)))
      if (r.status !== 'Connected') {
        const server = working.server.version, plugin = st.rojoPluginVersion
        if (server && plugin && !rojoVersionsMatch(server, plugin)) {
          return { ok: false, note: `Sync Rojo IMPOSSIBLE : versions differentes. Ta branche sert avec Rojo ${server} (son aftman.toml), le plugin de Studio est Rojo ${plugin} : ils ne se comprennent pas${r.error ? ` (${r.error})` : ''}. Ne reessaie pas : previens l'utilisateur (il faut rojo = "rojo-rbx/rojo@${plugin}" dans l'aftman.toml du jeu). Tes modifications de code ne sont PAS synchronisees dans Studio.${compileNote}` }
        }
        return { ok: false, note: `Sync Rojo NON connecte (etat ${r.status || 'inconnu'}${r.error ? ` : ${r.error}` : ''}) ; rojo serve tourne sur le port ${working.server.port}. Reessaie avec test_place(action="sync").${compileNote}` }
      }
      st.ctx.event('info', `Rojo connecte (${working.server.project}, port ${working.server.port})`)
      return { ok: true, note: `Rojo est CONNECTE : le code de ta branche (${working.server.project}) est synchronise en direct dans ce Studio.${compileNote}` }
    } catch (e) {
      await stopSync()
      return { ok: false, note: `Sync Rojo impossible : ${msg(e)}` }
    }
  }

  /** Etat de la branche RoGit du chat face a main (DEVELOP). */
  async function rogitStatus(slot: string | null): Promise<ToolResult> {
    let r: Record<string, unknown>
    try { r = await st.api!.rogit('status', slot) } catch (e) { return text(`RoGit : ${msg(e)}`, true) }
    const line = (c: unknown) => { const o = (c ?? {}) as Record<string, unknown>; return `- ${s(o.commit, 64).slice(0, 8)} ${s(o.message, 160)}` }
    const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, 10).map(line).join('\n') : '')
    if (r.exists !== true) return text(`Ta branche RoGit ${s(r.branch, 40)} n'existe pas encore : elle sera creee depuis main (la 3D de DEVELOP) a ta premiere reservation.\nDerniers commits de main :\n${list(r.main) || '(aucun)'}`)
    const behind = typeof r.behind === 'number' ? r.behind : 0
    return text(`Branche RoGit ${s(r.branch, 40)} (depot ${s(r.repo, 60)}).\nTes commits (absents de main) :\n${list(r.commits) || '(aucun)'}\nDifference avec main : ${s(r.diffFromMain, 200)}.\n${behind ? `main (DEVELOP) a ${behind} commit(s) que ta branche n'a pas :\n${list(r.behindCommits)}\nPour les recuperer : test_place(action="rogit_merge"), sans place de test reservee.` : 'Ta branche a tout ce que main contient.'}`)
  }

  /** Fusion de main (DEVELOP) dans la branche RoGit du chat, avec les resolutions de conflits donnees d'avance. */
  async function rogitMerge(slot: string | null, raw: unknown): Promise<ToolResult> {
    const resolutions = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
    st.ctx.event('info', `Fusion de DEVELOP (main) dans la branche RoGit${slot ? ` (${slot})` : ''}…`)
    let r: Record<string, unknown>
    try { r = await st.api!.rogit('merge', slot, resolutions) } catch (e) { return text(`RoGit : ${msg(e)}`, true) }
    if (r.status === 'conflicts') {
      const conflicts = Array.isArray(r.conflicts) ? (r.conflicts as Record<string, unknown>[]) : []
      const v = (x: unknown) => s(JSON.stringify(x ?? null), 160)
      const rows = conflicts.slice(0, 60).map((c) => `- ${s(c.id, 12)} [${s(c.kind, 12)}] ${s(c.path, 160)} (${s(c.class, 40)})${c.field ? ` · ${s(c.field, 60)}` : ''} : base=${v(c.base)} · ours (ta branche)=${v(c.ours)} · theirs (DEVELOP)=${v(c.theirs)}${c.note ? ` · ${s(c.note, 120)}` : ''}`)
      const unknown = Array.isArray(r.unknown) && r.unknown.length ? `\nResolutions ignorees (aucun conflit de ce nom) : ${r.unknown.slice(0, 20).map((x) => s(x, 12)).join(', ')}.` : ''
      st.ctx.event('warn', `${conflicts.length} conflit(s) RoGit : fusion annulee`)
      return text(`Fusion ANNULEE (rien n'a change) : ${conflicts.length} conflit(s) sans resolution.${unknown}\n${rows.join('\n')}${conflicts.length > 60 ? `\n… et ${conflicts.length - 60} autre(s)` : ''}\nRappelle test_place(action="rogit_merge", resolutions={"<id>": {"pick": "ours" | "theirs" | "base"} ou {"value": ...}}) avec une resolution pour CHAQUE conflit (les precedentes comprises). Un conflit d'existence (objet supprime d'un cote, modifie de l'autre) se resout avec pick seulement.`, true)
    }
    const kind = s(r.status, 20)
    const note = kind === 'up-to-date' ? 'Ta branche avait deja tout ce que DEVELOP (main) contient : rien a fusionner.'
      : kind === 'fast-forward' ? `Ta branche ${s(r.branch, 40)} n'avait aucun commit propre : elle est simplement avancee jusqu'a main (commit ${s(r.commit, 64).slice(0, 8)}).`
      : `DEVELOP (main) fusionne dans ta branche ${s(r.branch, 40)} : commit ${s(r.commit, 64).slice(0, 8)} (${s(r.text, 200)}).`
    st.ctx.event('info', note)
    return text(`${note} Ta prochaine reservation (test_place lease) repartira de cette branche.`)
  }

  const tool: ToolDef = {
    name: 'test_place',
    description: "Places de test Roblox du projet. "
      + "action « lease » avec `place` (l'EMPLACEMENT du jeu que tu modifies : lobby, game... ; le message d'erreur liste ceux du projet) : reserve une place de test, l'ouvre dans Roblox Studio sur ta machine, compile l'emplacement et y synchronise le code de ta branche (ouverte au besoin) ; ne rend la main que quand tout est pret (quelques minutes au plus). Ensuite, les outils studio_* agissent sur CE Studio. La place part de ta BRANCHE ROGIT (la 3D de ce chat, creee depuis main, la 3D de DEVELOP, a ta premiere reservation ; le code vient de ta branche git par Rojo). Si tu avais mis ta place en test, tu la reprends telle quelle (l'utilisateur t'a fait un retour). "
      + "action « release » : rend la place quand tu as fini. `test: true` la met en TEST : elle est publiee pour que l'utilisateur teste ce que tu as fait, et elle reste a toi ; `test: false` (defaut) la rend disponible pour les autres. La place est SAUVEGARDEE d'office juste avant (si la sauvegarde echoue, rien n'est libere : corrige, par exemple en arretant le mode Play, et rappelle release). Studio, le compilateur et Rojo sont arretes automatiquement : ne ferme rien toi-meme. Sauvegarde aussi toi-meme (studio_save_place) apres chaque etape importante : Studio peut planter, et seule la derniere sauvegarde compte (c'est elle qui est publiee). "
      + "La liberation COMMITE la derniere sauvegarde de la place sur ta branche RoGit : c'est la seule sauvegarde de ta 3D, et ta prochaine place en repartira. Si tu termines ton tour sans liberer, la place est liberee (et commitee) automatiquement. "
      + "action « rogit_status » (`place`) : ta branche RoGit face a main (DEVELOP) : tes commits, ce que DEVELOP a de nouveau. action « rogit_merge » (`place`, `resolutions`) : fusionne main (la 3D de DEVELOP) dans ta branche (DEVELOP -> ta branche, jamais l'inverse), quand l'utilisateur te demande de recuperer les changements 3D de DEVELOP ou de te synchroniser ; seulement SANS place de test pour cet emplacement (libere-la d'abord avec test=false : ca commite son etat) ; ta prochaine reservation repart de la branche fusionnee. En cas de conflits, la fusion est ANNULEE et tu recois la liste (identifiant, chemin de l'objet, propriete, valeurs base / ours = ta branche / theirs = DEVELOP) : choisis pour chacun (demande a l'utilisateur si le bon choix n'est pas evident), puis rappelle rogit_merge avec TOUTES les resolutions. "
      + "Tu n'as acces qu'a TA branche RoGit, et seulement pour y faire entrer main : jamais a main ni a la branche d'un autre chat. Ta 3D entre dans DEVELOP quand l'UTILISATEUR la fusionne (bouton « Merger dans main » du chat) : tu ne modifies jamais DEVELOP toi-meme. "
      + "action « sync » : relance la compilation et le sync s'ils se sont coupes. action « restart » : ferme puis rouvre Studio sur ta place SANS la liberer (Studio bloque, rendu 3D noir...) : la place est sauvegardee d'office avant, Studio repart de cette sauvegarde.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['lease', 'release', 'sync', 'restart', 'rogit_status', 'rogit_merge'] },
        place: { type: 'string', description: 'lease, rogit_status, rogit_merge : emplacement du jeu (lobby, game...).' },
        resolutions: { type: 'object', description: 'rogit_merge : resolution de chaque conflit, par identifiant (c-xxxxxxxx) : {"pick": "ours" | "theirs" | "base"} ou {"value": <valeur JSON>}. ours = ta branche, theirs = DEVELOP (main).', additionalProperties: { type: 'object' } },
        test: { type: 'boolean', description: "release : mettre la place en test pour l'utilisateur." },
      },
      required: ['action'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return text('Les places de test ne sont pas disponibles sur ce Worker.', true)

      if (args.action === 'lease') {
        const slot = typeof args.place === 'string' && args.place.trim() ? args.place.trim() : null
        if (slot && !SLOT.test(slot)) return text('Emplacement invalide.', true)
        st.ctx.event('info', `Reservation d'une place de test${slot ? ` pour ${slot}` : ''}…`)
        let r: Record<string, unknown>
        try { r = await st.api.lease(slot) } catch (e) { return text(`Reservation impossible : ${msg(e)}`, true) }
        const placeId = s(r.placeId, 20)
        const universeId = s(r.universeId, 20)
        if (!/^\d+$/.test(placeId) || !/^\d+$/.test(universeId)) return text('Reponse inattendue du Host.', true)
        const label = s(r.label, 60)
        const reopen = !working || working.placeId !== placeId || !working.instanceId
        // le compte du projet (celui qui a acces aux places de test), sinon le compte actif de la machine
        const userId = /^\d{1,20}$/.test(s(r.robloxUserId, 20)) ? s(r.robloxUserId, 20) : null
        if (reopen) working = { placeId, universeId, userId, label, slot, instanceId: null, server: null, compiler: null }
        let studio = ''
        if (!st.studio) studio = "Studio n'est pas disponible sur ce Worker : la place n'a pas ete ouverte."
        else if (reopen) {
          const o = await openStudio()
          if ('error' in o) {
            // Studio n'a pas demarre (il a ete ferme) : la place est rendue, rien ne reste en travail
            working = null
            await st.api.release('available').catch(() => null)
            return text(`Reservation annulee : ${o.error} La place a ete rendue.`, true)
          }
          studio = o.note
        } else studio = 'Studio est deja ouvert, pret et synchronise sur cette place.'
        const branch = s(r.branch, 40)
        const from = r.source === 'rogit' && branch ? (r.branchCreated === true ? `ta nouvelle branche RoGit ${branch}, creee depuis main (la 3D de DEVELOP)` : `ta branche RoGit ${branch} (ta 3D, telle que commitee a ta derniere liberation)`) : `la place DEVELOP${slot ? ` de ${slot}` : ''}`
        const head = r.status === 'resumed' ? `Tu reprends ta place en test « ${label} » : elle est de nouveau en travail, dans l'etat ou tu l'avais laissee`
          : r.status === 'already-leased' ? `Tu as deja la place de test « ${label} »`
          : `Place de test « ${label} »${slot ? ` (${slot})` : ''} reservee, partie de ${from}${r.status === 'publishing' ? " (Roblox finit de traiter la publication : si Studio n'affiche pas la bonne version, rouvre-la dans une minute)" : ''}`
        const skipped = Array.isArray(r.skipped) ? r.skipped.slice(0, 10).map((x) => s(x, 60)).filter(Boolean) : []
        const skipNote = skipped.length ? ` (${skipped.join(', ')} : refusee${skipped.length > 1 ? 's' : ''} par Roblox, un Studio y est encore ouvert ; une autre place a ete prise)` : ''
        st.ctx.event('info', `Place de test : ${label} (place ${placeId})${skipNote}`)
        return text(`${head}${skipNote}.\nPlace ${placeId}, univers ${universeId}. ${studio}\nQuand tu as fini : test_place(action="release", test=true) pour la faire tester a l'utilisateur, ou test=false pour la rendre. La liberation commite la 3D de la place (sa derniere sauvegarde) dans RoGit : ce qui n'est pas sauvegarde est perdu.`)
      }

      if (args.action === 'release') return release(args.test === true ? 'testing' : 'available')

      if (args.action === 'sync') {
        if (!working) return text("Aucune place de test reservee : appelle d'abord test_place(action=\"lease\").", true)
        const r = await sync()
        return text(r.note, !r.ok)
      }

      if (args.action === 'restart') {
        if (!working) return text("Aucune place de test reservee : appelle d'abord test_place(action=\"lease\").", true)
        if (!st.studio) return text("Studio n'est pas disponible sur ce Worker.", true)
        const saved = await saveWorking('avant relance')
        st.ctx.event('info', `Relance de Studio sur ${working.label}…`)
        await stopSync()
        const closed = await closeStudio()
        if (!closed.ok) return text(`${saved.note} ${closed.note} Studio n'a pas ete relance ; reessaie dans une minute, ou previens l'utilisateur.`.trim(), true)
        const o = await openStudio()
        if ('error' in o) return text(`${saved.note} ${closed.note}\nStudio n'a pas pu etre rouvert : ${o.error} La place reste a toi : rappelle test_place(action="restart").`.trim(), true)
        return text(`${saved.note ? `${saved.note} ` : ''}${closed.note}\nStudio relance sur la place ${working.placeId}, dans l'etat de sa DERNIERE SAUVEGARDE${saved.ok ? '' : ' (la sauvegarde avant relance a echoue : ce qui n\'etait pas sauvegarde est perdu)'}. ${o.note}`)
      }

      if (args.action === 'rogit_status' || args.action === 'rogit_merge') {
        const slot = typeof args.place === 'string' && args.place.trim() ? args.place.trim() : working?.slot ?? null
        if (slot && !SLOT.test(slot)) return text('Emplacement invalide.', true)
        return args.action === 'rogit_status' ? rogitStatus(slot) : rogitMerge(slot, args.resolutions)
      }
      if (args.action === 'develop_propose' || args.action === 'develop_apply') return text("Les changements de DEVELOP par script n'existent plus : fais la 3D sur ta place de test (elle est commitee sur ta branche RoGit a la liberation), puis demande a l'utilisateur de la fusionner (bouton « Merger dans main » du chat, case « 3D »).", true)
      return text('Action inconnue : « lease », « release », « sync », « restart », « rogit_status » ou « rogit_merge ».', true)
    },
  }

  return {
    tools: [tool],
    instance: () => working?.instanceId ?? null,
    /** Fin de tour : une place encore en travail est liberee (Available), avec la fermeture de Studio, du sync et l'etat 3D. */
    async finish() {
      if (!working || !st.api) return
      st.ctx.event('info', `Fin du tour : liberation de la place de test ${working.label}…`)
      const r = await release('available', { mustSave: false })
      if (r.isError) { st.ctx.event('warn', (r.content[0] as { text: string }).text.slice(0, 300)); await stopSync() }
    },
  }
}
