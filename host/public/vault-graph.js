// Vue en graphe du contexte d'un projet (style Obsidian) : un point par note, un trait par lien ([[Titre]] ou fichier cle partage). Dessin sur un canvas, sans bibliotheque
// (la politique de securite du site n'autorise que ses propres scripts). Simulation de forces simple : repulsion entre les points, ressorts sur les liens, gravite vers le centre.
// Clic sur un point (ou sur une note de la liste) : son contenu dans le panneau ; les [[liens]] du texte sont cliquables.
(() => {
  const root = document.getElementById('graph')
  const canvas = document.getElementById('graph-canvas')
  if (!root || !canvas) return
  const ctx = canvas.getContext('2d')
  const colors = JSON.parse(root.dataset.colors || '{}')
  const labels = JSON.parse(root.dataset.labels || '{}')
  const editBase = root.dataset.edit || ''
  const panel = document.getElementById('graph-note')
  const listEl = document.getElementById('graph-list')
  const searchEl = document.getElementById('graph-search')
  const filesEl = document.getElementById('graph-files')
  const resetEl = document.getElementById('graph-reset')
  const kindBoxes = [...root.querySelectorAll('input[data-kind]')]

  const norm = (s) => String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
  let nodes = []
  let edges = []
  let byId = new Map()
  let byName = new Map()
  let adj = new Map()
  const view = { x: 0, y: 0, k: 1 }
  let W = 600
  let H = 400
  let dpr = 1
  let alpha = 1
  let hover = null
  let selected = null
  let drag = null // { node } ou { pan: true, sx, sy, vx, vy } ; moved : un vrai glissement (pas un clic)
  let query = ''
  let raf = 0

  const radius = (n) => 6 + Math.sqrt(n.degree) * 2.6
  const visibleKind = (n) => kindBoxes.every((b) => b.dataset.kind !== n.kind || b.checked)
  const showFiles = () => !filesEl || filesEl.checked
  const isVisible = (n) => visibleKind(n)
  const edgeVisible = (e) => isVisible(e.a) && isVisible(e.b) && (e.type !== 'file' || showFiles())

  // --- donnees ---------------------------------------------------------------------------------------------------------------------------------------
  function setup(data) {
    nodes = (data.nodes || []).map((n) => ({ ...n, x: 0, y: 0, vx: 0, vy: 0, fixed: false }))
    byId = new Map(nodes.map((n) => [n.id, n]))
    byName = new Map()
    for (const n of nodes) byName.set(norm(n.title), n)
    for (const n of nodes) for (const a of (n.aliases || '').split(',')) { const k = norm(a); if (k && !byName.has(k)) byName.set(k, n) }
    edges = (data.edges || []).flatMap((e) => (byId.has(e.source) && byId.has(e.target) ? [{ ...e, a: byId.get(e.source), b: byId.get(e.target) }] : []))
    adj = new Map(nodes.map((n) => [n.id, new Set()]))
    for (const e of edges) { adj.get(e.a.id).add(e.b.id); adj.get(e.b.id).add(e.a.id) }
    // depart : les points d'un meme type groupes sur un cercle, avec un peu de hasard
    const kinds = Object.keys(colors)
    nodes.forEach((n, i) => {
      const ki = Math.max(0, kinds.indexOf(n.kind))
      const ang = (ki / Math.max(kinds.length, 1)) * Math.PI * 2 + (i % 7) * 0.35
      const r = 70 + (i % 5) * 28
      n.x = Math.cos(ang) * r + (Math.random() - 0.5) * 30
      n.y = Math.sin(ang) * r + (Math.random() - 0.5) * 30
    })
    renderList()
    alpha = 1
    const id = Number(/note=(\d+)/.exec(location.hash.slice(1))?.[1])
    if (id && byId.has(id)) select(byId.get(id), true)
    kick()
  }

  // --- simulation ------------------------------------------------------------------------------------------------------------------------------------
  function step() {
    const vis = nodes.filter(isVisible)
    for (let i = 0; i < vis.length; i++) {
      const a = vis[i]
      for (let j = i + 1; j < vis.length; j++) {
        const b = vis[j]
        let dx = a.x - b.x
        let dy = a.y - b.y
        let d2 = dx * dx + dy * dy
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1 }
        if (d2 > 90000) continue
        const f = 2600 / d2
        const d = Math.sqrt(d2)
        dx = (dx / d) * f; dy = (dy / d) * f
        a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy
      }
    }
    for (const e of edges) {
      if (!edgeVisible(e)) continue
      const dx = e.b.x - e.a.x
      const dy = e.b.y - e.a.y
      const d = Math.sqrt(dx * dx + dy * dy) || 1
      const len = e.type === 'file' ? 150 : 95
      const f = (d - len) * (e.type === 'file' ? 0.012 : 0.03)
      const fx = (dx / d) * f
      const fy = (dy / d) * f
      e.a.vx += fx; e.a.vy += fy; e.b.vx -= fx; e.b.vy -= fy
    }
    for (const n of vis) {
      n.vx -= n.x * 0.004
      n.vy -= n.y * 0.004
      if (n.fixed) { n.vx = 0; n.vy = 0; continue }
      n.vx *= 0.82; n.vy *= 0.82
      n.x += n.vx * Math.max(alpha, 0.05)
      n.y += n.vy * Math.max(alpha, 0.05)
    }
    alpha *= 0.992
  }

  // --- dessin ----------------------------------------------------------------------------------------------------------------------------------------
  const toScreen = (x, y) => [x * view.k + view.x, y * view.k + view.y]
  const toWorld = (px, py) => [(px - view.x) / view.k, (py - view.y) / view.k]
  const active = () => hover || selected
  const matches = (n) => !query || norm(n.title + ' ' + n.aliases + ' ' + n.summary).includes(query)

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)
    const focus = active()
    const near = focus ? adj.get(focus.id) : null
    const dim = (n) => (focus && n !== focus && !near.has(n.id)) || (query && !matches(n))
    for (const e of edges) {
      if (!edgeVisible(e)) continue
      const hot = focus && (e.a === focus || e.b === focus)
      const faded = (focus && !hot) || (query && !(matches(e.a) && matches(e.b)))
      const [x1, y1] = toScreen(e.a.x, e.a.y)
      const [x2, y2] = toScreen(e.b.x, e.b.y)
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.setLineDash(e.type === 'file' ? [5, 5] : [])
      ctx.strokeStyle = hot ? 'rgba(200, 190, 255, 0.95)' : faded ? 'rgba(150, 150, 190, 0.10)' : 'rgba(150, 150, 190, 0.42)'
      ctx.lineWidth = hot ? 2 : 1
      ctx.stroke()
    }
    ctx.setLineDash([])
    for (const n of nodes) {
      if (!isVisible(n)) continue
      const [x, y] = toScreen(n.x, n.y)
      const r = radius(n) * Math.min(Math.max(view.k, 0.6), 1.8)
      const faded = dim(n)
      ctx.globalAlpha = faded ? 0.18 : 1
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = colors[n.kind] || '#999'
      ctx.fill()
      if (n.stale) { ctx.lineWidth = 2; ctx.strokeStyle = '#ffb84d'; ctx.stroke() }
      if (n.images && n.images.length && !faded) { ctx.fillStyle = '#fff'; ctx.fillRect(x + r * 0.55, y - r * 1.05, 7, 7) } // une image est attachee
      if (n === selected) { ctx.lineWidth = 3; ctx.strokeStyle = '#ffffff'; ctx.stroke() }
      else if (n === hover) { ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.stroke() }
      ctx.globalAlpha = 1
      const showLabel = n === hover || n === selected || (focus && near.has(n.id)) || (query && matches(n)) || view.k >= 1.05 || n.degree >= 3
      if (showLabel && !faded) {
        ctx.font = (n === selected || n === hover ? '600 ' : '') + '12px system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.fillStyle = 'rgba(15, 17, 23, 0.85)'
        const text = n.title.length > 26 ? n.title.slice(0, 25) + '…' : n.title
        const w = ctx.measureText(text).width
        ctx.fillRect(x - w / 2 - 3, y + r + 2, w + 6, 16)
        ctx.fillStyle = '#e8e9f2'
        ctx.fillText(text, x, y + r + 4)
      }
    }
  }

  function frame() {
    raf = 0
    if (alpha > 0.015 || drag) { step(); if (drag && drag.node) alpha = Math.max(alpha, 0.2) }
    draw()
    if (alpha > 0.015 || drag) raf = requestAnimationFrame(frame)
  }
  const kick = () => { if (!raf) raf = requestAnimationFrame(frame) }
  const redraw = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw() }) }

  function resize() {
    const stage = canvas.parentElement
    W = Math.max(stage.clientWidth, 200)
    H = Math.max(stage.clientHeight, 240)
    dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(W * dpr)
    canvas.height = Math.round(H * dpr)
    canvas.style.width = W + 'px'
    canvas.style.height = H + 'px'
    fit()
  }
  function fit() {
    view.k = 1
    view.x = W / 2
    view.y = H / 2
    const vis = nodes.filter(isVisible)
    if (vis.length) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
      for (const n of vis) { minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x); minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y) }
      const k = Math.min((W - 80) / Math.max(maxX - minX, 120), (H - 80) / Math.max(maxY - minY, 120), 1.6)
      view.k = Math.min(Math.max(k, 0.3), 1.6)
      view.x = W / 2 - ((minX + maxX) / 2) * view.k
      view.y = H / 2 - ((minY + maxY) / 2) * view.k
    }
    redraw()
  }

  // --- interactions ----------------------------------------------------------------------------------------------------------------------------------
  function hit(px, py) {
    let best = null
    let bd = Infinity
    for (const n of nodes) {
      if (!isVisible(n)) continue
      const [sx, sy] = toScreen(n.x, n.y)
      const d = Math.hypot(sx - px, sy - py)
      if (d <= radius(n) * Math.min(Math.max(view.k, 0.6), 1.8) + 3 && d < bd) { best = n; bd = d }
    }
    return best
  }
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] }

  canvas.addEventListener('pointerdown', (e) => {
    const [px, py] = pos(e)
    const n = hit(px, py)
    canvas.setPointerCapture(e.pointerId)
    drag = n ? { node: n, moved: false, sx: px, sy: py } : { pan: true, moved: false, sx: px, sy: py, vx: view.x, vy: view.y }
    if (n) n.fixed = true
    kick()
  })
  canvas.addEventListener('pointermove', (e) => {
    const [px, py] = pos(e)
    if (drag) {
      if (Math.hypot(px - drag.sx, py - drag.sy) > 4) drag.moved = true
      if (drag.node) { if (drag.moved) { const [wx, wy] = toWorld(px, py); drag.node.x = wx; drag.node.y = wy; alpha = Math.max(alpha, 0.3) } }
      else if (drag.moved) { view.x = drag.vx + (px - drag.sx); view.y = drag.vy + (py - drag.sy) }
      kick()
      return
    }
    const n = hit(px, py)
    if (n !== hover) { hover = n; canvas.style.cursor = n ? 'pointer' : 'grab'; redraw() }
  })
  const end = (e) => {
    if (!drag) return
    const d = drag
    drag = null
    if (d.node) { d.node.fixed = false; if (!d.moved) select(d.node) }
    else if (!d.moved) select(null)
    try { canvas.releasePointerCapture(e.pointerId) } catch { /* deja relache */ }
    kick()
  }
  canvas.addEventListener('pointerup', end)
  canvas.addEventListener('pointercancel', end)
  canvas.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; redraw() } })
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    const [px, py] = pos(e)
    const [wx, wy] = toWorld(px, py)
    view.k = Math.min(Math.max(view.k * Math.exp(-e.deltaY * 0.0015), 0.2), 4)
    view.x = px - wx * view.k
    view.y = py - wy * view.k
    redraw()
  }, { passive: false })
  canvas.addEventListener('dblclick', fit)

  // --- panneau : contenu de la note ---------------------------------------------------------------------------------------------------------------------
  const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x }
  const goto = (n) => { select(n); if (n) { const [x, y] = toScreen(n.x, n.y); view.x += W / 2 - x; view.y += H / 2 - y; redraw() } }

  /** Texte d'une note : les [[liens]] qui designent une note du graphe deviennent des boutons. */
  function bodyEl(text) {
    const box = el('div', 'graph-body')
    for (const line of String(text).split('\n')) {
      const p = el('p', 'graph-line')
      let last = 0
      for (const m of line.matchAll(/\[\[([^[\]\n|]{1,80})(?:\|([^[\]\n]{0,80}))?\]\]/g)) {
        p.append(line.slice(last, m.index))
        const target = byName.get(norm(m[1]))
        if (target) { const b = el('button', 'graph-ref', m[2] || m[1]); b.type = 'button'; b.addEventListener('click', () => goto(target)); p.append(b) }
        else p.append(el('span', 'graph-ref missing', m[2] || m[1]))
        last = m.index + m[0].length
      }
      p.append(line.slice(last))
      box.append(p)
    }
    return box
  }

  function showNote(n) {
    panel.textContent = ''
    if (!n) { panel.append(el('p', 'muted', 'Choisis une note dans le graphe ou dans la liste.')); return }
    const head = el('h2', 'graph-title', n.title)
    const dot = el('i', 'dot'); dot.style.background = colors[n.kind] || '#999'
    head.prepend(dot)
    panel.append(head)
    const meta = el('p', 'muted small', labels[n.kind] || n.kind)
    if (n.locked) meta.append(' · 🔒 modifiee a la main')
    if (n.stale) meta.append(' · a verifier')
    panel.append(meta)
    if (n.summary) panel.append(el('p', 'graph-summary', n.summary))
    if (n.aliases) panel.append(el('p', 'muted small', 'Mots-cles : ' + n.aliases))
    if (n.images && n.images.length) {
      const gal = el('div', 'graph-images')
      for (const im of n.images) {
        const fig = el('figure', 'graph-fig')
        const a = el('a'); a.href = im.url; a.target = '_blank'; a.rel = 'noopener'; a.title = im.title
        const img = el('img'); img.src = im.url; img.alt = im.caption || im.title; img.loading = 'lazy'; img.decoding = 'async'
        a.append(img)
        fig.append(a)
        if (im.caption) fig.append(el('figcaption', 'small muted', im.caption))
        gal.append(fig)
      }
      panel.append(gal)
    }
    panel.append(n.body ? bodyEl(n.body) : el('p', 'muted small', '(note vide)'))
    const links = edges.filter((e) => e.a === n || e.b === n)
    if (links.length) {
      panel.append(el('h3', '', 'Liens (' + links.length + ')'))
      const ul = el('ul', 'graph-links')
      for (const e of links) {
        const other = e.a === n ? e.b : e.a
        const li = el('li')
        const b = el('button', 'graph-ref', other.title); b.type = 'button'; b.addEventListener('click', () => goto(other))
        li.append(b, el('span', 'muted small', e.type === 'file' ? ' · fichier ' + (e.label || '') : e.a === n ? ' · cite' : ' · cite cette note'))
        ul.append(li)
      }
      panel.append(ul)
    }
    if (n.files && n.files.length) {
      panel.append(el('h3', '', 'Fichiers cles'))
      const ul = el('ul', 'graph-files')
      for (const f of n.files) { const li = el('li'); li.append(el('code', '', f.path)); if (f.stale) li.append(el('span', 'pill warn', 'a verifier')); ul.append(li) }
      panel.append(ul)
    }
    const a = el('a', 'button', 'Modifier la note')
    a.href = editBase + '?note=' + n.id
    panel.append(a)
  }

  function select(n, silent) {
    selected = n
    showNote(n)
    for (const li of listEl.children) li.classList.toggle('active', !!n && li.dataset.id === String(n.id))
    if (!silent) history.replaceState(null, '', n ? '#note=' + n.id : location.pathname + location.search)
    redraw()
  }

  function renderList() {
    listEl.textContent = ''
    const sorted = [...nodes].filter((n) => isVisible(n) && matches(n)).sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title))
    for (const n of sorted) {
      const li = el('li'); li.dataset.id = String(n.id)
      const b = el('button', 'graph-item'); b.type = 'button'
      const dot = el('i', 'dot'); dot.style.background = colors[n.kind] || '#999'
      b.append(dot, el('span', '', n.title))
      b.addEventListener('click', () => goto(n))
      li.append(b)
      if (selected && selected.id === n.id) li.classList.add('active')
      listEl.append(li)
    }
    if (!sorted.length) listEl.append(el('li', 'muted small', nodes.length ? 'Aucune note ne correspond.' : 'Aucune note.'))
  }

  // --- barre d'outils --------------------------------------------------------------------------------------------------------------------------------
  searchEl.addEventListener('input', () => { query = norm(searchEl.value); renderList(); redraw() })
  searchEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const first = nodes.find((n) => isVisible(n) && matches(n))
    if (first) goto(first)
  })
  for (const b of kindBoxes) b.addEventListener('change', () => { if (selected && !isVisible(selected)) select(null); alpha = 0.6; renderList(); kick() })
  if (filesEl) filesEl.addEventListener('change', () => { alpha = 0.6; kick() })
  resetEl.addEventListener('click', () => { alpha = 1; fit(); kick() })
  new ResizeObserver(resize).observe(canvas.parentElement)
  resize()
  canvas.style.cursor = 'grab'

  fetch(root.dataset.src, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
    .then((r) => { if (r.status === 401 || r.redirected) { location.reload(); throw new Error('session') } return r.json() })
    .then((data) => { setup(data); setTimeout(fit, 700); setTimeout(fit, 2200) })
    .catch((e) => { if (e.message !== 'session') panel.textContent = 'Le graphe n\'a pas pu etre charge : recharge la page.' })
})()
