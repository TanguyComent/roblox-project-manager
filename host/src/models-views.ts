// Page « Modeles 3D » (bibliotheque de l'utilisateur), fenetre d'un modele (visionneuse 3D, informations, modification) et bloc d'un modele dans le chat.
import type { TargetOption } from './library-publish.ts'
import { animationsOf, bonesOf, type AnimationRow, type ModelRow } from './models.ts'
import type { TextureRow } from './model-textures.ts'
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

/** Cadre de la visionneuse (page du site, voir /models/:id/embed) ; `controls` : avec la liste des animations et les boutons de lecture (version agrandie). */
const frame = (id: string, title: string, controls = false) => `<iframe class="model-frame" src="/models/${id}/embed${controls ? '?controls=1' : ''}" sandbox="allow-scripts allow-same-origin" loading="lazy" title="${esc(title)}" allow="fullscreen"></iframe>`

/** Vignette : l'image seule (ou une pastille « 3D » quand le modele n'a pas de rendu). Le reste est dans la fenetre. */
const card = (m: ModelRow) => `<article class="lib-card" id="m${m.id}"><a class="lib-thumb" href="/models/${m.id}/file" title="${esc(m.title)}">${
  m.has_thumb ? `<img src="/models/${m.id}/thumb" alt="${esc(m.title)}" loading="lazy" decoding="async">` : '<span class="no-thumb">3D</span>'}</a>${m.version > 1 ? `<span class="version-badge" title="Version ${m.version}">v${m.version}</span>` : ''}</article>`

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
</div>`, { scripts: ['models.js', 'model-modal.js'] })
}

export interface RbxExtra {
  targets: TargetOption[]; rows: AnimationRow[]; textures?: TextureRow[]; /** nombre d'images de couleur de base du GLB (variantes possibles s'il y en a une) */ baseTextures?: number
  /** Modification proposee : le modele de la bibliotheque qu'elle vise (null : supprime depuis) */
  target?: { id: string; title: string } | null
  /** Modele de la bibliotheque : ses modifications en attente de validation */
  pending?: { id: string; created_at: number }[]
  /** Anciennes versions, la plus recente d'abord */
  versions?: ModelRow[]
  /** Ancienne version : le modele actuel */
  current?: ModelRow
  /** Autres modeles de la bibliotheque (regrouper un doublon) */
  others?: { id: string; title: string }[]
}

const ref = (id: string | null) => (id ? `rbxassetid://${id}` : '')
const copyBtn = (v: string) => `<button type="button" class="ghost" data-copy="${esc(v)}">Copier</button>`
const stateLine = (status: string, assetId: string | null, error: string | null) =>
  status === 'published' && assetId ? `<span class="rbx-state ok">✓ Importe : <code>${esc(ref(assetId))}</code> ${copyBtn(ref(assetId))}</span>`
    : status === 'publishing' ? '<span class="rbx-state wait">Import en cours : Roblox examine le fichier (moderation)…</span>'
      : status === 'failed' ? `<span class="rbx-state err">Echec : ${esc(error ?? 'erreur')}</span>`
        : '<span class="muted small">Pas encore importe sur Roblox</span>'

/**
 * Import sur Roblox : le maillage (avec son squelette) et les animations, chacune avec son propre identifiant. Un seul bouton d'animation, pour CELLE QUI EST JOUEE dans la visionneuse
 * (le script de la fenetre le met a jour : data-anims liste les animations et leur etat).
 */
