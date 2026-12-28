// Modeles que les CLI de cette machine viennent d'annoncer (voir ai-models.ts), et ce que le Worker en deduit. Rien ici ne lance de programme.
// Tant qu'un CLI n'a pas repondu, les valeurs de secours ci-dessous servent.
import type { AiModel } from './protocol.ts'

type Provider = 'claude' | 'codex'
/** Codex demande toujours un modele explicite (la configuration personnelle est ignoree) : celui-ci si le CLI n'a pas encore dit lequel est le sien. */
const CODEX_FALLBACK = 'gpt-6.3-astra'
/** Petites questions du Worker (nom du chat, classement de la demande) : le modele rapide. */
const CODEX_HELPER_FALLBACK = 'gpt-6-luna'
const EFFORTS: Record<Provider, string[]> = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }

const known: Record<Provider, AiModel[]> = { claude: [], codex: [] }
export const rememberModels = (provider: Provider, models: AiModel[]) => { known[provider] = models }

export const codexDefaultModel = () => known.codex.find((m) => m.default)?.id ?? CODEX_FALLBACK
/** Le plus recent des modeles rapides (« luna ») : le CLI les donne du plus recent au plus ancien. AI_CODEX_TITLE_MODEL pour en changer. */
export const codexHelperModel = () => known.codex.find((m) => /-luna$/.test(m.id))?.id ?? CODEX_HELPER_FALLBACK
export const effortOk = (provider: Provider, effort: unknown) =>
  typeof effort === 'string' && (EFFORTS[provider].includes(effort) || known[provider].some((m) => m.efforts.includes(effort)))
