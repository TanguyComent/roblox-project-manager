// Page « Contexte » d'un projet : la liste des notes (mecaniques, art, technique, suivi), lecture et modification, creation.
import type { Project } from './projects.ts'
import { projectTabs } from './project-views.ts'
import { KIND_LABEL, KIND_SINGULAR, LIMITS, MAX_CAPTION, MAX_NOTE_IMAGES, NOTE_KINDS, isStale, keyFilesOf, type ImageView, type NoteKind, type NoteRow } from './vault.ts'
import { alert, appPage, csrfField, esc, type Viewer } from './views.ts'

const day = (t: number) => new Date(t).toLocaleDateString('fr-FR')

/** Bascule entre la liste des notes et le graphe. */
const switchHtml = (p: Project, active: 'list' | 'graph') => `<div class="seg" role="group" aria-label="Affichage"><a href="/projects/${p.id}/context"${active === 'list' ? ' class="active" aria-current="page"' : ''}>Liste</a><a href="/projects/${p.id}/context/graph"${active === 'graph' ? ' class="active" aria-current="page"' : ''}>Graphe</a></div>`

export interface ContextPageData { project: Project; notes: NoteRow[]; selected: NoteRow | null; images?: ImageView[]; counts?: Map<number, number>; newKind: NoteKind | null; q: string; error?: string; notice?: string }

const flags = (n: NoteRow) => `${n.pinned ? '<span class="pill" title="Epinglee : toujours dans le contexte de l\'IA">📌</span>' : ''}${n.system ? '<span class="pill" title="Liste fait / en cours / a faire, tenue par l\'IA ; tu peux la modifier">liste</span>' : n.locked ? '<span class="pill" title="Modifiee a la main : l\'IA n\'y ajoute que des lignes datees">🔒</span>' : ''}${isStale(n) ? '<span class="pill warn" title="Un fichier cite n\'existe plus">a verifier</span>' : ''}`

function listHtml(p: Project, notes: NoteRow[], selectedId: number | null, counts?: Map<number, number>): string {
  if (!notes.length) return '<p class="muted small">Aucune note pour l\'instant. L\'IA en cree quand tu lui decris une mecanique, ou ecris la premiere ici.</p>'
  return NOTE_KINDS.map((k) => {
    const these = notes.filter((n) => n.kind === k)
    return `<section class="vault-kind"><h3>${KIND_LABEL[k]} <span class="muted small">${these.length}</span></h3>${these.length ? `<ul>${these.map((n) => `<li${n.id === selectedId ? ' class="active"' : ''}><a href="/projects/${p.id}/context?note=${n.id}"><span class="vault-title"><strong>${esc(n.title)}</strong>${flags(n)}${counts?.get(n.id) ? `<span class="pill" title="Images attachees">🖼 ${counts.get(n.id)}</span>` : ''}</span><span class="muted small">${esc(n.summary)}</span></a></li>`).join('')}</ul>` : '<p class="muted small">—</p>'}<a class="small" href="/projects/${p.id}/context?new=${k}">+ ${KIND_SINGULAR[k]}</a></section>`
  }).join('')
}


