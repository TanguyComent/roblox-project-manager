// Affichage des comptes IA : la carte « Comptes IA » de la page Compte, et en bas d'un chat le choix du compte, la jauge de la session de 5 h et sa modale (voir ai-accounts.ts).
// Le contenu de la carte est redemande par public/app.js tant qu'une verification ou une connexion est en cours (GET /account/ai-accounts/live).
import {
  EXPIRY_WARNING_MS, MAX_LABEL, PC_LABEL, accountScope, activeAccount, chatAccount, chatChoice, codexAccountCap, listAiAccounts, usageOf, workerScope,
  type AiAccount, type Usage, type UsageWindow,
} from './ai-accounts.ts'
import { PROVIDERS, type Provider } from './chats.ts'
import type { Db } from './db.ts'
import { alert, csrfField, esc } from './views.ts'

export interface OnlineWorker { id: number; name: string; caps: string[] }
/** Derniere verification ou connexion d'un compte (tache `ai.usage` ou `codex.login`). */
export interface AccountCheck { kind: string; status: string; error: string | null; login: { url: string; code: string } | null }

const span = (ms: number) => {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  return h < 48 ? `${h} h${min % 60 && h < 10 ? ` ${String(min % 60).padStart(2, '0')}` : ''}` : `${Math.round(h / 24)} j`
}
const since = (at: number) => (Date.now() - at < 60_000 ? 'a l\'instant' : `il y a ${span(Date.now() - at)}`)
const isReset = (w: UsageWindow) => w.resetsAt !== null && w.resetsAt <= Date.now()
const level = (percent: number) => (percent >= 95 ? 'bad' : percent >= 80 ? 'warn' : 'ok')

/** « 34 % » d'une fenetre ; « remis a zero » une fois son heure passee (le chiffre connu ne vaut plus rien). */
const percentText = (w: UsageWindow) => (isReset(w) ? 'remis a zero' : `${w.percent} %`)

function meter(label: string, w: UsageWindow | null) {
  if (!w) return ''
  const value = isReset(w) ? 0 : w.percent
  const when = isReset(w) || w.resetsAt === null ? '' : `, remise a zero dans ${span(w.resetsAt - Date.now())}`
  return `<div class="ai-meter ${level(value)}"><span class="lbl">${label}</span><progress max="100" value="${value}" aria-label="Utilisation ${label}">${value} %</progress><span class="val">${percentText(w)}<span class="muted">${when}</span></span></div>`
}
const metersHtml = (u: Usage | null) => (u
  ? `<div class="ai-meters">${meter('5 h', u.fiveHour)}${meter('7 jours', u.week)}<span class="muted small">Releve ${since(u.at)}</span></div>`
  : '<p class="muted small ai-nousage">Utilisation pas encore connue : elle arrive avec la premiere reponse, ou avec « Actualiser ».</p>')

const dollars = (n: number) => `${n.toFixed(2).replace('.', ',')} $`
const KIND: Record<AiAccount['kind'], string> = { oauth_token: 'Abonnement', api_key: 'Cle API', chatgpt: 'Abonnement ChatGPT' }

/** Modale d'un chat : choisit le compte de CE chat (`base` : son adresse), sans la gestion des comptes (renommer, remplacer, supprimer), son IA (`first`) en premier. */
export interface ChatModal { first: Provider; chatId: number; base: string }
interface CardCtx { csrf: string; workers: OnlineWorker[]; checks: Map<string, AccountCheck>; modal?: ChatModal }
/** `current` : compte de ce chat (modale) ; `def` : compte par defaut. */
interface RowState { current: boolean; def: boolean }
const pills = (c: CardCtx, s: RowState) => `${s.current ? ' <span class="pill ok">Ce chat</span>' : ''}${s.def ? ` <span class="pill${c.modal ? '' : ' ok'}">Par defaut</span>` : ''}`

