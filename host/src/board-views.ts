// Page d'un tableau blanc du contexte d'un projet : la coque (onglets, fil d'Ariane, outils) ; les elements sont dessines par public/boards.js a partir des donnees de la page.
import { BOARD_LIMITS, COLORS, type Board, type ItemView } from './boards.ts'
import { projectTabs } from './project-views.ts'
import type { Project } from './projects.ts'
import { appPage, esc, type Viewer } from './views.ts'

const icon = (d: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const TOOLS = [
  ['note', 'Note', 'Note en Markdown', '<path d="M5 4h14v11l-5 5H5z"/><path d="M14 20v-5h5M8.5 8.5h7M8.5 12h4"/>'],
  ['board', 'Sous-board', 'Sous-board : un nouveau tableau blanc, avec ses propres colonnes et notes (double-clic pour entrer)', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>'],
  ['ref', 'Reference', 'Reference : une carte qui ouvre un board range ailleurs', '<rect x="3" y="7" width="14" height="14" rx="2"/><path d="M9 15 21 3M14 3h7v7"/>'],
  ['column', 'Colonne', 'Colonne : empile des elements', '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h6"/>'],
  ['image', 'Image', 'Image : fichier, bibliotheque ou modele 3D', '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m21 16-5-5-8 8"/>'],
  ['drawing', 'Dessin', 'Dessin : une feuille pour dessiner au stylet, au doigt ou a la souris', '<path d="m14 5 5 5M4 20l1-5L16 4l4 4L9 19z"/>'],
  ['link', 'Lien', 'Lien web', '<path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.7-5.7L12 7"/><path d="M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.7 5.7L12 17"/>'],
  ['arrow', 'Fleche', "Fleche : clique l'element de depart, puis celui d'arrivee", '<path d="M5 19 19 5M9 5h10v10"/>'],
] as const

const ICONS = ['⚔️', '🛡️', '🏹', '💥', '❤️', '⚡', '👤', '👾', '🐉', '🐾', '🗺️', '🏠', '🏝️', '🌲', '🚪', '🚗', '🛒', '💰', '💎', '🎁', '🎒', '🔑', '⭐', '🏆', '🎯', '🎮', '🕹️', '🎨', '🖼️', '🧱', '🎬', '🎵', '🔊', '💡', '📜', '📖', '📊', '📅', '✅', '🐛', '⚙️', '🔧', '🧪', '🔒', '👥', '📣', '🌍', '🚀']

export function boardPage(o: Viewer & { project: Project; path: Board[]; items: ItemView[] }) {
  const base = `/projects/${o.project.id}/boards`
  const board = o.path.at(-1)!
  const name = (b: Board) => esc(b.root ? 'Accueil' : `${b.icon} ${b.title}`.trim())
  const crumbs = o.path.map((b) => (b === board ? `<span class="bd-crumb" aria-current="page">${name(b)}</span>` : `<a class="bd-crumb" data-drop-board="${b.id}" href="${base}/${b.id}">${name(b)}</a>`)).join('<i aria-hidden="true">/</i>')
  // des donnees, pas du code : un bloc JSON n'est jamais execute ; « < » est echappe pour ne pas pouvoir fermer la balise
  const data = JSON.stringify({ url: `${base}/${board.id}`, base, csrf: o.csrf, board: board.id, picker: `/projects/${o.project.id}/boards/picker.json`, colors: COLORS, limits: BOARD_LIMITS, items: o.items }).replace(/</g, '\\u003c')
  return appPage(`${board.root ? 'Contexte' : board.title} · ${o.project.name}`, o, 'projects', `
<div class="board-app">
  <header class="bd-head"><a class="bd-project" href="/projects/${o.project.id}">${esc(o.project.name)}</a>${projectTabs(o.project, 'boards')}</header>
  <div class="bd-body">
    <div class="bd-stage" id="bd-stage" tabindex="0" role="application" aria-label="Tableau blanc">
      <div class="bd-world" id="bd-world"><svg class="bd-arrows" id="bd-arrows"></svg></div>
      <div class="bd-marquee" id="bd-marquee" hidden></div>
      <div class="bd-empty" id="bd-empty" hidden><h2>Board vide</h2><p>Double-clique n'importe ou pour ecrire une note, ou fais glisser un outil depuis la barre de gauche.</p><p>Tu peux aussi coller ou deposer du texte, un lien, une image ou un fichier Markdown.</p></div>
    </div>
    <nav class="bd-crumbs" aria-label="Chemin du board">${crumbs}</nav>
    <div class="bd-tools" role="toolbar" aria-label="Ajouter un element">${TOOLS.map(([k, label, title, d]) => `<button type="button" data-tool="${k}" title="${esc(title)}">${icon(d)}<span>${label}</span></button>`).join('')}</div>
    <div class="bd-selbar" id="bd-selbar" role="toolbar" aria-label="Selection" hidden></div>
    <div class="bd-zoom" role="group" aria-label="Zoom"><button type="button" data-zoom="out" aria-label="Dezoomer">−</button><button type="button" data-zoom="one" id="bd-zoom" title="Revenir a 100 %">100 %</button><button type="button" data-zoom="in" aria-label="Zoomer">+</button><button type="button" data-zoom="fit">Tout voir</button></div>
    <div class="bd-status" id="bd-status" role="status"></div>
    <div class="bd-toast" id="bd-toast" role="alert" hidden></div>
  </div>
  <dialog class="bd-draw" id="bd-draw" aria-label="Dessin"><div class="bd-draw-bar" role="toolbar" aria-label="Outils de dessin"></div><div class="bd-draw-area" tabindex="-1"><canvas></canvas><canvas></canvas></div></dialog>
  <dialog class="bd-dialog" id="bd-image"><h2>Ajouter une image</h2>
    <label class="button primary bd-file">Choisir un fichier<input type="file" id="bd-file" accept="image/png,image/jpeg,image/webp,image/gif" multiple class="sr"></label>
    <div class="picker-bar"><select id="bd-source" aria-label="Source"><option value="library">Images triees de la bibliotheque</option><option value="model">Rendus de modeles valides</option></select><input type="search" id="bd-q" placeholder="Chercher…" aria-label="Chercher une image" maxlength="60"></div>
    <div class="picker-grid" id="bd-grid"></div><p class="muted small" id="bd-msg" role="status"></p>
    <div class="actions"><button type="button" class="ghost" data-close>Fermer</button></div>
  </dialog>
  <dialog class="bd-dialog bd-narrow" id="bd-ref"><h2>Referencer des boards</h2>
    <p class="muted small">Une reference ouvre le board d'origine : rien n'est copie. Tu peux en choisir plusieurs.</p>
    <input type="search" id="bd-ref-q" placeholder="Chercher un board…" aria-label="Chercher un board" maxlength="80">
    <div class="bd-ref-list" id="bd-ref-list"></div><p class="muted small" id="bd-ref-msg" role="status"></p>
    <div class="actions"><button type="button" class="primary" id="bd-ref-add" disabled>Ajouter</button><button type="button" class="ghost" data-close>Annuler</button></div>
  </dialog>
  <dialog class="bd-dialog bd-narrow" id="bd-icon"><h2>Icone du board</h2>
    <div class="bd-icons">${ICONS.map((i) => `<button type="button" class="ghost" data-icon="${i}">${i}</button>`).join('')}</div>
    <form id="bd-icon-form" autocomplete="off"><label>Autre emoji <span class="hint">Windows + point ouvre la palette de Windows</span><input type="text" name="icon" maxlength="32" required></label>
    <div class="actions"><button type="submit" class="primary">Utiliser</button><button type="button" class="ghost" data-icon="">Icone par defaut</button><button type="button" class="ghost" data-close>Annuler</button></div></form>
  </dialog>
  <dialog class="bd-dialog bd-narrow" id="bd-link"><h2>Lien</h2><form id="bd-link-form" autocomplete="off">
    <label>Adresse <input type="text" name="url" maxlength="${BOARD_LIMITS.url}" placeholder="https://…" required></label>
    <label>Titre <input type="text" name="text" maxlength="${BOARD_LIMITS.title}" placeholder="Facultatif"></label>
    <div class="actions"><button type="submit" class="primary">Enregistrer</button><button type="button" class="ghost" data-close>Annuler</button></div></form>
  </dialog>
</div>
<script type="application/json" id="bd-data">${data}</script>`, { full: true, scripts: ['board-draw.js', 'boards.js'] })
}
