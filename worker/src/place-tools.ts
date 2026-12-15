// Outil « places de test » de l'IA d'un chat (voir tools.ts) : test_place.
//   lease    reserver une place de test pour un EMPLACEMENT du jeu (`place` : lobby, game...) et y ouvrir Studio sur ce Worker, synchronise. Le Host y
//            publie le places/<emplacement>/Template.rbxl de la branche s'il existe, sinon la place DEVELOP de cet emplacement ; si ce chat a une place
//            en test (Testing), il la reprend telle quelle (l'utilisateur lui a fait un retour).
//   release  liberer : Studio est ferme d'office et sa fermeture VERIFIEE (sinon rien n'est libere : une place ouverte dans Studio ne peut pas etre
//            publiee), le compilateur et rojo serve sont arretes, l'etat 3D est ecrit dans le Template.rbxl de l'emplacement (chat
//            « Modifications 3D »), puis la place passe en Testing (publiee pour que l'utilisateur teste, `test: true`) ou redevient Available.
//   sync     relancer la compilation et le sync Rojo (faits automatiquement par lease).
//   restart  fermer puis rouvrir Studio sur la place (bloque, rendu 3D noir...) sans la liberer, puis resynchroniser.
//   mark_3d  declarer que ce chat modifie l'environnement 3D (pilule « Modifications 3D »).
//   develop_propose  proposer un changement 3D de DEVELOP : un script Luau, REPETE sur la place de test (enveloppe de develop.ts : pas de code, pas de
//            service hors 3D) puis envoye au Host ; l'utilisateur le valide sous la reponse.
//   develop_apply    appliquer un changement VALIDE : le Worker seul (l'IA n'a jamais la main sur DEVELOP) ouvre DEVELOP, execute le script recu du Host,
//            reverifie, sauvegarde et ferme Studio, dans un delai borne ; au moindre ecart, Studio est ferme sans sauvegarder.
// Sync : dans le dossier de la branche (ouverte au besoin), « npm run dev -- <emplacement> » (compilateur roblox-ts du template, en continu) puis
// « rojo serve places/<emplacement>/<emplacement>.project.json » sur un port libre ; le Worker connecte le Studio de la place a ce serveur via le
// plugin Rojo patche (CoreGui.RpmRojoBridge, voir rojo.ts). Un projet sans emplacements : rojo serve du projet a la racine, sans compilation.
// Un tour qui se termine avec une place encore en travail la libere (Available) : voir finish().
// La cle Roblox reste sur le Host : seuls des fichiers de place transitent.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Compiler } from './compile.ts'
import { describeCheck, developCheckCode, parseCheck } from './develop.ts'
import type { JobContext } from './jobs.ts'
import { bridgeCode, parseBridge, rojoVersionsMatch, type RojoServer } from './rojo.ts'
import type { Studio } from './studio.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const TEMPLATE_FILE = 'Template.rbxl'
/** Temps maximal d'une application sur DEVELOP (ouverture, script, sauvegarde, fermeture) : le verrou du Host dure un peu plus. */
export const DEVELOP_DEADLINE_MS = 8 * 60_000
const MAX_DEVELOP_SCRIPT = 200_000
const MAX_TEMPLATE = 150 * 1024 * 1024
const SLOT = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/

/** Ce que le Worker demande au Host (voir upload.ts) ; remplacable en test. */
export interface PlacesApi {
  lease(template: Buffer | null, slot: string | null): Promise<Record<string, unknown>>
  /** Derniere sauvegarde de la place du chat s'il fait des modifications 3D (et son emplacement) ; null sinon (ou pas de place). */
  snapshot(): Promise<{ data: Buffer; slot: string | null } | null>
  release(state: 'testing' | 'available'): Promise<Record<string, unknown>>
  mark3d(): Promise<void>
  /** Changement 3D de DEVELOP repete sur la place de test : le Host le garde pour validation par l'utilisateur. */
  developPropose(p: { title: string; script: string; slot: string | null; rehearsal: string }): Promise<{ id: number }>
  /** Verrou de DEVELOP pour un changement valide, et de quoi l'appliquer (le script valide, tel quel). */
  developApply(patchId: number): Promise<Record<string, unknown>>
  developDone(patchId: number, r: { ok: boolean; retry?: boolean; error?: string | null; version?: number | null }): Promise<void>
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

/** Ou vit le Template.rbxl d'un emplacement dans le depot. */
export const templateRel = (slot: string | null) => (slot ? `places/${slot}/${TEMPLATE_FILE}` : TEMPLATE_FILE)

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