/** Images d'une note : miniatures avec legende (clic : image en grand), retrait, et un selecteur pour en ajouter (images triees de la bibliotheque, rendus de modeles valides). */
function imagesHtml(p: Project, n: NoteRow, images: ImageView[], csrf: string): string {
  const items = images.map((i) => `<li class="vault-thumb"><a href="${i.url}" target="_blank" rel="noopener" title="${esc(i.title)}"><img src="${i.url}" alt="${esc(i.caption || i.title)}" loading="lazy" decoding="async"></a><span class="small">${esc(i.caption || i.title)}</span><span class="muted small">${i.source === 'model' ? 'modele' : 'image'}${i.added_by && i.added_by !== 'toi' ? ` · ${esc(i.added_by)}` : ''}</span>
    <form method="post" action="/projects/${p.id}/context/${n.id}/images/${i.id}/delete">${csrfField(csrf)}<button type="submit" class="ghost small" aria-label="Retirer cette image">Retirer</button></form></li>`).join('')
  return `<div class="vault-images"><h3>Images <span class="muted small">${images.length}/${MAX_NOTE_IMAGES}</span></h3>
  ${images.length ? `<ul class="vault-thumbs">${items}</ul>` : '<p class="muted small">Aucune image. Ajoutes-en pour montrer a l\'IA a quoi ressemble cet element (une map, un style, un personnage deja fait).</p>'}
  <details class="vault-picker" data-picker="/projects/${p.id}/context/picker.json" data-attach="/projects/${p.id}/context/${n.id}/images" data-csrf="${esc(csrf)}"><summary>Ajouter une image</summary>
    <div class="picker-bar"><select class="picker-source" aria-label="Source"><option value="library">Images triees de la bibliotheque</option><option value="model">Rendus de modeles valides</option></select><input type="search" class="picker-q" placeholder="Chercher…" aria-label="Chercher une image" maxlength="60"></div>
    <label class="small">Legende <input type="text" class="picker-caption" maxlength="${MAX_CAPTION}" placeholder="Vue du dessus de l'arene"></label>
    <div class="picker-grid" role="list"></div><p class="picker-msg muted small" role="status"></p>
  </details></div>`
}

