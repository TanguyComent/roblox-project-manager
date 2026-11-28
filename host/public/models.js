// Page « Modeles 3D » : depot de fichiers .glb (bouton, glisser-deposer) et fenetre d'un modele (visionneuse 3D, informations, modification, suppression).
// Sans ce script, la page reste consultable : un clic sur une vignette telecharge le fichier .glb.
(() => {
  const root = document.getElementById('models')
  if (!root) return
  const csrf = root.dataset.csrf
  const errorBox = document.getElementById('models-error')
  const input = document.getElementById('models-input')
  const addBtn = document.getElementById('models-add')
  const drop = document.getElementById('models-drop')

  const showError = (msg) => {
    errorBox.textContent = ''
    if (!msg) return
    const p = document.createElement('p')
    p.className = 'alert error'
    p.setAttribute('role', 'alert')
    p.textContent = msg
    errorBox.append(p)
  }

  // --- depot ---
  let uploading = 0
  let uploaded = 0
  const upload = (file) => new Promise((resolve) => {
    uploading++
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/models/upload')
    xhr.setRequestHeader('X-CSRF', csrf)
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'modele.glb'))
    const done = (err) => {
      uploading--
      if (err) showError(`${file.name || 'modele'} : ${err}`); else uploaded++
      addBtn.textContent = uploading ? `Envoi… (${uploading})` : 'Ajouter un modele (.glb)'
      resolve()
    }
    xhr.onerror = () => done('connexion impossible.')
    xhr.onload = () => {
      let j = {}
      try { j = JSON.parse(xhr.responseText) } catch { /* pas du JSON */ }
      if (xhr.status === 200 && j.id) done(null); else done(j.error || (xhr.status === 413 ? 'trop gros.' : 'envoi impossible.'))
    }
    addBtn.textContent = `Envoi… (${uploading})`
    xhr.send(file)
  })
  const addFiles = async (files) => {
    showError('')
    uploaded = 0
    for (const f of Array.from(files)) {
      if (!/\.glb$/i.test(f.name || '')) { showError(`${f.name || 'fichier'} : seuls les fichiers .glb sont acceptes.`); continue }
      await upload(f)
    }
    if (uploaded) location.reload()
  }
  addBtn.addEventListener('click', () => input.click())
  input.addEventListener('change', () => { const fl = Array.from(input.files || []); input.value = ''; addFiles(fl) })
  let depth = 0
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')
  document.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); depth++; drop.hidden = false } })
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault() })
  document.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; drop.hidden = true } })
  document.addEventListener('drop', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; drop.hidden = true; addFiles(e.dataTransfer.files) })

  // --- fenetre d'un modele ---
  let dialog = null
  let changed = false
  const ensureDialog = () => {
    if (dialog) return dialog
    dialog = document.createElement('dialog')
    dialog.id = 'lib-modal'
    dialog.setAttribute('aria-labelledby', 'lib-modal-title')
    dialog.innerHTML = '<button type="button" class="modal-close" aria-label="Fermer">×</button><div class="modal-content"></div>'
    document.body.append(dialog)
    dialog.querySelector('.modal-close').addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close() })
    dialog.addEventListener('close', () => { dialog.querySelector('.modal-content').textContent = ''; if (changed) location.reload() }) // vide le contenu : arrete la visionneuse
    dialog.addEventListener('submit', async (e) => {
      const f = e.target
      if (!(f instanceof HTMLFormElement) || !(f.classList.contains('modal-edit') || f.classList.contains('modal-delete'))) return
      e.preventDefault()
      const id = /\/models\/([0-9a-f]{32})\//.exec(f.getAttribute('action') || '')?.[1]
      const del = f.classList.contains('modal-delete')
      if (del && !confirm('Supprimer ce modele de ta bibliotheque ? Cette action est definitive.')) return
      const btn = f.querySelector('button[type=submit]')
      btn.disabled = true
      try {
        const r = await fetch(f.getAttribute('action'), { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, credentials: 'same-origin', body: new URLSearchParams(new FormData(f)) })
        const j = await r.json().catch(() => ({}))
        if (!r.ok) { btn.disabled = false; let p = f.querySelector('.alert'); if (!p) { p = document.createElement('p'); p.className = 'alert error'; p.setAttribute('role', 'alert'); f.prepend(p) } p.textContent = j.error || 'Operation impossible.'; return }
        changed = true
        if (del) { dialog.close(); return }
        if (id) await showInfo(id)
      } catch { btn.disabled = false }
    })
    return dialog
  }
  const showInfo = async (id) => {
    const box = ensureDialog().querySelector('.modal-content')
    try {
      const r = await fetch('/models/' + id + '/info', { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (r.status === 401 || r.redirected) { location.reload(); return }
      const j = await r.json()
      if (!r.ok) { box.textContent = j.error || 'Modele introuvable.'; return }
      box.innerHTML = j.html
    } catch { box.textContent = 'Connexion impossible : reessaie.' }
  }
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    const a = e.target instanceof Element ? e.target.closest('a.lib-thumb') : null
    const id = a && /\/models\/([0-9a-f]{32})\/file$/.exec(a.getAttribute('href') || '')?.[1]
    if (!id || typeof HTMLDialogElement === 'undefined') return
    e.preventDefault()
    const d = ensureDialog()
    d.querySelector('.modal-content').textContent = 'Chargement…'
    if (!d.open) d.showModal()
    showInfo(id)
  })
})()
