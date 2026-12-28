// Fenetre d'un modele 3D, partagee par la page « Modeles 3D » (clic sur une vignette) et le chat (bouton « Agrandir » sous un modele) :
// visionneuse agrandie avec les animations, informations, ajout a la bibliotheque, import sur Roblox (maillage, puis l'animation JOUEE), modification, suppression.
(() => {
  const isLibraryPage = !!document.getElementById('models')
  let dialog = null
  let changed = false
  let currentAnim = null // animation jouee dans la visionneuse (null : pas encore connue, '' : pose de depart)
  let pollTimer = null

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
    dialog.addEventListener('close', () => { stopPolling(); currentAnim = null; dialog.querySelector('.modal-content').textContent = ''; if (changed && isLibraryPage) location.reload() })
    dialog.addEventListener('submit', onSubmit)
    return dialog
  }

  const inlineBlock = (id) => document.querySelector('.model-block[data-mid="' + id + '"]')
  const stopPolling = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null } }

  // --- import sur Roblox : le bouton d'animation suit l'animation jouee dans la visionneuse ---
  function syncAnimButton() {
    const box = dialog && dialog.querySelector('.rbx-anim')
    if (!box) return
    let list = []
    try { list = JSON.parse(box.getAttribute('data-anims') || '[]') } catch { list = [] }
    const btn = box.querySelector('.rbx-anim-btn')
    const state = box.querySelector('.rbx-anim-state')
    const label = box.querySelector('.rbx-anim-name')
    const e = currentAnim === null ? list[0] : list.find((a) => a.name === currentAnim)
    state.textContent = ''
    btn.hidden = false
    btn.value = ''
    if (!e) { label.textContent = 'Animation'; btn.disabled = true; btn.textContent = "Choisis une animation dans la visionneuse"; return }
    label.textContent = 'Animation « ' + e.name + ' »'
    if (!e.has) { btn.disabled = true; btn.textContent = 'Pas de fichier pour Roblox'; return }
    if (e.status === 'published' && e.reference) {
      btn.hidden = true
      const code = document.createElement('code')
      code.textContent = e.reference
      const copy = document.createElement('button')
      copy.type = 'button'; copy.className = 'ghost'; copy.setAttribute('data-copy', e.reference); copy.textContent = 'Copier'
      state.append('✓ Importee : ', code, ' ', copy)
      return
    }
    if (e.status === 'publishing') { btn.disabled = true; btn.textContent = 'Import en cours…'; return }
    if (e.status === 'failed' && e.error) state.textContent = 'Echec : ' + e.error + ' '
    btn.disabled = false
    btn.value = e.name
    btn.textContent = e.status === 'failed' ? 'Reessayer' : "Importer « " + e.name + " » sur Roblox"
  }

  async function refreshRbx(id) {
    const r = await fetch('/models/' + id + '/info', { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
    if (!r.ok || !dialog || !dialog.open) return
    const j = await r.json()
    const doc = new DOMParser().parseFromString(j.html, 'text/html')
    const fresh = doc.querySelector('.rbx-import')
    const old = dialog.querySelector('.rbx-import')
    if (fresh && old) { old.replaceWith(document.importNode(fresh, true)); syncAnimButton() }
    const freshTex = doc.querySelector('.tex-box')
    const oldTex = dialog.querySelector('.tex-box')
    if (freshTex && oldTex) oldTex.replaceWith(document.importNode(freshTex, true))
    return /rbx-state wait/.test((fresh ? fresh.innerHTML : '') + (freshTex ? freshTex.innerHTML : ''))
  }

  function poll(id) {
    stopPolling()
    let tries = 0
    pollTimer = setInterval(async () => {
      tries++
      let waiting = false
      try { waiting = await refreshRbx(id) } catch { /* reessaie */ }
      if (!waiting || tries >= 20) stopPolling()
    }, 4000)
  }

  async function onSubmit(e) {
    const f = e.target
    if (!(f instanceof HTMLFormElement)) return
    const kind = f.classList.contains('modal-edit') ? 'edit' : f.classList.contains('modal-delete') ? 'delete' : f.classList.contains('modal-add') ? 'add' : f.classList.contains('modal-rbx') ? 'rbx' : f.classList.contains('modal-meshy') ? 'meshy' : f.classList.contains('modal-restore') ? 'restore' : f.classList.contains('modal-merge') ? 'merge' : null
    if (!kind) return
    e.preventDefault()
    const id = /\/models\/([0-9a-f]{32})\//.exec(f.getAttribute('action') || '')?.[1]
    if (kind === 'delete' && !confirm(f.dataset.confirm || 'Supprimer ce modele ? Cette action est definitive.')) return
    const btn = e.submitter instanceof HTMLButtonElement ? e.submitter : f.querySelector('button[type=submit]')
    const body = new URLSearchParams(new FormData(f, e.submitter instanceof HTMLButtonElement ? e.submitter : undefined)) // avant de desactiver le bouton : un bouton desactive n'est pas envoye
    btn.disabled = true
    const msg = f.querySelector('.rbx-msg')
    if (kind === 'rbx' && msg) msg.textContent = 'Envoi a Roblox…'
    try {
      const r = await fetch(f.getAttribute('action'), { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, credentials: 'same-origin', body })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        btn.disabled = false
        if (kind === 'rbx' && msg) { msg.textContent = j.error || 'Import impossible.'; return }
        let p = f.querySelector('.alert')
        if (!p) { p = document.createElement('p'); p.className = 'alert error'; p.setAttribute('role', 'alert'); f.prepend(p) }
        p.textContent = j.error || 'Operation impossible.'
        return
      }
      changed = true
      if (kind === 'rbx') {
        const results = Array.isArray(j.results) ? j.results : []
        const waiting = results.some((x) => x.status === 'publishing')
        const bad = results.find((x) => x.status === 'failed')
        await refreshRbx(id)
        const m2 = dialog.querySelector('.rbx-msg')
        if (m2) m2.textContent = bad ? 'Echec : ' + (bad.error || 'erreur') : waiting ? 'Envoye : Roblox examine le fichier, la fenetre se met a jour toute seule.' : 'Importe sur Roblox.'
        if (waiting) poll(id)
        return
      }
      const block = id ? inlineBlock(id) : null
      if (kind === 'restore' || kind === 'merge') {
        // le bloc du chat montre desormais le modele lui-meme : sa visionneuse est rechargee
        for (const b of kind === 'merge' && block ? [block] : document.querySelectorAll('.model-block[data-mid="' + j.id + '"]')) {
          b.setAttribute('data-mid', j.id)
          b.querySelectorAll('[data-model-expand]').forEach((x) => x.setAttribute('data-model-expand', j.id))
          const st = b.querySelector('.model-state')
          if (st && kind === 'merge') { st.textContent = '✓ Dans ta bibliotheque'; st.classList.remove('draft'); st.classList.add('ok') }
          const fr = b.querySelector('iframe')
          if (fr) fr.src = '/models/' + j.id + '/embed'
        }
        await showInfo(j.id)
        return
      }
      if (kind === 'delete') {
        if (block) block.innerHTML = '<p class="muted small">Modele supprime.</p>'
        dialog.close()
        return
      }
      if (kind === 'meshy' && block) {
        const st = block.querySelector('.meshy-state')
        const ok = body.get('approved') !== '0'
        if (st) { st.textContent = ok ? '✓ Maillage valide' : 'Meshy : maillage a valider'; st.classList.toggle('ok', ok); st.classList.toggle('accent', !ok) }
      }
      // une modification validee s'applique au modele de la bibliotheque : la fenetre montre ensuite celui-ci (j.id)
      const shown = kind === 'add' && typeof j.id === 'string' && /^[0-9a-f]{32}$/.test(j.id) ? j.id : id
      if (kind === 'add' && block) {
        const st = block.querySelector('.model-state')
        if (st) { st.textContent = shown !== id ? '✓ Modification validee' : '✓ Dans ta bibliotheque'; st.classList.remove('draft'); st.classList.add('ok') }
        if (shown !== id) { block.setAttribute('data-mid', shown); block.querySelectorAll('[data-model-expand]').forEach((b) => b.setAttribute('data-model-expand', shown)) }
      }
      if (shown) await showInfo(shown)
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
      syncAnimButton()
      if (/rbx-state wait/.test(j.html)) poll(id)
    } catch { box.textContent = 'Connexion impossible : reessaie.' }
  }

  function open(id) {
    if (typeof HTMLDialogElement === 'undefined') return false
    const d = ensureDialog()
    stopPolling()
    currentAnim = null
    d.querySelector('.modal-content').textContent = 'Chargement…'
    if (!d.open) d.showModal()
    showInfo(id)
    return true
  }

  // la visionneuse (cadre du meme site) annonce l'animation qu'elle joue
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== 'rpm-model-anim' || typeof e.data.name !== 'string') return
    currentAnim = e.data.name
    syncAnimButton()
  })

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    const t = e.target instanceof Element ? e.target : null
    if (!t) return
    const copy = t.closest('[data-copy]')
    if (copy && dialog && dialog.contains(copy)) {
      const v = copy.getAttribute('data-copy') || ''
      if (navigator.clipboard) navigator.clipboard.writeText(v).then(() => { copy.textContent = 'Copie' }).catch(() => {})
      return
    }
    // suppression d'une variante de texture : la fenetre est rechargee (visionneuse comprise : sa liste de textures change)
    const del = t.closest('[data-texdel]')
    if (del && dialog && dialog.contains(del)) {
      e.preventDefault()
      const url = del.getAttribute('data-texdel') || ''
      const mid = /\/models\/([0-9a-f]{32})\//.exec(url)?.[1]
      if (!mid || !confirm('Supprimer la texture « ' + (del.getAttribute('data-name') || '') + ' » ? Une texture deja importee sur Roblox y reste.')) return
      const form = del.closest('form')
      const csrf = form ? new FormData(form).get('csrf') : ''
      del.disabled = true
      fetch(url, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, credentials: 'same-origin', body: new URLSearchParams({ csrf: String(csrf || '') }) })
        .then((r) => { if (r.ok) { changed = true; showInfo(mid) } else del.disabled = false })
        .catch(() => { del.disabled = false })
      return
    }
    const expand = t.closest('[data-model-expand]')
    if (expand) { e.preventDefault(); open(expand.getAttribute('data-model-expand')); return }
    const a = t.closest('a.lib-thumb')
    const id = a && /\/models\/([0-9a-f]{32})\/file$/.exec(a.getAttribute('href') || '')?.[1]
    if (id && open(id)) e.preventDefault()
  })
})()