function editorHtml(o: ContextPageData & { csrf: string }): string {
  const n = o.selected
  const p = o.project
  if (!n && !o.newKind) return '<div class="hello"><h2>Choisis une note</h2><p class="muted">Les titres sont ce que l\'IA voit en permanence ; elle ouvre une note seulement quand elle sert a sa decision. Garde-les courts et parlants (« Combat : combos »), avec des mots-cles pour les retrouver quand tu parles de facon floue.</p></div>'
  const kind = n?.kind ?? o.newKind!
  const files = n ? keyFilesOf(n) : []
  // l'avancement (note systeme) : seule sa liste se modifie
  const readonly = n?.system === 1
  return `<form method="post" action="/projects/${p.id}/context" class="vault-form" autocomplete="off">
    ${csrfField(o.csrf)}${n ? `<input type="hidden" name="nid" value="${n.id}">` : ''}
    <h2>${n ? esc(n.title) : `Nouvelle note · ${KIND_SINGULAR[kind]}`} ${n ? flags(n) : ''}</h2>
    ${readonly ? '<p class="muted small">Avancement du projet : une ligne par fonctionnalite, <code>- [x]</code> fait, <code>- [~]</code> en cours, <code>- [ ]</code> a faire. L\'IA le tient a jour et le lit au debut de chaque chat ; pas de details d\'implementation ici.</p>' : ''}
${readonly ? '' : `    <label>Type <select name="kind"${readonly ? ' disabled' : ''}>${NOTE_KINDS.map((k) => `<option value="${k}"${k === kind ? ' selected' : ''}>${KIND_SINGULAR[k]}</option>`).join('')}</select></label>
    <label>Titre <input type="text" name="title" maxlength="${LIMITS.title}" value="${esc(n?.title ?? '')}" required${readonly ? ' readonly' : ''} placeholder="Combat : combos"></label>
    <label>Mots-cles <input type="text" name="aliases" maxlength="${LIMITS.aliases}" value="${esc(n?.aliases ?? '')}"${readonly ? ' readonly' : ''} placeholder="coups enchaines, enchainements, combo"></label>
    <label>Resume <span class="muted small">(une ligne : c'est ce que l'IA voit dans la liste des titres)</span><input type="text" name="summary" maxlength="${LIMITS.summary}" value="${esc(n?.summary ?? '')}"${readonly ? ' readonly' : ''}></label>
`}    <label>${readonly ? 'Liste' : `Texte <span class="muted small">(${LIMITS.body} caracteres au plus ; <code>[[Titre d'une note]]</code> la relie a une autre dans le graphe)</span>`}<textarea name="body" rows="12" maxlength="${readonly ? 8000 : LIMITS.body}">${esc(n?.body ?? '')}</textarea></label>
    ${readonly ? '<div class="actions"><button type="submit" class="primary">Enregistrer</button></div>' : `<label class="check"><input type="checkbox" name="ai_may_rewrite" value="1"${n && !n.locked ? ' checked' : ''}> Autoriser l'IA a reecrire cette note <span class="muted small">(sinon elle n'y ajoute que des lignes datees)</span></label>
    <label class="check"><input type="checkbox" name="pinned" value="1"${n?.pinned ? ' checked' : ''}> Epingler <span class="muted small">(son texte entier est alors envoye a l'IA a CHAQUE conversation du projet : reserve-la aux regles a respecter partout, 1 500 caracteres au plus, 3 000 pour toutes les notes epinglees)</span></label>
    <div class="actions"><button type="submit" class="primary">${n ? 'Enregistrer' : 'Creer la note'}</button></div>`}
  </form>
  ${n && !n.system ? imagesHtml(o.project, n, o.images ?? [], o.csrf) : ''}
  ${n ? `${readonly ? '' : `<div class="vault-files"><h3>Fichiers cles</h3>${files.length ? `<ul>${files.map((f) => `<li><code>${esc(f.path)}</code>${f.stale ? ' <span class="pill warn">a verifier : le fichier n\'existe plus</span>' : ''}</li>`).join('')}</ul>` : '<p class="muted small">Aucun pour l\'instant : ils s\'ajoutent tout seuls quand l\'IA modifie du code en s\'appuyant sur cette note.</p>'}</div>`}
  <p class="muted small">${n.updated_by ? `Derniere modification : ${esc(n.updated_by)}, ` : ''}${day(n.updated_at)} · creee le ${day(n.created_at)}</p>
  ${readonly ? '' : `<form method="post" action="/projects/${p.id}/context/${n.id}/delete" class="vault-delete">${csrfField(o.csrf)}<button type="submit" class="danger">Supprimer la note</button></form>`}` : ''}`
}

export function contextPage(o: Viewer & ContextPageData) {
  const p = o.project
  return appPage(`Contexte · ${p.name}`, o, 'projects', `
<p class="crumbs"><a href="/projects">Projets</a> <span aria-hidden="true">/</span> <a href="/projects/${p.id}">${esc(p.name)}</a> <span aria-hidden="true">/</span> Contexte</p>
${projectTabs(p, 'context')}
<section class="card vault">
  <div class="card-head"><div><h1>Contexte du projet</h1><p class="muted">La memoire de ce projet, partagee par tous ses chats : les mecaniques, le style, la technique et le suivi. L'IA voit les titres, ouvre une note quand elle en a besoin, et la tient a jour.</p></div>${switchHtml(p, 'list')}</div>
  ${alert(o.notice, 'ok')}${alert(o.error)}
  <form method="get" action="/projects/${p.id}/context" class="lib-search" role="search"><input type="search" name="q" value="${esc(o.q)}" maxlength="100" placeholder="Chercher dans les notes (titre, mots-cles, texte)" aria-label="Chercher dans les notes"><button type="submit">Chercher</button>${o.q ? `<a href="/projects/${p.id}/context">Effacer</a>` : ''}</form>
  <details class="vault-import" data-url="/projects/${p.id}/context/import" data-csrf="${esc(o.csrf)}"><summary>Importer un document</summary>
    <p class="muted small">Un fichier Markdown (GDD, document technique...) : chaque titre devient une note, sans IA. Les relations du document deviennent des liens (<code>Dans : [[Parent]]</code>, et chaque mention du titre d'une autre note devient un <code>[[lien]]</code>) ; les longs textes sont coupes en notes « (suite) » ; les blocs de code longs sont omis. Les notes qui existent deja ne sont jamais ecrasees. Un PDF doit d'abord etre converti en Markdown.</p>
    <div class="import-bar"><label class="small">Type des notes <select class="import-kind">${NOTE_KINDS.map((k) => `<option value="${k}">${KIND_SINGULAR[k]}</option>`).join('')}</select></label>
      <label class="check small"><input type="checkbox" class="import-lock" checked> Verrouiller (l'IA n'y ajoute que des lignes datees)</label>
      <input type="file" class="import-file" accept=".md,.markdown,.txt,text/markdown,text/plain" aria-label="Document Markdown"></div>
    <div class="import-preview" role="status"></div><button type="button" class="primary import-go" hidden>Creer les notes</button>
  </details>
  <div class="vault-grid">
    <div class="vault-list">${listHtml(p, o.notes, o.selected?.id ?? null, o.counts)}</div>
    <div class="vault-edit">${editorHtml(o)}</div>
  </div>
</section>`, { scripts: ['vault.js'] })
}

const KIND_COLORS: Record<NoteKind, string> = { mechanic: '#8b7bff', art: '#ff9d4d', tech: '#3fc8c0', tracking: '#6fd08c' }

/** Vue en graphe : un point par note, un trait par lien ; clic sur un point : son contenu (voir public/vault-graph.js, dessin sur un canvas sans bibliotheque). */
export function contextGraphPage(o: Viewer & { project: Project; count: number }) {
  const p = o.project
  const kinds = NOTE_KINDS.map((k) => `<label class="graph-kind"><input type="checkbox" data-kind="${k}" checked><i class="dot kind-${k}"></i>${KIND_LABEL[k]}</label>`).join('')
  return appPage(`Graphe · ${p.name}`, o, 'projects', `
<p class="crumbs"><a href="/projects">Projets</a> <span aria-hidden="true">/</span> <a href="/projects/${p.id}">${esc(p.name)}</a> <span aria-hidden="true">/</span> Contexte</p>
${projectTabs(p, 'context')}
<section class="card vault graph-card">
  <div class="card-head"><div><h1>Graphe du contexte</h1><p class="muted">Chaque point est une note ; un trait relie deux notes quand l'une cite l'autre (<code>[[Titre]]</code>) ou qu'elles partagent un fichier cle. Clique un point pour lire la note.</p></div>${switchHtml(p, 'graph')}</div>
  ${o.count ? '' : '<p class="muted">Aucune note pour l\'instant : le graphe se remplit quand l\'IA (ou toi) ecrit des notes et les relie avec <code>[[Titre]]</code>.</p>'}
  <div class="graph-layout" id="graph" data-src="/projects/${p.id}/context/graph.json" data-edit="/projects/${p.id}/context" data-colors="${esc(JSON.stringify(KIND_COLORS))}" data-labels="${esc(JSON.stringify(KIND_LABEL))}">
    <div class="graph-main">
      <div class="graph-bar">
        <input type="search" id="graph-search" placeholder="Chercher une note…" aria-label="Chercher une note dans le graphe" maxlength="60">
        <span class="graph-kinds">${kinds}</span>
        <label class="graph-kind"><input type="checkbox" id="graph-files" checked> Fichiers cles partages</label>
        <button type="button" class="ghost" id="graph-reset">Recentrer</button>
      </div>
      <div class="graph-stage"><canvas id="graph-canvas" role="img" aria-label="Graphe des notes du projet : utilise la liste a droite pour naviguer au clavier"></canvas></div>
      <p class="muted small">Glisse un point pour le deplacer, le fond pour deplacer la vue, la molette pour zoomer.</p>
    </div>
    <aside class="graph-panel" aria-live="polite">
      <div id="graph-note"><p class="muted">Choisis une note dans le graphe ou dans la liste.</p></div>
      <h3>Notes</h3>
      <ul class="graph-list" id="graph-list"></ul>
    </aside>
  </div>
</section>`, { scripts: ['vault-graph.js'] })
}