function checkHtml(k: AccountCheck | undefined) {
  if (!k) return ''
  if (k.status === 'queued') return '<p class="muted small">En attente d\'un Worker…</p>'
  if (k.status === 'running') {
    return k.login
      ? `<div class="ai-login"><p>Ouvre <a href="${esc(k.login.url)}" target="_blank" rel="noopener noreferrer">${esc(k.login.url)}</a>, connecte-toi avec le compte voulu, puis saisis ce code :</p><p class="ai-code"><code>${esc(k.login.code)}</code></p></div>`
      : `<p class="muted small">${k.kind === 'codex.login' ? 'Preparation de la connexion…' : 'Verification en cours…'}</p>`
  }
  return k.status === 'failed' ? alert(k.error ?? 'Echec.') : ''
}
const waiting = (k: AccountCheck | undefined) => k?.status === 'queued' || k?.status === 'running'

const activate = (c: CardCtx, provider: Provider, id: number | null | 'default', label = c.modal ? 'Utiliser' : 'Utiliser par defaut') =>
  `<form method="post" action="${c.modal ? `${c.modal.base}/account` : '/account/ai-accounts/active'}" class="inline">${csrfField(c.csrf)}<input type="hidden" name="provider" value="${provider}"><input type="hidden" name="id" value="${id ?? ''}"><button type="submit">${esc(label)}</button></form>`
const refresh = (c: CardCtx, provider: Provider, id: number | null, workerId: number | null, busy: boolean) =>
  `<form method="post" action="/account/ai-accounts/refresh" class="inline">${csrfField(c.csrf)}<input type="hidden" name="provider" value="${provider}"><input type="hidden" name="id" value="${id ?? ''}"><input type="hidden" name="worker" value="${workerId ?? ''}"><button class="ghost" type="submit"${busy ? ' disabled' : ''}${provider === 'claude' ? ' title="Envoie un tout petit message a Claude (modele Haiku) pour lire l\'utilisation"' : ''}>Actualiser</button></form>`

