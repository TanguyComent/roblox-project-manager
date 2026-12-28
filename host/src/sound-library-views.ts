// Page « Sons » : la bibliotheque de sons, sur le modele de celle des images (memes classes, meme script public/library.js). Chaque carte s'ecoute sur place ;
// son titre ouvre la fenetre avec toutes les informations, la modification et l'envoi sur Roblox.
import { publishBlocker, type SoundRow } from './sounds.ts'
import { UNKNOWN, matchesSound, type SoundCounts } from './sound-library.ts'
import type { TargetOption } from './library-publish.ts'
import { groupedGridHtml, type View } from './library-views.ts'
import { downloadHtml, playerHtml, soundLength } from './sound-views.ts'
import { alert, appPage, csrfField, esc, type Viewer } from './views.ts'

export type SoundGroup = 'category' | 'subject' | 'kind' | 'recent'
const GROUPS: { id: SoundGroup; label: string }[] = [{ id: 'category', label: 'Par categorie' }, { id: 'subject', label: 'Par sujet' }, { id: 'kind', label: 'Par type' }, { id: 'recent', label: 'Plus recents' }]
export const soundGroupOf = (v: unknown): SoundGroup => GROUPS.find((g) => g.id === v)?.id ?? 'category'

const size = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1048576).toFixed(1).replace('.', ',')} Mo`)
const kindLabel = (s: SoundRow) => (s.kind === 'music' ? 'Musique' : s.looped ? 'Effet en boucle' : 'Effet')

const card = (s: SoundRow, why = '') => `<article class="sound-card lib-sound" id="i${s.id}" data-status="${s.status}">
  <div class="sound-head"><a class="lib-open" href="/sounds/${s.id}/file" title="Informations, modification, Roblox"><strong>${esc(s.title)}</strong></a><span class="small muted">${kindLabel(s)} · ${soundLength(s.duration_ms)}${s.roblox_status === 'published' ? ' · <span class="ok">Roblox</span>' : ''}</span></div>
  ${playerHtml(s)}
  ${why ? `<p class="lib-why small">${esc(why)}</p>` : ''}${s.status !== 'sorted' ? `<p class="small muted">${s.status === 'sorting' ? 'Tri en cours…' : esc([s.origin, s.hint].filter(Boolean).join(' / '))}</p>` : s.description ? `<p class="small muted">${esc(s.description)}</p>` : ''}
</article>`

export interface SoundGrid { view: View; group: SoundGroup; q?: string; page?: number }

/** Contenu de la grille (renvoye tel quel par /sounds/live). */
export function soundGridHtml(sounds: SoundRow[], csrf: string, o: SoundGrid): string {
  const q = (o.q ?? '').trim().slice(0, 100)
  const inView = sounds.filter((s) => (s.status === 'sorted') === (o.view === 'sorted'))
  if (!inView.length) {
    return o.view === 'sorted'
      ? '<div class="hello"><h2>Aucun son range</h2><p>Depose des sons ou un pack (.zip), puis lance le tri depuis l\'onglet « En attente ». Les sons crees par une IA dans un chat arrivent ici quand tu les ajoutes a la bibliotheque, ou quand ils sont publies sur Roblox.</p></div>'
      : '<div class="hello"><h2>Aucun son en attente</h2><p>Depose des sons (MP3, WAV, OGG, FLAC) ou un pack (.zip) : ils attendent ici d\'etre decrits et ranges.</p></div>'
  }
  const shown = q ? inView.filter((s) => matchesSound(s, q)) : inView
  if (!shown.length) return `<div class="hello"><h2>Aucun son ne correspond</h2><p>Rien pour « ${esc(q)} ». <a href="/sounds?view=${o.view}&group=${o.group}">Voir tous les sons</a></p></div>`
  const flat = o.view === 'pending' || o.group === 'recent'
  const key = (s: SoundRow) => (o.group === 'kind' ? (s.kind === 'music' ? 'musiques' : 'effets') : o.group === 'subject' ? s.subject : s.category) || '(non defini)'
  const items = flat ? shown : [...shown].sort((a, b) => key(a).localeCompare(key(b)) || a.title.localeCompare(b.title, 'fr', { numeric: true }))
  return groupedGridHtml({ items, key: flat ? null : key, card: (s) => card(s), base: '/sounds', noun: 'son', csrf, view: o.view, group: o.group, q, page: o.page, gridClass: 'lib-grid sounds', rename: o.group !== 'kind' })
}

export interface SoundPageData extends SoundGrid { sounds: SoundRow[]; counts: SoundCounts; error?: string; noWorker: boolean }

export function soundLibraryPage(o: Viewer & SoundPageData) {
  const { counts: n } = o
  const busy = n.sorting > 0
  const waiting = n.pending + n.sorting
  const total = n.sorted + waiting
  const tab = (v: View, label: string, count: number) => `<a href="/sounds?view=${v}"${o.view === v ? ' class="active" aria-current="page"' : ''}>${label} <span class="count">${count}</span></a>`
  return appPage('Bibliotheque de sons', o, 'sounds', `