  /** Liberation : sauvegarde, etat 3D (avant de fermer Studio, pour pouvoir refuser sans rien casser), fermeture de Studio et du sync, Template.rbxl, Host. */
  async function release(state: 'testing' | 'available', o: { mustSave: boolean } = { mustSave: true }): Promise<ToolResult> {
    const api = st.api!
    const saved = await saveWorking(state === 'testing' ? 'a tester' : 'liberation')
    if (!saved.ok && o.mustSave) return text(`${saved.note} La place n'est PAS liberee : publiee ou fermee maintenant, elle n'aurait pas ton travail. Arrete le mode Play s'il tourne (studio_start_stop_play), sauvegarde avec studio_save_place, puis rappelle test_place(action="release").`, true)
    let snap: Awaited<ReturnType<PlacesApi['snapshot']>>
    try { snap = await api.snapshot() } catch (e) { return text(`Liberation impossible : ${msg(e)}`, true) }
    const dir = branchDir()
    const rel = templateRel(snap?.slot ?? working?.slot ?? null)
    if (snap && !dir) return text(`Ce chat fait des modifications 3D : l'etat de la place doit etre sauvegarde dans ${rel} sur ta branche. Ouvre-la d'abord (project action « open_branch »), puis rappelle test_place release. La place n'est pas liberee.`, true)
    const notes: string[] = saved.note ? [saved.note] : []
    if (!saved.ok) st.ctx.event('warn', `${saved.note} La place est liberee quand meme (fin du tour).`)
    if (working && st.studio) {
      // fermer AVANT de publier, et verifier : Roblox refuse de publier une place ouverte dans Studio
      const closed = await closeStudio()
      if (!closed.ok) return text(`${closed.note} La place n'est PAS liberee (elle ne pourrait pas etre publiee tant que Studio est ouvert dessus). Rappelle test_place(action="release") dans une minute ; si ca persiste, previens l'utilisateur.`, true)
      notes.push(closed.note)
    }
    await stopSync()
    if (snap && dir) {
      const file = join(dir, rel)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, snap.data)
      notes.push(`Etat 3D de la place ecrit dans ${rel} (${Math.round(snap.data.length / 1024)} Ko) : il sera commite et pousse en fin de tour. C'est la DERNIERE SAUVEGARDE de la place : ce qui n'avait pas ete sauvegarde dans Studio n'y est pas.`)
      st.ctx.event('info', `${rel} mis a jour depuis la place de test`)
    }
    let r: Record<string, unknown>
    try { r = await api.release(state) } catch (e) { return text(`Liberation impossible : ${msg(e)}${notes.length ? `\n${notes.join('\n')}` : ''}`, true) }
    working = null
    const released = r.released && typeof r.released === 'object' ? (r.released as Record<string, unknown>) : null
    if (!released) return text(`Ce chat n'avait pas de place de test.${notes.length ? `\n${notes.join('\n')}` : ''}`)
    const where = `« ${s(released.label, 60)} »${released.slot ? ` (${s(released.slot, 32)})` : ''}, place ${s(released.placeId, 20)}`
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

  /** Repetition d'un changement DEVELOP sur la place de test, puis proposition a l'utilisateur. */
  async function developPropose(title: string, script: string): Promise<ToolResult> {
    const api = st.api!
    if (!working?.instanceId || !st.studio) return text("Un changement DEVELOP se repete d'abord sur ta place de test : reserve-la (test_place lease, meme emplacement que DEVELOP a modifier), puis rappelle develop_propose.", true)
    if (!title) return text('Donne un titre court au changement (title).', true)
    if (!script.trim() || script.length > MAX_DEVELOP_SCRIPT) return text(`Script vide ou trop long (${MAX_DEVELOP_SCRIPT} caracteres maximum).`, true)
    st.ctx.event('info', `Repetition du changement DEVELOP « ${title.slice(0, 60)} » sur la place de test…`)
    let check
    try { check = parseCheck(await st.studio.luau(working.instanceId, developCheckCode(script), 150_000)) } catch (e) { return text(`Repetition impossible : ${msg(e)} (erreur de syntaxe ? le script est insere dans le corps d'une fonction). Rien n'est propose.`, true) }
    const summary = describeCheck(check)
    if (!check.ok) return text(`${summary}\nRien n'est propose. Corrige le script : ATTENTION, il a peut-etre deja modifie en partie ta place de test (annule a la main ou rends la place et reprends-en une).`, true)
    let r: { id: number }
    try { r = await api.developPropose({ title, script, slot: working.slot, rehearsal: summary }) } catch (e) { return text(`${summary}\nProposition refusee par le Host : ${msg(e)}`, true) }
    st.ctx.event('info', `Changement DEVELOP n°${r.id} propose : en attente de validation`)
    return text(`${summary}\nChangement DEVELOP n°${r.id} PROPOSE. L'utilisateur le voit sous ta reponse avec le script et deux boutons. Maintenant : sauvegarde ta place (studio_save_place), libere-la en test (test_place release, test=true) et dis-lui de tester puis de valider. Ne l'applique pas toi-meme : quand il valide, tu recois un message et tu appelles test_place(action="develop_apply", patch=${r.id}).`)
  }

