// Pages des projets et de leurs experiences Roblox.
import { alert, appPage, csrfField, esc, type Viewer } from './views.ts'
import { KIND_LABEL, type Experience, type ExperienceKind, type Project } from './projects.ts'
import type { KnownPlace } from './roblox-accounts.ts'
import type { BenchEntry } from './place-leases.ts'
import type { Slot } from './slots.ts'

const groupText = (p: Pick<Project, 'roblox_group_id' | 'roblox_group_name'>) =>
  p.roblox_group_id ? `${p.roblox_group_name ? `${esc(p.roblox_group_name)} · ` : ''}groupe ${p.roblox_group_id}` : 'Aucun groupe'
const repoLink = (repo: string | null) =>
  repo ? `<a href="https://github.com/${esc(repo)}" target="_blank" rel="noopener noreferrer">${esc(repo)}</a>` : '<span class="muted">Aucun depot</span>'

export function projectsPage(o: Viewer & { projects: (Project & { experience_count: number; roblox_label: string | null })[]; notice?: string }) {
  const rows = o.projects.map((p) => `
  <a class="row" href="/projects/${p.id}">
    <div class="row-main">
      <strong>${esc(p.name)}</strong>
      <span class="muted">${groupText(p)}</span>
    </div>
    <div class="row-side">
      <span class="muted">${p.roblox_label ? `${esc(p.roblox_label)} · ` : ''}${p.github_repo ? esc(p.github_repo) : 'sans depot'}</span>
      <span class="pill">${p.experience_count} experience${p.experience_count > 1 ? 's' : ''}</span>
    </div>
  </a>`).join('')
  return appPage('Projets', o, 'projects', `
<section class="card">
  <div class="card-head">
    <div><h1>Projets</h1><p class="muted">Un projet = un groupe Roblox, un depot GitHub et ses experiences.</p></div>
    <a class="button primary" href="/projects/new">Nouveau projet</a>
  </div>
  ${alert(o.notice, 'ok')}
  ${o.projects.length ? `<div class="list">${rows}</div>` : '<div class="empty"><p><strong>Aucun projet pour l\'instant.</strong></p><p class="muted">Cree ton premier projet pour y rattacher un depot et des experiences.</p></div>'}
</section>`)
}


export interface AccountChoice { id: number; label: string; invalid: boolean; groups: { id: string; name: string | null; role?: string | null }[] | null }

// Liste deroulante des comptes Roblox connectes (un compte dont la cle est invalide n'est pas selectionnable).
const accountSelect = (accounts: AccountChoice[], selected: string | number | undefined) => `
    <select name="robloxAccountId" required>
      ${selected ? '' : '<option value="" selected disabled>Choisir un compte…</option>'}
      ${accounts.map((a) => `<option value="${a.id}"${String(selected) === String(a.id) ? ' selected' : ''}${a.invalid ? ' disabled' : ''}>${esc(a.label)}${a.invalid ? ' (cle invalide)' : ''}</option>`).join('')}
    </select>`

// Menu des groupes : pour chaque compte, ses groupes ou l'on peut gerer des experiences (le script masque ceux des autres comptes).
// Sans JavaScript tout reste visible : le serveur verifie de toute facon que le groupe appartient bien au compte choisi.
const groupSelect = (accounts: AccountChoice[], selected: string | number | null | undefined, manual = '') => {
  const sel = selected ? String(selected) : ''
  const options = accounts.flatMap((a) => (a.groups ?? []).map((g) =>
    `<option value="${esc(g.id)}" data-account="${a.id}"${sel === g.id ? ' selected' : ''}>${esc(g.name ?? 'Groupe')}${g.role ? ` (${esc(g.role)})` : ''} · ${esc(g.id)}</option>`))
  const unavailable = accounts.some((a) => a.groups === null && !a.invalid)
  const none = options.length === 0
  const known = accounts.some((a) => (a.groups ?? []).some((g) => g.id === sel))
  return `<div class="picker">
    <select name="groupId">
      <option value="">Aucun groupe (experiences personnelles)</option>
      ${options.join('')}
    </select>
    ${unavailable ? '<p class="muted small">Liste des groupes indisponible pour le moment : saisis l\'identifiant a la main.</p>'
      : none ? '<p class="muted small">Aucun groupe ou ce compte peut gerer des experiences (ajoute la permission <code>legacy-group:manage</code> a la cle si c\'est une erreur).</p>' : ''}
    <details${manual || (sel && !known) ? ' open' : ''}><summary>Saisir un identifiant de groupe a la main</summary>
      <label>Identifiant du groupe <input type="text" name="groupIdManual" value="${esc(manual || (sel && !known ? sel : ''))}" inputmode="numeric" pattern="[0-9]*" placeholder="12345678"></label>
    </details></div>`
}

