// Liste des modeles de Claude Code et de Codex, demandee aux CLI eux-memes : gratuit (aucun message n'est envoye a un modele) et toujours a jour avec le CLI installe.
//   - Claude Code : reponse a la demande `initialize` de son mode stream-json (celle qu'utilise le SDK) ;
//   - Codex : methode `model/list` de `codex app-server`.
// La liste part au Host avec les outils detectes (Capability.models) ; il en fait les menus « Modele » et « Effort » du site.
import { tmpdir } from 'node:os'
import { runClaude } from './ai.ts'
import { rememberModels } from './ai-catalog.ts'
import { resolveCodex, type CodexCli } from './codex.ts'
import { withCodexServer } from './codex-server.ts'
import type { AiModel, Capability } from './protocol.ts'

const TIMEOUT_MS = 30_000
/**
 * On ne redemande la liste que de temps en temps (elle depend aussi du compte), ou quand le CLI change de version. La premiere reponse d'une version est
 * reconfirmee a la detection suivante : juste apres une mise a jour, Claude Code a deja donne l'ancienne liste une fois avant la bonne (vu le 2026-12-28).
 */
const MAX_AGE_MS = 60 * 60_000
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ // les memes que ceux acceptes par une tache ai.chat
const EFFORT_ID = /^[a-z]{2,16}$/

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const efforts = (list: unknown[]) => list.filter((e): e is string => typeof e === 'string' && EFFORT_ID.test(e))

/**
 * Modeles de la reponse `initialize`. Les alias (opus, sonnet...) suivent le CLI : leur libelle dit la version du moment.
 * L'entree « default » est ignoree : elle ne tient pas compte du modele choisi dans les reglages de la machine, que les chats suivent.
 */
export function claudeModels(event: unknown): AiModel[] {
  const outer = isObj(event) && event.type === 'control_response' && isObj(event.response) ? event.response : null
  const list = outer && isObj(outer.response) && Array.isArray(outer.response.models) ? outer.response.models : []
  return list.filter(isObj).flatMap((m) => (typeof m.value === 'string' && m.value !== 'default' && MODEL_ID.test(m.value)
    ? [{ id: m.value, label: String(m.displayName || m.value), efforts: efforts(Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : []) }] : []))
}

/** Modeles de la reponse a `model/list` (« GPT-6.3-Astra » s'affiche « GPT-6.3 Astra »). */
export function codexModels(result: unknown): AiModel[] {
  const list = isObj(result) && Array.isArray(result.data) ? result.data : []
  return list.filter(isObj).flatMap((m) => (typeof m.model === 'string' && MODEL_ID.test(m.model) && m.hidden !== true
    ? [{
      id: m.model, label: String(m.displayName || m.model).replace(/^(GPT-[\d.]+)-/, '$1 '),
      efforts: efforts((Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map((e) => (isObj(e) ? e.reasoningEffort : null))),
      ...(m.isDefault === true ? { default: true } : {}),
    }] : []))
}

async function askClaude(cli: { cmd: string; args: string[] }): Promise<AiModel[]> {
  let models: AiModel[] = []
  const request = `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`
  const args = [...cli.args, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config']
  await runClaude(cli.cmd, args, tmpdir(), request, { signal: new AbortController().signal }, TIMEOUT_MS, (e) => { const found = claudeModels(e); if (found.length) models = found })
  return models
}

async function askCodex(cli: CodexCli): Promise<AiModel[]> {
  const found = await resolveCodex(cli)
  if (!found) return []
  return withCodexServer({ cli: found.cli, env: process.env, signal: new AbortController().signal, timeoutMs: TIMEOUT_MS }, async (s) => codexModels(await s.call('model/list', {})))
}

/** Ajoute aux outils detectes les modeles de Claude Code et de Codex. Un CLI qui ne repond pas garde sa derniere liste connue, et on lui redemande la fois suivante. */
export function modelLister(o: { claude?: { cmd: string; args: string[] }; codex?: CodexCli; now?: () => number } = {}) {
  const ask = { claude: () => askClaude(o.claude ?? { cmd: 'claude', args: [] }), codex: () => askCodex(o.codex ?? { cmd: 'codex', args: [] }) }
  const now = o.now ?? Date.now
  const cache = new Map<string, { version: string | null; at: number; confirmed: boolean; models: AiModel[] }>()
  return (caps: Capability[]): Promise<Capability[]> => Promise.all(caps.map(async (c) => {
    if (c.id !== 'claude' && c.id !== 'codex') return c
    const last = cache.get(c.id)
    const same = !!last && last.version === c.version
    if (same && last.confirmed && now() - last.at < MAX_AGE_MS) return { ...c, models: last.models }
    const models = await ask[c.id]().catch(() => [])
    if (!models.length) return last ? { ...c, models: last.models } : c
    cache.set(c.id, { version: c.version, at: now(), confirmed: same, models })
    rememberModels(c.id, models)
    return { ...c, models }
  }))
}