function accountRow(c: CardCtx, a: AiAccount, usage: Usage | null, state: RowState) {
  const check = c.checks.get(accountScope(a.id))
  const busy = waiting(check)
  const on = a.kind === 'chatgpt' ? c.workers.filter((w) => w.caps.includes(codexAccountCap(a.key))) : []
  const others = a.kind === 'chatgpt' ? c.workers.filter((w) => w.caps.includes('codex') && w.caps.includes('ai-accounts') && !on.includes(w)) : []
  const left = a.expires_at === null ? null : a.expires_at - Date.now()
  const facts = [
    a.kind === 'chatgpt' && a.plan ? `ChatGPT ${esc(a.plan)}` : KIND[a.kind], a.email ? esc(a.email) : '', a.hint ? `<code>…${esc(a.hint)}</code>` : '',
    on.length ? `connecte sur ${on.map((w) => esc(w.name)).join(', ')}` : '',
    a.kind === 'api_key' && a.provider === 'claude' ? `cout estime ${dollars(a.cost_usd)}` : '',
  ].filter(Boolean)
  return `<li class="exp ai-account">
    <div class="row-main"><strong>${esc(a.label)}${pills(c, state)}${a.kind === 'chatgpt' && !on.length ? ' <span class="pill warn">Non connecte</span>' : ''}${left !== null && left < EXPIRY_WARNING_MS ? ` <span class="pill ${left <= 0 ? 'bad">Jeton expire' : `warn">Jeton : expire dans ${span(left)}`}</span>` : ''}</strong><span class="muted">${facts.join(' · ')}</span></div>
    <div class="row-actions">${(c.modal ? state.current : state.def) ? '' : activate(c, a.provider, a.id)}${a.kind === 'chatgpt' && !on.length ? '' : refresh(c, a.provider, a.id, null, busy)}</div>
    ${a.kind === 'api_key' ? '<p class="muted small ai-nousage">Facture a l\'usage : pas de pourcentage d\'abonnement.</p>' : a.kind === 'chatgpt' && !on.length && !usage ? '' : metersHtml(usage)}
    ${checkHtml(check)}
    ${others.length && !busy ? `<form method="post" action="/account/ai-accounts/${a.id}/connect" class="inline">${csrfField(c.csrf)}${others.length > 1 ? `<select name="worker" aria-label="Worker">${others.map((w) => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select>` : `<input type="hidden" name="worker" value="${others[0].id}">`}<button class="${on.length ? 'ghost' : 'primary'}" type="submit">Connecter sur ${others.length > 1 ? 'ce Worker' : esc(others[0].name)}</button></form>` : ''}
    ${c.modal ? '' : `<details class="change"><summary>Modifier</summary>
      <form method="post" action="/account/ai-accounts/${a.id}/rename" autocomplete="off">${csrfField(c.csrf)}<label>Nom <input type="text" name="label" maxlength="${MAX_LABEL}" value="${esc(a.label)}" required></label><div class="actions"><button type="submit">Renommer</button></div></form>
      ${a.kind === 'chatgpt' ? '' : `<form method="post" action="/account/ai-accounts/${a.id}/secret" autocomplete="off">${csrfField(c.csrf)}<label>Remplacer le jeton ou la cle <input type="password" name="secret" autocomplete="off" spellcheck="false" required></label><div class="actions"><button type="submit">Remplacer</button></div></form>`}
      <form method="post" action="/account/ai-accounts/${a.id}/delete" class="inline">${csrfField(c.csrf)}<button class="ghost danger" type="submit">Supprimer ce compte</button></form><p class="muted small">${state.def ? "C'est le compte par defaut : apres sa suppression, ce sera le compte du PC." : 'Les chats qui utilisent ce compte reprendront le compte par defaut.'}</p>
    </details>`}
  </li>`
}

/** Dernier Worker vu : ses chiffres servent quand aucun n'est precise ou connecte. */
const lastWorker = (db: Db, userId: number) => (db.prepare('SELECT id FROM workers WHERE user_id = ? ORDER BY last_seen_at DESC LIMIT 1').get(userId) as { id: number } | undefined)?.id ?? null

function pcRows(db: Db, userId: number, c: CardCtx, provider: Provider, state: RowState) {
  const able = c.workers.filter((w) => w.caps.includes(provider) && w.caps.includes('ai-accounts'))
  const head = (sub: string, name = '') => `<strong>${PC_LABEL}${name}${pills(c, state)}</strong><span class="muted">${sub}</span>`
  const use = (c.modal ? state.current : state.def) ? '' : activate(c, provider, null)
  if (!able.length) {
    const last = lastWorker(db, userId)
    const usage = last === null ? null : usageOf(db, userId, provider, workerScope(last))
    return `<li class="exp ai-account"><div class="row-main">${head('Celui qui est connecte sur la machine du Worker')}</div><div class="row-actions">${use}</div>${usage ? metersHtml(usage) : ''}</li>`
  }
  return able.map((w, i) => {
    const check = c.checks.get(`${workerScope(w.id)}:${provider}`)
    return `<li class="exp ai-account"><div class="row-main">${head('Celui qui est connecte sur cette machine', ` (${esc(w.name)})`)}</div>
      <div class="row-actions">${i === 0 ? use : ''}${refresh(c, provider, null, w.id, waiting(check))}</div>${metersHtml(usageOf(db, userId, provider, workerScope(w.id)))}${checkHtml(check)}</li>`
  }).join('')
}

/** Contenu de la carte (remplace en direct) ; `busy` : a redemander bientot. */
export function aiAccountsBody(db: Db, userId: number, c: CardCtx): { html: string; busy: boolean } {
  const all = listAiAccounts(db, userId)
  const stale = c.workers.length > 0 && !c.workers.some((w) => w.caps.includes('ai-accounts'))
  const providers = c.modal ? [...PROVIDERS].sort((x, y) => Number(y.value === c.modal!.first) - Number(x.value === c.modal!.first)) : PROVIDERS
  const html = `${stale ? '<p class="alert error" role="alert">Ton Worker est trop ancien pour changer de compte : mets-le a jour, puis relance-le.</p>' : ''}${providers.map((p) => {
    const def = activeAccount(db, userId, p.value)
    const own = c.modal ? chatChoice(db, c.modal.chatId, p.value) : undefined
    const used = c.modal ? chatAccount(db, userId, c.modal.chatId, p.value) : null
    const stateOf = (id: number | null): RowState => ({ current: !!c.modal && (used?.id ?? null) === id, def: (def?.id ?? null) === id })
    const follow = !c.modal ? '' : own
      ? `<div class="ai-follow"><span class="muted small">Ce chat a son propre compte.</span>${activate(c, p.value, 'default', `Suivre le compte par defaut (${def?.label ?? PC_LABEL})`)}</div>`
      : '<div class="ai-follow"><span class="muted small">Ce chat suit le compte par defaut.</span></div>'
    return `<h3>${esc(p.label)}</h3>${follow}<ul class="exps">${pcRows(db, userId, c, p.value, stateOf(null))}${all.filter((a) => a.provider === p.value).map((a) => accountRow(c, a, usageOf(db, userId, a.provider, accountScope(a.id)), stateOf(a.id))).join('')}</ul>`
  }).join('')}`
  return { html, busy: [...c.checks.values()].some(waiting) }
}

export interface AiAccountsCardData { body: { html: string; busy: boolean }; notice?: string; error?: string; insecure: boolean }

export function aiAccountsCard(d: AiAccountsCardData, csrf: string) {
  const name = `<label>Nom <input type="text" name="label" maxlength="${MAX_LABEL}" placeholder="Perso, Studio…" required></label>`
  return `
<section class="card" id="ai-accounts">
  <h2>Comptes IA</h2>
  ${alert(d.notice, 'ok')}${alert(d.error)}
  <p class="muted">Le compte par defaut de chaque IA sert aux chats qui n'ont pas choisi le leur (en bas du chat), et au tri de la bibliotheque. Une reponse en cours garde le sien.
  Les jetons et les cles sont chiffres ici, et envoyes a ton Worker seulement pour la duree d'une tache.</p>
  <div data-ai-live="/account/ai-accounts/live" data-busy="${d.body.busy}">${d.body.html}</div>
  <details class="edit"><summary>Ajouter un compte Claude</summary>
    <form method="post" action="/account/ai-accounts" autocomplete="off">${csrfField(csrf)}<input type="hidden" name="provider" value="claude">
      <ol class="how"><li>Dans un terminal, lance <code>claude setup-token</code>.</li><li>Le navigateur s'ouvre : verifie que c'est le bon compte Claude, puis autorise.</li><li>Colle ici le jeton affiche (<code>sk-ant-oat…</code>), valable un an. Une cle API (<code>sk-ant-api…</code>) marche aussi, facturee a l'usage.</li></ol>
      ${d.insecure ? '<p class="muted small">Ce site n\'est pas en HTTPS : colle le jeton depuis le PC du Host (adresse <code>localhost</code>), pas depuis un autre appareil.</p>' : ''}
      <div class="two">${name}<label>Jeton ou cle API <input type="password" name="secret" autocomplete="off" spellcheck="false" required placeholder="sk-ant-…"></label></div>
      <p class="muted small">Ajoute seulement tes propres comptes. Une autre personne qui utilise ce site doit passer par une cle API.</p>
      <div class="actions"><button class="primary" type="submit">Ajouter</button></div></form>
  </details>
  <details class="edit"><summary>Ajouter un compte Codex</summary>
    <form method="post" action="/account/ai-accounts" autocomplete="off">${csrfField(csrf)}<input type="hidden" name="provider" value="codex"><input type="hidden" name="mode" value="chatgpt">
      <p class="muted small"><strong>Abonnement ChatGPT</strong> : ajoute le compte, puis clique sur « Connecter ». Le site affiche un lien et un code. A faire une fois par Worker : la session reste sur sa machine.</p>
      ${name}<div class="actions"><button class="primary" type="submit">Ajouter l'abonnement</button></div></form>
    <form method="post" action="/account/ai-accounts" autocomplete="off">${csrfField(csrf)}<input type="hidden" name="provider" value="codex">
      <p class="muted small"><strong>Cle API OpenAI</strong>, facturee a l'usage.</p>
      <div class="two">${name}<label>Cle API <input type="password" name="secret" autocomplete="off" spellcheck="false" required placeholder="sk-…"></label></div>
      <div class="actions"><button type="submit">Ajouter la cle</button></div></form>
  </details>
</section>`
}

/** Jauge ronde de la session de 5 h : vide si elle est inconnue (ou remise a zero). La longueur de l'arc est un attribut : la politique du site refuse les styles en ligne. */
function ring(w: UsageWindow | null) {
  const value = w && !isReset(w) ? w.percent : 0
  return `<svg class="ai-ring ${level(value)}" viewBox="0 0 20 20" aria-hidden="true"><circle class="track" cx="10" cy="10" r="7.5"/>${value > 0 ? `<circle class="arc" cx="10" cy="10" r="7.5" pathLength="100" stroke-dasharray="${value} 100"/>` : ''}</svg>`
}

/**
 * En bas d'un chat : le compte de chaque IA (seule celle du chat est visible, public/app.js suit la liste « IA »), et la jauge qui ouvre la modale des comptes.
 * Changer la liste change le compte de CE chat seulement ; « Par defaut » suit celui de la page Compte. Sans aucun compte enregistre : seulement les pourcentages du compte du PC.
 */
export function chatAccountsHtml(db: Db, userId: number, chat: { id: number; provider: Provider; worker_id: number | null }): string {
  const all = listAiAccounts(db, userId)
  // le compte du PC : celui du Worker du chat ; un chat neuf n'en a pas encore, on prend le seul (ou le dernier) Worker connu
  const pc = chat.worker_id ?? lastWorker(db, userId)
  return PROVIDERS.map((p) => {
    const def = activeAccount(db, userId, p.value)
    const choice = chatChoice(db, chat.id, p.value)
    const active = chatAccount(db, userId, chat.id, p.value)
    const usageFor = (a: AiAccount | null) => (a ? (a.kind === 'api_key' ? null : usageOf(db, userId, p.value, accountScope(a.id))) : pc === null ? null : usageOf(db, userId, p.value, workerScope(pc)))
    const short = (u: Usage | null) => [u?.fiveHour && `5 h ${percentText(u.fiveHour)}`, u?.week && `7 j ${percentText(u.week)}`].filter(Boolean).join(' · ')
    // le compte choisi n'a pas ses chiffres dans la liste : ils sont affiches juste a cote, en couleur
    const entry = (value: string | number, on: boolean, label: string, a: AiAccount | null) => { const s = on ? '' : short(usageFor(a)); return `<option value="${value}"${on ? ' selected' : ''}>${esc(label)}${s ? ` (${s})` : ''}</option>` }
    const option = (a: AiAccount | null) => entry(a?.id ?? '', !!choice && choice.id === (a?.id ?? null), a?.label ?? PC_LABEL, a)
    const mine = all.filter((a) => a.provider === p.value)
    const u = usageFor(active)
    const worst = Math.max(0, ...[u?.fiveHour, u?.week].flatMap((w) => (w && !isReset(w) ? [w.percent] : [])))
    const line = (name: string, w: UsageWindow | null) => w && `${name} : ${percentText(w)}${w.resetsAt === null || isReset(w) ? '' : `, remise a zero dans ${span(w.resetsAt - Date.now())}`}`
    const metered = active?.kind === 'api_key'
    const detail = [
      `Compte de ce chat : ${active?.label ?? PC_LABEL}${choice ? '' : ' (par defaut)'}`, ...(u ? [line('Session de 5 h', u.fiveHour), line('Semaine', u.week), `Releve ${since(u.at)}`] : [metered ? "Cle API : facturee a l'usage" : 'Utilisation pas encore connue']), 'Clique pour voir et changer de compte',
    ].filter(Boolean).join('\n')
    const text = (u && short(u)) || (metered ? 'Cle API' : '5 h : ?')
    return `<span class="ai-acct" data-ai-for="${p.value}"${p.value === chat.provider ? '' : ' hidden'}>${mine.length ? `<span class="ai-lbl">Compte</span><select data-ai-account="${p.value}" aria-label="Compte ${esc(p.label)}" title="Compte utilise par ce chat, des le prochain message. Par defaut : celui choisi sur la page Compte.">${entry('default', !choice, `Par defaut : ${def?.label ?? PC_LABEL}`, def)}${option(null)}${mine.map(option).join('')}</select>` : ''}<button type="button" class="ai-usage ${level(worst)}" data-ai-modal="${p.value}" aria-haspopup="dialog" title="${esc(detail)}">${ring(u?.fiveHour ?? null)}<span>${text}</span></button></span>`
  }).join('')
}