export interface PlacesByAccount { accountId: number; label: string; /** null : la liste n'a pas pu etre lue */ places: KnownPlace[] | null }

const placeLabel = (p: KnownPlace) => `${p.universeName} › ${p.placeName}${p.isRoot ? ' (accueil)' : ''} · ${p.placeId}`

// Choix d'une place : liste des places connues du (des) compte(s), ou identifiants a la main. Les noms de champs sont parametrables.
function placePicker(names: { known: string; universeId: string; placeId: string }, groups: PlacesByAccount[], v: { known?: string; universeId?: string; placeId?: string } = {}, emptyLabel = '— Aucune pour l\'instant —') {
  const withPlaces = groups.filter((g) => g.places && g.places.length)
  const unavailable = groups.some((g) => g.places === null)
  const select = `<select name="${names.known}" data-place-select>
      <option value="">${emptyLabel}</option>
      ${withPlaces.map((g) => `<optgroup label="${esc(g.label)}">${g.places!.map((p) => { const val = `${p.universeId}:${p.placeId}`; return `<option value="${val}" data-account="${g.accountId}" data-owner="${p.owner?.type === 'Group' ? `group:${esc(p.owner.id)}` : 'user'}"${v.known === val ? ' selected' : ''}>${esc(placeLabel(p))}</option>` }).join('')}</optgroup>`).join('')}
    </select>`
  const note = unavailable ? '<p class="muted small">Liste des places indisponible pour le moment : saisis les identifiants.</p>'
    : withPlaces.length === 0 ? '<p class="muted small">Aucune place publique connue pour ce compte (les experiences privees ne sont pas listees) : saisis les identifiants.</p>' : ''
  return `<div class="picker">${select}${note}
    <details${v.universeId || v.placeId ? ' open' : ''}><summary>Saisir des identifiants a la main</summary>
      <div class="two">
        <label>Identifiant d'univers <input type="text" name="${names.universeId}" value="${esc(v.universeId ?? '')}" inputmode="numeric" pattern="[0-9]*" placeholder="123456789"></label>
        <label>Identifiant de place <input type="text" name="${names.placeId}" value="${esc(v.placeId ?? '')}" inputmode="numeric" pattern="[0-9]*" placeholder="987654321"></label>
      </div>
    </details></div>`
}

export interface NewProjectForm {
  releaseKnown?: string; releaseUniverseId?: string; releasePlaceId?: string; devKnown?: string; devUniverseId?: string; devPlaceId?: string
  name?: string; robloxAccountId?: string; groupId?: string; groupIdManual?: string
  repoMode?: 'template' | 'existing' | 'none'
  template?: string; branch?: string; owner?: string; isPrivate?: boolean; existing?: string
}