export function rbxBoxHtml(m: ModelRow, csrf: string, x: RbxExtra): string {
  const anims = animationsOf(m)
  const rows = new Map(x.rows.map((r) => [r.name, r]))
  const entries = anims.map((a) => {
    const r = rows.get(a.name)
    return { name: a.name, duration: a.duration, has: !!r, status: r?.roblox_status ?? 'unpublished', reference: r?.roblox_asset_id ? ref(r.roblox_asset_id) : null, error: r?.roblox_error ?? null }
  })
  const rigged = bonesOf(m).length > 0
  const canMesh = m.fbx_size > 0 || m.source === 'upload'
  const form = !x.targets.length
    ? '<p class="muted small">Pour importer sur Roblox, lie d\'abord un compte Roblox a un projet (<a href="/account">page Compte</a>).</p>'
    : `<form method="post" action="/models/${m.id}/publish" class="rbx-form modal-rbx">${csrfField(csrf)}
      <label class="small">Importer sur <select name="target">${x.targets.map((t) => `<option value="${esc(t.value)}">${esc(t.label)}</option>`).join('')}</select></label>
      <div class="rbx-line"><strong>Maillage</strong> ${stateLine(m.roblox_status, m.roblox_asset_id, m.roblox_error)}${m.roblox_status === 'published' || m.roblox_status === 'publishing' || !canMesh ? '' : `<button type="submit" name="mesh" value="1" class="primary">${rigged ? 'Importer le maillage avec son rig' : 'Importer le maillage'}</button>`}</div>
      ${anims.length ? `<div class="rbx-anim" data-anims="${esc(JSON.stringify(entries))}"><div class="rbx-line"><strong class="rbx-anim-name">Animation</strong> <span class="rbx-anim-state"></span><button type="submit" name="anim" value="" class="primary rbx-anim-btn" disabled>Importer l'animation jouee</button></div></div>` : '<p class="muted small">Ce modele n\'a pas d\'animation.</p>'}
      <p class="rbx-msg small" role="status"></p>
    </form>`
  const rowId = (name: string) => x.rows.find((r) => r.name === name)?.id
  const list = entries.length ? `<ul class="rbx-list small">${entries.map((e) => `<li><span>${esc(e.name)}</span> ${e.has ? stateLine(e.status, e.reference ? e.reference.replace('rbxassetid://', '') : null, e.error) : '<span class="muted">pas de fichier pour Roblox</span>'}${e.has ? ` <a href="/models/${m.id}/animations/${rowId(e.name)}/file" download>FBX</a>` : ''}</li>`).join('')}</ul>` : ''
  return `<div class="rbx-box rbx-import"><h3>Roblox</h3>${form}${list}${m.fbx_size > 0 ? `<p class="small"><a href="/models/${m.id}/fbx" download>Telecharger le maillage (.fbx)</a></p>` : ''}</div>`
}

/**
 * Textures du modele : l'originale (dans le GLB, importee avec le maillage) et ses variantes. Chaque variante s'importe sur Roblox comme une image (TextureID ou
 * SurfaceAppearance.ColorMap) et se supprime. La visionneuse agrandie permet de les comparer (liste deroulante).
 */
export function texturesBoxHtml(m: ModelRow, csrf: string, x: RbxExtra): string {
  const list = x.textures ?? []
  const n = x.baseTextures ?? 0
  if (!list.length && n !== 1) return ''
  const fileUrl = (tid: string) => `/models/${m.id}/textures/${tid}`
  const orig = n === 1
    ? `<li class="tex-row"><img src="${fileUrl('original')}" alt="" loading="lazy"><span class="tex-name"><strong>Originale</strong> <span class="muted small">dans le modele, importee avec le maillage</span></span><a class="small" href="${fileUrl('original')}?download=1" download>Telecharger</a></li>`
    : "<li class='muted small'>Le maillage actuel n'a plus une texture unique : les variantes ci-dessous ne s'appliquent peut-etre plus.</li>"
  const rows = list.map((t) => `<li class="tex-row"><img src="${fileUrl(t.id)}" alt="" loading="lazy"><span class="tex-name"><strong>${esc(t.name)}</strong> <span class="muted small">${t.width}x${t.height}</span><br>${stateLine(t.roblox_status, t.roblox_asset_id, t.roblox_error)}</span>
      ${x.targets.length && t.roblox_status !== 'published' && t.roblox_status !== 'publishing' ? `<button type="submit" name="texture" value="${esc(t.name)}" class="primary">${t.roblox_status === 'failed' ? 'Reessayer' : 'Importer'}</button>` : ''}
      <a class="small" href="${fileUrl(t.id)}?download=1" download>Telecharger</a>
      <button type="button" class="ghost danger-text" data-texdel="${fileUrl(t.id)}/delete" data-name="${esc(t.name)}" aria-label="Supprimer la texture ${esc(t.name)}">Supprimer</button></li>`).join('')
  const target = x.targets.length
    ? `<label class="small">Importer sur <select name="target">${x.targets.map((t) => `<option value="${esc(t.value)}">${esc(t.label)}</option>`).join('')}</select></label>`
    : (list.length ? `<p class="muted small">Pour importer une texture sur Roblox, lie d'abord un compte Roblox a un projet (<a href="/account">page Compte</a>).</p>` : '')
  return `<div class="tex-box"><h3>Textures</h3>
    <form method="post" action="/models/${m.id}/publish" class="rbx-form modal-rbx">${csrfField(csrf)}${list.length ? target : ''}
      <ul class="tex-list">${orig}${rows}</ul>
      <p class="rbx-msg small" role="status"></p>
    </form>
    ${list.length ? `<p class="muted small">Compare-les dans la visionneuse (liste « Texture »). Sur Roblox, mets la reference d'une texture importee dans <code>TextureID</code> du MeshPart (ou <code>ColorMap</code> d'une SurfaceAppearance).</p>` : `<p class="muted small">Pas encore de variante : demande a l'IA d'un chat une autre version de la texture (« la meme en bleu ») ; elle s'ajoutera ici, sans nouveau modele.</p>`}
  </div>`
}

/** Modele issu de Meshy : l'utilisateur valide le maillage avant que l'IA puisse payer sa texture. */
function meshyBoxHtml(m: ModelRow, csrf: string): string {
  if (!m.meshy_task) return ''
  const steps = '<ol class="meshy-steps small">' + (['mesh', 'texture', 'remesh'] as const).map((k, i) => {
    const cur = (['mesh', 'texture', 'remesh'] as const).indexOf(m.meshy_kind ?? 'remesh')
    return `<li class="${i < cur ? 'done' : i === cur ? 'current' : ''}">${['Maillage (detaille)', 'Texture', 'Reduction pour Roblox'][i]}</li>`
  }).join('') + '</ol>'
  if (m.meshy_kind === 'remesh' || !m.meshy_kind) return `<div class="rbx-box"><h3>Meshy</h3>${steps}<p class="muted small">Modele final (reduit) : pret pour le rig, les animations et l'import sur Roblox.</p></div>`
  if (m.rig) return `<div class="rbx-box"><h3>Meshy</h3>${steps}<p class="muted small">Ce modele a un squelette : les etapes Meshy ne peuvent plus lui etre appliquees.</p></div>`
  const form = (approved: boolean, label: string, cls: string) => `<form method="post" action="/models/${m.id}/meshy-approve" class="modal-meshy">${csrfField(csrf)}<input type="hidden" name="approved" value="${approved ? '1' : '0'}"><button type="submit" class="${cls}">${label}</button></form>`
  const mesh = m.meshy_kind === 'mesh'
  return `<div class="rbx-box"><h3>Meshy</h3>${steps}${m.meshy_approved
    ? `<p class="model-state ok small">✓ ${mesh ? "Maillage valide : l'IA peut lancer la texture Meshy." : "Modele texture valide : l'IA peut lancer la reduction."}</p>${form(false, 'Retirer la validation', 'ghost')}`
    : `<p class="muted small">${mesh
      ? "Maillage genere par Meshy, sans limite de triangles. Verifie-le sous tous les angles : l'IA ne lance la texture (environ 10 credits Meshy) qu'apres ta validation."
      : "Texture appliquee, modele encore non reduit. Verifie la texture : l'IA ne lance la reduction vers un nombre de triangles utilisable sur Roblox (environ 5 credits Meshy) qu'apres ta validation."}</p>${form(true, mesh ? 'Valider ce maillage' : 'Valider ce modele texture', 'primary')}`}</div>`
}

