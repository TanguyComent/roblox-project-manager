// Outils Roblox Studio de l'IA d'un chat : ceux du MCP de Studio (studio-mcp.ts), relayes par le Worker vers l'instance de SA place de test.
// L'IA ne choisit jamais l'instance (le parametre studio_id est retire des outils et impose par le Worker) : elle ne peut toucher ni DEVELOP, ni la place
// d'un autre agent, ni un Studio ouvert par l'utilisateur. Sans place reservee (test_place lease), ces outils refusent.
// Seule une liste choisie d'outils est relayee : rien qui agisse hors de la place (Open Cloud, envoi d'images, generation par l'IA de Roblox...).
import { blankImage } from './blank-image.ts'
import type { StudioMcp } from './studio-mcp.ts'
import { text, type ToolContent, type ToolDef, type ToolResult } from './tools.ts'

export const STUDIO_TOOLS = [
  'get_studio_state', 'start_stop_play', 'save_place', 'execute_luau', 'multi_edit', 'search_game_tree', 'inspect_instance',
  'script_read', 'script_search', 'script_grep', 'get_console_output', 'screen_capture', 'user_mouse_input', 'user_keyboard_input',
  'character_navigation', 'insert_asset', 'search_asset', 'wait_job_finished', 'list_roblox_skills', 'get_roblox_skill',
] as const
export const studioToolName = (n: string) => `studio_${n}`

const MAX_TEXT = 60_000 // un resultat enorme encombrerait tout le reste du tour

/** Retire `studio_id` du schema d'un outil (le Worker l'impose). */
export function withoutStudioId(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties && typeof schema.properties === 'object' ? { ...(schema.properties as Record<string, unknown>) } : {}
  delete props.studio_id
  const required = Array.isArray(schema.required) ? schema.required.filter((r) => r !== 'studio_id') : undefined
  return { ...schema, properties: props, ...(required ? { required } : {}) }
}

export async function studioTools(o: { mcp: StudioMcp; instance: () => string | null }): Promise<ToolDef[]> {
  const available = await o.mcp.listTools()
  return available.filter((t) => (STUDIO_TOOLS as readonly string[]).includes(t.name)).map((t): ToolDef => ({
    name: studioToolName(t.name),
    description: `[Roblox Studio, sur TA place de test reservee par test_place] ${t.description}`,
    inputSchema: withoutStudioId(t.inputSchema),
    async run(args): Promise<ToolResult> {
      const id = o.instance()
      if (!id) return text("Aucun Studio pret pour ce chat : reserve d'abord une place de test avec test_place(action=\"lease\").", true)
      const { studio_id: _ignored, ...rest } = args
      let r: Awaited<ReturnType<StudioMcp['callTool']>>
      try { r = await o.mcp.callTool(t.name, { ...rest, studio_id: id }, 10 * 60_000) } catch (e) { return text(`Studio : ${e instanceof Error ? e.message.slice(0, 300) : 'erreur'}`, true) }
      const content: ToolContent[] = r.content.flatMap((c): ToolContent[] => {
        if (c.type === 'image' && typeof c.data === 'string' && typeof c.mimeType === 'string') return [{ type: 'image', data: c.data, mimeType: c.mimeType }]
        if (typeof c.text === 'string') return [{ type: 'text', text: c.text.length > MAX_TEXT ? `${c.text.slice(0, MAX_TEXT)}\n[… resultat tronque]` : c.text }]
        return []
      })
      // une capture noire n'a rien d'une erreur pour Studio : on le dit a l'IA, avec quoi faire
      const blank = content.flatMap((c) => (c.type === 'image' ? [blankImage(Buffer.from(c.data, 'base64'))] : [])).find((b) => b)
      if (blank) content.unshift({ type: 'text', text: blank === 'black'
        ? "ATTENTION : cette capture est entierement NOIRE : le rendu 3D de Studio est indisponible (fenetre reduite ou cachee, contexte graphique perdu...). Ce n'est pas l'etat de ta scene. Sauvegarde (save_place) puis relance Studio : test_place(action=\"restart\")."
        : "ATTENTION : cette capture semble vide (image uniforme, sans doute noire) : le rendu 3D de Studio est peut-etre indisponible. Si elle est noire, sauvegarde (save_place) puis relance Studio : test_place(action=\"restart\")." })
      return { content: content.length ? content : [{ type: 'text', text: '(aucun resultat)' }], ...(r.isError ? { isError: true } : {}) }
    },
  }))
}