export function newProjectPage(o: Viewer & { error?: string; form: NewProjectForm; accounts: AccountChoice[]; places: PlacesByAccount[]; githubLogin: string | null; defaults: { template: string; branch: string; owner: string } }) {
  const f = o.form
  const githubEnabled = !!o.githubLogin
  const mode = f.repoMode ?? (githubEnabled ? 'template' : 'none')
  const radio = (value: string, label: string, hint: string, disabled = false) => `
      <label class="choice${disabled ? ' disabled' : ''}">
        <input type="radio" name="repoMode" value="${value}"${mode === value ? ' checked' : ''}${disabled ? ' disabled' : ''}>
        <span><strong>${label}</strong><small>${hint}</small></span>
      </label>`
  return appPage('Nouveau projet', o, 'projects', `
<section class="card">
  <h1>Nouveau projet</h1>
  ${alert(o.error)}
  <form method="post" action="/projects" autocomplete="off" data-cascade>
    ${csrfField(o.csrf)}
    <label>Nom du projet
      <input type="text" name="name" value="${esc(f.name ?? '')}" maxlength="60" required autofocus placeholder="Steal Treasure">
    </label>
    <fieldset>
      <legend>Compte Roblox</legend>
      ${o.accounts.length ? `<label>Compte qui publie ce projet
        ${accountSelect(o.accounts, f.robloxAccountId)}
      </label>` : '<div class="alert error" role="note">Aucun compte Roblox connecte. <a href="/account">Connecte-en un dans la page Compte</a> pour creer un projet.</div>'}
    </fieldset>
    <fieldset>
      <legend>Groupe Roblox <span class="hint">facultatif : seuls les groupes ou le compte choisi peut gerer des experiences</span></legend>
      ${groupSelect(o.accounts, f.groupId, f.groupIdManual)}
    </fieldset>
    <fieldset>
      <legend>Places Roblox <span class="hint">facultatif : elles peuvent ne pas exister encore, tu pourras les renseigner plus tard dans la page du projet</span></legend>
      <div class="place-block"><strong>Release</strong><span class="muted small">L'experience publiee aux joueurs.</span>
        ${placePicker({ known: 'releaseKnown', universeId: 'releaseUniverseId', placeId: 'releasePlaceId' }, o.places, { known: f.releaseKnown, universeId: f.releaseUniverseId, placeId: f.releasePlaceId })}</div>
      <div class="place-block"><strong>Dev</strong><span class="muted small">L'experience de developpement.</span>
        ${placePicker({ known: 'devKnown', universeId: 'devUniverseId', placeId: 'devPlaceId' }, o.places, { known: f.devKnown, universeId: f.devUniverseId, placeId: f.devPlaceId })}</div>
    </fieldset>
    <fieldset>
      <legend>Depot GitHub</legend>
      ${radio('template', 'Creer depuis un template', githubEnabled ? `Cree un depot a partir du template, avec ton compte GitHub ${esc(o.githubLogin)}.` : 'Indisponible : connecte ton compte GitHub dans la page Compte.', !githubEnabled)}
      ${githubEnabled ? '' : '<p class="muted small"><a href="/account">Connecter GitHub</a></p>'}
      <div class="sub">
        <div class="two">
          <label>Depot template
            <input type="text" name="template" value="${esc(f.template ?? o.defaults.template)}" placeholder="mon-compte/roblox-ts-template">
          </label>
          <label>Branche du template <span class="hint">vide = branche par defaut</span>
            <input type="text" name="branch" value="${esc(f.branch ?? o.defaults.branch)}" placeholder="main">
          </label>
        </div>
        <label>Proprietaire du nouveau depot
          <input type="text" name="owner" value="${esc(f.owner ?? o.defaults.owner)}" placeholder="mon-compte">
        </label>
        <p class="muted small">Valeurs par defaut modifiables dans <a href="/account/github/template">Compte → GitHub</a>.</p>
        <label class="check"><input type="checkbox" name="isPrivate" value="1"${f.isPrivate === false ? '' : ' checked'}> Depot prive</label>
      </div>
      ${radio('existing', 'Lier un depot existant', 'Rien n\'est cree, on garde seulement le lien.')}
      <div class="sub">
        <label>Depot
          <input type="text" name="existing" value="${esc(f.existing ?? '')}" placeholder="proprietaire/depot ou URL GitHub">
        </label>
      </div>
      ${radio('none', 'Aucun pour l\'instant', 'Tu pourras en ajouter un plus tard.')}
    </fieldset>
    <div class="actions">
      <button class="primary" type="submit">Creer le projet</button>
      <a class="button" href="/projects">Annuler</a>
    </div>
  </form>
</section>`)
}