/** Modification proposee par une IA d'un modele de la bibliotheque : la valider l'applique au modele, la refuser la supprime. */
function proposalBoxHtml(m: ModelRow, csrf: string, x: RbxExtra): string {
  const t = x.target
  const what = t ? `de « ${esc(t.title)} »` : "d'un modele supprime depuis (la valider l'ajoute a ta bibliotheque)"
  return `<div class="rbx-box proposal-box"><h3>Modification proposee</h3>
    <p class="muted small">Une IA propose cette nouvelle version ${what}${animationsOf(m).length ? `, avec ses animations (${animationsOf(m).map((a) => esc(a.name)).join(', ')})` : ''}. Le modele de ta bibliotheque ne change qu'une fois la modification validee ; ses nouvelles animations ne peuvent etre importees sur Roblox qu'ensuite.</p>
    <div class="row-actions"><form method="post" action="/models/${m.id}/add" class="modal-add">${csrfField(csrf)}<button type="submit" class="primary">Valider la modification</button></form>
    <form method="post" action="/models/${m.id}/delete" class="modal-delete" data-confirm="Refuser cette modification ? Elle sera supprimee ; le modele de ta bibliotheque ne change pas.">${csrfField(csrf)}<button type="submit" class="ghost">Refuser</button></form></div>
  </div>`
}

