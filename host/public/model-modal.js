// Fenetre d'un modele 3D, partagee par la page « Modeles 3D » (clic sur une vignette) et le chat (bouton « Agrandir » sous un modele) :
// visionneuse agrandie avec les animations, informations, ajout a la bibliotheque, modification, suppression.
(() => {
  const isLibraryPage = !!document.getElementById('models')
  let dialog = null
  let changed = false

  const ensureDialog = () => {
    if (dialog) return dialog
    dialog = document.createElement('dialog')
    dialog.id = 'lib-modal'
    dialog.className = 'big'
    dialog.setAttribute('aria-labelledby', 'lib-modal-title')
    dialog.innerHTML = '<button type="button" class="modal-close" aria-label="Fermer">×</button><div class="modal-content"></div>'
    document.body.append(dialog)
    dialog.querySelector('.modal-close').addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close() })
    // fermer vide le contenu : la visionneuse (WebGL) s'arrete
    dialog.addEventListener('close', () => { dialog.querySelector('.modal-content').textContent = ''; if (changed && isLibraryPage) location.reload() })
    dialog.addEventListener('submit', onSubmit)
    return dialog
  }

  const inlineBlock = (id) => document.querySelector('.model-block[data-mid="' + id + '"]')

  async function onSubmit(e) {
    const f = e.target
    if (!(f instanceof HTMLFormElement)) return
    const kind = f.classList.contains('modal-edit') ? 'edit' : f.classList.contains('modal-delete') ? 'delete' : f.classList.contains('modal-add') ? 'add' : null
    if (!kind) return
    e.preventDefault()
    const id = /\/models\/([0-9a-f]{32})\//.exec(f.getAttribute('action') || '')?.[1]
    if (kind === 'delete' && !confirm('Supprimer ce modele ? Cette action est definitive.')) return
    const btn = f.querySelector('button[type=submit]')
    btn.disabled = true
    try {
      const r = await fetch(f.getAttribute('action'), { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, credentials: 'same-origin', body: new URLSearchParams(new FormData(f)) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        btn.disabled = false
        let p = f.querySelector('.alert')
        if (!p) { p = document.createElement('p'); p.className = 'alert error'; p.setAttribute('role', 'alert'); f.prepend(p) }
        p.textContent = j.error || 'Operation impossible.'
        return
      }
      changed = true
      const block = id ? inlineBlock(id) : null
      if (kind === 'delete') {
        if (block) block.innerHTML = '<p class="muted small">Modele supprime.</p>'
        dialog.close()
        return
      }
      if (kind === 'add' && block) {
        const st = block.querySelector('.model-state')
        if (st) { st.textContent = '✓ Dans ta bibliotheque'; st.classList.remove('draft'); st.classList.add('ok') }
      }
      if (id) await showInfo(id)
    } catch { btn.disabled = false }
  }

  async function showInfo(id) {
    const box = ensureDialog().querySelector('.modal-content')
    try {
      const r = await fetch('/models/' + id + '/info', { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (r.status === 401 || r.redirected) { location.reload(); return }
      const j = await r.json()
      if (!r.ok) { box.textContent = j.error || 'Modele introuvable.'; return }
      box.innerHTML = j.html
    } catch { box.textContent = 'Connexion impossible : reessaie.' }
  }

  function open(id) {
    if (typeof HTMLDialogElement === 'undefined') return false
    const d = ensureDialog()
    d.querySelector('.modal-content').textContent = 'Chargement…'
    if (!d.open) d.showModal()
    showInfo(id)
    return true
  }

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    const t = e.target instanceof Element ? e.target : null
    if (!t) return
    const expand = t.closest('[data-model-expand]')
    if (expand) { e.preventDefault(); open(expand.getAttribute('data-model-expand')); return }
    const a = t.closest('a.lib-thumb')
    const id = a && /\/models\/([0-9a-f]{32})\/file$/.exec(a.getAttribute('href') || '')?.[1]
    if (id && open(id)) e.preventDefault()
  })
})()