const placeLink = (e: Experience) =>
  `<a href="https://www.roblox.com/games/${e.place_id}" target="_blank" rel="noopener noreferrer">place ${e.place_id}</a>`

/** Etat d'un banc d'essai : Available, Working (une IA y travaille) ou Testing (a tester, liberable par l'utilisateur). */
function benchLease(b: BenchEntry | undefined, v: Viewer, projectId: number) {
  if (!b) return { line: '', actions: '' }
  const l = b.lease
  if (!l) return { line: '<p class="lease muted small"><span class="chip">Available</span> Un agent peut la reserver.</p>', actions: '' }
  const chat = `<a href="/projects/${projectId}/chats/${l.chat_id}">${esc(l.chat_title)}</a>`
  const from = `${l.source === 'rogit' ? `sa branche RoGit chat-${l.chat_id}` : l.source === 'template' ? 'Template.rbxl de sa branche' : 'DEVELOP'}${l.slot ? ` · emplacement ${esc(l.slot)}${l.target_place_id && l.target_place_id !== b.experience.place_id ? ` (place ${l.target_place_id})` : ''}` : ''}`
  const state = l.state === 'testing'
    ? `<span class="chip accent" title="L'IA a fini : la place est publiee pour que tu la testes. Seul ce chat peut la reprendre.">Testing</span>`
    : `<span class="chip" title="Une IA travaille sur cette place (Studio est ouvert sur son Worker)">Working</span>`
  const line = `<p class="lease small">${state} ${chat} <span class="muted">· partie de ${from}</span></p>`
  const actions = l.state !== 'testing' ? '' : `<form method="post" action="/projects/${projectId}/experiences/${b.experience.id}/lease/release" class="inline" data-busy="Liberation…" data-publish-confirm="${esc(`Liberer « ${b.experience.label} » ? Elle redevient disponible pour n'importe quel agent : le chat « ${l.chat_title} » ne pourra plus y retourner.`)}">${csrfField(v.csrf)}<button class="ghost" type="submit">Liberer</button></form>`
  return { line, actions }
}

/** Places de l'univers d'une experience, et l'emplacement associe a chacune (onglet Experiences). */
export interface ExperiencePlaces { places: { placeId: string; name: string }[]; bySlot: Map<number, string>; slotOf: Map<string, number> }

/** Bandeau d'onglets d'un projet. */
export function projectTabs(p: { id: number }, active: 'overview' | 'experiences' | 'chats' | 'context' | 'boards' | 'balancing') {
  const tab = (key: typeof active, href: string, label: string) => `<a href="${href}"${key === active ? ' class="active" aria-current="page"' : ''}>${label}</a>`
  return `<nav class="tabs" aria-label="Sections du projet">${tab('overview', `/projects/${p.id}`, 'Apercu')}${tab('experiences', `/projects/${p.id}/experiences`, 'Experiences')}${tab('chats', `/projects/${p.id}/chats`, 'Chats IA')}${tab('context', `/projects/${p.id}/context`, 'Contexte')}${tab('boards', `/projects/${p.id}/boards`, 'Contexte v2')}${tab('balancing', `/projects/${p.id}/balancing`, 'Balancing')}</nav>`
}

