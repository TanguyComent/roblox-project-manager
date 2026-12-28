// Filtrage en cascade des formulaires de projet : compte Roblox -> groupe -> places.
// Amelioration progressive : sans ce script tout reste affiche, et le serveur verifie de toute facon la coherence.
(() => {
  const setVisible = (option, visible) => {
    option.hidden = !visible
    option.disabled = !visible
  }

  for (const form of document.querySelectorAll('form[data-cascade]')) {
    const account = form.querySelector('select[name="robloxAccountId"]')
    const group = form.querySelector('select[name="groupId"]')
    const placeSelects = form.querySelectorAll('select[data-place-select]')

    const refresh = () => {
      const accountId = account ? account.value : ''

      // groupes : seulement ceux du compte choisi (« aucun groupe » reste toujours possible)
      if (group) {
        for (const option of group.options) {
          setVisible(option, option.value === '' || !option.dataset.account || option.dataset.account === accountId)
        }
        if (group.selectedOptions[0] && group.selectedOptions[0].disabled) group.value = ''
      }

      // places : seulement celles du compte ET du groupe choisis (sans groupe : les experiences personnelles)
      const owner = group && group.value ? `group:${group.value}` : 'user'
      for (const select of placeSelects) {
        for (const option of select.options) {
          if (option.value === '') { setVisible(option, true); continue }
          const okAccount = !option.dataset.account || option.dataset.account === accountId
          const okOwner = !option.dataset.owner || option.dataset.owner === owner
          setVisible(option, okAccount && okOwner)
        }
        for (const optgroup of select.querySelectorAll('optgroup')) {
          optgroup.hidden = ![...optgroup.children].some((o) => !o.hidden)
        }
        if (select.selectedOptions[0] && select.selectedOptions[0].disabled) select.value = ''
      }
    }

    if (account) account.addEventListener('change', refresh)
    if (group) group.addEventListener('change', refresh)
    refresh()
  }
})()

// « Publish last saved », « Liberer » une place de test : confirmation, puis le bouton reste grise pendant l'envoi (data-busy : texte affiche pendant ce temps).
document.addEventListener('submit', (e) => {
  const form = e.target
  if (!(form instanceof HTMLFormElement) || !form.dataset.publishConfirm) return
  if (!window.confirm(form.dataset.publishConfirm)) { e.preventDefault(); return }
  const button = form.querySelector('button[type="submit"]')
  if (button) setTimeout(() => { button.disabled = true; button.textContent = form.dataset.busy || 'Publication…' })
})

// Emplacements du jeu : tant qu'une tache git (creation / suppression dans le depot) est en cours, la page se recharge toute seule (data-refresh = secondes),
// sauf si l'utilisateur est en train de remplir un formulaire.
;(() => {
  const el = document.querySelector('[data-refresh]')
  const seconds = el ? Number(el.dataset.refresh) : 0
  if (!seconds || seconds < 2) return
  setTimeout(function again() {
    const typing = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && document.activeElement.value
    if (typing) { setTimeout(again, seconds * 1000); return }
    location.replace(location.pathname + location.hash)
  }, seconds * 1000)
})()

// Onglet Experiences : un clic sur une place ouvre la modale d'association a un emplacement (une seule modale par page, remplie selon la place).
;(() => {
  const dialog = document.getElementById('place-modal')
  if (!dialog || typeof dialog.showModal !== 'function') return
  const form = dialog.querySelector('form')
  const field = (name) => dialog.querySelector(`[data-field="${name}"]`)
  document.addEventListener('click', (e) => {
    const chip = e.target instanceof Element ? e.target.closest('[data-place-modal]') : null
    if (!chip) return
    form.setAttribute('action', chip.dataset.action)
    field('name').textContent = chip.dataset.placeName || 'Place'
    field('experience').textContent = chip.dataset.experience || ''
    const link = field('link')
    link.textContent = chip.dataset.placeId
    link.href = `https://www.roblox.com/games/${chip.dataset.placeId}`
    field('start').hidden = !('start' in chip.dataset)
    const select = form.querySelector('select[name="slot"]')
    if (select) select.value = chip.dataset.slot || ''
    dialog.showModal()
    if (select) select.focus()
  })
  for (const b of dialog.querySelectorAll('[data-close]')) b.addEventListener('click', () => dialog.close())
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close() }) // clic sur le fond
})()