<div class="library" id="library" data-kind="sound" data-csrf="${esc(o.csrf)}" data-sorting="${busy}" data-view="${o.view}">
  <header class="page-head">
    <div><h1>Bibliotheque de sons</h1>
      <p class="muted">Les agents y cherchent un effet ou une musique avant d'en creer un nouveau, dans tous tes projets.</p></div>
    <div class="actions">
      <input type="file" id="lib-input" accept=".mp3,.wav,.ogg,.flac,audio/mpeg,audio/wav,audio/ogg,audio/flac,.zip,application/zip" multiple hidden>
      <button type="button" id="lib-add" title="MP3, WAV, OGG, FLAC, ou un pack complet en archive ZIP (tout ce qui n'est pas un son est ignore)">Ajouter des sons ou un pack (.zip)</button>
    </div>
  </header>
  <nav class="lib-tabs main" aria-label="Section">${tab('sorted', 'Ranges', n.sorted)}${tab('pending', 'En attente', waiting)}</nav>
  <div id="lib-error">${alert(o.error)}</div>
  ${o.noWorker && waiting ? alert("Aucun Worker connecte ne dispose de Claude Code : le tri attendra qu'il y en ait un.") : ''}
  ${o.view === 'sorted' ? `
  <section class="lib-find" id="lib-find" data-csrf="${esc(o.csrf)}">
    <h2>Retrouver un son par description</h2>
    <p class="muted small">Decris le son que tu cherches : une IA parcourt ta bibliotheque et te montre ceux qui correspondent le mieux, d'apres leurs descriptions (quelques dizaines de secondes).</p>
    <form id="lib-find-form" class="lib-find-form">
      <textarea id="lib-find-q" name="query" rows="2" maxlength="300" placeholder="Ex. un petit clic doux pour valider un bouton de menu" aria-label="Description du son cherche"${total ? '' : ' disabled'}></textarea>
      <button class="primary" type="submit" id="lib-find-btn"${total ? '' : ' disabled'}>Chercher avec l'IA</button>
    </form>
    <div id="lib-find-out" aria-live="polite"></div>
  </section>` : `
  <div class="lib-sortbar">
    <p class="muted">${n.pending} en attente${busy ? ` · ${n.sorting} en cours de tri` : ''}. Une IA range chaque son (type, categorie, sujet, description). Elle ne peut pas l'ecouter : elle se fie au nom du fichier, a son dossier et a sa duree. Un nom qui ne dit rien va dans « ${UNKNOWN} ».</p>
    <form method="post" action="/sounds/sort" id="lib-sort-form" class="lib-sort">${csrfField(o.csrf)}<label class="sr" for="lib-count">Nombre de sons a trier</label><input type="number" id="lib-count" name="count" min="1" max="${n.pending}" value="${n.pending || ''}" inputmode="numeric"${n.pending && !busy ? '' : ' disabled'} title="Nombre de sons a trier maintenant (laisse vide pour tous)"><button class="primary" type="submit" id="lib-sort"${n.pending && !busy ? '' : ' disabled'}>Trier${n.pending ? ` sur ${n.pending}` : ''}</button></form>
    ${busy ? `<form method="post" action="/sounds/sort/cancel">${csrfField(o.csrf)}<button type="submit">Annuler le tri</button></form>` : ''}
  </div>`}
  <form method="get" action="/sounds" class="lib-search" role="search"><input type="hidden" name="view" value="${o.view}"><input type="hidden" name="group" value="${o.group}"><input type="search" name="q" value="${esc(o.q ?? '')}" maxlength="100" placeholder="Filtrer par mots (nom, categorie, sujet, mot-cle...)" aria-label="Filtrer par mots"><button type="submit">Filtrer</button>${o.q ? `<a href="/sounds?view=${o.view}&group=${o.group}">Effacer</a>` : ''}</form>
  ${o.view === 'sorted' ? `<nav class="lib-tabs" aria-label="Regroupement">${GROUPS.map((g) => `<a href="/sounds?view=sorted&group=${g.id}${o.q ? `&q=${encodeURIComponent(o.q)}` : ''}"${g.id === o.group ? ' class="active" aria-current="page"' : ''}>${g.label}</a>`).join('')}</nav>` : ''}
  <div class="lib-drop" id="lib-drop" hidden>Depose tes sons ou ton pack (.zip) pour les ajouter</div>
  <div id="lib-grid">${soundGridHtml(o.sounds, o.csrf, o)}</div>
