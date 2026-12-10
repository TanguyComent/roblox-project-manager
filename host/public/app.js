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