// Listes liees IA -> modele -> effort (composeur d'un chat, « Default model » de la page Compte) : memes listes que le Host, dans data-catalog.
// Ecoute sur le document : la page des chats ajoute et remplace ses composeurs. Revenir a une IA retrouve ce qu'on y avait choisi.
;(() => {
  const states = new WeakMap() // formulaire -> { ai, chosen }
  const fill = (select, choices, wanted) => {
    select.replaceChildren(...choices.map((x) => new Option(x.label, x.value)))
    select.value = choices.some((x) => x.value === wanted) ? wanted : ''
  }
  document.addEventListener('change', (e) => {
    const select = e.target
    if (!(select instanceof HTMLSelectElement) || !select.form || (select.name !== 'provider' && select.name !== 'model')) return
    const pick = (name) => select.form.querySelector(`select[name="${name}"]`)
    const provider = pick('provider')
    if (!provider || !provider.dataset.catalog) return
    const catalog = JSON.parse(provider.dataset.catalog)
    const model = pick('model')
    const effort = pick('effort')
    const fillEfforts = (wanted) => fill(effort, catalog[provider.value].find((m) => m.value === model.value).efforts, wanted)
    if (select === model) return fillEfforts(effort.value)
    // l'IA d'avant : celle du dernier changement, sinon celle que la page a affichee
    const state = states.get(select.form) ?? { ai: [...provider.options].find((o) => o.defaultSelected)?.value ?? provider.options[0].value, chosen: {} }
    states.set(select.form, state)
    state.chosen[state.ai] = { model: model.value, effort: effort.value }
    state.ai = provider.value
    const before = state.chosen[state.ai] ?? { model: '', effort: '' }
    fill(model, catalog[state.ai], before.model)
    fillEfforts(before.effort)
  })
})()