  /** Application d'un changement valide sur DEVELOP, sans jamais donner la main a l'IA sur cette place. */
  async function developApply(patchId: number): Promise<ToolResult> {
    const api = st.api!
    if (!st.studio) return text("Studio n'est pas disponible sur ce Worker.", true)
    let r: Record<string, unknown>
    try { r = await api.developApply(patchId) } catch (e) { return text(`Application refusee : ${msg(e)}`, true) }
    const placeId = s(r.placeId, 20), universeId = s(r.universeId, 20)
    const script = typeof r.script === 'string' ? r.script : ''
    const userId = /^\d{1,20}$/.test(s(r.robloxUserId, 20)) ? s(r.robloxUserId, 20) : null
    const where = `DEVELOP${r.slot ? ` (${s(r.slot, 32)})` : ''}, place ${placeId}`
    const done = async (res: { ok: boolean; retry?: boolean; error?: string | null; version?: number | null }) => { await api.developDone(patchId, res).catch((e: unknown) => st.ctx.event('warn', `Compte rendu au Host impossible : ${msg(e)}`)) }
    if (!/^\d+$/.test(placeId) || !/^\d+$/.test(universeId) || !script) { await done({ ok: false, retry: true, error: 'reponse inattendue du Host' }); return text('Reponse inattendue du Host.', true) }

    const started = Date.now()
    const timer = AbortSignal.timeout(DEVELOP_DEADLINE_MS)
    const signal = AbortSignal.any([st.ctx.signal, timer])
    st.ctx.event('info', `Ouverture de ${where} pour le changement n°${patchId}…`)
    let opened = false
    const closeDevelop = async () => {
      if (!opened) return ''
      const c = await st.studio!.close(placeId).catch(() => ({ killed: 0, stillOpen: true }))
      return c.stillOpen ? ` ATTENTION : Studio est TOUJOURS OUVERT sur ${where} : previens l'utilisateur pour qu'il le ferme.` : ''
    }
    try {
      let o: Awaited<ReturnType<Studio['open']>>
      try { o = await st.studio.open(placeId, universeId, { signal, userId, exclusive: true }) } catch (e) {
        await done({ ok: false, retry: true, error: `ouverture de DEVELOP impossible : ${msg(e)}` })
        return text(`DEVELOP n'a pas ete modifie : ouverture impossible (${msg(e)}). Le changement reste valide : explique le probleme a l'utilisateur ; reessaie seulement quand il est regle.`, true)
      }
      opened = true
      if (!o.instanceId) { await done({ ok: false, retry: true, error: 'MCP de Studio absent' }); return text(`DEVELOP n'a pas ete modifie : ce Worker ne peut pas piloter Studio (MCP absent).${await closeDevelop()}`, true) }
      if (signal.aborted) throw new Error('delai depasse')
      st.ctx.event('info', `Execution du changement n°${patchId} sur DEVELOP…`)
      let check
      try { check = parseCheck(await st.studio.luau(o.instanceId, developCheckCode(script), 150_000)) } catch (e) { check = { ok: false, error: msg(e), violations: [], changed: 0, ms: 0 } }
      const summary = describeCheck(check)
      if (!check.ok) {
        const left = await closeDevelop() // ferme SANS sauvegarder : DEVELOP reste tel quel
        await done({ ok: false, error: summary })
        return text(`${summary}\nDEVELOP n'a PAS ete modifie (Studio ferme sans sauvegarder).${left} Dis-le a l'utilisateur ; si tu corriges le script, il devra etre repete et revalide (develop_propose).`, true)
      }
      if (signal.aborted) throw new Error('delai depasse')
      const saved = await st.studio.save(o.instanceId, `Agent : ${s(r.title, 60)}`).catch((e: unknown) => ({ status: 'Failed', version: null, message: msg(e) }))
      if (saved.status !== 'Saved' && saved.status !== 'NotNeeded') {
        const left = await closeDevelop()
        await done({ ok: false, retry: saved.status === 'Busy', error: `sauvegarde impossible (${saved.status}${saved.message ? ` : ${saved.message}` : ''})` })
        return text(`Le script a tourne mais la SAUVEGARDE de DEVELOP a echoue (${saved.status}${saved.message ? ` : ${saved.message}` : ''}) : DEVELOP n'a pas ete modifie.${left} Previens l'utilisateur.`, true)
      }
      const left = await closeDevelop()
      opened = false
      const note = saved.status === 'NotNeeded' ? 'aucune difference a sauvegarder (deja applique ?)' : null
      await done({ ok: true, version: saved.version, error: note })
      const secs = Math.round((Date.now() - started) / 1000)
      st.ctx.event('info', `Changement n°${patchId} applique sur DEVELOP en ${secs} s`)
      return text(`Changement n°${patchId} APPLIQUE sur ${where} en ${secs} s : ${summary} ${note ? `Note : ${note}.` : `DEVELOP est sauvegarde${saved.version ? ` (version ${saved.version})` : ''}, pas publie.`}${left} Studio est ferme. Dis-le a l'utilisateur.`)
    } catch (e) {
      const left = await closeDevelop()
      await done({ ok: false, retry: true, error: timer.aborted ? 'delai depasse' : msg(e) })
      return text(`Application interrompue (${timer.aborted ? `plus de ${DEVELOP_DEADLINE_MS / 60_000} min` : msg(e)}) : DEVELOP n'a pas ete sauvegarde.${left}`, true)
    }
  }