const versionDate = (m: ModelRow) => new Date(m.updated_at ?? m.created_at).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const restoreForm = (v: ModelRow, csrf: string, cls: string) => `<form method="post" action="/models/${v.id}/restore" class="modal-restore">${csrfField(csrf)}<button type="submit" class="${cls}" title="Elle redevient la version actuelle ; celle d'aujourd'hui reste dans l'historique">Restaurer</button></form>`

/** Historique d'un modele : la version actuelle, puis les anciennes (voir, restaurer). */
function versionsBoxHtml(m: ModelRow, csrf: string, versions: ModelRow[]): string {
  if (!versions.length) return ''
  const thumb = (v: ModelRow) => (v.has_thumb ? `<img src="/models/${v.id}/thumb" alt="" loading="lazy">` : '<span class="no-thumb">3D</span>')
  const text = (v: ModelRow, label: string) => `<span class="version-text"><strong>Version ${v.version}</strong> <span class="muted small">${label}${esc(versionDate(v))}${v.triangles ? ` · ${fmtNum(v.triangles)} triangles` : ''}${v.roblox_status === 'published' ? ' · importee sur Roblox' : ''}</span>${v.note ? `<br><span class="small">${esc(v.note)}</span>` : ''}</span>`
  return `<div class="rbx-box versions-box"><h3>Versions</h3><ul class="version-list">
    <li class="current">${thumb(m)}${text(m, 'actuelle · ')}</li>
    ${versions.map((v) => `<li>${thumb(v)}${text(v, '')}<span class="version-actions"><button type="button" class="ghost" data-model-expand="${v.id}">Voir</button>${restoreForm(v, csrf, 'ghost')}</span></li>`).join('\n    ')}
  </ul></div>`
}

/** Regrouper un doublon : ce modele devient la nouvelle version d'un autre modele de la bibliotheque. Les titres les plus proches d'abord. */
function mergeFormHtml(m: ModelRow, csrf: string, others: { id: string; title: string }[]): string {
  if (!others.length) return ''
  const words = new Set(norm(m.title).split(/[^a-z0-9]+/).filter((w) => w.length > 2))
  const score = (t: string) => norm(t).split(/[^a-z0-9]+/).filter((w) => words.has(w)).length
  const sorted = [...others].sort((a, b) => score(b.title) - score(a.title) || a.title.localeCompare(b.title, 'fr'))
  return `<details class="modal-manage"><summary>C'est une nouvelle version d'un autre modele</summary>
      <form method="post" action="/models/${m.id}/merge" class="modal-merge">${csrfField(csrf)}
        <label>Modele de ta bibliotheque <select name="target">${sorted.map((x) => `<option value="${x.id}">${esc(x.title)}</option>`).join('')}</select></label>
        <p class="muted small">« ${esc(m.title)} » devient la version actuelle de ce modele et n'apparait plus a part. L'ancienne version reste dans l'historique.</p>
        <button type="submit" class="primary">Regrouper</button>
      </form>
    </details>`
}

/** Contenu de la fenetre d'une ancienne version : consulter, comparer, restaurer. */
function oldVersionHtml(m: ModelRow, csrf: string, x: RbxExtra): string {
  const anims = animationsOf(m)
  const back = x.current ? `<button type="button" class="ghost" data-model-expand="${x.current.id}">Voir la version actuelle (${x.current.version})</button>` : ''
  return `<div class="info model-info">
  <div class="info-viewer">${frame(m.id, m.title, true)}<p class="muted small">Glisse pour tourner, molette pour zoomer.</p></div>
  <div class="info-body">
    <h2 id="lib-modal-title">${esc(x.current?.title ?? m.title)}</h2>
    <p class="model-state draft small">Ancienne version ${m.version}, du ${esc(versionDate(m))}</p>
    ${m.note ? `<p class="lib-desc">${esc(m.note)}</p>` : ''}
    <div class="row-actions version-actions">${restoreForm(m, csrf, 'primary')}${back}</div>
    <dl class="info-list">
      ${m.triangles ? `<dt>Triangles</dt><dd>${fmtNum(m.triangles)}</dd>` : ''}${anims.length ? `<dt>Animations</dt><dd>${anims.map((a) => esc(a.name)).join(', ')}</dd>` : ''}${m.roblox_asset_id ? `<dt>Roblox</dt><dd>${stateLine(m.roblox_status, m.roblox_asset_id, m.roblox_error)}</dd>` : ''}<dt>Fichier</dt><dd>GLB · ${fmtSize(m.size)}</dd>
    </dl>
    <p><a class="button" href="/models/${m.id}/file?download=1" download>Telecharger le .glb</a></p>
    <form method="post" action="/models/${m.id}/delete" class="modal-delete" data-confirm="Supprimer la version ${m.version} de l'historique ? Cette action est definitive.">${csrfField(csrf)}<button type="submit" class="danger">Supprimer cette version</button></form>
  </div>
</div>`
}

