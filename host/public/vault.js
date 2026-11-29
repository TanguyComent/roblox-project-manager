// Page « Contexte » : confirmation avant de supprimer une note, et selecteur d'images d'une note (la politique de securite du site interdit les gestionnaires en ligne).
document.addEventListener('submit', (e) => {
  const f = e.target
  if (f instanceof HTMLFormElement && f.classList.contains('vault-delete') && !confirm('Supprimer cette note ? Cette action est definitive.')) e.preventDefault()
});

(() => {
  let timer = null

  async function load(det) {
    const grid = det.querySelector('.picker-grid')
    const msg = det.querySelector('.picker-msg')
    const source = det.querySelector('.picker-source').value
    const q = det.querySelector('.picker-q').value.trim()
    msg.textContent = 'Chargement…'
    try {
      const r = await fetch(det.dataset.picker + '?source=' + encodeURIComponent(source) + '&q=' + encodeURIComponent(q), { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      if (!r.ok) { msg.textContent = 'Chargement impossible.'; return }
      const { items } = await r.json()
      grid.textContent = ''
      for (const it of items) {
        const b = document.createElement('button')
        b.type = 'button'
        b.className = 'picker-item'
        b.title = it.title
        const img = document.createElement('img')
        img.src = it.url; img.alt = it.title; img.loading = 'lazy'; img.decoding = 'async'
        const t = document.createElement('span')
        t.textContent = it.title
        const d = document.createElement('small')
        d.className = 'muted'
        d.textContent = it.detail || ''
        b.append(img, t, d)
        b.addEventListener('click', () => attach(det, it))
        grid.append(b)
      }
      msg.textContent = items.length ? '' : source === 'model' ? 'Aucun modele valide avec une image.' : 'Aucune image triee ne correspond.'
    } catch { msg.textContent = 'Connexion impossible : reessaie.' }
  }

  async function attach(det, it) {
    const msg = det.querySelector('.picker-msg')
    msg.textContent = 'Ajout…'
    try {
      const body = new URLSearchParams({ csrf: det.dataset.csrf, source: it.source, ref: it.id, caption: det.querySelector('.picker-caption').value })
      const r = await fetch(det.dataset.attach, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, credentials: 'same-origin', body })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { msg.textContent = j.error || 'Ajout impossible.'; return }
      location.reload()
    } catch { msg.textContent = 'Connexion impossible : reessaie.' }
  }

  // ouverture du selecteur, changement de source, recherche (avec un court delai)
  document.addEventListener('toggle', (e) => {
    const det = e.target
    if (det instanceof HTMLDetailsElement && det.classList.contains('vault-picker') && det.open && !det.dataset.loaded) { det.dataset.loaded = '1'; load(det) }
  }, true)
  document.addEventListener('change', (e) => {
    const t = e.target
    if (t instanceof HTMLSelectElement && t.classList.contains('picker-source')) load(t.closest('.vault-picker'))
  })
  document.addEventListener('input', (e) => {
    const t = e.target
    if (t instanceof HTMLInputElement && t.classList.contains('picker-q')) { clearTimeout(timer); timer = setTimeout(() => load(t.closest('.vault-picker')), 250) }
  })
})();

// Import d'un document Markdown : apercu (titres des notes qui seraient creees), puis creation.
(() => {
  const post = async (det, text, name, extra) => {
    const q = new URLSearchParams({ kind: det.querySelector('.import-kind').value, file: name, ...(det.querySelector('.import-lock').checked ? { lock: '1' } : {}), ...extra })
    const r = await fetch(det.dataset.url + '?' + q, { method: 'POST', headers: { 'X-CSRF': det.dataset.csrf, 'Content-Type': 'text/plain; charset=utf-8', Accept: 'application/json' }, credentials: 'same-origin', body: text })
    return { ok: r.ok, body: await r.json().catch(() => ({})) }
  }

  document.addEventListener('change', async (e) => {
    const input = e.target
    if (!(input instanceof HTMLInputElement) || !input.classList.contains('import-file') || !input.files || !input.files[0]) return
    const det = input.closest('.vault-import')
    const preview = det.querySelector('.import-preview')
    const go = det.querySelector('.import-go')
    const file = input.files[0]
    go.hidden = true
    preview.textContent = 'Analyse du document…'
    try {
      const text = await file.text()
      const { ok, body } = await post(det, text, file.name, { dry: '1' })
      if (!ok) { preview.textContent = body.error || 'Import impossible.'; return }
      preview.textContent = ''
      const head = document.createElement('p')
      head.className = 'small'
      head.textContent = body.notes.length + ' note(s) a creer, ' + body.linked + ' lien(s) automatique(s)' + (body.skipped.length ? ', ' + body.skipped.length + ' deja existante(s) (ignorees)' : '') + (body.omittedCode ? ', ' + body.omittedCode + ' bloc(s) de code omis' : '') + '.'
      const ul = document.createElement('ul')
      ul.className = 'import-list small'
      for (const n of body.notes) {
        const li = document.createElement('li')
        const t = document.createElement('strong')
        t.textContent = n.title
        const s = document.createElement('span')
        s.className = 'muted'
        s.textContent = ' — ' + n.chars + ' car. · ' + n.summary
        li.append(t, s)
        ul.append(li)
      }
      preview.append(head, ul)
      go.hidden = !body.notes.length
      go.textContent = 'Creer ' + body.notes.length + ' note(s)'
      go.onclick = async () => {
        go.disabled = true
        go.textContent = 'Creation…'
        const res = await post(det, text, file.name, {})
        if (!res.ok) { go.disabled = false; go.textContent = 'Creer ' + body.notes.length + ' note(s)'; preview.append(Object.assign(document.createElement('p'), { className: 'alert error', textContent: res.body.error || 'Import impossible.' })); return }
        location.href = location.pathname
      }
    } catch { preview.textContent = 'Lecture du fichier impossible.' }
  })
})()
