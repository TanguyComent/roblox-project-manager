// Interface de chat IA, dans l'esprit de Claude Code : liste des chats a gauche (pastilles : en cours, en attente, reponse non lue), conversation a droite
// avec l'activite de l'IA (pensee, outils) et une zone de saisie avec choix du modele et de l'effort. Les fragments (liste, fil) sont aussi renvoyes par
// l'endpoint « live » : la page se met a jour sans rechargement.
import { isInline, type Attachment } from './attachments.ts'
import { DEFAULT_TITLE, EFFORTS, MAX_FOLDER_NAME, MAX_PROMPT, MAX_TITLE, MODELS, type Chat, type ChatFolder, type ChatMessage, type ChatState } from './chats.ts'
import { renderMarkdown } from './markdown.ts'
import { generatedGalleryHtml } from './generated-views.ts'
import type { GeneratedRow } from './generated.ts'
import { modelBlockHtml } from './models-views.ts'
import type { ModelRow } from './models.ts'
import type { PreviewRow } from './previews.ts'
import type { Project } from './projects.ts'
import { alert, appPage, csrfField, esc, type Viewer } from './views.ts'
import type { JobEvent } from './workers.ts'

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 45) return "a l'instant"
  if (s < 3600) return `il y a ${Math.max(1, Math.round(s / 60))} min`
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`
  return `il y a ${Math.round(s / 86400)} j`
}

const I = {
  think: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0-3.6 10.8c.4.4.6.9.6 1.4V16h6v-.8c0-.5.2-1 .6-1.4A6 6 0 0 0 12 3zM10 19.5h4M10.5 22h3"/></svg>',
  tool: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14.7 6.3 3 3-8.4 8.4H6.3v-3zM13 8l3 3"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v5h1"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  worker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/></svg>',
  clip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m20.5 11.5-8.6 8.6a5 5 0 0 1-7.1-7.1l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4l8.3-8.3"/></svg>',
  branch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-12 7"/></svg>',
}

const STATE_LABEL: Record<ChatState, string> = {
  running: "L'IA travaille", queued: "En attente d'un Worker", unread: 'Nouvelle reponse', error: 'Echec', idle: '',
}
const dot = (s: ChatState) => `<span class="dot ${s}" ${s === 'idle' ? 'aria-hidden="true"' : `role="img" aria-label="${esc(STATE_LABEL[s])}" title="${esc(STATE_LABEL[s])}"`}></span>`

const SPLIT_ICONS = {
  right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
}

/** Boutons de volet : diviser a droite / en dessous, fermer. Le meme balisage existe dans public/chat.js (volets vides). */
const paneControls = `<button class="ghost icon" type="button" data-split="row" title="Diviser : un volet a droite" aria-label="Diviser : un volet a droite">${SPLIT_ICONS.right}</button><button class="ghost icon" type="button" data-split="col" title="Diviser : un volet en dessous" aria-label="Diviser : un volet en dessous">${SPLIT_ICONS.down}</button><button class="ghost icon" type="button" data-close title="Fermer ce volet" aria-label="Fermer ce volet">×</button>`

/**
 * Colonne de gauche : projet, « Nouveau chat », « Nouveau dossier », puis les dossiers (repliables ; on y depose des chats) et les chats sans dossier.
 * `activeId` ne sert qu'au rendu sans JavaScript : la page marque ensuite elle-meme les chats ouverts dans les volets.
 */
export function chatListHtml(o: { project: Project; chats: Chat[]; folders: ChatFolder[]; activeId?: number | null; csrf: string }) {
  const p = o.project
  const base = `/projects/${p.id}`
  const item = (c: Chat) => `
    <li class="chat-item${c.id === o.activeId ? ' active' : ''}${c.state === 'unread' ? ' is-unread' : ''}" data-chat="${c.id}" draggable="true">
      <a href="${base}/chats/${c.id}"${c.id === o.activeId ? ' aria-current="page"' : ''} draggable="false">
        ${dot(c.id === o.activeId && c.state === 'unread' ? 'idle' : c.state)}
        <span class="txt"><span class="t">${esc(c.title)}</span><span class="s">${esc(STATE_LABEL[c.state] || ago(c.updated_at))}${c.state !== 'idle' && c.state !== 'running' && c.state !== 'queued' ? ` · ${esc(ago(c.updated_at))}` : ''}</span></span>
      </a>
    </li>`
  const inFolder = (f: ChatFolder) => o.chats.filter((c) => c.folder_id === f.id)
  const folders = o.folders.map((f) => {
    const chats = inFolder(f)
    return `
  <section class="folder" data-folder="${f.id}" data-drop-folder="${f.id}">
    <div class="folder-head">
      <button class="fold" type="button" data-fold aria-expanded="true" title="Replier / deplier">${SPLIT_ICONS.chevron}<span class="fico">${SPLIT_ICONS.folder}</span><span class="fname">${esc(f.name)}</span><span class="fcount">${chats.length}</span></button>
      <form class="fnew" method="post" action="${base}/chats" data-sb data-new-chat>${csrfField(o.csrf)}<input type="hidden" name="folder" value="${f.id}"><button class="ghost icon" type="submit" title="Nouveau chat dans ce dossier" aria-label="Nouveau chat dans le dossier ${esc(f.name)}">+</button></form>
      <details class="fmenu"><summary aria-label="Options du dossier ${esc(f.name)}">⋯</summary>
        <div class="menu">
          <form method="post" action="${base}/folders/${f.id}/rename" data-sb>${csrfField(o.csrf)}<label>Renommer <input type="text" name="name" maxlength="${MAX_FOLDER_NAME}" value="${esc(f.name)}" required></label><button type="submit">Enregistrer</button></form>
          <hr>
          <p class="muted small">Les chats du dossier ne sont pas supprimes : ils retournent a la racine.</p>
          <form method="post" action="${base}/folders/${f.id}/delete" data-sb data-confirm="Supprimer le dossier « ${esc(f.name)} » ? Ses chats sont conserves.">${csrfField(o.csrf)}<button class="danger" type="submit">Supprimer le dossier</button></form>
        </div>
      </details>
    </div>
    <ul class="chat-items">${chats.length ? chats.map(item).join('') : '<li class="folder-empty">Glisse des chats ici.</li>'}</ul>
  </section>`
  }).join('')
  const root = o.chats.filter((c) => !c.folder_id || !o.folders.some((f) => f.id === c.folder_id))
  const rootBlock = o.chats.length || o.folders.length
    ? `<div class="root-zone" data-drop-folder="">${o.folders.length ? `<p class="root-label">${root.length ? 'Sans dossier' : 'Sans dossier · rien ici'}</p>` : ''}${root.length ? `<ul class="chat-items">${root.map(item).join('')}</ul>` : ''}</div>`
    : '<p class="chat-empty">Aucun chat pour ce projet.</p>'
  return `
  <div class="chat-list-head">
    <div class="proj"><a href="${base}" title="Retour au projet">${esc(p.name)}</a><small>${o.chats.length} chat${o.chats.length > 1 ? 's' : ''} · <a href="${base}/context">Contexte</a></small></div>
    <div class="newrow">
      <form method="post" action="${base}/chats" data-sb data-new-chat>${csrfField(o.csrf)}<button class="primary" type="submit">+ Nouveau chat</button></form>
      <details class="newfolder"><summary class="ghost" aria-label="Nouveau dossier" title="Nouveau dossier">${SPLIT_ICONS.folder}<span>+</span></summary>
        <div class="menu"><form method="post" action="${base}/folders" data-sb>${csrfField(o.csrf)}<label>Nom du dossier <input type="text" name="name" maxlength="${MAX_FOLDER_NAME}" placeholder="Ex. : Interface" required></label><button type="submit">Creer le dossier</button></form></div>
      </details>
    </div>
  </div>
  <div class="chat-tree">${folders}${rootBlock}</div>`
}

const money = (n: number | null | undefined) => (typeof n === 'number' ? `${n.toFixed(n < 0.1 ? 3 : 2)} $` : '')
/** Cout estime cumule des reponses d'un chat (estimation du CLI : sur abonnement, ce sont les limites d'usage qui sont consommees, pas ces dollars). */
export const chatCostLabel = (messages: ChatMessage[]): string => {
  const costs = messages.flatMap((m) => (typeof m.details?.costUsd === 'number' ? [m.details.costUsd] : []))
  return costs.length ? `≈ ${money(costs.reduce((a, b) => a + b, 0))} · ${costs.length} reponse${costs.length > 1 ? 's' : ''}` : ''
}
const duration = (ms: number | null | undefined) => (typeof ms === 'number' ? (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`) : '')

