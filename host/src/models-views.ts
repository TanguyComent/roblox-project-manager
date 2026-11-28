// Page « Modeles 3D » (bibliotheque de l'utilisateur), fenetre d'un modele (visionneuse 3D, informations, modification) et bloc d'un modele dans le chat.
import type { ModelRow } from './models.ts'
import { alert, appPage, csrfField, esc, type Viewer } from './views.ts'

export const MODEL_PAGE_SIZE = 48
const fmtSize = (n: number) => (n < 1024 ? `${n} o` : n < 1048576 ? `${Math.round(n / 1024)} Ko` : `${(n / 1048576).toFixed(1)} Mo`)
const fmtNum = (n: number) => n.toLocaleString('fr-FR')
const day = (t: number) => new Date(t).toLocaleDateString('fr-FR')
const chips = (csv: string) => (csv ? csv.split(',').map((t) => `<span class="tag">${esc(t)}</span>`).join('') : '')

const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
/** Tous les mots de la recherche doivent apparaitre dans le titre, la description ou les mots-cles. */
export function matchesModel(m: ModelRow, q: string): boolean {
  const words = norm(q).split(/[^a-z0-9]+/).filter(Boolean)
  if (!words.length) return true
  const hay = norm(`${m.title} ${m.description} ${m.tags}`)
  return words.every((w) => hay.includes(w))
}

const frame = (id: string, title: string) => `<iframe class="model-frame" src="/models/${id}/embed" sandbox="allow-scripts allow-same-origin" loading="lazy" title="${esc(title)}" allow="fullscreen"></iframe>`

/** Vignette : l'image seule (ou une pastille « 3D » quand le modele n'a pas de rendu). Le reste est dans la fenetre. */
const card = (m: ModelRow) => `<article class="lib-card" id="m${m.id}"><a class="lib-thumb" href="/models/${m.id}/file" title="${esc(m.title)}">${
  m.has_thumb ? `<img src="/models/${m.id}/thumb" alt="${esc(m.title)}" loading="lazy" decoding="async">` : '<span class="no-thumb">3D</span>'}</a></article>`

const pageLink = (q: string, p: number) => `/models${q || p > 1 ? '?' : ''}${[q ? `q=${encodeURIComponent(q)}` : '', p > 1 ? `p=${p}` : ''].filter(Boolean).join('&')}`

export function modelsGridHtml(models: ModelRow[], opts: { q?: string; page?: number } = {}): string {
  const q = (opts.q ?? '').trim().slice(0, 100)
  if (!models.length) return '<div class="hello"><h2>Aucun modele 3D</h2><p>Demande a une IA de construire un modele dans un chat (« fais-moi une epee low poly »), ou depose un fichier .glb : il apparait ici, dans ta bibliotheque de modeles.</p></div>'
  const shown = q ? models.filter((m) => matchesModel(m, q)) : models
  if (!shown.length) return `<div class="hello"><h2>Aucun modele ne correspond</h2><p>Rien pour « ${esc(q)} ». <a href="/models">Voir tous les modeles</a></p></div>`
  const pages = Math.max(1, Math.ceil(shown.length / MODEL_PAGE_SIZE))
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1) || 1), pages)
  const slice = shown.slice((page - 1) * MODEL_PAGE_SIZE, page * MODEL_PAGE_SIZE)
  const nums = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2].filter((n) => n >= 1 && n <= pages))
  const items: string[] = []
  let last = 0
  for (const n of [...nums].sort((a, b) => a - b)) {
    if (n - last > 1) items.push('<span class="gap">…</span>')
    items.push(n === page ? `<span class="cur" aria-current="page">${n}</span>` : `<a href="${pageLink(q, n)}">${n}</a>`)
    last = n
  }
  const nav = pages > 1
    ? `<nav class="lib-pages" aria-label="Pages"><span class="muted small">${shown.length} modele(s) · ${MODEL_PAGE_SIZE} par page</span>${page > 1 ? `<a href="${pageLink(q, page - 1)}">‹ Precedente</a>` : ''}${items.join('')}${page < pages ? `<a href="${pageLink(q, page + 1)}">Suivante ›</a>` : ''}</nav>`
    : `<p class="muted small lib-count">${shown.length} modele(s)</p>`
  return `<div class="lib-grid">${slice.map(card).join('')}</div>\n${nav}`
}

export interface ModelsPageData { models: ModelRow[]; q?: string; page?: number; error?: string }