/** Contenu de la fenetre d'un modele : visionneuse 3D, informations, import sur Roblox, modification, suppression. */
export function modelInfoHtml(m: ModelRow, csrf: string, x: RbxExtra = { targets: [], rows: [] }): string {
  if (m.version_of) return oldVersionHtml(m, csrf, x)
  const row = (label: string, value: string) => (value ? `<dt>${label}</dt><dd>${value}</dd>` : '')
  const dims = m.dims ? m.dims.split(',').map((x) => Number(x).toLocaleString('fr-FR')).join(' × ') : ''
  const anims = animationsOf(m)
  const draft = m.in_library === 0
  return `<div class="info model-info">
  <div class="info-viewer">${frame(m.id, m.title, true)}<p class="muted small">Glisse pour tourner, molette pour zoomer${anims.length ? ' ; choisis une animation sous le modele pour la jouer' : ''}.</p></div>
  <div class="info-body">
    <h2 id="lib-modal-title">${esc(m.title)}</h2>
    ${m.description ? `<p class="lib-desc">${esc(m.description)}</p>` : ''}
    ${m.proposal_of ? proposalBoxHtml(m, csrf, x) : draft ? `<form method="post" action="/models/${m.id}/add" class="modal-add">${csrfField(csrf)}<p class="muted small">Ce modele n'est pas encore dans ta bibliotheque.</p><button type="submit" class="primary">Ajouter a la bibliotheque</button></form>` : `<p class="model-state ok small">✓ Dans ta bibliotheque</p>${x.pending?.length ? `<p class="model-state draft small">${x.pending.length} modification${x.pending.length > 1 ? 's' : ''} proposee${x.pending.length > 1 ? 's' : ''} par une IA, en attente de ta validation (dans le chat ou elle${x.pending.length > 1 ? 's ont' : ' a'} ete faite${x.pending.length > 1 ? 's' : ''}).</p>` : ''}`}
    ${m.proposal_of && m.note ? `<p class="lib-desc">Ce qui change : ${esc(m.note)}</p>` : ''}
    ${meshyBoxHtml(m, csrf)}
    ${versionsBoxHtml(m, csrf, x.versions ?? [])}
    ${rbxBoxHtml(m, csrf, x)}
    ${texturesBoxHtml(m, csrf, x)}
    <dl class="info-list">
      ${row('Animations', anims.length ? `<div class="tags">${anims.map((a) => `<span class="tag">${esc(a.name)} · ${a.duration.toLocaleString('fr-FR')} s</span>`).join('')}</div>` : '')}${row('Mots-cles', m.tags ? `<div class="tags">${chips(m.tags)}</div>` : '')}${row('Triangles', m.triangles ? fmtNum(m.triangles) : '')}${row('Sommets', m.vertices ? fmtNum(m.vertices) : '')}${row('Objets', m.objects ? fmtNum(m.objects) : '')}${row('Materiaux', m.materials ? String(m.materials) : '')}
      ${row('Dimensions', dims ? `${dims} <span class="muted small">(unites du modele)</span>` : '')}${row('Fichier', `GLB · ${fmtSize(m.size)}${m.fbx_size > 0 ? ` · FBX ${fmtSize(m.fbx_size)}` : ''}`)}${row('Squelette', bonesOf(m).length ? `${bonesOf(m).length} os (${bonesOf(m).slice(0, 12).map((b) => esc(b.name)).join(', ')}${bonesOf(m).length > 12 ? '…' : ''})` : '')}${row('Origine', m.source === 'ai' ? `${m.meshy_task ? 'genere avec Meshy, ' : ''}construit par une IA${m.blender ? ` (${m.software === 'sculta' ? 'Sculta' : 'Blender'} ${esc(m.blender)})` : ''}` : 'ajoute par toi')}${row('Ajoute le', day(m.created_at))}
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
    ${mergeFormHtml(m, csrf, x.others ?? [])}
    <form method="post" action="/models/${m.id}/delete" class="modal-delete"${x.versions?.length && !m.proposal_of ? ` data-confirm="Supprimer ce modele et ses ${x.versions.length + 1} versions ? Cette action est definitive."` : ''}>${csrfField(csrf)}<button type="submit" class="danger">Supprimer ce modele</button></form>
  </div>
</div>`
}

/** Bloc ```rpm-model d'une reponse du chat : le modele en 3D (cadre de la visionneuse du site), un bouton pour l'agrandir, ou la raison pour laquelle il n'existe pas. */
export function modelBlockHtml(n: number, rows: ModelRow[] | undefined): string {
  const m = rows?.find((r) => r.block_n === n)
  if (!m) return '<div class="model-block unavailable"><p class="muted small">Modele indisponible pour ce bloc (il n\'a pas pu etre enregistre, ou il a ete supprime).</p></div>'
  const stats = [m.triangles ? `${fmtNum(m.triangles)} triangles` : '', m.dims ? m.dims.split(',').map((x) => Number(x).toLocaleString('fr-FR')).join(' × ') : ''].filter(Boolean)
  const anims = animationsOf(m)
  const old = !!m.version_of
  return `<div class="model-block" data-mid="${m.id}">
    <div class="ui-preview-head"><strong>${esc(m.title)}</strong>${(m.version > 1 || old) && !m.proposal_of ? `<span class="chip"${m.note ? ` title="${esc(m.note)}"` : ''}>v${m.version}</span>` : ''}${stats.length ? `<span class="muted small">${esc(stats.join(' · '))}</span>` : ''}${anims.length ? `<span class="chip accent" title="${esc(anims.map((x) => x.name).join(', '))}">${anims.length} animation${anims.length > 1 ? 's' : ''}</span>` : ''}<span class="model-state small ${m.in_library ? 'ok' : 'draft'}" title="${old ? 'Ouvre le modele en grand pour voir la version actuelle ou restaurer celle-ci' : m.proposal_of ? 'Ouvre le modele en grand pour valider ou refuser la modification' : ''}">${old ? 'Ancienne version' : m.in_library ? '✓ Dans ta bibliotheque' : m.proposal_of ? 'Modification a valider' : 'Pas encore dans ta bibliotheque'}</span>${m.meshy_task && !m.rig && !old && (m.meshy_kind === 'mesh' || m.meshy_kind === 'texture') ? `<span class="chip ${m.meshy_approved ? 'ok' : 'accent'} meshy-state" title="Ouvre le modele en grand pour le valider">${m.meshy_kind === 'mesh' ? (m.meshy_approved ? '✓ Maillage valide' : 'Meshy 1/3 : maillage a valider') : (m.meshy_approved ? '✓ Texture validee' : 'Meshy 2/3 : texture a valider')}</span>` : ''}</div>
    <div class="frame-wrap">${frame(m.id, m.title)}<button type="button" class="expand-btn" data-model-expand="${m.id}" title="Ouvrir en grand : animations, ajout a la bibliotheque">⤢ Agrandir</button></div>
  </div>`
}

/** Page de la visionneuse (dans un cadre) : uniquement le script du site, aucune ressource externe. */
export function modelEmbedHtml(m: ModelRow, controls = false, textures: TextureRow[] = []): string {
  const tex = controls && textures.length ? JSON.stringify(textures.map((t) => ({ name: t.name, url: `/models/${m.id}/textures/${t.id}` }))) : ''
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark">
<title>${esc(m.title)}</title><link rel="stylesheet" href="/static/app.css">
<script src="/static/model-viewer.js" defer></script></head>
<body class="embed-model"><div id="viewer" data-src="/models/${m.id}/file"${controls ? ' data-controls="1"' : ''}${tex ? ` data-textures="${esc(tex)}"` : ''}></div><p id="viewer-note" class="viewer-note" hidden></p></body></html>`
}