// Etapes visibles : pensee, outils, texte intermediaire, et les deux messages d'avancement du Worker (le reste est du bruit git).
const visible = (e: JobEvent) => e.kind !== 'info' || /^(Preparation|Claude)/.test(e.text)

function activityHtml(m: ChatMessage, events: JobEvent[]) {
  const pending = m.status === 'pending'
  let steps = events.filter(visible)
  // Le dernier texte intermediaire est la reponse finale elle-meme : on ne l'affiche pas deux fois.
  const last = steps[steps.length - 1]
  if (!pending && last?.kind === 'text' && m.content.startsWith(last.text.slice(0, 80))) steps = steps.slice(0, -1)
  if (!steps.length) return ''
  // Les textes intermediaires de l'agent s'affichent hors cadre, dans l'ordre ; les outils, commandes et pensees restent dans des encadres repliables.
  const parts: string[] = []
  let run: JobEvent[] = []
  let n = 0
  const flush = (isLast: boolean) => {
    if (!run.length) return
    const list = run.map((e) => `<li class="step ${e.kind}">${e.kind === 'thinking' ? I.think : e.kind === 'tool' ? I.tool : I.info}<div class="st">${esc(e.text)}</div></li>`).join('')
    const thinking = run.filter((e) => e.kind === 'thinking').length
    const count = `Activite · ${run.length} etape${run.length > 1 ? 's' : ''}`
    const label = pending && isLast
      ? `${dot(m.job_status === 'running' ? 'running' : 'queued')} <span>${count}</span>`
      : `<span>${count}${thinking ? ' · pensee' : ''}</span>`
    parts.push(`<details class="activity" data-k="a${m.id}-${n++}"${pending ? ' open' : ''}><summary>${label}</summary><ul class="steps-list">${list}</ul></details>`)
    run = []
  }
  steps.forEach((e) => {
    if (e.kind === 'text') { flush(false); parts.push(`<div class="agent-note">${esc(e.text)}</div>`) } else run.push(e)
  })
  flush(true)
  return parts.join('')
}