// Comptes IA. En bas d'un chat : seul le compte de l'IA choisie est visible, et en changer vaut pour ce chat seulement. Page Compte : la carte se met a jour toute seule
// tant qu'une verification ou une connexion est en cours.
;(() => {
  const baseOf = (el) => el.closest('.chat-pane').dataset.base // adresse du chat
  const show = (form) => {
    const provider = form && form.querySelector('select[name="provider"]')
    const box = form && form.querySelector('[data-ai-accounts]')
    if (provider && box) for (const x of box.querySelectorAll('[data-ai-for]')) x.hidden = x.dataset.aiFor !== provider.value
  }
  document.addEventListener('ai-accounts', (e) => show(e.target.closest('form'))) // chat.js vient de remplacer le contenu
  document.addEventListener('change', async (e) => {
    const select = e.target
    if (!(select instanceof HTMLSelectElement) || !select.form) return
    if (select.name === 'provider') return show(select.form)
    const provider = select.dataset.aiAccount
    if (!provider) return
    const before = [...select.options].find((o) => o.defaultSelected)?.value ?? ''
    select.disabled = true
    try {
      const body = new URLSearchParams({ csrf: select.form.querySelector('input[name="csrf"]').value, provider, id: select.value })
      const r = await fetch(`${baseOf(select)}/account`, { method: 'POST', headers: { Accept: 'application/json' }, credentials: 'same-origin', body })
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Changement impossible.')
      for (const o of select.options) o.defaultSelected = o.value === select.value
      select.setCustomValidity('')
      select.blur() // chat.js ne remplace pas la liste tant qu'elle a le focus
      document.dispatchEvent(new Event('ai-account-changed'))
    } catch (err) {
      select.value = before
      select.setCustomValidity(err.message)
    }
    select.disabled = false
    select.reportValidity()
    select.setCustomValidity('')
  })

  // La jauge d'un chat ouvre la modale des comptes. Ses formulaires (Utiliser, Actualiser, Connecter) partent sans quitter la page.
  let dialog = null
  let box = null
  let origin = null // formulaire du chat d'ou vient le clic
  let source = '' // contenu de la modale, pour ce chat
  let timer = 0
  const make = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e }
  const showError = (message) => { box.querySelector('.ai-modal-error').replaceChildren(...(message ? [make('p', 'alert error', message)] : [])) }
  const load = async () => {
    window.clearTimeout(timer)
    const wanted = source
    const list = box.querySelector('.ai-modal-list')
    try {
      const r = await fetch(source, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (r.redirected || r.status === 401) return location.reload()
      if (!r.ok) throw new Error()
      const j = await r.json()
      if (wanted !== source) return // la modale a ete rouverte depuis un autre chat
      if (j.html !== list.dataset.last && !(list.contains(document.activeElement) && document.activeElement instanceof HTMLSelectElement)) {
        const hadFocus = list.contains(document.activeElement)
        list.innerHTML = j.html
        list.dataset.last = j.html
        if (hadFocus) box.focus() // le bouton utilise vient d'etre remplace
      }
      // une verification ou une connexion en cours : on suit de pres ; sinon les pourcentages bougent avec les reponses
      if (dialog.open) timer = window.setTimeout(load, j.busy ? 1500 : 10_000)
    } catch {
      if (!list.dataset.last) list.replaceChildren(make('p', 'muted', 'Chargement impossible, nouvel essai…'))
      if (dialog.open) timer = window.setTimeout(load, 4000)
    }
  }
  const build = () => {
    dialog = make('dialog', 'merge-modal ai-modal', '')
    dialog.setAttribute('aria-labelledby', 'ai-modal-title')
    const close = make('button', 'ghost modal-close', '×')
    close.type = 'button'
    close.setAttribute('aria-label', 'Fermer')
    close.addEventListener('click', () => dialog.close())
    box = make('div', 'modal-content', '')
    box.tabIndex = -1
    const title = make('h2', '', 'Comptes IA')
    title.id = 'ai-modal-title'
    const manage = make('a', '', 'Changer le compte par defaut, ajouter ou gerer les comptes')
    manage.href = '/account#ai-accounts'
    const foot = make('p', 'small ai-modal-foot', '')
    foot.append(manage)
    box.append(title, make('p', 'muted small', 'Le compte choisi ici sert a ce chat seulement, des le prochain message. Une reponse en cours garde le sien.'), make('div', 'ai-modal-error', ''), make('div', 'ai-modal-list', ''), foot)
    dialog.append(close, box)
    dialog.addEventListener('mousedown', (e) => { if (e.target === dialog) dialog.close() }) // clic sur le fond
    dialog.addEventListener('close', () => {
      window.clearTimeout(timer)
      const gauge = origin && origin.querySelector('[data-ai-for]:not([hidden]) [data-ai-modal]') // la jauge a pu etre remplacee entre-temps
      if (gauge) gauge.focus()
    })
    dialog.addEventListener('submit', async (e) => {
      e.preventDefault()
      const form = e.target
      const button = e.submitter
      const body = new URLSearchParams(new FormData(form))
      if (button) button.disabled = true
      showError('')
      try {
        const r = await fetch(form.getAttribute('action'), { method: 'POST', headers: { Accept: 'application/json' }, credentials: 'same-origin', body })
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Action impossible.')
        document.dispatchEvent(new Event('ai-account-changed'))
      } catch (err) { showError(err instanceof TypeError ? 'Host injoignable, reessaie.' : err.message) }
      if (button) button.disabled = false
      await load()
    })
    document.body.append(dialog)
  }
  document.addEventListener('click', (e) => {
    const gauge = e.target instanceof Element ? e.target.closest('[data-ai-modal]') : null
    if (!gauge) return
    if (!dialog) build()
    origin = gauge.closest('form')
    source = `${baseOf(gauge)}/accounts?ai=${encodeURIComponent(gauge.dataset.aiModal)}`
    const list = box.querySelector('.ai-modal-list')
    delete list.dataset.last
    list.replaceChildren(make('p', 'muted', 'Chargement…'))
    showError('')
    dialog.showModal()
    box.focus()
    load()
  })

  const card = document.querySelector('[data-ai-live]')
  if (!card) return
  let last = ''
  const poll = async () => {
    try {
      const r = await fetch(card.dataset.aiLive, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (r.redirected || r.status === 401) return location.reload()
      if (r.ok) {
        const j = await r.json()
        // ne rien remplacer sous les doigts de l'utilisateur (formulaire ouvert)
        if (j.html !== last && !card.querySelector('details[open]')) { card.innerHTML = j.html; last = j.html }
        card.dataset.busy = String(j.busy)
      }
    } catch { /* reseau : nouvel essai */ }
    if (card.dataset.busy === 'true') window.setTimeout(poll, 1500)
  }
  if (card.dataset.busy === 'true') window.setTimeout(poll, 800)
})()
