// Les trois listes liees « IA, modele, effort » : composeur d'un chat et reglage « Default model » de la page Compte. L'IA determine les modeles, et le modele les efforts ;
// `data-catalog` porte les listes des autres choix, pour public/app.js.
import type { AiChoice, ProviderInfo } from './chats.ts'
import { esc } from './views.ts'

const options = (list: { value: string; label: string }[], current: string) =>
  list.map((x) => `<option value="${esc(x.value)}"${current === x.value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')

/** `providers` : le catalogue de l'utilisateur (aiCatalog). */
export function aiSelects(providers: ProviderInfo[], c: AiChoice, title = '') {
  const { models } = providers.find((p) => p.value === c.provider)!
  const catalog = Object.fromEntries(providers.map((p) => [p.value, p.models]))
  const { efforts } = models.find((m) => m.value === (c.model ?? '')) ?? models[0]
  return {
    provider: `<select name="provider" aria-label="IA"${title ? ` title="${esc(title)}"` : ''} data-catalog="${esc(JSON.stringify(catalog))}">${options(providers, c.provider)}</select>`,
    model: `<select name="model" aria-label="Modele">${options(models, c.model ?? '')}</select>`,
    effort: `<select name="effort" aria-label="Effort de reflexion">${options(efforts, c.effort ?? '')}</select>`,
  }
}