/** Les places de l'univers d'une experience : une puce par place (nom et emplacement) ; un clic ouvre la modale d'association (voir public/app.js). */
function placesBlock(e: Experience, projectId: number, slots: Slot[], info: ExperiencePlaces | undefined) {
  if (!info) return ''
  const nameOf = (id: number | undefined) => (id === undefined ? null : slots.find((s) => s.id === id)?.name ?? null)
  const chips = info.places.length ? info.places.map((pl) => {
    const slotId = info.slotOf.get(pl.placeId)
    const slot = nameOf(slotId)
    const start = pl.placeId === String(e.place_id)
    return `<button type="button" class="place-chip${slot ? ' linked' : ''}" data-place-modal data-action="/projects/${projectId}/experiences/${e.id}/places/${pl.placeId}" data-place-name="${esc(pl.name)}" data-place-id="${pl.placeId}" data-experience="${esc(e.label)}" data-slot="${slotId ?? ''}"${start ? ' data-start' : ''} aria-haspopup="dialog">
          <span class="place-name">${esc(pl.name)}</span><span class="place-slot-name">${slot ? esc(slot) : '— aucun emplacement —'}</span>${start ? '<span class="muted small">place de depart</span>' : ''}
        </button>`
  }).join('') : '<p class="muted small">Roblox ne liste aucune place pour cet univers.</p>'
  return `<div class="places-of"><span class="label small">Places</span><div class="place-chips">${chips}</div></div>`
}

