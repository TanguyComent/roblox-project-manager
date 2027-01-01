// Page de l'atelier de visuels (onglet « Thumbnails / Icons ») : la coque ; les lots et leurs images sont dessines par public/art.js.
import { MAX_COUNT } from './art.ts'
import { AXES } from './art-axes.ts'
import { projectTabs } from './project-views.ts'
import type { Project } from './projects.ts'
import { GENRES } from './roblox-charts.ts'
import { appPage, esc, type Viewer } from './views.ts'

export function artPage(o: Viewer & { project: Project }) {
  const data = JSON.stringify({
    url: `/projects/${o.project.id}/art`, picker: `/projects/${o.project.id}/boards/picker.json`, csrf: o.csrf, slug: o.project.slug,
    axes: AXES.map((a) => ({ id: a.id, label: a.label, values: Object.fromEntries(a.values.map((v) => [v.id, v.label])) })),
  }).replace(/</g, '\\u003c')
  const genres = GENRES.flatMap((g) => [`<option value="${esc(g.name)}">`, ...g.subs.map((s) => `<option value="${esc(s)}" label="${esc(`${s} — ${g.name}`)}">`)]).join('')
  return appPage(`Thumbnails / Icons · ${o.project.name}`, o, 'projects', `
<div class="board-app art-app">
  <header class="bd-head"><a class="bd-project" href="/projects/${o.project.id}">${esc(o.project.name)}</a>${projectTabs(o.project, 'art')}</header>
  <div class="bl-body">
    <aside class="bl-side">
      <button type="button" class="primary" id="art-new">Nouveau lot</button>
      <button type="button" class="ghost" id="art-elements" title="Captures, images et modeles 3D que les visuels peuvent montrer">Elements du jeu</button>
      <nav id="art-list" aria-label="Lots"></nav>
    </aside>
    <section class="bl-main" id="art-main"><p class="bl-wait muted">Chargement…</p></section>
  </div>
  <div class="bd-toast" id="art-toast" role="alert" hidden></div>

  <dialog class="bd-dialog art-form" id="art-create" aria-labelledby="art-create-title"><h2 id="art-create-title">Nouveau lot</h2>
    <form autocomplete="off">
      <fieldset class="art-kinds"><legend class="sr">Type</legend>
        <label class="choice"><input type="radio" name="kind" value="thumbnail" checked><span>Thumbnails<small class="muted">16:9, 1920 × 1080</small></span></label>
        <label class="choice"><input type="radio" name="kind" value="icon"><span>Icones<small class="muted">carre, 1024 × 1024</small></span></label>
      </fieldset>
      <div class="two">
        <label>Genre<input name="genre" list="art-genres" placeholder="Simulation, Tycoon…" maxlength="60" required></label>
        <label>Quantite<input type="number" name="count" min="1" max="${MAX_COUNT}" value="10" required></label>
      </div>
      <p class="muted small">Un genre de la liste Roblox, ou n'importe quel mot : il est alors cherche tel quel.</p>
      <datalist id="art-genres">${genres}</datalist>
      <label>Consignes (facultatif)<textarea name="note" rows="2" maxlength="1000" placeholder="Mettre en avant la mise a jour d'hiver, ne pas montrer les armes…"></textarea></label>
      <details><summary>Ajouter des jeux precis</summary>
        <label>Liens Roblox, un par ligne<textarea name="links" rows="3" maxlength="4000" placeholder="https://www.roblox.com/games/…"></textarea></label>
      </details>
      <p class="error small" role="alert"></p>
      <div class="actions"><button type="submit" class="primary">Lancer</button><button type="button" class="ghost" data-close>Annuler</button></div>
    </form>
  </dialog>

  <dialog class="bd-dialog" id="art-assets" aria-labelledby="art-assets-title"><h2 id="art-assets-title">Elements du jeu</h2>
    <p class="muted small">Ce que les visuels peuvent montrer. Les images du Contexte et les modeles 3D faits dans les chats du projet y sont deja ; ajoute des captures du jeu pour des visuels plus fideles.</p>
    <div class="art-els" id="art-els"></div>
    <div class="picker-bar"><label class="button primary bd-file">Ajouter des captures<input type="file" id="art-file" accept="image/png,image/jpeg,image/webp" multiple class="sr"></label>
      <select id="art-source" aria-label="Source"><option value="library">Bibliotheque d'images</option><option value="model">Modeles 3D</option></select><input type="search" id="art-q" placeholder="Chercher…" aria-label="Chercher une image" maxlength="60"></div>
    <div class="picker-grid" id="art-grid"></div><p class="muted small" id="art-msg" role="status"></p>
    <div class="actions"><button type="button" class="ghost" data-close>Fermer</button></div>
  </dialog>

  <dialog class="bd-dialog art-zoom" id="art-zoom" aria-label="Image"><div id="art-zoom-body"></div></dialog>

  <dialog class="bd-dialog bd-narrow" id="art-more" aria-labelledby="art-more-title"><h2 id="art-more-title">D'autres comme celle-ci</h2>
    <p class="muted small">Le sujet et l'idee restent ; l'arrangement, le cadrage, les couleurs et le decor changent.</p>
    <form autocomplete="off">
      <label>Quantite<input type="number" name="count" min="1" max="${MAX_COUNT}" value="10" required></label>
      <label>Consignes (facultatif)<textarea name="note" rows="2" maxlength="1000"></textarea></label>
      <p class="error small" role="alert"></p>
      <div class="actions"><button type="submit" class="primary">Lancer</button><button type="button" class="ghost" data-close>Annuler</button></div>
    </form>
  </dialog>
</div>
<script type="application/json" id="art-data">${data}</script>`, { full: true, scripts: ['art.js'] })
}