</div>`, { scripts: ['library.js', 'sounds.js'] })
}

/** Resultats de la recherche par description, les plus proches d'abord. */
export const soundFindHtml = (matches: { sound: SoundRow; why: string }[]): string => (matches.length
  ? `<p class="muted small">${matches.length} son(s), les plus proches d'abord.</p><div class="lib-grid sounds">${matches.map((m) => card(m.sound, m.why)).join('')}</div>`
  : '<p class="muted">Aucun son ne correspond vraiment a cette description. Essaie avec d\'autres mots, ou ajoute des sons.</p>')

const day = (t: number | null) => (t ? new Date(t).toLocaleDateString('fr-FR') : '')

function robloxHtml(s: SoundRow, csrf: string, targets: TargetOption[]): string {
  if (s.roblox_status === 'published' && s.roblox_asset_id) {
    const ref = `rbxassetid://${s.roblox_asset_id}`
    return `<div class="rbx ok"><strong>Publie sur Roblox</strong><div><code>${esc(ref)}</code> <button type="button" class="ghost" data-copy="${esc(ref)}">Copier</button></div><p class="muted small">${[s.roblox_owner ? `proprietaire : ${esc(s.roblox_owner)}` : '', day(s.published_at)].filter(Boolean).join(' · ')}. Dans un jeu d'un autre proprietaire, le son peut rester muet tant que tu n'as pas autorise ce jeu dans les permissions de l'asset (Creator Hub).</p></div>`
  }
  if (s.roblox_status === 'publishing') return '<div class="rbx wait">Publication en cours : Roblox examine le son (moderation). Reouvre cette fenetre dans un instant.</div>'
  const blocked = publishBlocker(s)
  if (blocked) return `<div class="rbx"><p class="muted small">${esc(blocked)}</p></div>`
  if (!targets.length) return '<div class="rbx"><p class="muted small">Pour envoyer le son sur Roblox, lie d\'abord un compte Roblox a un projet (<a href="/account">page Compte</a>).</p></div>'
  const home = `project:${s.project_id}` // le projet du chat ou il a ete cree
  return `<div class="rbx">${s.roblox_status === 'failed' && s.roblox_error ? `<p class="alert error small">${esc(s.roblox_error)}</p>` : ''}<form method="post" action="/sounds/${s.id}/publish" class="rbx-form modal-publish">${csrfField(csrf)}<label class="small">Publier sur <select name="target">${targets.map((t) => `<option value="${esc(t.value)}"${t.value === home ? ' selected' : ''}>${esc(t.label)}</option>`).join('')}</select></label><button type="submit" class="primary">Publier sur Roblox</button></form><p class="muted small">Choisis le proprietaire du jeu ou il servira : ailleurs, un son peut rester muet. Roblox limite le nombre de sons envoyes par mois.</p></div>`
}