const VP_CLASS: Record<string, string> = { 'UI Labs': 'vp-uilabs', Desktop: 'vp-desktop', Tablette: 'vp-tablet', Telephone: 'vp-phone' }

/** Carte d'un bloc ```rpm-ui : l'apercu interactif (cadre ISOLE, voir preview-routes.ts), ou la raison pour laquelle il n'existe pas. */
export function uiBlockHtml(n: number, rows: PreviewRow[] | undefined): string {
  const row = rows?.find((r) => r.n === n)
  if (!row) return `<div class="ui-preview unavailable"><p class="muted small">Apercu indisponible pour ce bloc.</p></div>`
  const title = esc(row.title || row.file)
  if (!row.ok) {
    return `<div class="ui-preview failed"><div class="ui-preview-head"><strong>${title}</strong>${row.root === 'sandbox' ? '<span class="chip accent" title="Concept dans l\'atelier du chat">Atelier</span>' : ''}<span class="chip">${esc(row.file)}</span></div>${alert(`Apercu impossible : ${row.error ?? 'erreur inconnue'}`)}</div>`
  }
  const src = esc(`/preview/${row.id}/index.html?embed=1&vp=${encodeURIComponent(row.viewport)}`)
  const notes = [
    row.errors.length ? alert(`L'apercu s'affiche avec des erreurs : ${row.errors.slice(0, 2).join(' | ')}`) : '',
    row.missing.length ? `<details class="small muted"><summary>${row.missing.length} module${row.missing.length > 1 ? 's' : ''} du jeu remplace${row.missing.length > 1 ? 's' : ''} par l'emulateur</summary><p>${row.missing.map((x) => `<code>${esc(x)}</code>`).join(' ')}</p></details>` : '',
  ].join('')
  return `<div class="ui-preview" data-pid="${row.id}">
    <div class="ui-preview-head"><strong>${title}</strong>${row.root === 'sandbox' ? '<span class="chip accent" title="Concept dans l\'atelier du chat : de fausses donnees, rien d\'integre au projet">Atelier</span>' : ''}<span class="chip" title="Format d'ecran">${esc(row.viewport)}</span><span class="chip" title="Fichier de la story">${esc(row.file)}</span>
      <a class="small" href="${src}" target="_blank" rel="noopener noreferrer">Ouvrir ↗</a></div>
    <iframe class="${VP_CLASS[row.viewport] ?? 'vp-uilabs'}" src="${src}" sandbox="allow-scripts" loading="lazy" referrerpolicy="no-referrer" title="${title}"></iframe>
    ${notes}
  </div>`
}

