// Outil « places de test » de l'IA d'un chat (voir tools.ts) : test_place.
//   lease    reserver une place de test (Working) et y ouvrir Studio sur ce Worker. Le Host y publie le Template.rbxl de la branche s'il existe, sinon la
//            derniere sauvegarde de DEVELOP ; si ce chat a une place en test (Testing), il la reprend telle quelle (l'utilisateur lui a fait un retour).
//   release  liberer : Studio est ferme d'office, l'etat 3D est ecrit dans Template.rbxl (chat « Modifications 3D »), puis la place passe en Testing
//            (publiee pour que l'utilisateur teste, `test: true`) ou redevient Available.
//   mark_3d  declarer que ce chat modifie l'environnement 3D (pilule « Modifications 3D »).
// Un tour qui se termine avec une place encore en travail la libere (Available) : voir finish().
// La cle Roblox reste sur le Host : seuls des fichiers de place transitent.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JobContext } from './jobs.ts'
import type { Studio } from './studio.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

export const TEMPLATE_FILE = 'Template.rbxl'
const MAX_TEMPLATE = 150 * 1024 * 1024

/** Ce que le Worker demande au Host (voir upload.ts) ; remplacable en test. */
export interface PlacesApi {
  lease(template: Buffer | null): Promise<Record<string, unknown>>
  /** Derniere sauvegarde de la place du chat s'il fait des modifications 3D ; null sinon (ou pas de place). */
  snapshot(): Promise<Buffer | null>
  release(state: 'testing' | 'available'): Promise<Record<string, unknown>>
  mark3d(): Promise<void>
}

export interface PlaceToolsState {
  ctx: Pick<JobContext, 'signal' | 'event'>
  api?: PlacesApi
  studio?: Studio
  /** Branche de travail : ouverte ? et son dossier. */
  project: () => { open: boolean; dir: string | null }
}

const s = (v: unknown, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '')
const msg = (e: unknown) => (e instanceof Error ? e.message.slice(0, 300) : 'erreur')

