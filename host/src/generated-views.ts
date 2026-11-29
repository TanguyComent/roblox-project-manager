// Images generees par une IA, sous la reponse d'un chat : vignettes, et boutons (agrandir, ajouter a la bibliotheque, valider comme reference).
// Aucun gestionnaire en ligne (CSP stricte) : public/image-modal.js reagit aux attributs data-gen-*.
import type { GeneratedRow } from './generated.ts'
import { esc } from './views.ts'

export function generatedCardHtml(g: GeneratedRow): string {
  const inLib = !!g.library_id
  const approved = g.approved === 1 || inLib
  const size = g.width && g.height ? `${g.width} × ${g.height}` : ''
  return `<figure class="gen-card" data-gen="${g.id}">
    <button type="button" class="gen-thumb" data-gen-open="${g.id}" title="Agrandir" aria-label="Agrandir l'image generee"><img src="/generated/${g.id}/file" alt="${esc(g.prompt || 'Image generee')}" loading="lazy" decoding="async"></button>
    <figcaption>
      <span class="gen-prompt small muted" title="${esc(g.prompt)}">${esc(g.prompt.length > 90 ? `${g.prompt.slice(0, 89)}…` : g.prompt)}</span>
      <span class="gen-state small ${inLib ? 'ok' : ''}" data-gen-state>${inLib ? '✓ Dans ta bibliotheque' : approved ? '✓ Validee comme reference' : ''}</span>
      <span class="gen-actions">
        <button type="button" class="ghost" data-gen-open="${g.id}">Agrandir</button>
        <button type="button" class="ghost" data-gen-add="${g.id}"${inLib ? ' disabled' : ''}>${inLib ? 'Dans la bibliotheque' : 'Ajouter a la bibliotheque'}</button>
        <button type="button" class="ghost" data-gen-approve="${g.id}" data-approved="${approved ? '1' : '0'}"${inLib ? ' disabled' : ''} title="Marque cette image comme reference : l'IA s'en sert ensuite (par exemple pour construire un modele 3D)">${approved ? 'Retirer la validation' : 'Valider comme reference'}</button>
      </span>
      <span class="small muted gen-size">${esc(size)}</span>
    </figcaption>
  </figure>`
}

/** Galerie des images generees pendant un tour de l'IA (vide : rien). */
export function generatedGalleryHtml(rows: GeneratedRow[] | undefined): string {
  if (!rows?.length) return ''
  return `<div class="gen-gallery" aria-label="Images generees par l'IA">${rows.map(generatedCardHtml).join('')}</div>`
}