/** Contenu de la fenetre d'un son. */
export function soundInfoHtml(s: SoundRow, csrf: string, targets: TargetOption[], categories: string[]): string {
  const row = (label: string, value: string) => (value ? `<dt>${label}</dt><dd>${value}</dd>` : '')
  const tags = s.tags ? s.tags.split(',') : []
  return `<div class="info sound">
    <h2 id="lib-modal-title">${esc(s.title)}</h2>
    ${s.status === 'pending' ? '<p class="muted small">En attente de tri. Tu peux aussi le ranger toi-meme : donne-lui une categorie ci-dessous.</p>' : s.status === 'sorting' ? '<p class="muted small">Tri en cours…</p>' : ''}
    ${playerHtml(s)}
    ${s.description ? `<p class="lib-desc">${esc(s.description)}</p>` : ''}
    <dl class="info-list">
      ${row('Type', kindLabel(s))}${row('Categorie', esc(s.category))}${row('Sujet', esc(s.subject))}${row('Mots-cles', tags.length ? `<div class="tags">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : '')}
      ${row('Duree', soundLength(s.duration_ms))}${row('Format', `${extLabel(s.mime)} · ${(s.sample_rate / 1000).toLocaleString('fr-FR')} kHz · ${size(s.size)}`)}
      ${row('Demande a l\'IA', esc(s.prompt))}${row('Fichier', esc(s.file_name))}${row('Provenance', esc(s.origin))}${row('Dossier d\'origine', esc(s.hint))}
      ${row('Source', s.source === 'generated' ? `cree par une IA${s.credits ? ` (${s.credits} credits)` : ''}` : 'ajoute par toi')}${row('Ajoute le', day(s.created_at))}
    </dl>
    <p class="small">${downloadHtml(s)}</p>
    ${robloxHtml(s, csrf, targets)}
    ${s.status === 'sorting' ? '<p class="muted small">Ce son est en cours de tri : il ne peut pas etre modifie pour l\'instant.</p>' : `<details class="modal-manage"${s.status === 'pending' ? ' open' : ''}><summary>Modifier les informations</summary><form method="post" action="/sounds/${s.id}/edit" class="modal-edit">${csrfField(csrf)}
        <label>Nom <input type="text" name="title" maxlength="50" value="${esc(s.title)}"></label>
        <label>Type <select name="kind"><option value="effect">Effet sonore</option><option value="music"${s.kind === 'music' ? ' selected' : ''}>Musique</option></select></label>
        <label class="check"><input type="checkbox" name="loop" value="1"${s.looped ? ' checked' : ''}> Prevu pour tourner en boucle</label>
        <label>Categorie <input type="text" name="category" maxlength="32" value="${esc(s.category)}" list="sound-categories" placeholder="interface, combat, ambiance..."></label><datalist id="sound-categories">${categories.map((x) => `<option value="${esc(x)}"></option>`).join('')}</datalist>
        <label>Sujet <input type="text" name="subject" maxlength="40" value="${esc(s.subject)}" placeholder="epee, porte, pluie..."></label>
        <label>Description <textarea name="description" rows="2" maxlength="160">${esc(s.description)}</textarea></label>
        <label>Mots-cles <input type="text" name="tags" maxlength="300" value="${esc(tags.join(', '))}" placeholder="clic, click, bouton"></label>
        <label>Provenance (pack) <input type="text" name="origin" maxlength="60" value="${esc(s.origin)}"></label>
        <button type="submit" class="primary">Enregistrer</button>
      </form></details>
    <form method="post" action="/sounds/${s.id}/delete" class="modal-delete">${csrfField(csrf)}<button type="submit" class="danger">Supprimer ce son</button></form>`}
</div>`
}
const extLabel = (mime: string) => ({ 'audio/wav': 'WAV', 'audio/ogg': 'OGG', 'audio/flac': 'FLAC' })[mime] ?? 'MP3'