/** Modale d'association place -> emplacement (une par page, remplie par public/app.js selon la place cliquee). */
function placeModal(v: Viewer, slots: Slot[]) {
  const ready = slots.filter((s) => s.status === 'ready')
  return `<dialog id="place-modal" aria-labelledby="place-modal-title">
  <button type="button" class="modal-close" aria-label="Fermer" data-close>×</button>
  <form method="post" action="" class="modal-content">
    ${csrfField(v.csrf)}
    <h2 id="place-modal-title" data-field="name">Place</h2>
    <p class="muted small"><span data-field="experience"></span> · place <a data-field="link" target="_blank" rel="noopener noreferrer"></a><span data-field="start"> · place de depart de l'experience</span></p>
    ${ready.length
      ? `<label>Emplacement du jeu <select name="slot"><option value="">— Aucun —</option>${ready.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
    <p class="muted small">Un emplacement n'a qu'une place par experience : la choisir ici retire l'emplacement a l'ancienne place. Pour une place de test, l'agent qui choisit cet emplacement recoit la place du banc d'essai associee (sinon sa place de depart), remplie avec la place DEVELOP du meme emplacement.</p>
    <div class="actions"><button class="primary" type="submit">Enregistrer</button><button type="button" class="ghost" data-close>Annuler</button></div>`
      : `<p class="muted">Ce projet n'a encore aucun emplacement : ajoute-en (lobby, game…) sur l'apercu du projet.</p>
    <div class="actions"><button type="button" data-close>Fermer</button></div>`}
  </form>
</dialog>`
}

function experienceSection(kind: ExperienceKind, items: Experience[], v: Viewer, projectId: number, places: PlacesByAccount[], benches: BenchEntry[] = [], slots: Slot[] = [], expPlaces: Map<number, ExperiencePlaces> = new Map()) {
  const title = kind === 'release' ? 'Release' : kind === 'dev' ? 'Dev' : 'Bancs d\'essai'
  const hint = kind === 'release' ? 'L\'experience publiee aux joueurs.' : kind === 'dev' ? 'L\'experience de developpement partagee (DEVELOP : la reference de chaque emplacement).' : 'Places de test reservees par les agents : a la reservation, on y publie la place DEVELOP de l\'emplacement choisi (ou le Template.rbxl de la branche du chat).'
  const rows = items.map((e) => {
    const lease = benchLease(benches.find((b) => b.experience.id === e.id), v, projectId)
    return `
    <li class="exp">
      <div class="row-main"><strong>${esc(e.label)}</strong><span class="muted">${placeLink(e)} · univers ${e.universe_id}</span></div>
      <div class="exp-actions">${lease.actions}
        <form method="post" action="/projects/${projectId}/experiences/${e.id}/publish" class="inline" data-publish-confirm="${esc(`Publier la derniere version sauvegardee de « ${e.label} » (place ${e.place_id}) ? Elle remplacera la version publiee.`)}">${csrfField(v.csrf)}<button type="submit" title="Recupere la derniere version sauvegardee de la place et la publie">Publish last saved</button></form>
        <form method="post" action="/projects/${projectId}/experiences/${e.id}/delete" class="inline">${csrfField(v.csrf)}<button class="ghost danger" type="submit">Retirer</button></form>
      </div>${lease.line}
      ${placesBlock(e, projectId, slots, expPlaces.get(e.id))}
      <details class="change"><summary>Changer la place</summary>
        <form method="post" action="/projects/${projectId}/experiences/${e.id}/place" autocomplete="off">${csrfField(v.csrf)}
          ${placePicker({ known: 'known', universeId: 'universeId', placeId: 'placeId' }, places, {}, '— Choisir une place —')}
          <div class="actions"><button class="primary" type="submit">Enregistrer</button></div>
        </form></details>
    </li>`
  }).join('')
  return `
  <div class="exp-group">
    <h3>${title} <span class="pill">${items.length}</span></h3>
    <p class="muted small">${hint}</p>
    ${items.length ? `<ul class="exps">${rows}</ul>` : `<p class="muted small empty-line">${kind === 'bench' ? 'Aucun banc d\'essai.' : 'Non renseignee.'}</p>`}
  </div>`
}

/** Emplacements du jeu (apercu du projet) : liste, etat de la tache git, ajout, retrait. */
/** RoGit (versionnage de la 3D) : installe sur le Host ? emplacements deja actives (null : le projet sans emplacements). */
export interface RogitState { installed: boolean; active: (string | null)[] }

/** Etat RoGit d'un emplacement, et le bouton qui l'active. */
function rogitControl(p: Project, v: Viewer, r: RogitState, slot: string | null) {
  if (!r.installed) return ''
  if (r.active.includes(slot)) return '<span class="chip ok" title="La 3D de cet emplacement est versionnee par RoGit : chaque chat a sa branche, commitee a la liberation de sa place de test.">3D versionnee (RoGit)</span>'
  const what = slot ? `l'emplacement « ${slot} »` : 'ce projet'
  return `<form method="post" action="/projects/${p.id}/rogit" class="inline" data-busy="Activation…" data-publish-confirm="${esc(`Activer RoGit pour ${what} ? La place DEVELOP est telechargee, chaque objet 3D recoit un attribut RoGitId, puis elle est REPUBLIEE sur Roblox avec ces identifiants. Ferme d'abord tout Studio ouvert sur DEVELOP.`)}">${csrfField(v.csrf)}<input type="hidden" name="slot" value="${esc(slot ?? '')}"><button class="ghost" type="submit">Activer RoGit</button></form>`
}

/** Bouton « Construire DEVELOP » : le code de la branche principale + la 3D de RoGit main, publies sur DEVELOP (voir place-build.ts). */
function buildControl(p: Project, v: Viewer, slot: string | null, label = 'Construire DEVELOP') {
  if (!p.github_repo) return ''
  const what = slot ? `de l'emplacement « ${slot} »` : 'du projet'
  return `<form method="post" action="/projects/${p.id}/develop-build" class="inline" data-busy="Lancement…" data-publish-confirm="${esc(`Construire la place DEVELOP ${what} ? Un Worker compile le code de la branche principale, puis le Host l'assemble avec la 3D de RoGit main et PUBLIE le resultat sur DEVELOP. Ce qui a ete modifie a la main sur DEVELOP sans etre commite dans RoGit est ecrase. Ferme d'abord tout Studio ouvert sur DEVELOP.`)}">${csrfField(v.csrf)}<input type="hidden" name="slot" value="${esc(slot ?? '')}"><button class="ghost" type="submit" title="Code (branche principale) + 3D (RoGit main), publies sur DEVELOP">${esc(label)}</button></form>`
}

function slotsCard(p: Project, v: Viewer, slots: Slot[], rogit: RogitState, error?: string) {
  const state = (s: Slot) => s.status === 'creating' ? '<span class="chip">Creation dans le depot…</span>'
    : s.status === 'removing' ? '<span class="chip">Suppression du depot…</span>'
    : s.status === 'failed' ? '<span class="chip warn">Creation echouee</span>' : ''
  const rows = slots.map((s) => `
    <li class="slot">
      <div class="row-main"><strong>${esc(s.name)}</strong><span class="muted small"><code>places/${esc(s.name)}</code> · port Rojo ${s.rojo_port}</span> ${state(s)} ${s.status === 'ready' ? rogitControl(p, v, rogit, s.name) : ''}</div>
      ${s.error ? `<p class="small err-line">${esc(s.error)}</p>` : ''}
      <div class="exp-actions">${s.status === 'ready'
        ? `${buildControl(p, v, s.name)}<form method="post" action="/projects/${p.id}/slots/${s.id}/delete" class="inline" data-busy="Suppression…" data-publish-confirm="${esc(`Retirer l'emplacement « ${s.name} » ? Le dossier places/${s.name} sera supprime du depot (commit et push sur la branche principale).`)}">${csrfField(v.csrf)}<button class="ghost danger" type="submit">Retirer</button></form>`
        : s.status === 'failed' ? `<form method="post" action="/projects/${p.id}/slots/${s.id}/forget" class="inline">${csrfField(v.csrf)}<button class="ghost" type="submit">Oublier</button></form>` : ''}</div>
    </li>`).join('')
  const busy = slots.some((s) => s.status === 'creating' || s.status === 'removing')
  return `
<section class="card" id="slots"${busy ? ' data-refresh="5"' : ''}>
  <h2>Emplacements du jeu</h2>
  <p class="muted">Les places du jeu (lobby, game, tutorial…). Ajouter un emplacement cree son dossier <code>places/&lt;nom&gt;</code> dans le depot avec le script du template, puis commite et pousse sur la branche principale.</p>
  ${alert(error)}
  ${slots.length ? `<ul class="exps slots">${rows}</ul>` : `<p class="muted small empty-line">Aucun emplacement : la place DEVELOP du projet sert de reference. ${rogitControl(p, v, rogit, null)} ${buildControl(p, v, null)}</p>`}
  ${slots.filter((s) => s.status === 'ready').length > 1 ? `<p class="small">${buildControl(p, v, null, 'Construire DEVELOP pour tous les emplacements')}</p>` : ''}
  ${rogit.installed ? '' : '<p class="muted small">RoGit n\'est pas installe sur le Host (<code>ROGIT_BIN</code>) : la 3D des places de test n\'est pas versionnee, et les agents ne peuvent pas en reserver.</p>'}
  ${p.github_repo ? `<form method="post" action="/projects/${p.id}/slots" class="add-exp inline-form" autocomplete="off">${csrfField(v.csrf)}
    <label>Nouvel emplacement <input type="text" name="name" maxlength="32" pattern="[A-Za-z][A-Za-z0-9_-]{0,31}" placeholder="lobby" required></label>
    <div class="actions"><button class="primary" type="submit">Ajouter</button></div>
  </form>` : '<p class="muted small">Rattache un depot GitHub au projet pour lui ajouter des emplacements.</p>'}
</section>`
}

export function projectPage(o: Viewer & { project: Project; accounts: AccountChoice[]; slots: Slot[]; rogit: RogitState; error?: string; notice?: string; slotError?: string }) {
  const p = o.project
  return appPage(p.name, o, 'projects', `
<p class="crumbs"><a href="/projects">Projets</a> <span aria-hidden="true">/</span> ${esc(p.name)}</p>
${projectTabs(p, 'overview')}
<section class="card">
  <div class="card-head">
    <div><h1>${esc(p.name)}</h1><p class="muted">${groupText(p)}</p></div>
    <a class="button primary" href="/projects/${p.id}/chats">Discuter avec l'IA</a>
  </div>
  ${alert(o.notice, 'ok')}${alert(o.error)}
  <dl class="facts">
    <dt>Compte Roblox</dt><dd>${(() => { const acc = o.accounts.find((a) => a.id === p.roblox_account_id); return acc ? `${esc(acc.label)}${acc.invalid ? ' <span class="pill warn">Cle invalide</span>' : ''}` : '<span class="muted">Aucun</span>' })()}</dd>
    <dt>Depot GitHub</dt><dd>${repoLink(p.github_repo)}</dd>
    <dt>Identifiant</dt><dd><code>${esc(p.slug)}</code></dd>
  </dl>
  <details class="edit">
    <summary>Modifier le projet</summary>
    <form method="post" action="/projects/${p.id}" autocomplete="off" data-cascade>
      ${csrfField(o.csrf)}
      <label>Nom <input type="text" name="name" value="${esc(p.name)}" maxlength="60" required></label>
      <label>Compte Roblox ${accountSelect(o.accounts, p.roblox_account_id ?? undefined)}</label>
      <div class="field"><span class="label">Groupe Roblox</span>${groupSelect(o.accounts, p.roblox_group_id, '')}</div>
      <label>Depot GitHub <input type="text" name="repo" value="${esc(p.github_repo ?? '')}" placeholder="proprietaire/depot"></label>
      <div class="actions"><button class="primary" type="submit">Enregistrer</button></div>
    </form>
  </details>
</section>
${slotsCard(p, o, o.slots, o.rogit, o.slotError)}
<section class="card danger-zone">
  <h2>Supprimer le projet</h2>
  <p class="muted">Retire le projet et ses experiences d'ici. Le depot GitHub et les experiences Roblox ne sont pas touches.</p>
  <form method="post" action="/projects/${p.id}/delete" autocomplete="off">
    ${csrfField(o.csrf)}
    <label>Tape <strong>${esc(p.name)}</strong> pour confirmer
      <input type="text" name="confirm" required>
    </label>
    <div class="actions"><button class="ghost danger" type="submit">Supprimer definitivement</button></div>
  </form>
</section>`)
}

export function experiencesPage(o: Viewer & { project: Project; experiences: Experience[]; benches?: BenchEntry[]; places: PlacesByAccount[]; slots: Slot[]; expPlaces: Map<number, ExperiencePlaces>; notice?: string; experienceError?: string }) {
  const p = o.project
  const by = (k: ExperienceKind) => o.experiences.filter((e) => e.kind === k)
  const has = (k: ExperienceKind) => by(k).length > 0
  const options = (['release', 'dev', 'bench'] as ExperienceKind[])
    .map((k) => `<option value="${k}"${(k === 'release' || k === 'dev') && has(k) ? ' disabled' : ''}>${KIND_LABEL[k]}${(k === 'release' || k === 'dev') && has(k) ? ' (deja ajoutee)' : ''}</option>`).join('')
  return appPage(`${p.name} · Experiences`, o, 'projects', `
<p class="crumbs"><a href="/projects">Projets</a> <span aria-hidden="true">/</span> <a href="/projects/${p.id}">${esc(p.name)}</a> <span aria-hidden="true">/</span> Experiences</p>
${projectTabs(p, 'experiences')}
<section class="card">
  <h1>Experiences</h1>
  ${alert(o.notice, 'ok')}${alert(o.experienceError)}
  ${experienceSection('release', by('release'), o, p.id, o.places, [], o.slots, o.expPlaces)}
  ${experienceSection('dev', by('dev'), o, p.id, o.places, [], o.slots, o.expPlaces)}
  ${experienceSection('bench', by('bench'), o, p.id, o.places, o.benches, o.slots, o.expPlaces)}
  <form method="post" action="/projects/${p.id}/experiences" class="add-exp" autocomplete="off">
    ${csrfField(o.csrf)}
    <h3>Ajouter une experience</h3>
    <label>Type <select name="kind">${options}</select></label>
    <div class="field"><span class="label">Place</span>${placePicker({ known: 'known', universeId: 'universeId', placeId: 'placeId' }, o.places, {}, '— Choisir une place —')}</div>
    <label>Nom <span class="hint">facultatif, « Bench 1 », « Bench 2 »… par defaut</span>
      <input type="text" name="label" maxlength="60">
    </label>
    <div class="actions"><button class="primary" type="submit">Ajouter</button></div>
  </form>
</section>
${placeModal(o, o.slots)}`)
}