function assistantHtml(m: ChatMessage, events: JobEvent[], previews: PreviewRow[] | undefined, models: ModelRow[] | undefined, generated: GeneratedRow[] | undefined) {
  const activity = activityHtml(m, events)
  let body = ''
  if (m.status === 'pending') {
    const running = m.job_status === 'running'
    body = `<div class="live-line">${dot(running ? 'running' : 'queued')}<span>${running ? "L'IA travaille…" : "En attente d'un Worker disponible…"}</span></div>`
  } else if (m.status === 'done') {
    const d = m.details
    const meta = d ? [
      d.commits?.length ? `${d.commits.length} commit${d.commits.length > 1 ? 's' : ''}` : 'aucune modification',
      d.commits?.length ? (d.pushed ? 'pousse sur GitHub' : '<span class="warn-text">non pousse</span>') : '',
      duration(d.durationMs), money(d.costUsd),
      d.limit ? `<span class="warn-text" title="La reponse a ete interrompue pour controler la consommation : ecris « continue » pour poursuivre.">${d.limit === 'turns' ? 'limite de tours atteinte' : 'plafond de cout atteint'}</span>` : '',
    ].filter(Boolean) : []
    body = `<div class="answer md">${renderMarkdown(m.content, { uiBlock: (n) => uiBlockHtml(n, previews), modelBlock: (n) => modelBlockHtml(n, models) })}</div>
    ${d ? `<div class="reply-meta">${meta.map((x) => `<span>${x}</span>`).join('<span aria-hidden="true">·</span>')}<span class="stamp">${esc(ago(m.created_at))}</span></div>
    ${d.pushError ? alert(`Push impossible : ${d.pushError}`) : ''}
    ${d.commits?.length ? `<ul class="commits">${d.commits.map((c) => `<li><code>${esc(c)}</code></li>`).join('')}</ul>` : ''}
    ${d.diff ? `<details class="diff-box" data-k="d${m.id}"><summary>Voir les modifications</summary><pre class="code diff">${esc(d.diffStat ?? '')}\n\n${esc(d.diff)}</pre></details>` : ''}` : ''}`
  } else {
    body = alert(m.status === 'cancelled' ? 'Reponse annulee.' : m.content)
  }
  return `<div class="msg assistant" id="m${m.id}"><div class="avatar" aria-hidden="true">C</div><div class="content-col">${activity}${generatedGalleryHtml(generated)}${body}</div></div>`
}

const fmtSize = (n: number) => (n < 1024 ? `${n} o` : n < 1048576 ? `${Math.round(n / 1024)} Ko` : `${(n / 1048576).toFixed(1)} Mo`)

/** Fichiers joints d'un message : vignettes cliquables pour les images verifiees, pastilles de telechargement pour le reste. */
function filesHtml(files: Attachment[] | undefined, chatUrl: string) {
  if (!files?.length) return ''
  return `<div class="afiles">${files.map((a) => {
    const url = `${chatUrl}/attachments/${a.id}`
    return isInline(a)
      ? `<a class="athumb" href="${url}" target="_blank" rel="noopener" title="${esc(a.name)}"><img src="${url}" alt="${esc(a.name)}" loading="lazy"></a>`
      : `<a class="achip" href="${url}" download title="Telecharger"><span class="ak">${esc(a.kind === 'pdf' ? 'PDF' : a.kind === 'text' ? 'TXT' : (a.name.split('.').pop() ?? 'FICHIER').slice(0, 5).toUpperCase())}</span><span class="an">${esc(a.name)}</span><span class="as">${fmtSize(a.size)}</span></a>`
  }).join('')}</div>`
}

