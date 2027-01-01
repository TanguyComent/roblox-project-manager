// Page du tableur de balancing : la coque ; les tableaux sont charges puis dessines par public/balancing.js.
import { BALANCING_BRANCH } from './balancing.ts'
import { projectTabs } from './project-views.ts'
import type { Project } from './projects.ts'
import { appPage, esc, type Viewer } from './views.ts'

export function balancingPage(o: Viewer & { project: Project }) {
  const data = JSON.stringify({ url: `/projects/${o.project.id}/balancing`, csrf: o.csrf, repo: o.project.github_repo, name: o.project.name }).replace(/</g, '\\u003c')
  return appPage(`Balancing · ${o.project.name}`, o, 'projects', `
<div class="board-app bl-app">
  <header class="bd-head"><a class="bd-project" href="/projects/${o.project.id}">${esc(o.project.name)}</a>${projectTabs(o.project, 'balancing')}</header>
  <div class="bl-body">
    <aside class="bl-side">
      <input type="search" id="bl-q" placeholder="Chercher un tableau…" aria-label="Chercher un tableau" maxlength="80">
      <nav id="bl-list" aria-label="Tableaux"></nav>
    </aside>
    <section class="bl-main">
      <div class="bl-bar">
        <span class="chip" title="Branche du depot modifiee par ce tableur">${esc(BALANCING_BRANCH)}</span>
        <span class="bl-status muted small" id="bl-status" role="status"></span>
        <button type="button" class="ghost bl-icon" id="bl-undo" title="Annuler (Ctrl + Z)" aria-label="Annuler" disabled>↶</button>
        <button type="button" class="ghost bl-icon" id="bl-reload" title="Recharger" aria-label="Recharger">↻</button>
        <button type="button" class="primary" id="bl-save" title="Ctrl + S" disabled>Enregistrer</button>
        <div class="bl-ship"><button type="button" id="bl-pull" hidden></button>
        <button type="button" id="bl-push" hidden></button>
        <button type="button" id="bl-publish" title="Publier ces reglages sur une place, pour les tester en jeu" hidden>Publier sur une place</button></div>
      </div>
      <div class="bl-sync small" id="bl-sync" role="status" hidden></div>
      <div class="bl-fx" id="bl-fx" hidden>
        <output class="bl-addr" id="bl-addr"></output>
        <input type="text" id="bl-input" aria-label="Contenu de la case" autocomplete="off" spellcheck="false" maxlength="5000">
        <button type="button" class="ghost" id="bl-unlock" hidden>Deverrouiller</button>
        <button type="button" class="ghost" id="bl-auto" hidden>Suivre la formule</button>
        <button type="button" class="ghost" id="bl-drop" hidden>Retirer la formule</button>
        <button type="button" class="ghost" id="bl-help">Aide</button>
      </div>
      <div class="bl-info small" id="bl-info" hidden></div>
      <div class="bl-view" id="bl-view" tabindex="0"><p class="bl-wait muted">Lecture du depot…</p></div>
    </section>
  </div>
  <div class="bd-toast" id="bl-toast" role="alert" hidden></div>
  <div class="bl-pop" id="bl-pop" role="tooltip" hidden></div>
  <dialog class="bd-dialog bd-narrow" id="bl-lock"><h2>Deverrouiller cette entree ?</h2>
    <p id="bl-lock-text"></p><p class="muted small">Le LOCK reste dans le code : il protegera de nouveau cette entree une fois la modification enregistree.</p>
    <div class="actions"><button type="button" class="primary" id="bl-lock-ok">Deverrouiller</button><button type="button" class="ghost" data-close>Annuler</button></div>
  </dialog>
  <dialog class="bd-dialog bd-narrow" id="bl-conf" aria-labelledby="bl-conf-title"><h2 id="bl-conf-title">Conflit</h2>
    <p id="bl-conf-text"></p>
    <p class="muted small">Un agent garde tes chiffres dans la nouvelle structure et liste ses choix. Rien n'est applique sans ton accord.</p>
    <p class="error small" id="bl-conf-err" role="alert"></p>
    <div class="actions"><button type="button" class="primary" id="bl-conf-ok">Demander a un agent</button><button type="button" class="ghost" data-close>Plus tard</button></div>
  </dialog>
  <dialog class="bd-dialog" id="bl-out" aria-labelledby="bl-out-title"><h2 id="bl-out-title"></h2>
    <p class="muted small" id="bl-out-text"></p>
    <ul class="bl-out-files small" id="bl-out-files"></ul>
    <div class="bl-pub-job" id="bl-out-job" role="status" hidden></div>
    <p class="error small" id="bl-out-err" role="alert"></p>
    <div class="actions"><button type="button" class="primary" id="bl-out-go">Publier</button><button type="button" class="ghost" id="bl-out-force" hidden>Publier sans verifier</button><button type="button" class="ghost" data-close>Fermer</button></div>
  </dialog>
  <dialog class="bd-dialog" id="bl-pub" aria-labelledby="bl-pub-title"><h2 id="bl-pub-title">Publier pour tester</h2>
    <p class="muted small">Le code de la branche ${esc(BALANCING_BRANCH)} et la 3D de DEVELOP remplacent la place choisie. Ferme-la d'abord dans Studio.</p>
    <div class="bl-pub-job" id="bl-pub-job" role="status" hidden></div>
    <form id="bl-pub-form" autocomplete="off">
      <div class="bl-pub-list" id="bl-pub-list" role="radiogroup" aria-labelledby="bl-pub-title"></div>
      <p class="bl-pub-note small" id="bl-pub-note" hidden></p>
      <label id="bl-pub-confirm" hidden><span>Tape <strong>${esc(o.project.name)}</strong> pour confirmer</span> <input type="text" name="confirm" maxlength="60"></label>
      <p class="error small" id="bl-pub-err" role="alert"></p>
      <div class="actions"><button type="submit" class="primary" id="bl-pub-go">Publier</button><button type="button" class="ghost" data-close>Fermer</button></div>
    </form>
  </dialog>
  <dialog class="bd-dialog bd-narrow" id="bl-analysis"><h2>Colonne d'analyse</h2>
    <p class="muted small">Un calcul affiche ici, jamais envoye dans le jeu. Exemple : price / currencyGeneration</p>
    <form id="bl-analysis-form" autocomplete="off"><label>Nom <input type="text" name="name" maxlength="60" required></label>
    <label>Formule <input type="text" name="formula" maxlength="500" spellcheck="false" required></label><p class="error small" id="bl-analysis-err" role="alert"></p>
    <div class="actions"><button type="submit" class="primary">Valider</button><button type="button" class="danger" id="bl-analysis-del">Supprimer</button><button type="button" class="ghost" data-close>Annuler</button></div></form>
  </dialog>
  <dialog class="bd-dialog bd-narrow" id="bl-member" aria-labelledby="bl-member-title"><h2 id="bl-member-title"></h2>
    <form id="bl-member-form" autocomplete="off"><label>Nom <input type="text" name="name" maxlength="60" spellcheck="false" required></label>
    <div class="bl-uses" id="bl-member-absent" hidden></div>
    <label id="bl-member-value"><span>Valeur dans le code</span> <input type="text" name="value" maxlength="200" spellcheck="false"></label>
    <label>Partir de <select name="from"></select></label>
    <p class="muted small" id="bl-member-note"></p>
    <p class="error small" id="bl-member-err" role="alert"></p>
    <div class="actions"><button type="submit" class="primary">Ajouter</button><button type="button" class="ghost" data-close>Annuler</button></div></form>
  </dialog>
  <dialog class="bd-dialog" id="bl-helpbox"><h2>Formules</h2>
    <p>Tape <code>=</code> dans une case. Dans un tableau, la formule vaut pour <strong>toute la colonne</strong> ; pendant la saisie, clique une colonne pour ecrire son nom.</p>
    <table class="bl-doc"><tbody>
      <tr><td><code>price * 1.15</code></td><td>une colonne de la meme ligne</td></tr>
      <tr><td><code>PREV(price, 100) * 1.15</code></td><td>la ligne precedente ; 100 sur la premiere ligne</td></tr>
      <tr><td><code>base * GROWTH ^ ROW()</code></td><td>une variable, une puissance, le numero de la ligne</td></tr>
      <tr><td><code>SHOP_DATA.growth</code></td><td>une valeur d'un groupe de variables</td></tr>
      <tr><td><code>RARITIES[rarity].weight</code></td><td>un autre tableau, ligne donnee par une colonne</td></tr>
      <tr><td><code>price / SUM(price)</code></td><td>toute la colonne ; aussi AVG</td></tr>
      <tr><td><code>IF(price > 1000, 2, 1)</code></td><td>une condition ; aussi AND, OR, NOT</td></tr>
      <tr><td><code>DEFAULT(bonus, 0)</code></td><td>une valeur qui peut etre vide, et son remplacement</td></tr>
      <tr><td><code>upgradePrice(price, 3)</code></td><td>une formule de jeu (fichier .formulas.ts)</td></tr>
      <tr><td colspan="2"><code>ROUND(x, 2)</code> <code>FLOOR</code> <code>CEIL</code> <code>MIN</code> <code>MAX</code> <code>CLAMP(x, min, max)</code> <code>ABS</code> <code>SQRT</code> <code>POW</code> <code>EXP</code> <code>LOG</code></td></tr>
    </tbody></table>
    <p class="muted small">Dans une formule de jeu : ses parametres, les variables, les tableaux et les autres formules ; pas de PREV, ROW, SUM ni AVG.</p>
    <p class="muted small">Une valeur tapee dans une colonne a formule devient une exception (MANUAL). Suppr la remet sous la formule.</p>
    <h3>Nouvelles lignes</h3>
    <p class="muted small">« + Ligne », sous un tableau, ajoute un membre a son enum, et sa ligne dans tous les tableaux qui en demandent une. Regle ses valeurs, puis enregistre.</p>
    <h3>Couleurs</h3>
    <p class="muted small">Clique une case <code>Color3</code> pour choisir sa couleur. Clique ailleurs pour la garder, Echap pour l'abandonner.</p>
    <h3>Listes</h3>
    <p class="muted small">Une case <code>[3] …</code> est une liste : double-clique (ou Entree) pour ouvrir son sous-tableur, une ligne par element. Echap revient au tableau. Coller plus de lignes que la liste n'en a l'allonge.</p>
    <div class="actions"><button type="button" class="ghost" data-close>Fermer</button></div>
  </dialog>
</div>
<script type="application/json" id="bl-data">${data}</script>`, { full: true, scripts: ['balancing.js'] })
}