  const tool: ToolDef = {
    name: 'test_place',
    description: "Places de test Roblox du projet. "
      + "action « lease » avec `place` (l'EMPLACEMENT du jeu que tu modifies : lobby, game... ; le message d'erreur liste ceux du projet) : reserve une place de test, l'ouvre dans Roblox Studio sur ta machine, compile l'emplacement et y synchronise le code de ta branche (ouverte au besoin) ; ne rend la main que quand tout est pret (quelques minutes au plus). Ensuite, les outils studio_* agissent sur CE Studio. La place part du fichier places/<emplacement>/Template.rbxl de ta branche s'il existe (ton environnement 3D), sinon de la place DEVELOP de l'emplacement. Si tu avais mis ta place en test, tu la reprends telle quelle (l'utilisateur t'a fait un retour). "
      + "action « release » : rend la place quand tu as fini. `test: true` la met en TEST : elle est publiee pour que l'utilisateur teste ce que tu as fait, et elle reste a toi ; `test: false` (defaut) la rend disponible pour les autres. La place est SAUVEGARDEE d'office juste avant (si la sauvegarde echoue, rien n'est libere : corrige, par exemple en arretant le mode Play, et rappelle release). Studio, le compilateur et Rojo sont arretes automatiquement : ne ferme rien toi-meme. Sauvegarde aussi toi-meme (studio_save_place) apres chaque etape importante : Studio peut planter, et seule la derniere sauvegarde compte (c'est elle qui est publiee). "
      + "Si ce chat fait des modifications 3D, l'etat de la place est ecrit dans le Template.rbxl de l'emplacement sur ta branche (commit et push en fin de tour), et ta prochaine place en repartira. Si tu termines ton tour sans liberer, la place est liberee (disponible) automatiquement. "
      + "CHANGER DEVELOP (la place de reference, que l'utilisateur modifie sinon a la main) : seulement des changements PUREMENT 3D (decors, terrain, eclairage, modeles), jamais de code, et seulement avec son accord. "
      + "action « develop_propose » avec `title` et `script` (Luau idempotent, execute en mode Edit, qui retrouve les objets par leur chemin et pose / modifie / retire des objets 3D ; jamais de Script, ni d'interface) : le script est EXECUTE sur ta place de test reservee (meme emplacement) et verifie (aucun script ni service hors 3D touche), puis propose a l'utilisateur. "
      + "action « develop_apply » avec `patch` (numero) : UNIQUEMENT apres que l'utilisateur a valide ce numero ; le Worker ouvre DEVELOP, y execute le script valide, verifie, sauvegarde et ferme Studio en quelques minutes, sans que tu y aies acces. "
      + "action « sync » : relance la compilation et le sync s'ils se sont coupes. action « restart » : ferme puis rouvre Studio sur ta place SANS la liberer (Studio bloque, rendu 3D noir...) : la place est sauvegardee d'office avant, Studio repart de cette sauvegarde. action « mark_3d » : a appeler des que tu modifies l'environnement 3D de la place (terrain, decors, modeles poses dans Workspace...).",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['lease', 'release', 'sync', 'restart', 'mark_3d', 'develop_propose', 'develop_apply'] },
        title: { type: 'string', description: 'develop_propose : titre court du changement (ex. « Pont au-dessus de la riviere »).' },
        script: { type: 'string', description: 'develop_propose : script Luau du changement 3D (corps de fonction, idempotent).' },
        patch: { type: 'integer', description: 'develop_apply : numero du changement valide par l\'utilisateur.' },
        place: { type: 'string', description: 'lease : emplacement du jeu a tester (lobby, game...).' },
        test: { type: 'boolean', description: "release : mettre la place en test pour l'utilisateur." },
      },
      required: ['action'],
    },
    async run(args): Promise<ToolResult> {
      if (!st.api) return text('Les places de test ne sont pas disponibles sur ce Worker.', true)

      if (args.action === 'lease') {
        const slot = typeof args.place === 'string' && args.place.trim() ? args.place.trim() : null
        if (slot && !SLOT.test(slot)) return text('Emplacement invalide.', true)
        let template: Buffer | null = null
        const dir = branchDir()
        const tpl = dir ? join(dir, templateRel(slot)) : null
        if (tpl && existsSync(tpl)) {
          if (statSync(tpl).size > MAX_TEMPLATE) return text(`${templateRel(slot)} est trop gros (150 Mo maximum).`, true)
          template = readFileSync(tpl)
        }
        st.ctx.event('info', `Reservation d'une place de test${slot ? ` pour ${slot}` : ''}${template ? ` (depuis ${templateRel(slot)})` : ''}…`)
        let r: Record<string, unknown>
        try { r = await st.api.lease(template, slot) } catch (e) { return text(`Reservation impossible : ${msg(e)}`, true) }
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
        const from = r.source === 'template' ? `ton ${templateRel(slot)}` : `la place DEVELOP${slot ? ` de ${slot}` : ''} (derniere sauvegarde)`
        const head = r.status === 'resumed' ? `Tu reprends ta place en test « ${label} » : elle est de nouveau en travail, dans l'etat ou tu l'avais laissee`
          : r.status === 'already-leased' ? `Tu as deja la place de test « ${label} »`
          : `Place de test « ${label} »${slot ? ` (${slot})` : ''} reservee, partie de ${from}${r.status === 'publishing' ? " (Roblox finit de traiter la publication : si Studio n'affiche pas la bonne version, rouvre-la dans une minute)" : ''}`
        const skipped = Array.isArray(r.skipped) ? r.skipped.slice(0, 10).map((x) => s(x, 60)).filter(Boolean) : []
        const skipNote = skipped.length ? ` (${skipped.join(', ')} : refusee${skipped.length > 1 ? 's' : ''} par Roblox, un Studio y est encore ouvert ; une autre place a ete prise)` : ''
        st.ctx.event('info', `Place de test : ${label} (place ${placeId})${skipNote}`)
        return text(`${head}${skipNote}.\nPlace ${placeId}, univers ${universeId}. ${studio}\nQuand tu as fini : test_place(action="release", test=true) pour la faire tester a l'utilisateur, ou test=false pour la rendre.${r.source === 'template' || r.status !== 'published' ? '' : "\nSi tu modifies l'environnement 3D, appelle test_place(action=\"mark_3d\")."}`)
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

      if (args.action === 'mark_3d') {
        try { await st.api.mark3d() } catch (e) { return text(`Impossible : ${msg(e)}`, true) }
        return text(`Ce chat est marque « Modifications 3D » : a la liberation de la place, son etat sera sauvegarde dans ${templateRel(working?.slot ?? null)} sur ta branche. C'est la DERNIERE SAUVEGARDE qui compte : la liberation sauvegarde d'office, et sauvegarde toi-meme (studio_save_place) apres chaque etape importante.`)
      }
      if (args.action === 'develop_propose') return developPropose(s(args.title, 120).replace(/\s+/g, ' ').trim(), typeof args.script === 'string' ? args.script : '')
      if (args.action === 'develop_apply') {
        const id = typeof args.patch === 'number' ? args.patch : typeof args.patch === 'string' && /^\d{1,9}$/.test(args.patch) ? Number(args.patch) : NaN
        if (!Number.isSafeInteger(id) || id <= 0) return text('Numero de changement invalide (patch).', true)
        return developApply(id)
      }
      return text('Action inconnue : « lease », « release », « sync », « restart », « mark_3d », « develop_propose » ou « develop_apply ».', true)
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