/** Fichiers televerses mais pas encore envoyes (affiches dans le composeur ; retrait par la croix). */
function stagedHtml(files: Attachment[], chatUrl: string) {
  return files.map((a) => `<span class="achip staged" data-id="${a.id}">${isInline(a) ? `<img src="${chatUrl}/attachments/${a.id}" alt="">` : `<span class="ak">${esc(a.kind === 'pdf' ? 'PDF' : a.kind === 'text' ? 'TXT' : 'FICHIER')}</span>`}<span class="an">${esc(a.name)}</span><span class="as">${fmtSize(a.size)}</span><button type="button" class="x" data-remove aria-label="Retirer ${esc(a.name)}">×</button></span>`).join('')
}

/** Fil de la conversation (renvoye tel quel par l'endpoint live). */
export function threadHtml(o: { files: Map<number, Attachment[]>; chatUrl: string; messages: ChatMessage[]; events: Map<number, JobEvent[]>; previews: Map<number, PreviewRow[]>; models: Map<number, ModelRow[]>; generated?: Map<number, GeneratedRow[]>; noWorker: boolean; workerName: string | null }) {
  const parts: string[] = []
  if (o.noWorker) parts.push(alert(`Aucun Worker connecte${o.workerName ? ` (« ${o.workerName} »)` : ''} ne dispose de Git et de Claude Code : la demande attend. Lance un Worker, ou verifie ses outils sur la page Workers.`))
  if (!o.messages.length) {
    parts.push(`<div class="hello"><h2>Que veux-tu faire ?</h2>
      <p>Discute, demande une <strong>idee d'interface</strong> (l'IA te propose un visuel dans son atelier, tu valides avant qu'elle l'integre) ou une <strong>modification du projet</strong> (elle ouvre sa branche et te montre le resultat).</p></div>`)
  }
  for (const m of o.messages) {
    parts.push(m.role === 'user'
      ? `<div class="msg user" id="m${m.id}"><div class="bubble">${filesHtml(o.files.get(m.id), o.chatUrl)}${esc(m.content)}</div></div>`
      : assistantHtml(m, m.job_id ? (o.events.get(m.job_id) ?? []) : [], m.job_id ? o.previews.get(m.job_id) : undefined, m.job_id ? o.models.get(m.job_id) : undefined, m.job_id ? o.generated?.get(m.job_id) : undefined))
  }
  return `<div class="thread">${parts.join('\n')}</div>`
}

export interface ChatPageData {
  project: Project; chats: Chat[]; folders: ChatFolder[]; chat: Chat | null; files: Map<number, Attachment[]>; staged: Attachment[]; messages: ChatMessage[]; events: Map<number, JobEvent[]>; previews: Map<number, PreviewRow[]>; models: Map<number, ModelRow[]>; generated: Map<number, GeneratedRow[]>
  hasProjectRepo: boolean; noWorker: boolean; pending: boolean; error?: string
  /** Place de test louee par le chat affiche. */
  lease?: { label: string; placeId: number; state: 'working' | 'testing' } | null
}

/**
 * Un volet : l'en-tete d'un chat (titre, branche, options), sa conversation et sa zone de saisie. Sans chat, un volet d'accueil. La page en contient un ou
 * plusieurs (voir public/chat.js) : rien ici ne depend de l'unicite (pas d'identifiant, tout passe par des classes et des attributs data-*).
 */
const switchBar = `<button class="switch-bar" type="button" data-switch aria-label="Changer de chat" title="Changer de chat"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg><span>Chercher un chat…</span></button>`

