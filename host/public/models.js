// Page « Modeles 3D » : depot de fichiers .glb (bouton, glisser-deposer). La fenetre d'un modele est dans model-modal.js.
// Sans ces scripts, la page reste consultable : un clic sur une vignette telecharge le fichier .glb.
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

  // (la fenetre d'un modele est geree par model-modal.js)
})()