export function modelsPage(o: Viewer & ModelsPageData) {
  return appPage('Modeles 3D', o, 'models', `
<div class="library models" id="models" data-csrf="${esc(o.csrf)}">
  <header class="page-head">
    <div><h1>Modeles 3D</h1><p class="muted">Ta bibliotheque de modeles, rattachee a ton compte (pas a un projet). Les modeles construits par une IA dans un chat y sont ajoutes automatiquement.</p></div>
    <div class="actions">
      <input type="file" id="models-input" accept=".glb,model/gltf-binary" multiple hidden>
      <button type="button" id="models-add" title="Depose un fichier .glb (glTF binaire autonome)">Ajouter un modele (.glb)</button>
    </div>
  </header>
  <div id="models-error">${alert(o.error)}</div>
  <form method="get" action="/models" class="lib-search" role="search"><input type="search" name="q" value="${esc(o.q ?? '')}" maxlength="100" placeholder="Filtrer par mots (titre, description, mot-cle...)" aria-label="Filtrer par mots"><button type="submit">Filtrer</button>${o.q ? '<a href="/models">Effacer</a>' : ''}</form>
  <div class="lib-drop" id="models-drop" hidden>Depose tes fichiers .glb pour les ajouter</div>
  <div id="models-grid">${modelsGridHtml(o.models, { q: o.q, page: o.page })}</div>
</div>`, { scripts: ['models.js'] })
}

/** Contenu de la fenetre d'un modele : visionneuse 3D, informations, modification, suppression. */
export function modelInfoHtml(m: ModelRow, csrf: string): string {
  const row = (label: string, value: string) => (value ? `<dt>${label}</dt><dd>${value}</dd>` : '')
  const dims = m.dims ? m.dims.split(',').map((x) => Number(x).toLocaleString('fr-FR')).join(' × ') : ''
  return `<div class="info model-info">
  <div class="info-viewer">${frame(m.id, m.title)}<p class="muted small">Glisse pour tourner, molette pour zoomer.</p></div>
  <div class="info-body">
    <h2 id="lib-modal-title">${esc(m.title)}</h2>
    ${m.description ? `<p class="lib-desc">${esc(m.description)}</p>` : ''}
    <dl class="info-list">
      ${row('Mots-cles', m.tags ? `<div class="tags">${chips(m.tags)}</div>` : '')}${row('Triangles', m.triangles ? fmtNum(m.triangles) : '')}${row('Sommets', m.vertices ? fmtNum(m.vertices) : '')}${row('Objets', m.objects ? fmtNum(m.objects) : '')}${row('Materiaux', m.materials ? String(m.materials) : '')}
      ${row('Dimensions', dims ? `${dims} <span class="muted small">(unites du modele)</span>` : '')}${row('Fichier', `GLB · ${fmtSize(m.size)}`)}${row('Origine', m.source === 'ai' ? `construit par une IA${m.blender ? ` (Blender ${esc(m.blender)})` : ''}` : 'ajoute par toi')}${row('Ajoute le', day(m.created_at))}
    </dl>
    <p><a class="button" href="/models/${m.id}/file?download=1" download>Telecharger le .glb</a></p>
    <details class="modal-manage"><summary>Modifier les informations</summary>
      <form method="post" action="/models/${m.id}/edit" class="modal-edit">${csrfField(csrf)}
        <label>Titre <input type="text" name="title" maxlength="60" value="${esc(m.title)}" required></label>
        <label>Description <textarea name="description" rows="2" maxlength="300">${esc(m.description)}</textarea></label>
        <label>Mots-cles <input type="text" name="tags" maxlength="300" value="${esc(m.tags.replace(/,/g, ', '))}" placeholder="epee, sword, arme"></label>
        <button type="submit" class="primary">Enregistrer</button>
      </form>
    </details>
    <form method="post" action="/models/${m.id}/delete" class="modal-delete">${csrfField(csrf)}<button type="submit" class="danger">Supprimer ce modele</button></form>
  </div>
</div>`
}

/** Bloc ```rpm-model d'une reponse du chat : le modele en 3D (cadre de la visionneuse du site), ou la raison pour laquelle il n'existe pas. */
export function modelBlockHtml(n: number, rows: ModelRow[] | undefined): string {
  const m = rows?.find((r) => r.block_n === n)
  if (!m) return '<div class="model-block unavailable"><p class="muted small">Modele indisponible pour ce bloc (il n\'a pas pu etre enregistre, ou il a ete supprime de ta bibliotheque).</p></div>'
  const stats = [m.triangles ? `${fmtNum(m.triangles)} triangles` : '', m.dims ? m.dims.split(',').map((x) => Number(x).toLocaleString('fr-FR')).join(' × ') : ''].filter(Boolean)
  return `<div class="model-block" data-mid="${m.id}">
    <div class="ui-preview-head"><strong>${esc(m.title)}</strong>${stats.length ? `<span class="muted small">${esc(stats.join(' · '))}</span>` : ''}<a class="small" href="/models" title="Dans ta bibliotheque de modeles">Bibliotheque ↗</a></div>
    ${frame(m.id, m.title)}
  </div>`
}

/** Page de la visionneuse (dans un cadre) : uniquement le script du site, aucune ressource externe. */
export function modelEmbedHtml(m: ModelRow): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark">
<title>${esc(m.title)}</title><link rel="stylesheet" href="/static/app.css">
<script src="/static/model-viewer.js" defer></script></head>
<body class="embed-model"><div id="viewer" data-src="/models/${m.id}/file"></div><p id="viewer-note" class="viewer-note" hidden></p></body></html>`
}