export function chatPaneHtml(o: ChatPageData & { csrf: string }) {
  const p = o.project
  const c = o.chat
  const select = (name: string, label: string, options: { value: string; label: string }[], current: string | null) =>
    `<select name="${name}" aria-label="${label}">${options.map((x) => `<option value="${esc(x.value)}"${(current ?? '') === x.value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select>`

  if (!c) {
    return `<section class="chat-pane empty" data-pending="false">
      <header class="chat-head"><div class="ttl"><h1>Chats IA</h1></div>${switchBar}<div class="tools"><button class="ghost toggle-list" type="button" data-toggle-list>Chats</button><div class="pane-ctl">${paneControls}</div></div></header>
      <div class="messages"><div class="thread"><div class="hello"><h2>Discute avec l'IA sur « ${esc(p.name)} »</h2>
        <p>Chaque chat a sa propre branche git et tourne sur l'un de tes Workers avec Claude Code.</p>
        <form method="post" action="/projects/${p.id}/chats" data-new-chat>${csrfField(o.csrf)}<button class="primary" type="submit">+ Creer le premier chat</button></form></div></div></div>
    </section>`
  }
  const base = `/projects/${p.id}/chats/${c.id}`
  const folderOptions = `<option value="">Aucun (a la racine)</option>${o.folders.map((f) => `<option value="${f.id}"${c.folder_id === f.id ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}`
  return `<section class="chat-pane" data-chat="${c.id}" data-title="${esc(c.title)}" data-live="${base}/live" data-base="${base}" data-pending="${o.pending}">
      <header class="chat-head">
        <div class="ttl">
          <h1>${esc(c.title)}</h1>
          <div class="meta"><span class="chip chat-cost" title="Cout estime cumule des reponses de ce chat (estimation du CLI Claude Code ; sur abonnement, ce sont tes limites d'usage qui sont consommees)"${chatCostLabel(o.messages) ? '' : ' hidden'}>${esc(chatCostLabel(o.messages))}</span>${c.branch_open
            ? `<span class="chip" title="Branche de travail du projet, ouverte par l'IA">${I.branch}${esc(c.branch)}</span>`
            : '<span class="chip accent" title="Dossier libre de ce chat : l\'IA y discute et y imagine des interfaces. Aucune branche, rien n\'est pousse sur GitHub tant que le projet n\'est pas modifie.">Atelier</span>'}${c.three_d ? `<span class="chip accent" title="Modifications 3D : quand l'IA libere sa place de test, l'etat de la place est sauvegarde dans Template.rbxl sur sa branche (sa prochaine place repartira de cet etat au lieu de DEVELOP).">Modifications 3D</span>` : ''}${o.lease ? `<a class="chip${o.lease.state === 'testing' ? ' accent' : ''}" href="/projects/${p.id}" title="${o.lease.state === 'testing' ? "Place de test a tester : l'IA a fini ses modifications (place " + o.lease.placeId + ')' : "Place de test sur laquelle l'IA travaille (place " + o.lease.placeId + ')'}">${o.lease.state === 'testing' ? 'A tester' : 'Place'} : ${esc(o.lease.label)}</a>` : ''}${c.worker_name ? `<span class="chip" title="Worker qui detient ce chat">${I.worker}${esc(c.worker_name)}</span>` : ''}</div>
        </div>
        ${switchBar}
        <div class="tools">
          <button class="ghost toggle-list" type="button" data-toggle-list>Chats</button>
          <details class="pane-menu"><summary aria-label="Options du chat">⋯</summary>
            <div class="menu">
              <form method="post" action="${base}/rename" data-act="rename">${csrfField(o.csrf)}
                <label>Renommer <input type="text" name="title" maxlength="${MAX_TITLE}" value="${esc(c.title === DEFAULT_TITLE ? '' : c.title)}" placeholder="${esc(c.title)}" required></label>
                <button type="submit">Enregistrer</button>
              </form>
              <hr>
              <form method="post" action="${base}/move" data-act="move">${csrfField(o.csrf)}
                <label>Dossier <select name="folder" data-folders>${folderOptions}</select></label>
                <button type="submit">Deplacer</button>
              </form>
              <hr>
              <form method="post" action="${base}/three-d" data-act="three-d">${csrfField(o.csrf)}<input type="hidden" name="on" value="${c.three_d ? '0' : '1'}">
                <p class="muted small">${c.three_d ? "Modifications 3D actives : a la liberation de sa place de test, l'IA en sauvegarde l'etat dans Template.rbxl sur sa branche." : "Active-le si ce chat modifie l'environnement 3D : a la liberation de sa place de test, l'IA en sauvegardera l'etat dans Template.rbxl sur sa branche."}</p>
                <button type="submit">${c.three_d ? 'Desactiver les modifications 3D' : 'Activer les modifications 3D'}</button>
              </form>
              <hr>
              <p class="muted small">Supprime le chat de ce site.${c.branch_open ? ` La branche <code>${esc(c.branch)}</code> reste sur GitHub.` : " Son atelier est supprime du Worker au prochain nettoyage."}</p>
              <form method="post" action="${base}/delete" data-act="delete" data-confirm="Supprimer ce chat ? Cette action est definitive.">${csrfField(o.csrf)}<button class="danger" type="submit">Supprimer ce chat</button></form>
            </div>
          </details>
          <div class="pane-ctl">${paneControls}</div>
        </div>
      </header>
      <div class="messages">${threadHtml({ files: o.files, chatUrl: base, messages: o.messages, events: o.events, previews: o.previews, models: o.models, generated: o.generated, noWorker: o.noWorker, workerName: c.worker_name })}</div>
      <div class="composer-wrap">
        <div class="composer-error">${alert(o.error)}</div>
        <form class="composer" method="post" action="${base}/messages" autocomplete="off" data-attach="${base}/attachments" data-csrf="${esc(o.csrf)}">
          ${csrfField(o.csrf)}
          <input type="hidden" name="attachments" value="${o.staged.map((a) => a.id).join(',')}">
          <div class="attach-staged">${stagedHtml(o.staged, base)}</div>
          <textarea name="prompt" rows="1" maxlength="${MAX_PROMPT}" aria-label="Message" placeholder="Pose une question, decris une interface a imaginer, ou demande une modification du projet…"${o.pending ? ' disabled' : ''}></textarea>
          <div class="composer-bar">
            <input type="file" class="file-input" multiple hidden>
            <button class="attach ghost" type="button" aria-label="Joindre des fichiers" title="Joindre des fichiers (ou glisser-deposer, ou coller une image)">${I.clip}</button>
            ${select('model', 'Modele', MODELS, c.model)}
            ${select('effort', 'Effort de reflexion', EFFORTS, c.effort)}
            <span class="spacer"></span>
            <span class="hintline">Entree pour envoyer · Maj+Entree : nouvelle ligne</span>
            <button class="send primary" type="submit" aria-label="Envoyer"${o.pending ? ' disabled' : ''}>${I.send}</button>
            <button class="stop danger" type="submit" formaction="${base}/cancel" formnovalidate>Arreter</button>
          </div>
        </form>
      </div>
    </section>`
}

export function chatPage(o: Viewer & ChatPageData) {
  const p = o.project
  const c = o.chat
  const list = chatListHtml({ project: p, chats: o.chats, folders: o.folders, activeId: c?.id ?? null, csrf: o.csrf })
  return appPage(c ? `${c.title} · ${p.name}` : `Chats IA · ${p.name}`, o, 'projects', `
<div class="chat-app" id="chat-app" data-project="${p.id}" data-pname="${esc(p.name)}" data-base="/projects/${p.id}" data-csrf="${esc(o.csrf)}" data-chat="${c?.id ?? ''}">
  <aside class="chat-list" aria-label="Chats du projet">
    <div class="list-bar"><span>Chats</span><button class="list-collapse" type="button" data-collapse-list aria-expanded="true" aria-label="Replier la liste des chats" title="Replier la liste des chats"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg></button></div>
    <div class="chat-list-body" id="chat-list">${list}</div>
  </aside>
  <div class="chat-panes" id="chat-panes" data-count="1">${chatPaneHtml(o)}</div>
</div>`, { full: true, scripts: ['chat.js', 'model-modal.js', 'image-modal.js'] })
}
