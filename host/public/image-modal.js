// Images generees par l'IA dans le chat : agrandissement (fenetre), ajout a la bibliotheque d'images, validation comme image de reference.
// Amelioration progressive : aucun gestionnaire en ligne (CSP stricte), tout passe par des attributs data-gen-*.
(() => {
  const app = document.getElementById('chat-app') // le jeton CSRF vient de la page : plusieurs volets (donc plusieurs zones de saisie) peuvent coexister
  const csrf = app ? app.dataset.csrf || '' : ''
  let dialog = null
  let current = null // identifiant de l'image affichee en grand

  const mk = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x }
  const cards = (id) => Array.from(document.querySelectorAll('.gen-card[data-gen="' + id + '"]'))

  const post = async (id, action, extra) => {
    const body = new URLSearchParams({ csrf, ...(extra || {}) })
    const r = await fetch('/generated/' + id + '/' + action, { method: 'POST', body, headers: { Accept: 'application/json' }, credentials: 'same-origin' })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'Action impossible.')
    return j
  }

  // Met a jour la carte du fil (le prochain affichage du serveur donnera le meme resultat)
  const refreshCard = (id, j) => {
    for (const card of cards(id)) {
      const state = card.querySelector('[data-gen-state]')
      if (state) { state.textContent = j.in_library ? '✓ Dans ta bibliotheque' : j.approved ? '✓ Validee comme reference' : ''; state.classList.toggle('ok', !!j.in_library) }
      const add = card.querySelector('[data-gen-add]')
      if (add) { add.disabled = !!j.in_library; add.textContent = j.in_library ? 'Dans la bibliotheque' : 'Ajouter a la bibliotheque' }
      const ap = card.querySelector('[data-gen-approve]')
      if (ap) { ap.disabled = !!j.in_library; ap.dataset.approved = j.approved ? '1' : '0'; ap.textContent = j.approved ? 'Retirer la validation' : 'Valider comme reference' }
    }
    if (dialog && dialog.open && current === id) fill(id)
  }

  const fill = (id) => {
    const card = cards(id)[0]
    const content = dialog.querySelector('.modal-content')
    content.textContent = ''
    const prompt = card ? (card.querySelector('.gen-prompt') || {}).title || '' : ''
    const img = mk('img', 'gen-big')
    img.src = '/generated/' + id + '/file'
    img.alt = prompt || 'Image generee'
    const inLib = card && card.querySelector('[data-gen-add]') ? card.querySelector('[data-gen-add]').disabled : false
    const approved = card && card.querySelector('[data-gen-approve]') ? card.querySelector('[data-gen-approve]').dataset.approved === '1' : false
    const bar = mk('div', 'gen-bar')
    const add = mk('button', 'primary', inLib ? '✓ Dans ta bibliotheque' : 'Ajouter a la bibliotheque')
    add.type = 'button'; add.disabled = inLib; add.dataset.genAdd = id
    const ap = mk('button', 'ghost', approved ? 'Retirer la validation' : 'Valider comme reference')
    ap.type = 'button'; ap.disabled = inLib; ap.dataset.genApprove = id; ap.dataset.approved = approved ? '1' : '0'
    const open = mk('a', 'small', 'Ouvrir l\'image dans un onglet ↗')
    open.href = '/generated/' + id + '/file'; open.target = '_blank'; open.rel = 'noopener noreferrer'
    const msg = mk('span', 'gen-msg small')
    msg.setAttribute('role', 'status')
    bar.append(add, ap, open, msg)
    content.append(img)
    if (prompt) content.append(mk('p', 'gen-big-prompt small muted', prompt))
    content.append(bar)
  }

  const ensureDialog = () => {
    if (dialog) return dialog
    dialog = document.createElement('dialog')
    dialog.id = 'gen-modal'
    dialog.setAttribute('aria-label', 'Image generee')
    dialog.innerHTML = '<button type="button" class="modal-close" aria-label="Fermer">×</button><div class="modal-content"></div>'
    document.body.append(dialog)
    dialog.querySelector('.modal-close').addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close() })
    dialog.addEventListener('close', () => { current = null; dialog.querySelector('.modal-content').textContent = '' })
    return dialog
  }

  const say = (el, text) => {
    const box = el.closest('dialog') ? el.closest('dialog').querySelector('.gen-msg') : el.closest('.gen-card') && el.closest('.gen-card').querySelector('[data-gen-state]')
    if (box) { box.textContent = text }
  }

  document.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null
    if (!t) return
    const open = t.closest('[data-gen-open]')
    if (open) { e.preventDefault(); current = open.dataset.genOpen; ensureDialog(); fill(current); if (!dialog.open) dialog.showModal(); return }
    const add = t.closest('[data-gen-add]')
    const ap = t.closest('[data-gen-approve]')
    const btn = add || ap
    if (!btn || btn.disabled) return
    const id = btn.dataset.genAdd || btn.dataset.genApprove
    btn.disabled = true
    try {
      const j = add ? await post(id, 'add') : await post(id, 'approve', { approved: btn.dataset.approved === '1' ? '0' : '1' })
      refreshCard(id, j)
      say(btn, add ? 'Ajoutee a ta bibliotheque (en attente de tri).' : j.approved ? 'Validee : l\'IA peut s\'en servir comme reference.' : 'Validation retiree.')
    } catch (err) {
      btn.disabled = false
      say(btn, err instanceof Error ? err.message : 'Action impossible.')
    }
  })
})()