export function placeTools(st: PlaceToolsState): { tools: ToolDef[]; finish(): Promise<void>; instance(): string | null } {
  /** La place sur laquelle l'IA travaille pendant ce tour, et l'instance de Studio ouverte dessus (pour les outils studio_*). */
  let working: { placeId: string; label: string; instanceId: string | null } | null = null
  const templatePath = () => { const p = st.project(); return p.open && p.dir ? join(p.dir, TEMPLATE_FILE) : null }

  /** Liberation : etat 3D (avant de fermer Studio, pour pouvoir refuser sans rien casser), fermeture de Studio, Template.rbxl, Host. */
  async function release(state: 'testing' | 'available'): Promise<ToolResult> {
    const api = st.api!
    let snap: Buffer | null
    try { snap = await api.snapshot() } catch (e) { return text(`Liberation impossible : ${msg(e)}`, true) }
    const tpl = templatePath()
    if (snap && !tpl) return text(`Ce chat fait des modifications 3D : l'etat de la place doit etre sauvegarde dans ${TEMPLATE_FILE} sur ta branche. Ouvre-la d'abord (project action « open_branch »), puis rappelle test_place release. La place n'est pas liberee.`, true)
    const notes: string[] = []
    if (working && st.studio) {
      try { const n = await st.studio.close(working.placeId); if (n) notes.push(`Studio ferme sur la place ${working.placeId}.`) } catch (e) { notes.push(`Fermeture de Studio impossible (${msg(e)}) : ferme-le a la main.`) }
    }
    if (snap && tpl) {
      writeFileSync(tpl, snap)
      notes.push(`Etat 3D de la place ecrit dans ${tpl} (${Math.round(snap.length / 1024)} Ko) : il sera commite et pousse en fin de tour. C'est la DERNIERE SAUVEGARDE de la place : ce qui n'avait pas ete sauvegarde dans Studio n'y est pas.`)
      st.ctx.event('info', `${TEMPLATE_FILE} mis a jour depuis la place de test`)
    }
    let r: Record<string, unknown>
    try { r = await api.release(state) } catch (e) { return text(`Liberation impossible : ${msg(e)}${notes.length ? `\n${notes.join('\n')}` : ''}`, true) }
    working = null
    const rel = r.released && typeof r.released === 'object' ? (r.released as Record<string, unknown>) : null
    if (!rel) return text(`Ce chat n'avait pas de place de test.${notes.length ? `\n${notes.join('\n')}` : ''}`)
    const where = `« ${s(rel.label, 60)} » (place ${s(rel.placeId, 20)})`
    const head = state === 'available' ? `Place de test ${where} liberee : elle est de nouveau disponible.`
      : r.published ? `Place de test ${where} mise en TEST : sa derniere sauvegarde est publiee${typeof r.version === 'string' ? ` (version ${r.version})` : ''}. Dis a l'utilisateur qu'il peut tester sur la place ${s(rel.placeId, 20)} ; elle reste a toi, rappelle lease pour y retourner apres son retour.`
      : `Place de test ${where} mise en TEST, mais sa publication a echoue : ${s(r.error, 300) || 'erreur'}. Previens l'utilisateur (il peut la publier depuis la page du projet).`
    st.ctx.event('info', state === 'available' ? `Place de test liberee : ${s(rel.label, 60)}` : `Place de test a tester : ${s(rel.label, 60)}`)
    return text([head, ...notes].join('\n'))
  }

  const tool: ToolDef = {
    name: 'test_place',
    description: "Places de test Roblox du projet. "
      + "action « lease » : reserve une place de test pour ce chat, l'ouvre dans Roblox Studio sur ta machine et attend qu'il soit pret (jusqu'a 3 minutes) ; ensuite, les outils studio_* agissent sur CE Studio. Elle part du fichier Template.rbxl de ta branche s'il existe (ton environnement 3D), sinon de la derniere sauvegarde de DEVELOP (la reference 3D). Si tu avais mis ta place en test, tu la reprends telle quelle (l'utilisateur t'a fait un retour). "
      + "action « release » : rend la place quand tu as fini. `test: true` la met en TEST : elle est publiee pour que l'utilisateur teste ce que tu as fait, et elle reste a toi ; `test: false` (defaut) la rend disponible pour les autres. Studio est ferme automatiquement : ne le ferme pas toi-meme, mais SAUVEGARDE la place dans Studio avant (Ctrl+S ou save_place), sinon les modifications non sauvegardees sont perdues. "
      + "Si ce chat fait des modifications 3D, l'etat de la place est ecrit dans Template.rbxl a la racine de ta branche (commit et push en fin de tour), et ta prochaine place en repartira. Si tu termines ton tour sans liberer, la place est liberee (disponible) automatiquement. "
      + "action « mark_3d » : a appeler des que tu modifies l'environnement 3D de la place (terrain, decors, modeles poses dans Workspace...).",
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['lease', 'release', 'mark_3d'] }, test: { type: 'boolean', description: "release : mettre la place en test pour l'utilisateur." } }, required: ['action'] },
    async run(args): Promise<ToolResult> {
      if (!st.api) return text("Les places de test ne sont pas disponibles sur ce Worker.", true)

      if (args.action === 'lease') {
        let template: Buffer | null = null
        const tpl = templatePath()
        if (tpl && existsSync(tpl)) {
          if (statSync(tpl).size > MAX_TEMPLATE) return text(`${TEMPLATE_FILE} est trop gros (150 Mo maximum).`, true)
          template = readFileSync(tpl)
        }
        st.ctx.event('info', template ? `Reservation d'une place de test (depuis ${TEMPLATE_FILE})…` : "Reservation d'une place de test…")
        let r: Record<string, unknown>
        try { r = await st.api.lease(template) } catch (e) { return text(`Reservation impossible : ${msg(e)}`, true) }
        const placeId = s(r.placeId, 20)
        const universeId = s(r.universeId, 20)
        if (!/^\d+$/.test(placeId) || !/^\d+$/.test(universeId)) return text('Reponse inattendue du Host.', true)
        const label = s(r.label, 60)
        const reopen = !working || working.placeId !== placeId
        if (reopen) working = { placeId, label, instanceId: null }
        let studio = ''
        if (!st.studio) studio = "Studio n'est pas disponible sur ce Worker : la place n'a pas ete ouverte."
        else if (reopen) {
          st.ctx.event('info', `Ouverture de Studio sur ${label}…`)
          try {
            const o = await st.studio.open(placeId, universeId, st.ctx.signal)
            working!.instanceId = o.instanceId
            studio = o.instanceId ? `Roblox Studio est ouvert et PRET sur cette place : les outils studio_* agissent sur lui.${o.alsoOpen ? ` (${o.alsoOpen} autre(s) Studio deja ouvert(s) sur cette place, sans doute l'utilisateur : tu ne les touches pas.)` : ''}`
              : "Studio a ete lance, mais ce Worker ne peut pas verifier qu'il est pret (MCP de Studio absent) : les outils studio_* ne sont pas disponibles."
          } catch (e) {
            // Studio n'a pas demarre (il a ete ferme) : la place est rendue, rien ne reste en travail
            working = null
            await st.api.release('available').catch(() => null)
            return text(`Reservation annulee : ${msg(e)} La place a ete rendue.`, true)
          }
        } else studio = 'Studio est deja ouvert et pret sur cette place.'
        const from = r.source === 'template' ? `ton ${TEMPLATE_FILE}` : 'DEVELOP (derniere sauvegarde)'
        const head = r.status === 'resumed' ? `Tu reprends ta place en test « ${label} » : elle est de nouveau en travail, dans l'etat ou tu l'avais laissee`
          : r.status === 'already-leased' ? `Tu as deja la place de test « ${label} »`
          : `Place de test « ${label} » reservee, partie de ${from}${r.status === 'publishing' ? " (Roblox finit de traiter la publication : si Studio n'affiche pas la bonne version, rouvre-la dans une minute)" : ''}`
        st.ctx.event('info', `Place de test : ${label} (place ${placeId})`)
        return text(`${head}.\nPlace ${placeId}, univers ${universeId}. ${studio}\nQuand tu as fini : test_place(action="release", test=true) pour la faire tester a l'utilisateur, ou test=false pour la rendre.${r.source === 'template' || r.status !== 'published' ? '' : "\nSi tu modifies l'environnement 3D, appelle test_place(action=\"mark_3d\")."}`)
      }

      if (args.action === 'release') return release(args.test === true ? 'testing' : 'available')

      if (args.action === 'mark_3d') {
        try { await st.api.mark3d() } catch (e) { return text(`Impossible : ${msg(e)}`, true) }
        return text(`Ce chat est marque « Modifications 3D » : a la liberation de la place, son etat sera sauvegarde dans ${TEMPLATE_FILE} sur ta branche. Sauvegarde la place dans Studio (Ctrl+S ou save_place) avant de la liberer.`)
      }
      return text('Action inconnue : « lease », « release » ou « mark_3d ».', true)
    },
  }

  return {
    tools: [tool],
    /** Fin de tour : une place encore en travail est liberee (Available), avec la fermeture de Studio et l'etat 3D. */
    instance: () => working?.instanceId ?? null,
    async finish() {
      if (!working || !st.api) return
      st.ctx.event('info', `Fin du tour : liberation de la place de test ${working.label}…`)
      const r = await release('available')
      if (r.isError) st.ctx.event('warn', (r.content[0] as { text: string }).text.slice(0, 300))
    },
  }
}
