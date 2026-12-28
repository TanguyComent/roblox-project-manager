// Sons sous la reponse d'un chat (lecteur, telechargement, bibliotheque, publication sur Roblox).
// Aucun gestionnaire en ligne (CSP stricte) : public/sounds.js reagit aux attributs data-sound-*.
import { extOfMime } from './audio.ts'
import type { SoundRow } from './sounds.ts'
import { esc } from './views.ts'

export const soundLength = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1).replace('.0', '').replace('.', ',')} s` : `${Math.floor(ms / 60_000)} min ${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}`)

/** Dans la bibliotheque, ou bouton pour l'y ajouter (sinon le son disparait avec son chat). */
export const soundKeptHtml = (s: SoundRow) => (s.in_library ? '<span class="ok">✓ Bibliotheque</span>' : `<button type="button" class="ghost" data-sound-keep="${s.id}" title="Le garder dans ta bibliotheque de sons, meme si ce chat est supprime">Ajouter a la bibliotheque</button>`)

/** Etat sur Roblox et bouton : la partie que public/sounds.js remplace apres une publication. */
export function soundStateHtml(s: SoundRow): string {
  if (s.roblox_status === 'published' && s.roblox_asset_id) return `<span class="ok">✓ Sur Roblox</span> <code>rbxassetid://${esc(s.roblox_asset_id)}</code>`
  const button = (label: string) => `<button type="button" class="ghost" data-sound-publish="${s.id}">${label}</button>`
  if (s.roblox_status === 'publishing') return `<span class="muted">Moderation Roblox en cours…</span> ${button('Verifier')}`
  if (s.roblox_status === 'failed') return `<span class="warn-text">${esc(s.roblox_error ?? 'Publication impossible.')}</span> ${button('Reessayer')}`
  return button('Publier sur Roblox')
}

export const playerHtml = (s: SoundRow) => `<audio controls preload="none"${s.looped ? ' loop' : ''} src="/sounds/${s.id}/file" data-sound-player="${s.id}" aria-label="${esc(s.title)}"></audio>`
export const downloadHtml = (s: SoundRow) => `<a href="/sounds/${s.id}/file" download="${esc(s.title.replace(/[^\p{L}\p{N} _-]/gu, '_'))}.${extOfMime(s.mime)}">Telecharger</a>`

const cardHtml = (s: SoundRow) => {
  const facts = [s.kind === 'music' ? 'Musique' : s.looped ? 'Effet en boucle' : 'Effet', soundLength(s.duration_ms), s.credits ? `${s.credits} credits` : ''].filter(Boolean)
  return `<div class="sound-card" data-sound="${s.id}">
    <div class="sound-head"><strong title="${esc(s.prompt)}">${esc(s.title)}</strong><span class="small muted">${esc(facts.join(' · '))}</span></div>
    ${playerHtml(s)}
    <div class="sound-actions small"><span data-sound-state role="status">${soundStateHtml(s)}</span><span class="sound-links"><span data-sound-kept>${soundKeptHtml(s)}</span>${downloadHtml(s)}</span></div>
  </div>`
}

/** Sons crees pendant un tour de l'IA (vide : rien). */
export const soundsHtml = (rows: SoundRow[] | undefined): string => (rows?.length ? `<div class="sound-list" aria-label="Sons crees par l'IA">${rows.map(cardHtml).join('')}</div>` : '')
