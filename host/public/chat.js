// Interface de chat : plusieurs conversations cote a cote (volets divisibles, comme un editeur de code), dossiers de chats, mise a jour en direct,
// envoi sans rechargement, saisie confortable. Amelioration progressive : sans ce script, la page affiche un seul chat et les formulaires rechargent la page.
//
// Organisation :
//  - createPane(el, leaf)  : un volet = un chat (fil, saisie, fichiers joints, mise a jour en direct). Aucun etat partage, tout est lu dans `el`.
//  - l'arbre de volets     : `root` est soit une feuille (un volet), soit une division { dir, ws, kids } ; il est enregistre dans le navigateur par projet.
//  - applyLayout()         : traduit l'arbre en rectangles. Les volets sont POSES (position absolue) et jamais deplaces dans le DOM : deplacer un <iframe>
//                            le recharge, et les apercus d'interface perdraient leur etat a chaque division.
//  - la liste de gauche    : dossiers repliables, glisser-deposer d'un chat vers un volet (ou le bord d'un volet pour le diviser) ou vers un dossier.
(() => {
  const app = document.getElementById('chat-app')
  const panesEl = document.getElementById('chat-panes')
  const list = document.getElementById('chat-list')
  if (!app || !panesEl || !list) return

  const pid = app.dataset.project
  const base = app.dataset.base
  const csrf = app.dataset.csrf || ''
  const projectName = app.dataset.pname || ''
  const MAX_PANES = 6
  const MIN_PX = 260 // taille minimale d'un volet quand on tire une separation
  const CHAT_MIME = 'application/x-rpm-chat'
  const layoutKey = 'rpm.chats.layout.' + pid
  const foldKey = 'rpm.chats.folds.' + pid

  const mk = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x }
  const store = {
    get: (k) => { try { return window.localStorage.getItem(k) } catch { return null } },
    set: (k, v) => { try { window.localStorage.setItem(k, v) } catch { /* stockage indisponible : la disposition ne sera pas retenue */ } },
  }
  const isNarrow = () => window.matchMedia('(max-width: 900px)').matches

  // --- petite notification (erreurs hors d'un volet : liste, dossiers) ---
  let toastTimer = 0
  const notify = (msg) => {
    let t = app.querySelector('.chat-toast')
    if (!t) { t = mk('p', 'chat-toast alert error'); t.setAttribute('role', 'alert'); app.append(t) }
    t.textContent = msg
    t.hidden = false
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => { t.hidden = true }, 5000)
  }

  // --- envoi d'un formulaire en JSON (CSRF dans le formulaire) ---
  const postForm = async (form) => {
    try {
      const r = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)), headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      const j = await r.json().catch(() => ({}))
      return r.ok ? { ok: true, j } : { ok: false, error: j.error || 'Action impossible.' }
    } catch { return { ok: false, error: 'Connexion impossible : reessaie.' } }
  }
  const postParams = async (url, params) => {
    try {
      const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ csrf, ...params }), headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      const j = await r.json().catch(() => ({}))
      return r.ok ? { ok: true, j } : { ok: false, error: j.error || 'Action impossible.', j }
    } catch { return { ok: false, error: 'Connexion impossible : reessaie.' } }
  }

  // --- details ouverts / fermes (activite de l'IA, diff) : le choix de l'utilisateur survit aux mises a jour ---
  const opened = new Map()
  document.addEventListener('toggle', (e) => {
    const d = e.target
    if (!(d instanceof HTMLDetailsElement)) return
    if (d.dataset.k) opened.set(d.dataset.k, d.open)
    if (d.open && d.classList.contains('pane-menu')) fillFolderSelect(d)
  }, true)
  const restoreDetails = (root) => {
    for (const d of root.querySelectorAll('details[data-k]')) if (opened.has(d.dataset.k)) d.open = opened.get(d.dataset.k)
  }
  restoreDetails(document)
  // un menu ouvert (options d'un chat ou d'un dossier) se ferme d'un clic ailleurs
  document.addEventListener('click', (e) => {
    for (const d of app.querySelectorAll('details.pane-menu[open], details.fmenu[open], details.newfolder[open]')) if (!d.contains(e.target)) d.removeAttribute('open')
  })

  // --- mise a jour du fil SANS recharger les apercus d'interface ---
  // Remplacer tout le HTML rechargerait les <iframe> (l'etat d'un apercu interactif serait perdu a chaque mise a jour) : on ne touche qu'aux messages qui
  // ont change. Deplacer un <iframe> dans la page le recharge aussi : les messages inchanges restent donc exactement ou ils sont.
  const sameHtml = (a, b) => a.outerHTML.replace(/ open=""/g, '') === b.outerHTML.replace(/ open=""/g, '')
  // Un message qui change est RETOUCHE sur place, jamais remplace : la ligne grise sous une reponse (« il y a 5 min ») change chaque minute, et remplacer tout
  // le message rechargeait ses pages integrees, qui reprenaient leur hauteur de depart : la vue sautait.
  const first = (el) => el.classList[0] || ''
  const alike = (a, b) => {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false
    if (!(a instanceof Element)) return true
    if (first(a) !== first(b) || a.id !== b.id || (a.dataset.k || '') !== (b.dataset.k || '')) return false
    if (a.nodeName === 'IFRAME' || a.nodeName === 'IMG') return a.getAttribute('src') === b.getAttribute('src')
    if (a.nodeName === 'AUDIO') return a.dataset.soundPlayer === b.dataset.soundPlayer
    return true
  }
  const morph = (a, b) => {
    if (!(a instanceof Element)) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return }
    if (a.nodeName === 'IFRAME' || a.nodeName === 'AUDIO') return // meme source : l'apercu garde son etat et sa hauteur, le son continue
    // (« open » compris : restoreDetails remet ensuite le choix de l'utilisateur)
    for (const { name } of Array.from(a.attributes)) if (!b.hasAttribute(name)) a.removeAttribute(name)
    for (const { name, value } of Array.from(b.attributes)) if (a.getAttribute(name) !== value) a.setAttribute(name, value)
    const next = Array.from(b.childNodes)
    let cur = a.firstChild
    next.forEach((n, i) => {
      if (cur && alike(cur, n)) { const c = cur; cur = cur.nextSibling; morph(c, n); return }
      // un element ajoute AVANT celui-ci (une etape avant « L'IA travaille… ») s'insere ; sinon il prend sa place
      const old = cur
      a.insertBefore(n, old)
      if (old && !next.slice(i + 1).some((x) => alike(old, x))) { cur = old.nextSibling; old.remove() }
    })
    while (cur) { const c = cur; cur = cur.nextSibling; c.remove() }
  }
  const patchThread = (container, html) => {
    const tmp = document.createElement('div')
    tmp.innerHTML = html
    const next = tmp.querySelector('.thread')
    const cur = container.querySelector('.thread')
    if (!next || !cur) { container.innerHTML = html; return }
    const keyOf = (el, i) => el.id || 'n' + i
    const old = new Map()
    Array.from(cur.children).forEach((el, i) => old.set(keyOf(el, i), el))
    let prev = null
    Array.from(next.children).forEach((el, i) => {
      const k = keyOf(el, i)
      const o = old.get(k)
      let node
      if (o && sameHtml(o, el)) { node = o; old.delete(k) }
      else if (o && alike(o, el)) { morph(o, el); node = o; old.delete(k) }
      else if (o) { o.replaceWith(el); old.delete(k); node = el }
      else { node = el; if (prev) prev.after(node); else cur.prepend(node) }
      prev = node
    })
    for (const o of old.values()) o.remove()
  }

  const fmt = (n) => (n < 1024 ? n + ' o' : n < 1048576 ? Math.round(n / 1024) + ' Ko' : (n / 1048576).toFixed(1) + ' Mo')

  // ==========================================================================================================================================
  // Un volet
  // ==========================================================================================================================================
  function createPane(el, leaf) {
    const messages = el.querySelector('.messages')
    const composer = el.querySelector('.composer')
    const errorBox = el.querySelector('.composer-error')
    const textarea = composer ? composer.querySelector('textarea') : null
    const liveUrl = el.dataset.live || ''
    let lastThread = messages ? messages.innerHTML : ''
    let timer = 0
    let inflight = false
    let destroyed = false

    // --- defilement ---
    // Le fil est ancre EN BAS par le navigateur (column-reverse, voir .messages dans app.css) : scrollTop vaut 0 tout en bas et devient negatif en remontant.
    // En bas, rien n'ecrit donc jamais la position : la page s'affiche directement en bas et y reste, quoi qui grandisse, sur tous les navigateurs.
    // Le script n'intervient que si l'on est remonte lire plus haut : ce qu'on lit reste en place quand la suite du fil change de taille.
    let anchor = null // l'element garde en place et son ecart au haut du fil ; null : on est en bas
    let placed = 0 // derniere position connue ou ecrite par le script : un defilement qui n'y change rien ne vient pas de l'utilisateur
    let touching = false
    let scrolledAt = 0 // dernier defilement : jamais de mise a jour sous le doigt ni pendant l'elan (iPad), sauf en bas
    let waiting = null // mise a jour recue pendant un geste, appliquee juste apres
    let waitTimer = 0
    const atBottom = () => !messages || messages.scrollTop >= -4
    const toBottom = () => { if (messages) { messages.scrollTop = 0; placed = messages.scrollTop; anchor = null } }
    const offsetOf = (n) => n.getBoundingClientRect().top - messages.getBoundingClientRect().top
    const readAnchor = () => {
      if (!messages || !messages.clientHeight) return // volet cache : on garde la position connue
      anchor = null
      placed = messages.scrollTop
      if (atBottom()) return
      const top = messages.getBoundingClientRect().top
      for (const m of messages.querySelectorAll('.thread > [id]')) {
        const b = m.getBoundingClientRect()
        if (b.bottom > top + 1) { anchor = { id: m.id, offset: b.top - top }; return }
      }
    }
    const keepAnchor = () => {
      if (!anchor || !messages || !messages.clientHeight) return
      const n = anchor.node || document.getElementById(anchor.id)
      if (!n || !messages.contains(n)) return
      // L'ecart vise reste celui du dernier geste de l'utilisateur, jamais relu ici : Safari arrondit la position, et repartir de la valeur arrondie faisait
      // remonter le texte d'un pixel a chaque mise a jour.
      const delta = Math.round(offsetOf(n) - anchor.offset)
      if (delta) { messages.scrollTop += delta; placed = messages.scrollTop }
    }
    let ro = null
    let observed = null
    const observeThread = () => { // le .thread observe ; il n'est remplace que si patchThread doit tout reecrire
      const t = messages && ro ? messages.querySelector('.thread') : null
      if (t === observed) return
      if (observed) ro.unobserve(observed)
      observed = t
      if (t) ro.observe(t)
    }
    if (messages) {
      messages.addEventListener('scroll', () => {
        if (messages.scrollTop === placed) return
        scrolledAt = Date.now()
        readAnchor()
      }, { passive: true })
      const release = () => { touching = false }
      messages.addEventListener('touchstart', (e) => {
        touching = true
        // la fin du toucher arrive sur l'element touche, meme s'il a ete retire du fil entre-temps : on l'ecoute donc aussi sur lui
        if (e.target instanceof EventTarget) for (const t of ['touchend', 'touchcancel']) e.target.addEventListener(t, release, { passive: true, once: true })
      }, { passive: true })
      messages.addEventListener('touchend', release, { passive: true })
      messages.addEventListener('touchcancel', release, { passive: true })
      // deplier ou replier un encadre : son titre reste sous le doigt, meme tout en bas du fil
      messages.addEventListener('click', (e) => {
        const n = e.target instanceof Element ? e.target.closest('summary') : null
        if (!n) return
        anchor = { node: n, offset: offsetOf(n) }
        window.setTimeout(readAnchor, 300)
      })
      // le contenu (image, page integree) ou le volet (clavier, separation tiree) change de taille : appele avant l'affichage, donc sans saut visible
      if (typeof ResizeObserver === 'function') { ro = new ResizeObserver(keepAnchor); ro.observe(messages); observeThread() }
    }

    const showError = (msg) => {
      if (!errorBox) return
      errorBox.textContent = ''
      if (!msg) return
      const p = mk('p', 'alert error', msg)
      p.setAttribute('role', 'alert')
      errorBox.append(p)
    }

    const setTitle = (title) => {
      if (!title) return
      const h = el.querySelector('.chat-head h1')
      if (h && h.textContent !== title) h.textContent = title
      if (el.dataset.title !== title) { el.dataset.title = title; if (leaf.uid === focusUid) refreshTitle() }
    }

    // --- mise a jour en direct ---
    const setPending = (pending) => {
      el.dataset.pending = String(pending)
      if (!composer) return
      for (const x of composer.querySelectorAll('textarea, button.send')) x.disabled = pending || x.dataset.locked === '1'
    }
    if (composer) for (const x of composer.querySelectorAll('textarea, button.send')) if (x.disabled && el.dataset.pending !== 'true') x.dataset.locked = '1'

    let lastMeta = null
    let lastAccounts = null
    const showThread = (html) => {
      window.clearTimeout(waitTimer)
      waiting = null
      if (!messages || destroyed || html === lastThread) return
      if (!atBottom() && (touching || Date.now() - scrolledAt < 250)) {
        waiting = html
        waitTimer = window.setTimeout(() => { if (waiting !== null) showThread(waiting) }, 250)
        return
      }
      if (messages.scrollTop !== placed || (anchor && anchor.node)) readAnchor()
      patchThread(messages, html)
      observeThread()
      lastThread = html
      restoreDetails(messages)
      keepAnchor()
    }
    const apply = (j) => {
      showThread(j.thread)
      const wasPending = el.dataset.pending === 'true'
      setPending(j.pending)
      if (wasPending && !j.pending && textarea && !textarea.disabled && leaf.uid === focusUid && document.activeElement === document.body) textarea.focus({ preventScroll: true })
      const metaEl = el.querySelector('.chat-head .meta')
      if (metaEl && typeof j.meta === 'string' && j.meta && j.meta !== lastMeta) { metaEl.innerHTML = j.meta; lastMeta = j.meta }
      const costEl = el.querySelector('.chat-cost')
      if (costEl && typeof j.cost === 'string') { costEl.textContent = j.cost; costEl.hidden = !j.cost }
      const accts = el.querySelector('[data-ai-accounts]')
      const focused = accts && accts.contains(document.activeElement) ? document.activeElement : null
      if (accts && typeof j.accounts === 'string' && j.accounts !== lastAccounts && !(focused instanceof HTMLSelectElement)) { // pas pendant que la liste est ouverte
        accts.innerHTML = j.accounts
        lastAccounts = j.accounts
        accts.dispatchEvent(new Event('ai-accounts', { bubbles: true }))
        if (focused) { const gauge = accts.querySelector('[data-ai-for]:not([hidden]) [data-ai-modal]'); if (gauge) gauge.focus() }
      }
      const mergeBtn = el.querySelector('[data-merge]')
      if (mergeBtn && typeof j.canMerge === 'boolean') mergeBtn.hidden = !j.canMerge
      setTitle(j.title)
      return j
    }

    const poll = async () => {
      window.clearTimeout(timer)
      if (destroyed || !liveUrl || inflight) return
      inflight = true
      let next = 4000
      try {
        const r = await fetch(liveUrl, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
        if (r.status === 401 || r.status === 302 || r.redirected) { location.reload(); return }
        if (r.status === 404) { inflight = false; chatGone(leaf); return } // chat supprime depuis un autre volet ou un autre onglet
        if (r.ok) {
          const j = apply(await r.json())
          next = j.pending ? 1200 : 5000
        } else next = 8000
      } catch { next = 8000 } finally { inflight = false }
      if (!destroyed) timer = window.setTimeout(poll, document.hidden || el.classList.contains('is-hidden') ? 15000 : next)
    }
    if (liveUrl) timer = window.setTimeout(poll, 1200)

    // --- fichiers joints : bouton, glisser-deposer, collage ; televerses un par un (avec progression) avant l'envoi du message ---
    const attachUrl = composer ? composer.dataset.attach : ''
    const staged = el.querySelector('.attach-staged')
    const idsInput = composer ? composer.querySelector('input[name="attachments"]') : null
    const fileInput = el.querySelector('.file-input')
    const attachBtn = el.querySelector('button.attach')
    let uploading = 0
    const stagedIds = () => (staged ? Array.from(staged.querySelectorAll('.achip[data-id]')).map((x) => x.dataset.id) : [])
    const syncIds = () => { if (idsInput) idsInput.value = stagedIds().join(',') }

    const chipFor = (name, size) => {
      const chip = mk('span', 'achip staged uploading')
      chip.append(mk('span', 'ak', '…'), mk('span', 'an', name), mk('span', 'as', fmt(size)), mk('span', 'bar'))
      return chip
    }
    const finishChip = (chip, f) => {
      chip.classList.remove('uploading')
      chip.dataset.id = f.id
      const bar = chip.querySelector('.bar')
      if (bar) bar.remove()
      const ak = chip.querySelector('.ak')
      if (f.url || f.thumb) { const img = mk('img'); img.src = f.url || f.thumb; img.alt = ''; ak.replaceWith(img) } else ak.textContent = f.kind === 'pdf' ? 'PDF' : f.kind === 'text' ? 'TXT' : 'FICHIER'
      chip.querySelector('.an').textContent = f.name
      const x = mk('button', 'x', '×')
      x.type = 'button'
      x.dataset.remove = '1'
      x.setAttribute('aria-label', 'Retirer ' + f.name)
      chip.append(x)
      syncIds()
    }

    const upload = (file) => new Promise((resolve) => {
      if (!attachUrl || !staged) return resolve()
      const chip = chipFor(file.name || 'image', file.size)
      staged.append(chip)
      uploading++
      const xhr = new XMLHttpRequest()
      xhr.open('POST', attachUrl)
      xhr.setRequestHeader('X-CSRF', csrf)
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'image'))
      xhr.setRequestHeader('Accept', 'application/json')
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) chip.style.setProperty('--p', Math.round((e.loaded / e.total) * 100) + '%') }
      const finish = (err, f) => {
        uploading--
        if (err) { chip.remove(); showError(err) } else finishChip(chip, f)
        resolve()
      }
      xhr.onerror = () => finish('Connexion impossible pendant le televersement.')
      xhr.onload = () => {
        let j = {}
        try { j = JSON.parse(xhr.responseText) } catch { /* reponse non JSON */ }
        if (xhr.status === 200 && j.id) finish(null, j)
        else finish(j.error || (xhr.status === 413 ? 'Fichier trop gros.' : 'Televersement impossible.'))
      }
      xhr.send(file)
    })
    const addFiles = async (files) => {
      showError('')
      for (const f of Array.from(files)) await upload(f)
    }
    if (attachBtn && fileInput) {
      attachBtn.addEventListener('click', () => fileInput.click())
      fileInput.addEventListener('change', () => { const fl = Array.from(fileInput.files || []); fileInput.value = ''; addFiles(fl) })
    }
    // --- selecteur de la bibliotheque : une image ou un modele 3D est joint au message (copie cote serveur, avec le lien vers l'original) ---
    const pickBtn = el.querySelector('button.libpick')
    let picker = null
    const addFromLibrary = async (kind, item, card) => {
      if (!attachUrl || !staged) return
      showError('')
      const chip = chipFor(item.title || (kind === 'model' ? 'modele' : 'image'), 0)
      staged.append(chip)
      uploading++
      card.classList.add('busy')
      try {
        const r = await fetch(attachUrl + '/from-library', { method: 'POST', headers: { 'X-CSRF': csrf, Accept: 'application/json', 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ kind, id: item.id }) })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || !j.id) { chip.remove(); showError(j.error || 'Ajout impossible.') } else { finishChip(chip, j); const s = chip.querySelector('.as'); if (s) s.textContent = kind === 'model' ? 'Modele 3D' : 'Bibliotheque'; card.classList.add('added') }
      } catch { chip.remove(); showError('Connexion impossible.') } finally { uploading--; card.classList.remove('busy') }
    }
    /** Un son est cite dans le message, avec son identifiant : l'IA ne peut pas l'ecouter, mais sait le retrouver et le publier. */
    const citeSound = (item) => {
      const ta = composer && composer.querySelector('textarea')
      if (!ta) return
      ta.value += `${ta.value && !/\s$/.test(ta.value) ? ' ' : ''}[son « ${item.title} », id ${item.id}] `
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const openPicker = () => {
      if (!pickBtn) return
      if (!picker) {
        picker = mk('dialog', 'libpick-dialog')
        picker.setAttribute('aria-label', 'Joindre depuis la bibliotheque')
        const head = mk('div', 'libpick-head')
        const tabs = mk('div', 'libpick-tabs')
        const tImg = mk('button', 'on', 'Images'); tImg.type = 'button'; tImg.dataset.type = 'images'
        const tMod = mk('button', '', 'Modeles 3D'); tMod.type = 'button'; tMod.dataset.type = 'models'
        const tSnd = mk('button', '', 'Sons'); tSnd.type = 'button'; tSnd.dataset.type = 'sounds'
        tabs.append(tImg, tMod, tSnd)
        const q = mk('input'); q.type = 'search'; q.placeholder = 'Rechercher…'; q.setAttribute('aria-label', 'Rechercher dans la bibliotheque')
        const close = mk('button', 'ghost', '×'); close.type = 'button'; close.setAttribute('aria-label', 'Fermer')
        head.append(tabs, q, close)
        const grid = mk('div', 'libpick-grid')
        const note = mk('p', 'muted small libpick-note', 'Clique sur un element pour l\'ajouter au message (plusieurs possibles).')
        picker.append(head, note, grid)
        document.body.append(picker)
        let type = 'images'
        let seq = 0
        const load = async () => {
          const my = ++seq
          grid.textContent = ''
          grid.append(mk('p', 'muted small', 'Chargement…'))
          try {
            const r = await fetch(pickBtn.dataset.picker + '?type=' + type + '&q=' + encodeURIComponent(q.value), { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
            const j = await r.json()
            if (my !== seq) return
            grid.textContent = ''
            const items = Array.isArray(j.items) ? j.items : []
            if (!items.length) { grid.append(mk('p', 'muted small', type === 'models' ? 'Aucun modele dans ta bibliotheque.' : type === 'sounds' ? 'Aucun son dans ta bibliotheque.' : 'Aucune image dans ta bibliotheque.')); return }
            for (const it of items) {
              const card = mk('button', 'libpick-item'); card.type = 'button'
              const th = mk('span', 'th')
              if (type === 'sounds') th.classList.add('note')
              if (it.thumb) { const img = mk('img'); img.src = it.thumb; img.alt = ''; img.loading = 'lazy'; th.append(img) } else th.textContent = type === 'sounds' ? '♪' : '3D'
              card.append(th, mk('span', 'tt', it.title || ''), mk('span', 'sb', it.sub || ''))
              card.addEventListener('click', () => { if (type === 'sounds') { citeSound(it); card.classList.add('added') } else if (!card.classList.contains('busy')) addFromLibrary(type === 'models' ? 'model' : 'image', it, card) })
              grid.append(card)
            }
          } catch { if (my === seq) { grid.textContent = ''; grid.append(mk('p', 'muted small', 'Chargement impossible.')) } }
        }
        for (const t of [tImg, tMod, tSnd]) t.addEventListener('click', () => { type = t.dataset.type; for (const x of [tImg, tMod, tSnd]) x.classList.toggle('on', x === t); load() })
        let deb = 0
        q.addEventListener('input', () => { window.clearTimeout(deb); deb = window.setTimeout(load, 200) })
        close.addEventListener('click', () => picker.close())
        picker.addEventListener('click', (e) => { if (e.target === picker) picker.close() })
        picker.load = load
      }
      picker.showModal()
      picker.load()
    }
    if (pickBtn) pickBtn.addEventListener('click', openPicker)

    if (staged) staged.addEventListener('click', (e) => {
      const b = e.target instanceof Element ? e.target.closest('[data-remove]') : null
      const chip = b ? b.closest('.achip') : null
      if (!chip || !chip.dataset.id) return
      fetch(attachUrl + '/' + chip.dataset.id + '/delete', { method: 'POST', headers: { 'X-CSRF': csrf, Accept: 'application/json' }, credentials: 'same-origin' }).catch(() => {})
      chip.remove()
      syncIds()
    })
    if (composer && attachUrl) {
      // collage d'images (captures d'ecran) dans la zone de texte
      composer.addEventListener('paste', (e) => {
        const fl = Array.from((e.clipboardData && e.clipboardData.files) || [])
        if (fl.length) { e.preventDefault(); addFiles(fl) }
      })
      // glisser-deposer de fichiers sur le volet (les chats glisses depuis la liste sont geres plus bas, par la page)
      let depth = 0
      const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')
      el.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); depth++; el.classList.add('dropping') } })
      el.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault() })
      el.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; el.classList.remove('dropping') } })
      el.addEventListener('drop', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; el.classList.remove('dropping'); addFiles(e.dataTransfer.files) })
    }

    // --- envoi sans rechargement (messages, arret) ---
    const grow = () => {
      if (!textarea) return
      textarea.style.height = 'auto'
      textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`
      textarea.style.overflowY = textarea.scrollHeight > 240 ? 'auto' : 'hidden'
    }
    if (composer) {
      // mode de l'agent : passer un chat deja commence en orchestrateur est definitif, on le confirme
      composer.addEventListener('change', (e) => {
        const sel = e.target
        if (!(sel instanceof HTMLSelectElement) || sel.name !== 'mode') return
        if (sel.value === 'orchestrateur' && sel.dataset.mode === 'executant' && sel.dataset.confirmOrch && !window.confirm(sel.dataset.confirmOrch)) sel.value = 'executant'
      })
      composer.addEventListener('submit', async (e) => {
        e.preventDefault()
        const submitter = e.submitter
        // (la propriete `formAction` d'un bouton sans attribut renvoie l'adresse de la PAGE, pas celle du formulaire : on lit l'attribut)
        const own = submitter && submitter.getAttribute('formaction')
        const url = own ? new URL(own, location.href).href : composer.action
        const stopping = /\/cancel$/.test(url)
        if (!stopping && textarea && !textarea.value.trim() && !stagedIds().length) return
        if (!stopping && uploading) { showError('Attends la fin du televersement des fichiers.'); return }
        showError('')
        const body = new URLSearchParams(new FormData(composer))
        try {
          const r = await fetch(url, { method: 'POST', body, headers: { Accept: 'application/json' }, credentials: 'same-origin' })
          const j = await r.json().catch(() => ({}))
          if (!r.ok) { showError(j.error || 'Envoi impossible.'); return }
          if (!stopping && textarea) { textarea.value = ''; grow() }
          if (!stopping && staged) { staged.textContent = ''; syncIds() }
          toBottom()
          poll()
        } catch { showError('Connexion impossible : reessaie.') }
      })

      // Entree envoie, Maj+Entree passe a la ligne (sauf pendant une composition IME)
      if (textarea) {
        textarea.addEventListener('input', grow)
        textarea.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.ctrlKey && !e.altKey) {
            e.preventDefault()
            if (textarea.value.trim() || stagedIds().length) composer.requestSubmit(composer.querySelector('button.send'))
          }
        })
      }
    }

    return {
      el, leaf, poll, showError, setTitle,
      focusInput: () => { if (textarea && !textarea.disabled) textarea.focus({ preventScroll: true }) },
      destroy: () => { destroyed = true; window.clearTimeout(timer); window.clearTimeout(waitTimer); if (ro) ro.disconnect() },
    }
  }

  // ==========================================================================================================================================
  // Volets vides (nouveau volet, chat ferme ou supprime)
  // ==========================================================================================================================================
  const CTL_HTML = '<button class="ghost icon" type="button" data-split="row" title="Diviser : un volet a droite" aria-label="Diviser : un volet a droite"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg></button><button class="ghost icon" type="button" data-split="col" title="Diviser : un volet en dessous" aria-label="Diviser : un volet en dessous"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/></svg></button><button class="ghost icon" type="button" data-close title="Fermer ce volet" aria-label="Fermer ce volet">×</button>'

  const mkSwitchBar = () => {
    const b = mk('button', 'switch-bar')
    b.type = 'button'
    b.dataset.switch = ''
    b.title = 'Changer de chat'
    b.setAttribute('aria-label', 'Changer de chat')
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg><span>Chercher un chat…</span>'
    return b
  }

  const emptyPane = (loading) => {
    const el = mk('section', 'chat-pane empty' + (loading ? ' loading' : ''))
    el.dataset.pending = 'false'
    const head = mk('header', 'chat-head')
    const ttl = mk('div', 'ttl')
    ttl.append(mk('h1', '', loading ? 'Chargement…' : 'Volet vide'))
    const tools = mk('div', 'tools')
    const tog = mk('button', 'ghost toggle-list', 'Chats')
    tog.type = 'button'
    tog.dataset.toggleList = ''
    const ctl = mk('div', 'pane-ctl')
    ctl.innerHTML = CTL_HTML
    tools.append(tog, ctl)
    head.append(ttl, mkSwitchBar(), tools)
    const body = mk('div', 'messages')
    const thread = mk('div', 'thread')
    const hello = mk('div', 'hello')
    if (!loading) {
      hello.append(mk('h2', '', 'Choisis un chat'), mk('p', '', 'Clique un chat dans la liste, ou glisse-le ici. Tu peux aussi en commencer un nouveau.'))
      hello.append(mk('div', 'recent'))
      const nb = mk('button', 'primary', '+ Nouveau chat')
      nb.type = 'button'
      nb.dataset.newChatPane = ''
      hello.append(nb)
    }
    thread.append(hello)
    body.append(thread)
    el.append(head, body)
    if (!loading) fillRecents(el)
    return el
  }

  // chats proposes dans un volet vide : les plus recents (l'ordre de la liste), ceux qui ne sont pas deja ouverts
  function fillRecents(el) {
    const box = el.querySelector('.recent')
    if (!box) return
    const open = new Set(leaves().map((l) => l.chat).filter(Boolean))
    box.textContent = ''
    let n = 0
    for (const li of list.querySelectorAll('.chat-item[data-chat]')) {
      const id = Number(li.dataset.chat)
      if (open.has(id) || n >= 5) continue
      const t = li.querySelector('.t')
      const b = mk('button', 'ghost', t ? t.textContent : 'Chat ' + id)
      b.type = 'button'
      b.dataset.openChat = String(id)
      box.append(b)
      n++
    }
  }
  const refillAllRecents = () => { for (const p of panes.values()) if (p.el.classList.contains('empty')) fillRecents(p.el) }

  // ==========================================================================================================================================
  // Arbre de volets
  // ==========================================================================================================================================
  let uidN = 0
  const newLeaf = (chat) => ({ t: 'leaf', uid: 'p' + (++uidN), chat: chat || null })
  let root = newLeaf(null)
  let focusUid = root.uid
  const panes = new Map() // uid de feuille -> volet

  const walk = (n, fn, parent) => { fn(n, parent || null); if (n.t === 'split') for (const k of n.kids) walk(k, fn, n) }
  const leaves = () => { const out = []; walk(root, (n) => { if (n.t === 'leaf') out.push(n) }); return out }
  const findLeaf = (uid) => leaves().find((l) => l.uid === uid)
  const parentOf = (node) => { let p = null; walk(root, (x, par) => { if (x === node) p = par }); return p }
  const focusedLeaf = () => findLeaf(focusUid) || leaves()[0]

  /** Divise `target` : le nouveau volet va apres (a droite / en dessous) ou avant lui. Une division de meme sens est elargie au lieu d'etre imbriquee. */
  const splitLeaf = (target, dir, chat, before) => {
    if (leaves().length >= MAX_PANES) return null
    const nl = newLeaf(chat)
    const par = parentOf(target)
    if (par && par.dir === dir) {
      const i = par.kids.indexOf(target)
      const w = par.ws[i]
      par.kids.splice(before ? i : i + 1, 0, nl)
      par.ws.splice(i, 1, w / 2, w / 2)
    } else {
      const sp = { t: 'split', dir, ws: [0.5, 0.5], kids: before ? [nl, target] : [target, nl] }
      if (!par) root = sp
      else par.kids[par.kids.indexOf(target)] = sp
    }
    return nl
  }

  /** Retire une feuille de l'arbre (jamais la derniere) : sa place revient a un voisin, une division reduite a un seul volet disparait. */
  const removeLeaf = (target) => {
    const par = parentOf(target)
    if (!par) return false
    const i = par.kids.indexOf(target)
    const w = par.ws[i]
    par.kids.splice(i, 1)
    par.ws.splice(i, 1)
    par.ws[Math.min(i, par.ws.length - 1)] += w
    if (par.kids.length === 1) {
      const only = par.kids[0]
      const gp = parentOf(par)
      if (!gp) root = only
      else {
        const k = gp.kids.indexOf(par)
        if (only.t === 'split' && only.dir === gp.dir) {
          const w0 = gp.ws[k]
          gp.kids.splice(k, 1, ...only.kids)
          gp.ws.splice(k, 1, ...only.ws.map((x) => x * w0))
        } else gp.kids[k] = only
      }
    }
    return true
  }

  // --- geometrie : rectangles en fractions (0..1) de la zone des volets ---
  const geometry = () => {
    const rects = new Map()
    const gutters = []
    const place = (n, x, y, w, h) => {
      if (n.t === 'leaf') { rects.set(n.uid, { x, y, w, h }); return }
      let pos = n.dir === 'row' ? x : y
      n.kids.forEach((k, i) => {
        const f = n.ws[i]
        if (n.dir === 'row') { place(k, pos, y, w * f, h); pos += w * f } else { place(k, x, pos, w, h * f); pos += h * f }
        if (i < n.kids.length - 1) gutters.push({ n, i, dir: n.dir, pos, x, y, w, h })
      })
    }
    place(root, 0, 0, 1, 1)
    return { rects, gutters }
  }
  const pct = (v) => (v * 100).toFixed(3) + '%'
  const gutEls = []

  function applyLayout() {
    const g = geometry()
    const narrow = isNarrow()
    const ls = leaves()
    panesEl.dataset.count = String(ls.length)
    for (const l of ls) {
      const p = panes.get(l.uid)
      if (!p) continue
      const r = narrow ? (l.uid === focusUid ? { x: 0, y: 0, w: 1, h: 1 } : null) : g.rects.get(l.uid)
      p.el.classList.toggle('is-hidden', !r)
      if (!r) continue
      const s = p.el.style
      s.left = pct(r.x); s.top = pct(r.y); s.width = pct(r.w); s.height = pct(r.h); s.right = 'auto'; s.bottom = 'auto'
    }
    const gs = narrow ? [] : g.gutters
    while (gutEls.length < gs.length) {
      const e = mk('div', 'gutter')
      e.setAttribute('role', 'separator')
      e.tabIndex = 0
      e.title = 'Tire pour redimensionner (double-clic : partager a parts egales)'
      panesEl.append(e)
      gutEls.push(e)
    }
    while (gutEls.length > gs.length) gutEls.pop().remove()
    gs.forEach((gd, i) => {
      const e = gutEls[i]
      e._g = gd
      e.className = 'gutter ' + gd.dir
      e.setAttribute('aria-orientation', gd.dir === 'row' ? 'vertical' : 'horizontal')
      e.setAttribute('aria-label', 'Redimensionner les volets')
      const s = e.style
      if (gd.dir === 'row') { s.left = `calc(${pct(gd.pos)} - 3px)`; s.top = pct(gd.y); s.height = pct(gd.h); s.width = '6px'; s.right = 'auto'; s.bottom = 'auto' }
      else { s.top = `calc(${pct(gd.pos)} - 3px)`; s.left = pct(gd.x); s.width = pct(gd.w); s.height = '6px'; s.right = 'auto'; s.bottom = 'auto' }
    })
  }

  // --- separations : glisser ou fleches du clavier ---
  const resizeGutter = (gd, a) => {
    const total = gd.n.ws[gd.i] + gd.n.ws[gd.i + 1]
    gd.n.ws[gd.i] = a
    gd.n.ws[gd.i + 1] = total - a
    applyLayout()
  }
  panesEl.addEventListener('pointerdown', (e) => {
    const el = e.target instanceof Element ? e.target.closest('.gutter') : null
    if (!el || !el._g || e.button !== 0) return
    e.preventDefault()
    const gd = el._g
    const px = gd.dir === 'row' ? panesEl.clientWidth * gd.w : panesEl.clientHeight * gd.h
    const start = gd.dir === 'row' ? e.clientX : e.clientY
    const a0 = gd.n.ws[gd.i]
    const sum = a0 + gd.n.ws[gd.i + 1]
    const minF = Math.min(0.45, MIN_PX / Math.max(px, 1))
    el.setPointerCapture(e.pointerId)
    app.classList.add('resizing')
    const move = (ev) => {
      const d = ((gd.dir === 'row' ? ev.clientX : ev.clientY) - start) / Math.max(px, 1)
      resizeGutter(gd, Math.max(minF, Math.min(sum - minF, a0 + d)))
    }
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      app.classList.remove('resizing')
      save()
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  })
  panesEl.addEventListener('dblclick', (e) => {
    const el = e.target instanceof Element ? e.target.closest('.gutter') : null
    if (!el || !el._g) return
    const gd = el._g
    resizeGutter(gd, (gd.n.ws[gd.i] + gd.n.ws[gd.i + 1]) / 2)
    save()
  })
  panesEl.addEventListener('keydown', (e) => {
    const el = e.target instanceof Element ? e.target.closest('.gutter') : null
    if (!el || !el._g) return
    const gd = el._g
    const less = gd.dir === 'row' ? 'ArrowLeft' : 'ArrowUp'
    const more = gd.dir === 'row' ? 'ArrowRight' : 'ArrowDown'
    if (e.key !== less && e.key !== more) return
    e.preventDefault()
    const sum = gd.n.ws[gd.i] + gd.n.ws[gd.i + 1]
    resizeGutter(gd, Math.max(0.1, Math.min(sum - 0.1, gd.n.ws[gd.i] + (e.key === more ? 0.03 : -0.03))))
    save()
  })

  // --- enregistrement de la disposition (par projet, dans ce navigateur) ---
  const serialize = (n) => (n.t === 'leaf' ? { t: 'leaf', uid: n.uid, chat: n.chat } : { t: 'split', dir: n.dir, ws: n.ws, kids: n.kids.map(serialize) })
  const save = () => store.set(layoutKey, JSON.stringify({ v: 1, root: serialize(root), focus: focusUid }))
  const revive = (o, depth, known) => {
    if (!o || typeof o !== 'object' || depth > 6) return null
    if (o.t === 'leaf') {
      const l = newLeaf(Number.isInteger(o.chat) && known.has(o.chat) ? o.chat : null)
      l.was = o.uid
      return l
    }
    if (o.t === 'split' && (o.dir === 'row' || o.dir === 'col') && Array.isArray(o.kids) && Array.isArray(o.ws) && o.kids.length >= 2 && o.kids.length === o.ws.length) {
      const kids = o.kids.map((k) => revive(k, depth + 1, known))
      const ws = o.ws.map(Number)
      if (kids.some((k) => !k) || ws.some((w) => !(w > 0))) return null
      const sum = ws.reduce((a, b) => a + b, 0)
      return { t: 'split', dir: o.dir, ws: ws.map((w) => w / sum), kids }
    }
    return null
  }

  // --- titre de la page et adresse : suivent le volet actif ---
  let unread = 0
  const pageTitle = () => {
    const p = panes.get(focusUid)
    const t = p && p.el.dataset.title
    return t ? `${t} · ${projectName}` : `Chats IA · ${projectName}`
  }
  function refreshTitle() { document.title = (unread ? `(${unread}) ` : '') + pageTitle() }
  const syncUrl = () => {
    const l = focusedLeaf()
    const url = l && l.chat ? `${base}/chats/${l.chat}` : `${base}/chats`
    try { if (location.pathname !== url) window.history.replaceState(null, '', url) } catch { /* adresse non modifiable */ }
  }

  function markSidebar() {
    const open = new Set(leaves().map((l) => l.chat).filter(Boolean))
    const fl = focusedLeaf()
    const fc = fl ? fl.chat : null
    for (const li of list.querySelectorAll('.chat-item[data-chat]')) {
      const id = Number(li.dataset.chat)
      li.classList.toggle('active', id === fc)
      li.classList.toggle('open', open.has(id) && id !== fc)
      const a = li.querySelector('a')
      if (a) { if (id === fc) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current') }
    }
  }

  function focusLeaf(l, opts) {
    focusUid = l.uid
    for (const [uid, p] of panes) p.el.classList.toggle('focused', uid === l.uid)
    if (isNarrow()) applyLayout()
    markSidebar()
    syncUrl()
    refreshTitle()
    save()
    if (opts && opts.input) { const p = panes.get(l.uid); if (p) p.focusInput() }
  }

  // --- monter / demonter un volet ---
  async function mountLeaf(leaf, adopt) {
    const seq = (leaf.seq = (leaf.seq || 0) + 1)
    const install = (el) => {
      const old = panes.get(leaf.uid) // lu au dernier moment : un volet « Chargement… » a pu etre pose entre-temps
      el.dataset.leaf = leaf.uid
      if (el.parentNode !== panesEl) panesEl.append(el)
      el.classList.toggle('focused', leaf.uid === focusUid)
      const p = createPane(el, leaf)
      panes.set(leaf.uid, p)
      if (old && old.el !== el) { old.destroy(); old.el.remove() }
      applyLayout()
      return p
    }
    if (adopt) { install(adopt); return }
    if (!leaf.chat) { install(emptyPane(false)); return }
    if (!panes.has(leaf.uid)) install(emptyPane(true)) // le temps de charger : un volet « Chargement… » occupe deja sa place
    let html = null
    try {
      const r = await fetch(`${base}/chats/${leaf.chat}/pane`, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (r.status === 401 || r.redirected) { location.reload(); return }
      if (r.ok) html = (await r.json()).html
    } catch { /* hors ligne : le volet devient vide */ }
    if (leaf.seq !== seq || !leaves().includes(leaf)) return // une demande plus recente (ou la fermeture du volet) a pris le relais
    if (!html) { leaf.chat = null; install(emptyPane(false)); return }
    const tmp = document.createElement('div')
    tmp.innerHTML = html
    const el = tmp.firstElementChild
    if (el) install(el)
  }

  /** Detruit le volet d'une feuille (sans toucher a l'arbre). */
  function dropPane(uid) {
    const p = panes.get(uid)
    if (!p) return
    p.destroy()
    p.el.remove()
    panes.delete(uid)
  }

  async function chatGone(leaf) {
    if (!leaves().includes(leaf)) return
    leaf.chat = null
    await mountLeaf(leaf)
    markSidebar(); syncUrl(); save()
    refreshSidebar()
  }

  async function openChat(chatId) {
    const other = leaves().find((l) => l.chat === chatId)
    if (other) { focusLeaf(other, { input: true }); return }
    const target = focusedLeaf()
    target.chat = chatId
    await mountLeaf(target)
    focusLeaf(target, { input: true })
  }

  async function newChat(params) {
    const r = await postParams(`${base}/chats`, params || {})
    if (!r.ok || !r.j.id) { notify(r.error || 'Creation impossible.'); return }
    await refreshSidebar()
    await openChat(r.j.id)
    app.classList.remove('show-list')
  }

  async function splitFocused(leaf, dir) {
    const nl = splitLeaf(leaf, dir, null, false)
    if (!nl) { notify(`${MAX_PANES} volets au maximum.`); return }
    await mountLeaf(nl)
    focusLeaf(nl)
  }

  function closeLeaf(leaf) {
    if (!removeLeaf(leaf)) { // dernier volet : il se vide au lieu de disparaitre
      leaf.chat = null
      mountLeaf(leaf).then(() => { markSidebar(); syncUrl(); save() })
      return
    }
    dropPane(leaf.uid)
    const next = findLeaf(focusUid) || leaves()[0]
    applyLayout()
    focusLeaf(next)
    refillAllRecents()
  }

  // --- changer de chat depuis la barre d'un volet : recherche + chats les plus recents (20 au plus) ---
  const fmtDate = (ms) => {
    const d = new Date(ms)
    return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
  }
  function closeSwitcher(pane) { const s = pane && pane.querySelector('.switcher'); if (s) s.remove() }
  function pickChat(leaf, id) {
    const p = panes.get(leaf.uid)
    if (p) closeSwitcher(p.el)
    if (leaf.chat === id) return
    const other = leaves().find((l) => l !== leaf && l.chat === id)
    if (other) { focusLeaf(other, { input: true }); return }
    leaf.chat = id
    focusUid = leaf.uid
    mountLeaf(leaf).then(() => focusLeaf(leaf, { input: true }))
  }
  function openSwitcher(leaf) {
    const p = panes.get(leaf.uid)
    if (!p || p.el.querySelector('.switcher')) return
    const pane = p.el
    const ov = mk('div', 'switcher')
    const box = mk('div', 'switcher-box')
    const input = mk('input')
    input.type = 'search'; input.placeholder = 'Rechercher un chat (titre ou contenu)…'; input.autocomplete = 'off'; input.maxLength = 80
    input.setAttribute('aria-label', 'Rechercher un chat')
    const ul = mk('ul', 'switcher-list')
    const hint = mk('p', 'switcher-hint')
    box.append(input, ul, hint)
    ov.append(box)
    pane.append(ov)
    let items = []
    let sel = 0
    let seq = 0
    let timer = 0
    let limit = 20
    const render = () => {
      ul.textContent = ''
      const openElsewhere = new Set(leaves().filter((l) => l !== leaf).map((l) => l.chat).filter(Boolean))
      items.forEach((it, i) => {
        const li = mk('li')
        const b = mk('button', 'switcher-item' + (i === sel ? ' sel' : '') + (it.id === leaf.chat ? ' current' : ''))
        b.type = 'button'
        b.dataset.pick = String(it.id)
        b.append(mk('span', 't', it.title))
        const meta = [it.folder, fmtDate(it.created_at)].filter(Boolean).join(' · ')
        b.append(mk('span', 's', (it.id === leaf.chat ? 'Affiche ici · ' : openElsewhere.has(it.id) ? 'Deja ouvert · ' : '') + meta))
        li.append(b)
        ul.append(li)
      })
      hint.textContent = items.length === 0 ? 'Aucun chat ne correspond.' : items.length >= limit ? `Les ${limit} plus recents : precise ta recherche pour en voir d'autres.` : ''
      const cur = ul.querySelector('.sel')
      if (cur) cur.scrollIntoView({ block: 'nearest' })
    }
    const load = async () => {
      const my = ++seq
      try {
        const r = await fetch(`${base}/chats/search?q=${encodeURIComponent(input.value.trim())}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
        if (r.status === 401 || r.redirected) { location.reload(); return }
        if (!r.ok) return
        const j = await r.json()
        if (my !== seq || !ov.isConnected) return
        items = j.chats || []; limit = j.limit || 20; sel = 0
        render()
      } catch { /* hors ligne : la liste reste telle quelle */ }
    }
    input.addEventListener('input', () => { window.clearTimeout(timer); timer = window.setTimeout(load, 150) })
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeSwitcher(pane); const b = pane.querySelector('[data-switch]'); if (b) b.focus(); return }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (items.length) { sel = (sel + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length; render() } return }
      if (e.key === 'Enter') { e.preventDefault(); if (items[sel]) pickChat(leaf, items[sel].id) }
    })
    ul.addEventListener('click', (e) => { const b = e.target instanceof Element ? e.target.closest('[data-pick]') : null; if (b) pickChat(leaf, Number(b.dataset.pick)) })
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) closeSwitcher(pane) })
    input.focus()
    load()
  }

  // --- « Merger dans main » : apercu (commits, fichiers, blocages), case « Squash » cochee par defaut, puis fusion par GitHub ---
  const SYNC_PROMPT = "Synchronise ta branche avec la branche principale (outil project, action sync_main), resous les conflits eventuels, verifie que tout compile toujours, puis commite."
  const SYNC_3D_PROMPT = "Recupere la 3D de DEVELOP dans ta branche RoGit : pour chaque emplacement concerne, test_place(action=\"rogit_status\") puis test_place(action=\"rogit_merge\") (main -> ta branche), sans place de test reservee pour cet emplacement, et resous les conflits eventuels."
  let mergeDlg = null
  let mergeSeq = 0 // l'apercu demande en dernier : la reponse d'un apercu precedent (autre chat) est ignoree
  const mergeDialog = () => {
    if (mergeDlg) return mergeDlg
    mergeDlg = mk('dialog', 'merge-modal')
    mergeDlg.setAttribute('aria-labelledby', 'merge-title')
    const close = mk('button', 'ghost modal-close', '×')
    close.type = 'button'
    close.setAttribute('aria-label', 'Fermer')
    close.addEventListener('click', () => mergeDlg.close())
    mergeDlg.append(close, mk('div', 'modal-content'))
    mergeDlg.addEventListener('mousedown', (e) => { if (e.target === mergeDlg) mergeDlg.close() })
    document.body.append(mergeDlg)
    return mergeDlg
  }
  async function openMerge(leaf) {
    const pane = panes.get(leaf.uid)
    if (!pane) return
    const chatBase = pane.el.dataset.base
    const seq = ++mergeSeq
    const dlg = mergeDialog()
    const box = dlg.querySelector('.modal-content')
    box.textContent = ''
    box.append(mk('h2', '', 'Merger dans main'), mk('p', 'muted', 'Lecture du code (GitHub) et de la 3D (RoGit)…'))
    box.firstChild.id = 'merge-title'
    if (!dlg.open) dlg.showModal()
    let p
    try {
      const r = await fetch(chatBase + '/merge', { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      p = await r.json()
      if (!r.ok) throw new Error(p.error || '')
      if (seq !== mergeSeq) return
    } catch (e) { if (seq !== mergeSeq) return; box.lastChild.textContent = 'Apercu impossible' + (e && e.message ? ' : ' + e.message : '.'); return }
    renderMerge(leaf, pane, chatBase, box, p)
  }
  function renderMerge(leaf, pane, chatBase, box, p) {
    const base = p.base || 'main'
    const t3 = p.threeD || { active: false, slots: [], blockers: [], behindBlocker: false, branch: '' }
    const has3d = t3.slots.length > 0
    box.textContent = ''
    const h = mk('h2', '', 'Merger dans ' + base)
    h.id = 'merge-title'
    box.append(h)
    if (p.place) box.append(mk('p', p.place.uncommitted ? 'alert warn' : 'muted small', p.place.uncommitted ? `La derniere 3D de la place de test « ${p.place.label} » n'a pas pu etre commitee dans RoGit : la place restera au chat apres la fusion.` : `La place de test « ${p.place.label} » sera liberee apres la fusion. La 3D fusionnee est celle de RoGit : ce qui a ete change a la main sur la place n'en fait pas partie.`))
    // une case par partie : cochee s'il y a quelque chose a fusionner, sinon decochee et grisee
    const part = (title, available, emptyNote) => {
      const sec = mk('section', 'merge-part' + (available ? '' : ' empty'))
      const label = mk('label', 'merge-check')
      const box_ = mk('input')
      box_.type = 'checkbox'
      box_.checked = available
      box_.disabled = !available
      label.append(box_, mk('strong', '', title))
      sec.append(label)
      if (!available) sec.append(mk('p', 'muted small', emptyNote))
      return { sec, input: box_ }
    }
    const list = (title, items, open, render) => {
      const d = mk('details', 'merge-list')
      d.open = open
      d.append(mk('summary', '', `${title} (${items.length})`))
      const ul = mk('ul')
      for (const it of items) { const li = mk('li'); render(li, it); ul.append(li) }
      d.append(ul)
      return d
    }

    // --- code (branche git, pull request GitHub) ---
    const codeNote = p.codeChanges ? '' : (p.blockers[0] || `La branche n'apporte aucun changement de code a ${base}.`)
    const code = part('Merge code changes', !!p.codeChanges, codeNote)
    const codeBlock = mk('div', 'merge-detail')
    if (p.codeChanges) {
      const lead = mk('p', 'muted')
      lead.append(mk('code', '', p.branch), document.createTextNode(` → ${base} : ${p.ahead} commit${p.ahead > 1 ? 's' : ''}, ${p.files.length} fichier${p.files.length > 1 ? 's' : ''}`))
      codeBlock.append(lead)
      for (const w of p.warnings) codeBlock.append(mk('p', 'alert warn', w))
      if (p.commits.length) codeBlock.append(list('Commits', p.commits, p.commits.length <= 8, (li, c) => li.append(mk('code', '', c.sha.slice(0, 7)), document.createTextNode(' ' + c.message.split('\n')[0]))))
      if (p.files.length) {
        const tag = { added: 'ajoute', removed: 'supprime', modified: 'modifie', renamed: 'renomme' }
        codeBlock.append(list('Fichiers', p.files, p.files.length <= 12, (li, f) => li.append(mk('code', '', f.name), mk('span', 'muted small', ` ${tag[f.status] || f.status} · +${f.additions} −${f.deletions}`))))
      }
      const label = mk('label', 'merge-squash')
      const squash = mk('input')
      squash.type = 'checkbox'
      squash.checked = true
      label.append(squash, mk('span', '', 'Squash'), mk('span', 'muted small', ' (un seul commit dans ' + base + ' ; decoche pour garder chaque commit de la branche)'))
      codeBlock.append(label)
      code.squash = squash
      code.sec.append(codeBlock)
    }
    box.append(code.sec)

    // --- 3D (branche RoGit du chat -> main, par emplacement) ---
    const note3d = !t3.active ? "RoGit n'est actif pour aucun emplacement de ce projet (page du projet)." : t3.blockers[0] && !has3d ? t3.blockers[0] : "La branche RoGit du chat n'apporte aucune 3D a DEVELOP."
    const d3 = part('Merge 3D changes', has3d, note3d)
    if (has3d) {
      const blk = mk('div', 'merge-detail')
      for (const s of t3.slots) {
        const lead = mk('p', 'muted')
        lead.append(mk('code', '', t3.branch), document.createTextNode(` → main${s.slot ? ' (' + s.slot + ')' : ''} : ${s.ahead} commit${s.ahead > 1 ? 's' : ''}, ${s.diff}`))
        blk.append(lead)
        if (s.commits.length) blk.append(list('Commits RoGit' + (s.slot ? ' · ' + s.slot : ''), s.commits, s.commits.length <= 6, (li, c) => li.append(mk('code', '', c.commit.slice(0, 8)), document.createTextNode(' ' + c.message.split('\n')[0]))))
      }
      d3.sec.append(blk)
    }
    box.append(d3.sec)

    const alerts = mk('div', 'merge-alerts')
    const err = mk('p', 'alert error')
    err.hidden = true
    err.setAttribute('role', 'alert')
    const go = mk('button', 'primary', 'Merger dans ' + base)
    go.type = 'button'
    const cancel = mk('button', 'ghost', 'Annuler')
    cancel.type = 'button'
    cancel.addEventListener('click', () => mergeDlg.close())
    const sync = mk('button', '', "Demander a l'IA de se synchroniser")
    sync.type = 'button'
    const buttons = mk('div', 'merge-buttons')
    buttons.append(sync, cancel, go)
    const actions = mk('div', 'merge-actions')
    actions.append(buttons)
    box.append(alerts, err, actions)

    // blocages des parties cochees seulement ; le bouton de synchronisation demande a l'IA ce qui manque (code et/ou 3D)
    const refresh = () => {
      alerts.textContent = ''
      const blockers = [...(code.input.checked ? p.blockers : []), ...(d3.input.checked ? t3.blockers : [])]
      for (const b of blockers) { const a = mk('p', 'alert error', b); a.setAttribute('role', 'alert'); alerts.append(a) }
      if (code.squash) code.squash.disabled = !code.input.checked
      go.disabled = blockers.length > 0 || (!code.input.checked && !d3.input.checked) || (code.input.checked && !p.headSha)
      sync.hidden = !((code.input.checked && p.behindBlocker) || (d3.input.checked && t3.behindBlocker))
    }
    code.input.addEventListener('change', refresh)
    d3.input.addEventListener('change', refresh)
    refresh()

    sync.addEventListener('click', async () => {
      sync.disabled = true
      const parts = []
      if (code.input.checked && p.behindBlocker) parts.push(SYNC_PROMPT)
      if (d3.input.checked && t3.behindBlocker) parts.push(SYNC_3D_PROMPT)
      const sel = (n) => { const x = pane.el.querySelector(`.composer select[name="${n}"]`); return x ? x.value : '' }
      const r = await postParams(chatBase + '/messages', { prompt: parts.join('\n'), provider: sel('provider'), model: sel('model'), effort: sel('effort') })
      if (!r.ok) { err.textContent = r.error; err.hidden = false; sync.disabled = false; return }
      mergeDlg.close()
      pane.poll()
    })

    go.addEventListener('click', async () => {
      go.disabled = true
      go.textContent = 'Fusion en cours…'
      err.hidden = true
      const params = { code: code.input.checked ? '1' : '0', threeD: d3.input.checked ? '1' : '0' }
      if (code.input.checked) Object.assign(params, { sha: p.headSha, squash: code.squash && code.squash.checked ? '1' : '0' })
      const r = await postParams(chatBase + '/merge', params)
      if (!r.ok) {
        err.textContent = r.error
        err.hidden = false
        go.textContent = 'Merger dans ' + base
        go.disabled = false
        return
      }
      box.textContent = ''
      const done = mk('h2', '', 'Fusion terminee')
      done.id = 'merge-title'
      box.append(done)
      if (r.j.code) {
        const ok = mk('p', 'alert ok')
        const link = mk('a', '', 'PR #' + r.j.pr.number)
        link.href = r.j.pr.url
        link.target = '_blank'
        link.rel = 'noopener'
        ok.append(document.createTextNode(`Code : ${r.j.branch} est dans ${base} (${r.j.method === 'squash' ? 'squash' : 'merge commit'}) : `), link)
        box.append(ok)
      }
      if (r.j.threeD) for (const s of r.j.threeD.slots) box.append(mk('p', 'alert ok', `3D${s.slot ? ' de ' + s.slot : ''} : fusionnee dans main RoGit (commit ${s.commit.slice(0, 8)} · ${s.text}).`))
      if (r.j.threeDError) { const a = mk('p', 'alert error', 'Le code est fusionne, mais pas la 3D : ' + r.j.threeDError); a.setAttribute('role', 'alert'); box.append(a) }
      if (r.j.place) {
        box.append(mk('p', 'muted small', `Place de test « ${r.j.place.label} » ${r.j.place.released ? 'liberee' : 'gardee par le chat'}.`))
      }
      if (r.j.build) {
        const b = mk('p', 'muted small', `Construction de DEVELOP lancee (${r.j.build.slots.join(', ')}) : le code de ${base} et la 3D de RoGit main seront publies sur DEVELOP. `)
        const jl = mk('a', '', 'Tache n°' + r.j.build.jobId)
        jl.href = '/jobs/' + r.j.build.jobId
        b.append(jl)
        box.append(b)
      }
      if (r.j.code && r.j.method === 'squash') box.append(mk('p', 'muted small', "La prochaine modification demandee a l'IA partira d'une nouvelle branche, a jour avec " + base + '.'))
      pane.poll()
      refreshSidebar()
    })
  }

  // --- clics dans la zone des volets : diviser, fermer, choisir un chat dans un volet vide ---
  const leafOf =(node) => { const pe = node instanceof Element ? node.closest('.chat-pane') : null; return pe ? findLeaf(pe.dataset.leaf) : null }
  panesEl.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null
    if (!t) return
    const sw = t.closest('[data-switch]')
    if (sw) { const l = leafOf(sw); if (l) openSwitcher(l); return }
    const merge = t.closest('[data-merge]')
    if (merge) { const l = leafOf(merge); if (l) openMerge(l); return }
    const split = t.closest('[data-split]')
    if (split) { const l = leafOf(split); if (l) splitFocused(l, split.dataset.split); return }
    if (t.closest('[data-close]')) { const l = leafOf(t); if (l) closeLeaf(l); return }
    const open = t.closest('[data-open-chat]')
    if (open) { const l = leafOf(open); if (l) { l.chat = Number(open.dataset.openChat); focusUid = l.uid; mountLeaf(l).then(() => focusLeaf(l, { input: true })) } return }
    if (t.closest('[data-new-chat-pane]')) { const l = leafOf(t); if (l) focusLeaf(l); newChat(); return }
  })
  // le volet touche devient le volet actif
  const activate = (e) => { const l = leafOf(e.target); if (l && l.uid !== focusUid) focusLeaf(l) }
  panesEl.addEventListener('pointerdown', activate, true)
  panesEl.addEventListener('focusin', activate)

  // --- formulaires des volets : renommer, ranger, supprimer, creer le premier chat (sans recharger la page) ---
  function fillFolderSelect(details) {
    const sel = details.querySelector('select[data-folders]')
    const pane = details.closest('.chat-pane')
    if (!sel || !pane) return
    const li = list.querySelector(`.chat-item[data-chat="${pane.dataset.chat}"]`)
    const current = li && li.closest('.folder') ? li.closest('.folder').dataset.folder : ''
    sel.textContent = ''
    const none = mk('option', '', 'Aucun (a la racine)')
    none.value = ''
    sel.append(none)
    for (const f of list.querySelectorAll('.folder[data-folder]')) {
      const o = mk('option', '', f.querySelector('.fname') ? f.querySelector('.fname').textContent : 'Dossier')
      o.value = f.dataset.folder
      sel.append(o)
    }
    sel.value = current || ''
  }
  panesEl.addEventListener('submit', async (e) => {
    const f = e.target
    if (!(f instanceof HTMLFormElement)) return
    if (f.hasAttribute('data-new-chat')) { e.preventDefault(); const l = leafOf(f); if (l) focusLeaf(l); newChat(); return }
    const act = f.dataset.act
    if (!act) return
    e.preventDefault()
    const leaf = leafOf(f)
    const pane = leaf ? panes.get(leaf.uid) : null
    if (!leaf || !pane) return
    if (f.dataset.confirm && !window.confirm(f.dataset.confirm)) return
    const r = await postForm(f)
    if (!r.ok) { pane.showError(r.error); return }
    const d = f.closest('details')
    if (d) d.removeAttribute('open')
    if (act === 'delete') { leaf.chat = null; await mountLeaf(leaf); markSidebar(); syncUrl(); save() }
    else if (act === 'rename') pane.setTitle(r.j.title)
    else if (act === 'mode-choice') await mountLeaf(leaf) // le mode (pastille, liste du composeur) change et la reponse est lancee
    else if (act === 'develop') {
      // changement DEVELOP valide : on demande aussitot a l'IA de l'appliquer (si elle est occupee, l'utilisateur le lui redemandera)
      if (r.j.prompt) {
        const sel = (n) => { const x = pane.el.querySelector(`.composer select[name="${n}"]`); return x ? x.value : '' }
        const chatUrl = f.action.replace(/\/develop\/\d+$/, '')
        const m = await postParams(chatUrl + '/messages', { prompt: r.j.prompt, provider: sel('provider'), model: sel('model'), effort: sel('effort') })
        if (!m.ok) pane.showError('Changement valide, mais ' + m.error + " Demande a l'IA de l'appliquer (develop_apply) quand elle aura fini.")
      }
      pane.poll()
    }
    refreshSidebar()
  })

  // ==========================================================================================================================================
  // Glisser un chat de la liste : vers un volet (au centre : l'y ouvrir ; sur un bord : diviser) ou vers un dossier
  // ==========================================================================================================================================
  let dragChat = null
  let hint = null
  const hideHint = () => { if (hint) hint.hidden = true }
  const zoneOf = (r, x, y) => {
    const fx = (x - r.left) / r.width
    const fy = (y - r.top) / r.height
    if (fx < 0.25) return 'left'
    if (fx > 0.75) return 'right'
    if (fy < 0.25) return 'top'
    if (fy > 0.75) return 'bottom'
    return 'center'
  }
  const showHint = (pe, zone) => {
    if (!hint) { hint = mk('div', 'drop-hint'); panesEl.append(hint) }
    const pr = panesEl.getBoundingClientRect()
    const r = pe.getBoundingClientRect()
    let x = r.left - pr.left, y = r.top - pr.top, w = r.width, h = r.height
    if (zone === 'left') w = r.width / 2
    else if (zone === 'right') { x += r.width / 2; w = r.width / 2 }
    else if (zone === 'top') h = r.height / 2
    else if (zone === 'bottom') { y += r.height / 2; h = r.height / 2 }
    const s = hint.style
    s.left = x + 'px'; s.top = y + 'px'; s.width = w + 'px'; s.height = h + 'px'
    hint.hidden = false
  }
  const dropZone = (e, pe) => {
    const z = zoneOf(pe.getBoundingClientRect(), e.clientX, e.clientY)
    return z !== 'center' && leaves().length >= MAX_PANES && !leaves().some((l) => l.chat === dragChat) ? 'center' : z
  }

  list.addEventListener('dragstart', (e) => {
    const li = e.target instanceof Element ? e.target.closest('.chat-item[data-chat]') : null
    if (!li) return
    dragChat = Number(li.dataset.chat)
    e.dataTransfer.setData(CHAT_MIME, String(dragChat))
    e.dataTransfer.setData('text/plain', li.querySelector('.t') ? li.querySelector('.t').textContent : '')
    e.dataTransfer.effectAllowed = 'move'
    app.classList.add('dragging-chat') // les apercus d'interface (iframes) ne doivent pas avaler le survol
  })
  list.addEventListener('dragend', () => { dragChat = null; app.classList.remove('dragging-chat'); hideHint(); clearFolderOver() })

  panesEl.addEventListener('dragover', (e) => {
    if (dragChat === null) return
    const pe = e.target instanceof Element ? e.target.closest('.chat-pane') : null
    if (!pe) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    showHint(pe, dropZone(e, pe))
  })
  panesEl.addEventListener('dragleave', (e) => { if (dragChat !== null && !panesEl.contains(e.relatedTarget)) hideHint() })
  panesEl.addEventListener('drop', async (e) => {
    if (dragChat === null) return
    const pe = e.target instanceof Element ? e.target.closest('.chat-pane') : null
    const target = pe ? findLeaf(pe.dataset.leaf) : null
    if (!pe || !target) return
    e.preventDefault()
    const zone = dropZone(e, pe)
    const id = dragChat
    dragChat = null
    app.classList.remove('dragging-chat')
    hideHint()
    const existing = leaves().find((l) => l.chat === id)
    if (zone === 'center' || existing === target) {
      if (existing) { focusLeaf(existing, { input: true }); return }
      target.chat = id
      await mountLeaf(target)
      focusLeaf(target, { input: true })
      return
    }
    if (existing) { removeLeaf(existing); dropPane(existing.uid) } // le chat deja ouvert ailleurs est deplace, pas duplique
    const nl = splitLeaf(target, zone === 'left' || zone === 'right' ? 'row' : 'col', id, zone === 'left' || zone === 'top')
    if (!nl) return
    await mountLeaf(nl)
    focusLeaf(nl, { input: true })
    refillAllRecents()
  })

  // dossiers : cibles de depot dans la liste
  const clearFolderOver = () => { for (const z of list.querySelectorAll('.drop-over')) z.classList.remove('drop-over') }
  list.addEventListener('dragover', (e) => {
    if (dragChat === null) return
    const z = e.target instanceof Element ? e.target.closest('[data-drop-folder]') : null
    if (!z) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (!z.classList.contains('drop-over')) { clearFolderOver(); z.classList.add('drop-over') }
  })
  list.addEventListener('dragleave', (e) => { if (!list.contains(e.relatedTarget)) clearFolderOver() })
  list.addEventListener('drop', async (e) => {
    if (dragChat === null) return
    const z = e.target instanceof Element ? e.target.closest('[data-drop-folder]') : null
    if (!z) return
    e.preventDefault()
    const id = dragChat
    dragChat = null
    app.classList.remove('dragging-chat')
    clearFolderOver()
    const li = list.querySelector(`.chat-item[data-chat="${id}"]`)
    const from = li && li.closest('.folder') ? li.closest('.folder').dataset.folder : ''
    if (from === z.dataset.dropFolder) return
    const r = await postParams(`${base}/chats/${id}/move`, { folder: z.dataset.dropFolder })
    if (!r.ok) notify(r.error)
    refreshSidebar()
  })

  // ==========================================================================================================================================
  // La liste de gauche : mise a jour en direct, dossiers, ouverture d'un chat dans le volet actif
  // ==========================================================================================================================================
  let folds = new Set()
  try { folds = new Set(JSON.parse(store.get(foldKey) || '[]').map(String)) } catch { /* illisible */ }
  const applyFolds = () => {
    for (const s of list.querySelectorAll('.folder[data-folder]')) {
      const c = folds.has(s.dataset.folder)
      s.classList.toggle('collapsed', c)
      const b = s.querySelector('[data-fold]')
      if (b) b.setAttribute('aria-expanded', String(!c))
    }
  }

  list.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null
    if (!t) return
    const fold = t.closest('[data-fold]')
    if (fold) {
      const id = fold.closest('.folder').dataset.folder
      if (folds.has(id)) folds.delete(id); else folds.add(id)
      store.set(foldKey, JSON.stringify([...folds]))
      applyFolds()
      return
    }
    const a = t.closest('.chat-item a')
    if (a && e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      const li = a.closest('.chat-item')
      e.preventDefault()
      app.classList.remove('show-list')
      openChat(Number(li.dataset.chat))
    }
  })
  list.addEventListener('submit', async (e) => {
    const f = e.target
    if (!(f instanceof HTMLFormElement) || !f.hasAttribute('data-sb')) return
    e.preventDefault()
    if (f.dataset.confirm && !window.confirm(f.dataset.confirm)) return
    if (f.hasAttribute('data-new-chat')) {
      const folder = f.querySelector('input[name="folder"]')
      newChat(folder ? { folder: folder.value } : {})
      return
    }
    const r = await postForm(f)
    if (!r.ok) { notify(r.error); return }
    const d = f.closest('details')
    if (d) d.removeAttribute('open')
    f.reset()
    refreshSidebar()
  })
  // liste des chats repliable (grands ecrans) : l'etat est retenu
  const listKey = 'rpm.chats.list'
  const collapseBtn = app.querySelector('[data-collapse-list]')
  const setCollapsed = (on) => {
    app.classList.toggle('list-collapsed', on)
    if (collapseBtn) {
      collapseBtn.setAttribute('aria-expanded', on ? 'false' : 'true')
      const t = on ? 'Afficher la liste des chats' : 'Replier la liste des chats'
      collapseBtn.title = t; collapseBtn.setAttribute('aria-label', t)
    }
  }
  if (collapseBtn) {
    collapseBtn.addEventListener('click', () => { const on = !app.classList.contains('list-collapsed'); store.set(listKey, on ? '1' : '0'); setCollapsed(on) })
    if (store.get(listKey) === '1') setCollapsed(true)
  }
  // bouton « Chats » des petits ecrans (present dans chaque volet, y compris ceux ajoutes apres coup)
  app.addEventListener('click', (e) => { if (e.target instanceof Element && e.target.closest('[data-toggle-list]')) app.classList.toggle('show-list') })

  // On ne remplace pas la liste pendant qu'on y tape ou qu'un menu y est ouvert (la saisie serait perdue).
  const editing = () => {
    const a = document.activeElement
    return (list.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) || !!list.querySelector('details[open]') || dragChat !== null
  }
  let lastList = list.innerHTML
  let sbTimer = 0
  let sbInflight = false
  async function refreshSidebar() {
    window.clearTimeout(sbTimer)
    if (sbInflight) { sbTimer = window.setTimeout(refreshSidebar, 400); return }
    sbInflight = true
    let next = 5000
    try {
      const r = await fetch(`${base}/chats/sidebar`, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (r.status === 401 || r.status === 302 || r.redirected) { location.reload(); return }
      if (r.ok) {
        const j = await r.json()
        unread = j.unread || 0
        if (j.list !== lastList && !editing()) {
          list.innerHTML = j.list
          lastList = j.list
          applyFolds()
          markSidebar()
          refillAllRecents()
        }
        refreshTitle()
        next = j.busy ? 2500 : 6000
      } else next = 8000
    } catch { next = 8000 } finally { sbInflight = false }
    sbTimer = window.setTimeout(refreshSidebar, document.hidden ? 15000 : next)
  }
  document.addEventListener('ai-account-changed', () => { for (const p of panes.values()) p.poll() }) // compte change (app.js) : jauges a jour tout de suite
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshSidebar(); for (const p of panes.values()) p.poll() } })

  // ==========================================================================================================================================
  // Demarrage : disposition enregistree + chat de l'adresse
  // ==========================================================================================================================================
  const known = new Set(Array.from(list.querySelectorAll('.chat-item[data-chat]')).map((li) => Number(li.dataset.chat)))
  const urlChat = Number(app.dataset.chat) || null
  const serverPane = panesEl.querySelector('.chat-pane')
  let saved = null
  try { saved = JSON.parse(store.get(layoutKey) || 'null') } catch { /* illisible */ }
  const revived = saved ? revive(saved.root, 0, known) : null
  if (revived) root = revived
  if (leaves().length > MAX_PANES) root = newLeaf(null)
  // un meme chat ne s'ouvre qu'une fois
  const seen = new Set()
  for (const l of leaves()) { if (l.chat && seen.has(l.chat)) l.chat = null; else if (l.chat) seen.add(l.chat) }
  const savedFocus = leaves().find((l) => saved && l.was === saved.focus) || leaves()[0]
  let target = savedFocus
  if (urlChat) {
    target = leaves().find((l) => l.chat === urlChat)
    if (!target) {
      target = leaves().find((l) => !l.chat) || savedFocus // le chat de l'adresse prend un volet vide, sinon la place du volet actif
      target.chat = urlChat
    }
  }
  focusUid = target.uid
  if (serverPane && !(urlChat && serverPane.dataset.chat === String(urlChat))) serverPane.remove() // volet de repli (sans JavaScript) : remplace par les volets reconstruits
  const adopt = serverPane && serverPane.parentNode === panesEl ? serverPane : null
  applyLayout()
  for (const l of leaves()) mountLeaf(l, l === target ? adopt : undefined)
  focusLeaf(target)
  applyFolds()
  markSidebar()
  window.matchMedia('(max-width: 900px)').addEventListener('change', applyLayout)
  sbTimer = window.setTimeout(refreshSidebar, 3000)
})()

// Pages ```rpm-page de l'IA : chacune vit dans un cadre isole (origine opaque) et signale seulement sa hauteur ; le cadre s'y ajuste (60 a 1 200 px).
// Le message n'est cru que s'il vient de la fenetre d'un de ces cadres, et seule une hauteur numerique en est lue.
window.addEventListener('message', (e) => {
  const d = e.data
  if (!d || d.rpmPage !== 1 || typeof d.h !== 'number' || !Number.isFinite(d.h)) return
  for (const f of document.querySelectorAll('iframe[data-page-embed]')) {
    if (f.contentWindow !== e.source) continue
    f.style.height = `${Math.max(60, Math.min(1200, Math.round(d.h)))}px`
    break
  }
})
