// Contexte v2 : le tableau blanc. Les elements viennent du bloc JSON de la page (voir src/board-views.ts) ; chaque geste est applique tout de suite a l'ecran, puis
// enregistre par un appel JSON (un seul a la fois, dans l'ordre). En cas de refus du serveur, le tableau est relu. Le Markdown est rendu par le serveur (champ html, sur).
(() => {
  const cfg = JSON.parse(document.getElementById('bd-data').textContent)
  const $ = (id) => document.getElementById(id)
  const stage = $('bd-stage'), world = $('bd-world'), svg = $('bd-arrows'), marquee = $('bd-marquee'), selbar = $('bd-selbar'), status = $('bd-status'), toastEl = $('bd-toast')
  const SVG = 'http://www.w3.org/2000/svg'
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e }

  const items = new Map(cfg.items.map((i) => [i.id, i]))
  const els = new Map()
  const selected = new Set()
  const undoStack = []
  let view = { x: 90, y: 70, s: 1 }
  let drag = null        // deplacement d'elements en cours
  let editing = null     // { id, field, original, saved, fresh }
  let connect = null     // fleche en cours de trace : { from, x, y }
  let bend = null        // point d'inflexion deplace : { id, points } (affiche avant d'etre enregistre)
  let arrowMode = false
  let spaceDown = false
  let dragged = false    // le geste qui vient de finir etait un deplacement : ignorer le clic qui suit
  let pending = 0
  let gesture = 0         // change quand un deuxieme doigt se pose : les gestes en cours sont abandonnes

  // --- serveur -----------------------------------------------------------------------------------------------------------------------------------------

  let chain = Promise.resolve()
  async function request(url, opts) {
    let r
    try { r = await fetch(url, { credentials: 'same-origin', ...opts, headers: { Accept: 'application/json', 'X-CSRF': cfg.csrf, ...(opts && opts.headers) } }) } catch { throw new Error('Connexion impossible : modification non enregistree.') }
    const body = (r.headers.get('content-type') || '').includes('json') ? await r.json() : null
    if (!r.ok || !body) throw Object.assign(new Error((body && body.error) || (r.redirected ? 'Session expiree : recharge la page.' : `Erreur du serveur (${r.status}).`)), { status: r.status })
    return body
  }
  function queue(run) {
    pending++
    status.textContent = 'Enregistrement…'
    const p = chain.then(run)
    chain = p.then(() => {}, () => {})
    return p.then((v) => { pending--; if (!pending) status.textContent = 'Enregistre'; return v }, (e) => { pending--; status.textContent = 'Non enregistre'; throw e })
  }
  const post = (name, body, board = cfg.board) => queue(() => {
    const json = JSON.stringify(body)
    // keepalive : l'enregistrement aboutit meme si on change de tableau aussitot (64 Ko au plus)
    return request(`${cfg.base}/${board}/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json, keepalive: json.length < 20000 })
  })
  async function reload() {
    try {
      const { items: list } = await request(`${cfg.url}/items`, { cache: 'no-store' })
      if (pending || drag || editing) return // une modification est partie entre-temps : son resultat fera foi
      items.clear()
      for (const i of list) items.set(i.id, i)
      draw()
    } catch (e) { toast(e.message) }
  }
  const failed = (e) => { toast(e.message); reload() }

  let toastTimer = null
  function toast(text, action) {
    toastEl.textContent = text
    if (action) { const b = el('button', 'ghost', action.label); b.type = 'button'; b.onclick = () => { toastEl.hidden = true; action.run() }; toastEl.append(b) }
    toastEl.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toastEl.hidden = true }, 6000)
  }

  // --- modifications --------------------------------------------------------------------------------------------------------------------------------------

  async function undo() {
    const op = undoStack.pop()
    if (!op) return toast('Rien a annuler.')
    toastEl.hidden = true
    try { await op() } catch (e) { failed(e) }
  }

  /** Applique des modifications [{ id, champ: valeur... }] a l'ecran puis au serveur. */
  async function update(patches, { undoable = true } = {}) {
    patches = patches.filter((p) => items.has(p.id))
    if (!patches.length) return
    const before = patches.map((p) => { const it = items.get(p.id); return Object.fromEntries(Object.keys(p).map((k) => [k, it[k]])) })
    for (const p of patches) Object.assign(items.get(p.id), p)
    draw()
    const r = await post('update', { items: patches })
    for (const v of r.items) {
      const it = items.get(v.id)
      if (it) Object.assign(it, pending ? { html: v.html } : v)
    }
    if (undoable) undoStack.push(() => update(before, { undoable: false }))
    draw()
  }
  const change = (patches) => update(patches).catch(failed)

  async function create(fields, { edit: thenEdit = false } = {}) {
    try {
      const { item } = await post('create', fields)
      items.set(item.id, item)
      select([item.id])
      draw()
      const fresh = thenEdit && item.kind === 'note'
      if (!fresh) undoStack.push(() => remove([item.id], false)) // note neuve : a la fin de la saisie (abandonnee si elle reste vide)
      if (thenEdit) edit(item.id, fresh)
      return item
    } catch (e) { failed(e) }
  }

  async function remove(ids, undoable = true) {
    if (!ids.length) return
    const r = await post('delete', { ids })
    for (const id of r.ids) items.delete(id)
    draw()
    if (!undoable) return
    const restore = async () => { for (const v of (await post('restore', { ids: r.ids })).items) items.set(v.id, v); draw() }
    undoStack.push(restore)
    toast(ids.length > 1 ? `${ids.length} elements supprimes.` : 'Element supprime.', { label: 'Annuler', run: () => { const i = undoStack.lastIndexOf(restore); if (i >= 0) { undoStack.splice(i, 1); restore().catch(failed) } } })
  }

  async function transfer(ids, to) {
    const before = ids.map((id) => { const { x, y, z, column, pos } = items.get(id); return { id, x, y, z, column, pos } })
    const r = await post('transfer', { ids, to })
    for (const id of r.ids) items.delete(id)
    draw()
    await reload()
    const back = async () => { await post('transfer', { ids: r.ids, to: cfg.board }, to); await post('update', { items: before }); await reload() }
    undoStack.push(back)
    toast(ids.length > 1 ? `${ids.length} elements ranges dans l'autre board.` : "Element range dans l'autre board.", { label: 'Annuler', run: () => { const i = undoStack.lastIndexOf(back); if (i >= 0) { undoStack.splice(i, 1); back().catch(failed) } } })
  }

  // --- copier, couper, coller, dupliquer -----------------------------------------------------------------------------------------------------------------------

  const CLIP = 'application/x-rpm-board'
  const CLIP_KEY = 'bd-clipboard'
  const CLIP_TTL = 12 * 3600_000
  /** Texte compare sans les differences d'espaces et de fins de ligne que le presse-papiers du systeme peut introduire. */
  const sameText = (t) => (t || '').replace(/\s+/g, ' ').trim()
  /**
   * Les elements copies, depuis le presse-papiers (format CLIP) ou, a defaut, depuis la copie de secours : seulement si le presse-papiers contient encore le texte
   * de cette copie (rien d'autre n'a ete copie depuis, ici ou dans une autre application).
   */
  function copiedClip(data) {
    try { const c = JSON.parse(data.getData(CLIP) || 'null'); if (c && Array.isArray(c.items)) return c } catch { /* illisible */ }
    let c = null
    try { c = JSON.parse(localStorage.getItem(CLIP_KEY) || 'null') } catch { return null }
    if (!c || !Array.isArray(c.items) || !c.items.length || Date.now() - c.at > CLIP_TTL || data.files.length) return null
    const text = sameText(data.getData('text/plain'))
    return text === c.text ? c : null
  }
  /** Elements copies avec leur place a l'ecran, de haut en bas (une carte suit sa colonne quand celle-ci est copiee aussi ; les fleches sont recreees par le serveur). */
  const copied = () => [...selected].map((id) => items.get(id)).filter((i) => i.kind !== 'arrow' && !selected.has(i.column))
    .map((i) => { const b = rectOf(els.get(i.id)); return { id: i.id, x: Math.round(b.x), y: Math.round(b.y), column: i.column } }).sort((a, b) => a.y - b.y || a.x - b.x)
  /** Version texte, pour coller ailleurs (un chat, un editeur...). */
  const asText = (i) => (i.kind === 'column' ? [`## ${i.text || 'Sans titre'}`, ...childrenOf(i.id).map(asText)].join('\n\n') : i.kind === 'link' ? `[${i.text || i.url}](${i.url})` : i.text)

  async function paste(from, places) {
    const r = await post('paste', { from, items: places })
    for (const v of r.items) items.set(v.id, v)
    select(r.items.filter((v) => v.kind !== 'arrow' && !r.items.some((c) => c.id === v.column)).map((v) => v.id))
    draw()
    const ids = r.items.map((v) => v.id)
    undoStack.push(() => remove(ids.filter((id) => items.has(id)), false))
  }
  const duplicate = () => { const list = copied(); if (list.length) paste(cfg.board, list.map((i) => ({ ...i, x: i.x + 24, y: i.y + 24 }))).catch(failed) }

  function copy(e) {
    if (busy(e)) return
    const list = copied()
    if (!list.length) return
    e.preventDefault()
    const clip = { base: cfg.base, from: cfg.board, items: list }
    const plain = list.map((i) => asText(items.get(i.id))).filter(Boolean).join('\n\n')
    e.clipboardData.setData(CLIP, JSON.stringify(clip))
    e.clipboardData.setData('text/plain', plain)
    // copie de secours : certains navigateurs (Safari, iPad) ne gardent pas le format CLIP d'une page a l'autre ; le stockage local est partage par toutes les pages du site
    try { localStorage.setItem(CLIP_KEY, JSON.stringify({ ...clip, text: sameText(plain), at: Date.now() })) } catch { /* stockage indisponible */ }
    lastPaste = null
    if (e.type === 'cut') remove(list.map((i) => i.id)).catch(failed)
    else toast(list.length > 1 ? `${list.length} elements copies.` : 'Element copie.')
  }
  document.addEventListener('copy', copy)
  document.addEventListener('cut', copy)

  let lastPaste = null // coller plusieurs fois au meme endroit : chaque copie est decalee
  function pasteCopied({ from, items: list }, otherwise) {
    const over = mouse && targetAt(mouse.clientX, mouse.clientY, false)
    const column = over ? over.column : null
    const spot = pasteSpot()
    if (lastPaste && lastPaste.x === spot.x && lastPaste.y === spot.y) lastPaste.n++; else lastPaste = { ...spot, n: 0 }
    const dx = spot.x + 24 * lastPaste.n - Math.min(...list.map((i) => i.x)), dy = spot.y + 24 * lastPaste.n - Math.min(...list.map((i) => i.y))
    // sous la souris : dans la colonne survolee, sinon pose librement (le serveur laisse une colonne hors des colonnes)
    paste(from, list.map((i) => ({ id: i.id, x: i.x + dx, y: i.y + dy, column: column || null }))).catch((e) => {
      // board copie inaccessible (autre compte, ou efface depuis) : on colle au moins le texte
      if (e.status === 404 && otherwise) otherwise(); else failed(e)
    })
  }

  // --- vue (deplacement, zoom) -------------------------------------------------------------------------------------------------------------------------

  const viewKey = `bd-view-${cfg.board}`
  function applyView() {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`
    const step = 24 * view.s * (view.s < 0.5 ? 4 : 1)
    stage.style.backgroundSize = `${step}px ${step}px`
    stage.style.backgroundPosition = `${view.x}px ${view.y}px`
    $('bd-zoom').textContent = `${Math.round(view.s * 100)} %`
    if (bending()) drawArrows() // poignees a taille constante a l'ecran
    try { localStorage.setItem(viewKey, JSON.stringify(view)) } catch { /* stockage indisponible */ }
  }
  const toWorld = (cx, cy) => { const r = stage.getBoundingClientRect(); return { x: (cx - r.left - view.x) / view.s, y: (cy - r.top - view.y) / view.s } }
  const rectOf = (e) => { const r = e.getBoundingClientRect(); const a = toWorld(r.left, r.top); return { x: a.x, y: a.y, w: r.width / view.s, h: r.height / view.s } }
  function zoomAt(cx, cy, s) {
    s = Math.max(0.15, Math.min(2.5, s))
    const r = stage.getBoundingClientRect()
    const w = toWorld(cx, cy)
    view = { s, x: cx - r.left - w.x * s, y: cy - r.top - w.y * s }
    applyView()
  }
  const zoomCenter = (s) => { const r = stage.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, s) }
  function fit() {
    const boxes = [...items.values()].filter((i) => i.kind !== 'arrow' && els.get(i.id)).map((i) => rectOf(els.get(i.id)))
    const r = stage.getBoundingClientRect()
    if (!boxes.length) { view = { x: 125, y: 70, s: 1 }; return applyView() }
    const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y))
    const w = Math.max(...boxes.map((b) => b.x + b.w)) - x0, h = Math.max(...boxes.map((b) => b.y + b.h)) - y0
    const left = 115, top = 60, pad = 40 // la barre d'outils et le fil d'Ariane recouvrent le bord
    const s = Math.max(0.15, Math.min(1, (r.width - left - pad) / w, (r.height - top - pad) / h))
    view = { s, x: left + Math.max(0, (r.width - left - pad - w * s) / 2) - x0 * s, y: top + Math.max(0, (r.height - top - pad - h * s) / 2) - y0 * s }
    applyView()
  }

  // --- dessin --------------------------------------------------------------------------------------------------------------------------------------------------

  const observer = new ResizeObserver(() => requestAnimationFrame(drawArrows))

  function build(it) {
    const e = el('div', `bd-card bd-${it.kind}${it.kind === 'ref' ? ' bd-board' : ''}`)
    e.dataset.id = it.id
    e.append(el('div', 'bd-inner'))
    if (it.kind === 'column') e.append(el('div', 'bd-col-body'))
    const dot = el('span', 'bd-dot'); dot.title = 'Tire pour relier par une fleche'
    const grip = el('span', 'bd-grip'); grip.title = 'Largeur'
    e.append(dot, grip)
    observer.observe(e)
    return e
  }
  function fill(e, it) {
    const sig = JSON.stringify([it.text, it.html, it.url, it.src, it.count, it.board, it.icon, it.path, it.missing, it.rev, it.ratio])
    for (const c of cfg.colors) if (c) e.classList.toggle(`c-${c}`, it.color === c)
    if (e.dataset.sig === sig || (editing && editing.id === it.id)) return
    e.dataset.sig = sig
    const inner = e.firstChild
    inner.textContent = ''
    if (it.kind === 'note') {
      inner.className = 'bd-inner md'
      if (it.text.trim()) inner.innerHTML = it.html // rendu et echappe par le serveur (src/markdown.ts)
      else inner.append(el('p', 'muted', 'Note vide'))
    } else if (it.kind === 'board' || it.kind === 'ref') {
      const a = el('a', 'bd-board-icon'); a.href = `${cfg.base}/${it.board}`; a.title = 'Ouvrir le board'
      if (it.icon) { a.textContent = it.icon; a.classList.add('emoji') } else a.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>'
      const t = el('div', 'bd-board-text'); t.append(el('strong', 'bd-title', it.text), el('small', 'muted', it.kind === 'ref' ? (it.missing ? 'Board supprime' : `↗ ${it.path}`) : it.count ? `${it.count} element${it.count > 1 ? 's' : ''}` : 'Vide'))
      e.classList.toggle('missing', !!it.missing)
      inner.append(a, t)
    } else if (it.kind === 'column') inner.append(el('strong', 'bd-title', it.text || 'Sans titre'))
    else if (it.kind === 'link') {
      const a = el('a', 'bd-title', it.text || it.url); a.href = it.url; a.target = '_blank'; a.rel = 'noopener noreferrer'
      inner.append(a, el('small', 'muted', it.url.replace(/^https?:\/\//, '')))
    } else if (it.kind === 'drawing') {
      const c = el('canvas'); c.dataset.drawing = it.id; c.style.aspectRatio = `1 / ${it.ratio}`
      c.setAttribute('role', 'img'); c.setAttribute('aria-label', it.text || 'Dessin')
      inner.append(c)
      if (it.text) inner.append(el('div', 'bd-caption', it.text))
      sight.observe(c)
    } else if (it.kind === 'image') {
      const img = el('img'); img.src = it.src; img.alt = it.text || 'Image'; img.draggable = false
      img.onerror = () => img.replaceWith(el('p', 'muted small', 'Image indisponible (supprimee de la bibliotheque ?)'))
      inner.append(img)
      if (it.text) inner.append(el('div', 'bd-caption', it.text))
    }
  }
  // --- dessins (editeur et rendu : public/board-draw.js)

  const drawings = new Map() // id -> { rev, data }, relu quand la version change
  async function drawingOf(it) {
    const known = drawings.get(it.id)
    if (known && known.rev === it.rev) return known
    const d = it.rev ? await request(`${cfg.url}/drawing/${it.id}`, { cache: 'no-store' }) : { rev: 0, data: { bg: 'dark', strokes: [] } }
    drawings.set(it.id, d)
    return d
  }
  // l'apercu n'est charge que lorsque la carte approche de l'ecran
  const sight = new IntersectionObserver((list) => {
    for (const { isIntersecting, target } of list) {
      if (!isIntersecting) continue
      sight.unobserve(target)
      const it = items.get(Number(target.dataset.drawing))
      if (it) drawingOf(it).then((d) => BoardInk.preview(target, d.data, it.w, it.ratio)).catch(() => target.replaceWith(el('p', 'muted small', 'Apercu indisponible')))
    }
  }, { rootMargin: '300px' })

  let drawing = false
  async function openDrawing(it, fresh) {
    if (drawing) return
    drawing = true
    let d
    try { d = await drawingOf(it) } catch (e) { drawing = false; return toast(e.message) }
    let { id } = it, { rev } = d
    const write = async (data) => {
      const { item } = await post('drawing', { item: id, rev, data })
      rev = item.rev
      drawings.set(id, { rev, data })
      if (items.has(id)) Object.assign(items.get(id), { rev, ratio: item.ratio })
    }
    BoardInk.open({
      dialog: $('bd-draw'), data: d.data,
      save: async (data) => {
        try { await write(data) } catch (e) {
          if (e.status !== 409 && e.status !== 404) throw e
          // modifie ou supprime sur un autre appareil : ce dessin-ci continue dans une copie, rien n'est perdu
          const { item } = await post('create', { kind: 'drawing', x: it.x + 30, y: it.y + 30, w: it.w, text: `${it.text || 'Dessin'} (copie)` })
          items.set(item.id, item)
          id = item.id; rev = 0
          await write(data)
          toast('Ce dessin a change sur un autre appareil : le tien est enregistre dans une copie, a cote.')
        }
      },
      done: (empty) => {
        drawing = false
        if (fresh && empty && id === it.id) { undoStack.splice(undoStack.indexOf(fresh), 1); remove([id], false).catch(failed) } // ouvert puis referme sans rien dessiner
        else { draw(); if (id !== it.id) reload() }
        stage.focus({ preventScroll: true })
      },
    })
  }

  const columnOf = (it) => { const c = it.column && items.get(it.column); return c && c.kind === 'column' ? c : null }
  const childrenOf = (id) => [...items.values()].filter((i) => i.column === id).sort((a, b) => a.pos - b.pos || a.id - b.id)

  function draw() {
    if (drag && drag.moved) return // redessine a la fin du geste
    for (const [id, e] of els) if (!items.has(id)) { observer.unobserve(e); e.remove(); els.delete(id) }
    for (const id of selected) if (!items.has(id)) selected.delete(id)
    const cards = [...items.values()].filter((i) => i.kind !== 'arrow')
    for (const it of cards) {
      let e = els.get(it.id)
      if (!e) { e = build(it); els.set(it.id, e) }
      fill(e, it)
      e.classList.toggle('selected', selected.has(it.id))
      if (!columnOf(it)) {
        if (e.parentNode !== world) world.append(e)
        e.style.left = `${it.x}px`; e.style.top = `${it.y}px`; e.style.width = `${it.w}px`; e.style.zIndex = it.z
      } else { e.style.left = e.style.top = e.style.width = e.style.zIndex = '' }
    }
    for (const c of cards) if (c.kind === 'column') {
      const body = els.get(c.id).children[1]
      childrenOf(c.id).forEach((k, i) => { const e = els.get(k.id); if (body.children[i] !== e) body.insertBefore(e, body.children[i] || null) })
    }
    $('bd-empty').hidden = cards.length > 0
    drawArrows()
    drawSelbar()
  }

  /** Point du bord du rectangle b dans la direction du point p. */
  function edge(b, p) {
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2, dx = p.x - cx, dy = p.y - cy
    if (!dx && !dy) return { x: cx, y: cy }
    const k = Math.min(1, (b.w / 2 + 6) / Math.abs(dx || 1e-6), (b.h / 2 + 6) / Math.abs(dy || 1e-6))
    return { x: cx + dx * k, y: cy + dy * k }
  }
  const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })
  const svgEl = (tag, attrs) => { const e = document.createElementNS(SVG, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e }
  /** Pointe de fleche en b, venant de a. */
  const head = (a, b) => {
    const t = Math.atan2(b.y - a.y, b.x - a.x), h = (d) => `${b.x - 11 * Math.cos(t + d)} ${b.y - 11 * Math.sin(t + d)}`
    return `M${h(0.45)}L${b.x} ${b.y}L${h(-0.45)}`
  }
  const arrowPath = (a, b) => `M${a.x} ${a.y}L${b.x} ${b.y}${head(a, b)}`

  // Fleche courbe : ses points d'inflexion sont ranges dans le repere de la fleche ([u, v] : u le long de l'axe entre les centres des deux elements, v perpendiculaire,
  // en fraction de leur distance ; voir la migration 44 dans src/db.ts), pour suivre les elements quand ils bougent. La courbe passe par chaque point (Catmull-Rom).
  function arrowGeom(it) {
    const a = els.get(it.from), b = els.get(it.to)
    if (!a || !b) return null
    const ra = rectOf(a), rb = rectOf(b), ca = center(ra), cb = center(rb)
    const dx = cb.x - ca.x, dy = cb.y - ca.y
    const mid = ((bend && bend.id === it.id ? bend.points : it.points) || []).map(([u, v]) => ({ x: ca.x + u * dx - v * dy, y: ca.y + u * dy + v * dx }))
    const nodes = [edge(ra, mid[0] || cb), ...mid, edge(rb, mid.at(-1) || ca)]
    // segments de Bezier : [depart, controle 1, controle 2, arrivee]
    const at = (i) => nodes[Math.max(0, Math.min(nodes.length - 1, i))]
    const segs = nodes.slice(1).map((q, i) => {
      const p = nodes[i], p0 = at(i - 1), p3 = at(i + 2)
      return [p, { x: p.x + (q.x - p0.x) / 6, y: p.y + (q.y - p0.y) / 6 }, { x: q.x - (p3.x - p.x) / 6, y: q.y - (p3.y - p.y) / 6 }, q]
    })
    return { ca, dx, dy, mid, nodes, segs }
  }
  /** Point du monde -> [u, v] dans le repere de la fleche. */
  const toLocal = (g, p) => {
    const l = g.dx * g.dx + g.dy * g.dy || 1, px = p.x - g.ca.x, py = p.y - g.ca.y
    return [Math.round((px * g.dx + py * g.dy) / l * 1e4) / 1e4, Math.round((py * g.dx - px * g.dy) / l * 1e4) / 1e4]
  }
  const bezier = ([p0, c1, c2, p1], t) => {
    const k = 1 - t, a = k * k * k, b = 3 * k * k * t, c = 3 * k * t * t, d = t * t * t
    return { x: a * p0.x + b * c1.x + c * c2.x + d * p1.x, y: a * p0.y + b * c1.y + c * c2.y + d * p1.y }
  }
  function curvePath(g) {
    const [p] = g.nodes, last = g.segs.at(-1)
    const from = Math.hypot(last[3].x - last[2].x, last[3].y - last[2].y) > 1 ? last[2] : bezier(last, 0.9)
    return `M${p.x} ${p.y}${g.segs.map(([, c1, c2, q]) => `C${c1.x} ${c1.y} ${c2.x} ${c2.y} ${q.x} ${q.y}`).join('')}${head(from, last[3])}`
  }
  /** Ou ecrire le libelle : a mi-longueur de la courbe. */
  function labelAt(g) {
    const pts = g.segs.flatMap((s, i) => Array.from({ length: i ? 20 : 21 }, (_, k) => bezier(s, (k + (i ? 1 : 0)) / 20)))
    const len = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y))
    let half = len.reduce((a, b) => a + b, 0) / 2
    for (let i = 0; i < len.length; i++) {
      if (half <= len[i]) { const k = len[i] ? half / len[i] : 0; return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * k, y: pts[i].y + (pts[i + 1].y - pts[i].y) * k } }
      half -= len[i]
    }
    return pts.at(-1)
  }
  /** Le segment de la courbe le plus proche d'un point du monde (ou inserer un nouveau point d'inflexion). */
  function nearestSeg(g, p) {
    let best = 0, dist = Infinity
    g.segs.forEach((s, i) => { for (let t = 0; t <= 1; t += 0.05) { const q = bezier(s, t), d = Math.hypot(q.x - p.x, q.y - p.y); if (d < dist) { dist = d; best = i } } })
    return best
  }
  /** La fleche dont on montre les points d'inflexion : seule selectionnee. */
  const bending = () => { if (selected.size !== 1 || drag) return null; const it = items.get([...selected][0]); return it && it.kind === 'arrow' ? it : null }

  function drawArrows() {
    svg.textContent = ''
    const shown = bending()
    for (const it of items.values()) {
      const g = it.kind === 'arrow' && arrowGeom(it)
      if (!g) continue
      const group = svgEl('g', { class: `bd-arrow${selected.has(it.id) ? ' selected' : ''}`, 'data-id': it.id })
      const d = curvePath(g)
      group.append(svgEl('path', { d, class: 'hit' }), svgEl('path', { d }))
      if (it === shown) {
        // poignees : les points (a tirer ; double-clic : retirer) et, entre eux, de quoi en ajouter
        const r = 6 / view.s
        g.segs.forEach((s, i) => { const p = bezier(s, 0.5); group.append(svgEl('circle', { cx: p.x, cy: p.y, r: r * 0.8, class: 'bd-bend add', 'data-insert': i, 'stroke-width': 1.5 / view.s })) })
        g.mid.forEach((p, i) => group.append(svgEl('circle', { cx: p.x, cy: p.y, r, class: 'bd-bend', 'data-point': i, 'stroke-width': 2 / view.s })))
      }
      if (it.text && !(editing && editing.id === it.id)) { const p = labelAt(g), t = svgEl('text', { x: p.x, y: p.y }); t.textContent = it.text; group.append(t) }
      svg.append(group)
    }
    if (connect && connect.x !== undefined) {
      const r = els.get(connect.from) && rectOf(els.get(connect.from))
      if (r) svg.append(svgEl('path', { d: arrowPath(edge(r, connect), connect), class: 'draft' }))
    }
  }

  /** Tire un point d'inflexion (index), ou en ajoute un (insert : avant le point d'index insert) des que le pointeur bouge. */
  function bendDrag(e, it, { index = null, insert = null }) {
    const start = (it.points || []).map((p) => [...p])
    let moved = false
    track(e, (m) => {
      if (!moved && !far(e, m)) return
      const g = arrowGeom({ ...it, points: start })
      if (!g) return
      const p = toLocal(g, toWorld(m.clientX, m.clientY))
      const points = start.map((q) => [...q])
      if (index !== null) points[index] = p
      else { if (points.length >= cfg.limits.points) return; points.splice(insert, 0, p) }
      moved = true
      bend = { id: it.id, points }
      drawArrows()
    }, (u, cancelled) => {
      const points = bend && bend.points
      bend = null
      if (!moved) return // simple clic : rien ne change (et la poignee reste la meme, pour le double-clic)
      if (cancelled || !points) return drawArrows()
      dragged = true
      setTimeout(() => { dragged = false })
      change([{ id: it.id, points }])
    })
  }
  function unbend(it, index) {
    change([{ id: it.id, points: (it.points || []).filter((_, i) => i !== index) }])
  }

  function select(ids) { selected.clear(); for (const id of ids) selected.add(id); showSelection() }
  function showSelection() {
    for (const [id, e] of els) e.classList.toggle('selected', selected.has(id))
    drawArrows()
    drawSelbar()
  }

  // --- barre du haut : actions sur la selection, ou mise en forme pendant la saisie d'une note --------------------------------------------------------------

  const button = (label, title, run, cls = 'ghost') => { const b = el('button', cls, label); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.onclick = run; return b }
  let selbarSig = ''
  function drawSelbar() {
    const list = [...selected].map((id) => items.get(id)).filter(Boolean)
    const sig = JSON.stringify([editing && editing.id, list.map((i) => [i.id, i.color, i.points && i.points.length])])
    if (sig === selbarSig) return
    selbarSig = sig
    selbar.textContent = ''
    selbar.hidden = !list.length && !editing
    if (editing && items.get(editing.id).kind === 'note') {
      for (const [label, title, run, cls] of FORMATS) selbar.append(button(label, title, run, `ghost ${cls || ''}`))
      return
    }
    if (editing) { selbar.hidden = true; return }
    if (!list.length) return
    const one = list.length === 1 ? list[0] : null
    const colored = list.filter((i) => !['arrow', 'image', 'drawing'].includes(i.kind))
    if (colored.length) for (const c of cfg.colors) {
      const b = button('', c ? `Couleur : ${{ violet: 'violet', blue: 'bleu', green: 'vert', yellow: 'jaune', orange: 'orange', red: 'rouge' }[c]}` : 'Sans couleur', () => change(colored.map((i) => ({ id: i.id, color: c }))), `bd-swatch${c ? ` c-${c}` : ''}${colored.every((i) => i.color === c) ? ' on' : ''}`)
      selbar.append(b)
    }
    if (one && one.kind === 'drawing') selbar.append(button('Dessiner', 'Ouvrir le dessin (Entree)', () => openItem(one)))
    if (one && one.kind === 'ref') selbar.append(button('Ouvrir', 'Ouvrir le board (Entree)', () => openItem(one)))
    if (one && one.kind === 'board') selbar.append(button('Ouvrir', 'Ouvrir le board (Entree)', () => openItem(one)), button('Icone', "Changer l'icone", () => iconDialog(one)))
    if (one && one.kind !== 'ref') selbar.append(button({ note: 'Modifier', link: 'Modifier', image: 'Legende', drawing: 'Legende', arrow: 'Libelle' }[one.kind] || 'Renommer', 'Modifier (F2)', () => edit(one.id)))
    if (one && one.kind === 'arrow' && one.points && one.points.length) selbar.append(button('Redresser', "Retirer les points d'inflexion", () => change([{ id: one.id, points: [] }])))
    if (list.some((i) => i.kind !== 'arrow')) selbar.append(button('Dupliquer', 'Dupliquer (Ctrl+D)', duplicate))
    selbar.append(button('Supprimer', 'Supprimer (Suppr)', () => remove([...selected]).catch(failed), 'ghost danger'))
  }
  selbar.addEventListener('pointerdown', (e) => e.preventDefault()) // garde le curseur dans la note

  // --- saisie ------------------------------------------------------------------------------------------------------------------------------------------------------

  const grow = (f) => { if (f.tagName === 'TEXTAREA') { f.style.height = 'auto'; f.style.height = `${f.scrollHeight + 2}px` } }
  const insert = (f, text) => { f.focus(); document.execCommand('insertText', false, text) } // execCommand : garde l'annulation native du champ (Ctrl+Z)

  async function edit(id, fresh = false) {
    if (editing) { if (editing.id === id) return; await finish(); if (editing) return }
    const it = items.get(id)
    if (!it) return
    if (it.kind === 'ref') return toast('Le nom est celui du board : ouvre-le ou renomme-le la ou il est range.')
    if (it.kind === 'link') return linkDialog(it)
    const note = it.kind === 'note'
    const f = el(note ? 'textarea' : 'input', 'bd-field')
    f.value = it.text
    f.maxLength = note ? cfg.limits.note : it.kind === 'image' ? cfg.limits.caption : cfg.limits.title
    f.placeholder = note ? 'Ecris en Markdown : # titre, **gras**, - liste, - [ ] a faire' : it.kind === 'image' || it.kind === 'drawing' ? 'Legende' : it.kind === 'arrow' ? 'Libelle' : 'Titre'
    f.setAttribute('aria-label', note ? 'Texte de la note (Markdown)' : f.placeholder)
    editing = { id, field: f, original: it.text, saved: it.text, fresh, timer: null }
    if (it.kind === 'arrow') {
      const g = arrowGeom(it)
      if (!g) { editing = null; return }
      const p = labelAt(g)
      f.classList.add('bd-float')
      f.style.left = `${p.x - 80}px`; f.style.top = `${p.y - 18}px`
      world.append(f)
    } else { const e = els.get(id); e.classList.add('editing'); e.firstChild.after(f) }
    select([id])
    grow(f)
    f.focus({ preventScroll: true })
    if (!note) f.select()
    f.addEventListener('input', () => { grow(f); if (note) { clearTimeout(editing.timer); editing.timer = setTimeout(() => save().catch((e) => toast(e.message)), 900) } })
    f.addEventListener('blur', () => finish())
    f.addEventListener('keydown', (e) => fieldKeys(e, f, note))
  }
  /** Enregistre le texte en cours de saisie (sans fermer le champ). */
  async function save() {
    const e = editing
    const text = e.field.value
    if (text === e.saved) return
    const r = await post('update', { items: [{ id: e.id, text }] })
    e.saved = text
    const it = items.get(e.id)
    if (it) { it.text = r.items[0].text; it.html = r.items[0].html }
  }
  /** Fin de la saisie. Si l'enregistrement echoue, le champ reste ouvert : le texte n'est pas perdu. */
  async function finish() {
    const e = editing
    if (!e || e.closing) return e && e.closing
    e.closing = (async () => {
      clearTimeout(e.timer)
      const empty = e.fresh && !e.field.value.trim()
      try { if (!empty) await save() } catch (err) { toast(`${err.message} Ton texte est toujours la.`); e.closing = null; return }
      editing = null
      e.field.remove()
      if (els.get(e.id)) els.get(e.id).classList.remove('editing')
      if (empty) { await remove([e.id], false).catch(failed) } else if (e.fresh) undoStack.push(() => remove([e.id], false))
      else if (e.saved !== e.original) undoStack.push(() => update([{ id: e.id, text: e.original }], { undoable: false }))
      draw()
    })()
    return e.closing
  }

  function wrap(mark, f = editing.field) {
    const { selectionStart: a, selectionEnd: b, value } = f
    const text = value.slice(a, b)
    if (text.length >= 2 * mark.length && text.startsWith(mark) && text.endsWith(mark)) insert(f, text.slice(mark.length, -mark.length))
    else insert(f, mark + text + mark)
    const end = f.selectionEnd
    if (text) f.setSelectionRange(a, end); else f.setSelectionRange(a + mark.length, a + mark.length)
  }
  /** Ajoute (ou retire) un prefixe au debut de chaque ligne selectionnee. */
  function prefix(make, strip, f = editing.field) {
    const { value } = f
    const a = value.lastIndexOf('\n', f.selectionStart - 1) + 1
    const end = value.indexOf('\n', f.selectionEnd)
    const b = end < 0 ? value.length : end
    const lines = value.slice(a, b).split('\n')
    const on = lines.every((l) => strip.test(l))
    const out = lines.map((l, i) => (on ? l.replace(strip, '') : make(i) + l.replace(/^(#{1,6}\s|>\s|[-*+]\s(\[[ xX]\]\s)?|\d+[.)]\s)/, ''))).join('\n')
    f.setSelectionRange(a, b)
    insert(f, out)
    if (lines.length > 1) f.setSelectionRange(a, a + out.length)
  }
  function addLink(f = editing.field) {
    const { selectionStart: a, selectionEnd: b, value } = f
    const text = value.slice(a, b)
    insert(f, `[${text || 'texte'}](https://)`)
    const p = a + (text || 'texte').length + 3
    f.setSelectionRange(p, p + 8)
  }
  const FORMATS = [
    ['Titre', 'Titre (#)', () => prefix(() => '## ', /^#{1,6}\s/)],
    ['G', 'Gras (Ctrl+B)', () => wrap('**'), 'bd-b'],
    ['I', 'Italique (Ctrl+I)', () => wrap('*'), 'bd-i'],
    ['• Liste', 'Liste', () => prefix(() => '- ', /^[-*+]\s(?!\[)/)],
    ['1. Liste', 'Liste numerotee', () => prefix((i) => `${i + 1}. `, /^\d+[.)]\s/)],
    ['☑ A faire', 'Cases a cocher', () => prefix(() => '- [ ] ', /^[-*+]\s\[[ xX]\]\s/)],
    ['Citation', 'Citation', () => prefix(() => '> ', /^>\s/)],
    ['Code', 'Code', () => { const f = editing.field; const t = f.value.slice(f.selectionStart, f.selectionEnd); if (t.includes('\n')) insert(f, `\`\`\`\n${t}\n\`\`\``); else wrap('`') }],
    ['Lien', 'Lien (Ctrl+K)', () => addLink()],
    ['Terminer', 'Terminer (Echap)', () => finish()],
  ]
  function fieldKeys(e, f, note) {
    e.stopPropagation()
    if (e.key === 'Escape' || (e.key === 'Enter' && (!note || e.ctrlKey || e.metaKey))) { e.preventDefault(); finish().then(() => stage.focus({ preventScroll: true })); return }
    if (!note || e.isComposing) return
    const key = e.key.toLowerCase()
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && ['b', 'i', 'k'].includes(key)) { e.preventDefault(); if (key === 'k') addLink(); else wrap(key === 'b' ? '**' : '*'); return }
    const start = f.value.lastIndexOf('\n', f.selectionStart - 1) + 1
    const before = f.value.slice(start, f.selectionStart)
    const li = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/.exec(before)
    if (e.key === 'Enter' && !e.shiftKey && li && f.selectionStart === f.selectionEnd) {
      e.preventDefault()
      if (before.length === li[0].length) { f.setSelectionRange(start, f.selectionStart); insert(f, '\n') } // puce vide : fin de la liste
      else insert(f, `\n${li[1]}${/\d/.test(li[2]) ? `${parseInt(li[2], 10) + 1}${li[2].slice(-1)}` : li[2]} ${li[3] ? '[ ] ' : ''}`)
    } else if (e.key === 'Tab' && li) { // retrait d'une puce : liste imbriquee
      e.preventDefault()
      const pos = f.selectionStart
      if (e.shiftKey) { const n = Math.min(2, li[1].length); if (n) { f.setSelectionRange(start, start + n); document.execCommand('delete'); f.setSelectionRange(pos - n, pos - n) } }
      else { f.setSelectionRange(start, start); insert(f, '  '); f.setSelectionRange(pos + 2, pos + 2) }
    }
  }
  window.addEventListener('pagehide', () => {
    if (editing && editing.field.value !== editing.saved) {
      fetch(`${cfg.url}/update`, { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CSRF': cfg.csrf }, body: JSON.stringify({ items: [{ id: editing.id, text: editing.field.value }] }) }).catch(() => {})
    }
  })

  // --- souris et doigt ---------------------------------------------------------------------------------------------------------------------------------------------

  const cardAt = (x, y) => { const e = document.elementFromPoint(x, y); return e && e.closest('.bd-card') }
  const idAt = (node) => { const e = node.closest && node.closest('.bd-card, .bd-arrow'); return e ? Number(e.dataset.id) : null }
  /** Suit le pointeur jusqu'au relachement. */
  function track(e, move, end) {
    const id = e.pointerId, mine = gesture
    const onMove = (m) => { if (m.pointerId === id && mine === gesture) move(m) }
    const stop = (u) => { if (u.pointerId !== id) return; window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', stop); window.removeEventListener('pointercancel', stop); end(u, u.type === 'pointercancel' || mine !== gesture) }
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', stop); window.addEventListener('pointercancel', stop)
  }
  const far = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) > 4

  // deux doigts sur le board : deplacer et zoomer (le geste commence par le premier doigt est abandonne)
  const fingers = new Map()
  let pinch = null
  const spread = () => { const [a, b] = [...fingers.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)) } }
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (fingers.size < 2) return
    e.stopImmediatePropagation()
    gesture++
    if (drag) endDrag(e, true)
    if (connect) endConnect(null)
    pinch = fingers.size === 2 ? { ...spread(), view } : null
  }, true)
  window.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId)) return
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (!pinch) return
    const n = spread()
    view = { ...pinch.view, x: pinch.view.x + n.x - pinch.x, y: pinch.view.y + n.y - pinch.y }
    zoomAt(n.x, n.y, pinch.view.s * n.d / pinch.d)
  })
  // double tape (doigt ou stylet) : Safari n'envoie pas toujours dblclick ; ouvrir deux fois est sans effet
  let lastTap = null
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, (e) => {
    if (fingers.delete(e.pointerId)) pinch = null
    if (e.pointerType === 'mouse' || type !== 'pointerup' || !stage.contains(e.target) || e.target.closest('.bd-field, input, a, .bd-dot, .bd-grip')) return
    const id = idAt(e.target), now = { id, t: performance.now(), clientX: e.clientX, clientY: e.clientY }
    const twice = lastTap && id !== null && lastTap.id === id && now.t - lastTap.t < 350 && Math.hypot(now.clientX - lastTap.clientX, now.clientY - lastTap.clientY) < 24
    lastTap = twice ? null : now
    if (e.target.classList.contains('bd-bend')) { if (twice && e.target.dataset.point !== undefined) unbend(items.get(id), Number(e.target.dataset.point)); return }
    if (twice && !arrowMode && !drag && items.has(id)) openItem(items.get(id))
  })

  stage.addEventListener('dragstart', (e) => e.preventDefault())
  stage.addEventListener('click', (e) => { if (dragged) { e.preventDefault(); e.stopPropagation(); dragged = false } }, true)

  stage.addEventListener('pointerdown', (e) => {
    dragged = false
    if (e.target.closest('.bd-field, input')) return
    if (e.button === 1 || (e.button === 0 && spaceDown)) { e.preventDefault(); return pan(e) }
    if (e.button !== 0) return
    const id = idAt(e.target)
    if (arrowMode) { e.preventDefault(); return arrowClick(e, id) }
    if (e.target.classList.contains('bd-dot')) return startConnect(e, id)
    if (e.target.classList.contains('bd-grip')) return resize(e, id)
    if (e.target.classList.contains('bd-bend')) {
      const it = items.get(id), d = e.target.dataset
      return bendDrag(e, it, d.point !== undefined ? { index: Number(d.point) } : { insert: Number(d.insert) })
    }
    if (id === null) return e.pointerType === 'touch' ? pan(e, true) : area(e)
    const was = selected.has(id)
    // fleche deja seule selectionnee : la tirer par son trait la courbe (un point d'inflexion est ajoute la ou on l'a prise)
    if (was && selected.size === 1 && items.get(id).kind === 'arrow' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const it = items.get(id), g = arrowGeom(it)
      if (g) return bendDrag(e, it, { insert: nearestSeg(g, toWorld(e.clientX, e.clientY)) })
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey) { if (was) selected.delete(id); else selected.add(id); showSelection() } else if (!was) select([id])
    if (items.get(id).kind === 'arrow' || !selected.has(id)) return
    track(e, (m) => {
      if (!drag) { if (!far(e, m)) return; startDrag(e) }
      moveDrag(m)
    }, (u, cancelled) => {
      if (drag) return endDrag(u, cancelled)
      if (was && !e.shiftKey && !e.ctrlKey && !e.metaKey && selected.size > 1) select([id])
    })
  })

  function pan(e, tap = false) {
    const from = { ...view }
    stage.classList.add('panning')
    let moved = false
    track(e, (m) => { if (!moved && !far(e, m)) return; moved = true; view = { ...from, x: from.x + m.clientX - e.clientX, y: from.y + m.clientY - e.clientY }; applyView() },
      () => { stage.classList.remove('panning'); if (tap && !moved) select([]) })
  }
  function area(e) {
    const keep = e.shiftKey ? [...selected] : []
    select(keep)
    const r = stage.getBoundingClientRect()
    track(e, (m) => {
      if (marquee.hidden && !far(e, m)) return
      marquee.hidden = false
      const x0 = Math.min(e.clientX, m.clientX), y0 = Math.min(e.clientY, m.clientY), x1 = Math.max(e.clientX, m.clientX), y1 = Math.max(e.clientY, m.clientY)
      Object.assign(marquee.style, { left: `${x0 - r.left}px`, top: `${y0 - r.top}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` })
      // les elements libres touches par le cadre (une colonne est prise entiere)
      const hit = [...els].filter(([id, c]) => { if (columnOf(items.get(id))) return false; const b = c.getBoundingClientRect(); return b.left < x1 && b.right > x0 && b.top < y1 && b.bottom > y0 }).map(([id]) => id)
      select([...keep, ...hit])
    }, () => { marquee.hidden = true })
  }

  function startDrag(e) {
    // le contenu d'une colonne selectionnee suit sa colonne
    const ids = [...selected].filter((id) => { const i = items.get(id); return i.kind !== 'arrow' && !selected.has(i.column) })
    const at = toWorld(e.clientX, e.clientY)
    drag = { moved: true, at, target: null, list: ids.map((id) => ({ id, e: els.get(id), box: rectOf(els.get(id)) })) }
    for (const d of drag.list) {
      if (d.e.parentNode !== world) { d.e.style.width = `${d.box.w}px`; world.append(d.e) }
      d.e.classList.add('dragging')
      d.e.style.zIndex = 1e9
    }
    stage.classList.add('moving')
    drag.mark = el('div', 'bd-insert')
  }
  function moveDrag(m) {
    const p = toWorld(m.clientX, m.clientY)
    drag.dx = p.x - drag.at.x; drag.dy = p.y - drag.at.y
    for (const d of drag.list) { d.e.style.left = `${d.box.x + drag.dx}px`; d.e.style.top = `${d.box.y + drag.dy}px` }
    setTarget(m)
    drawArrows()
  }
  function setTarget(m) {
    drag.mark.remove()
    if (drag.target) drag.target.e.classList.remove('drop')
    drag.target = targetAt(m.clientX, m.clientY, drag.list.some((d) => items.get(d.id).kind === 'column'))
    if (!drag.target) return
    drag.target.e.classList.add('drop')
    if (drag.target.column) drag.target.e.children[1].insertBefore(drag.mark, drag.target.before)
  }
  /** Ce que survole le pointeur : un tableau (carte ou fil d'Ariane), ou une colonne et la place dans celle-ci. */
  function targetAt(x, y, noColumn) {
    const at = document.elementFromPoint(x, y)
    const crumb = at && at.closest('[data-drop-board]')
    if (crumb) return { e: crumb, board: Number(crumb.dataset.dropBoard) }
    const card = at && at.closest('.bd-card')
    if (!card) return null
    const it = items.get(Number(card.dataset.id))
    if (it.kind === 'board') return { e: card, board: it.board }
    const col = card.closest('.bd-column')
    if (!col || noColumn) return null
    const before = [...col.children[1].children].find((c) => { if (!c.dataset.id) return false; const b = c.getBoundingClientRect(); return y < b.top + b.height / 2 }) || null
    return { e: col, column: Number(col.dataset.id), before }
  }
  /** Rangs d'une colonne apres insertion de `ids` avant l'element `before`. */
  function columnPatches(column, ids, before) {
    const order = childrenOf(column).map((i) => i.id).filter((id) => !ids.includes(id))
    const at = before ? order.indexOf(Number(before.dataset.id)) : order.length
    order.splice(at < 0 ? order.length : at, 0, ...ids)
    return order.map((id, pos) => ({ id, pos, column }))
  }
  function endDrag(u, cancelled) {
    const d = drag
    d.mark.remove()
    if (d.target) d.target.e.classList.remove('drop')
    for (const i of d.list) i.e.classList.remove('dragging')
    stage.classList.remove('moving')
    drag = null
    dragged = true
    setTimeout(() => { dragged = false }) // aucun clic n'a suivi (relache ailleurs)
    if (cancelled || u.type === 'pointercancel') return draw()
    const ids = [...d.list].sort((a, b) => a.box.y - b.box.y).map((i) => i.id)
    if (d.target && d.target.board) return transfer(ids, d.target.board).catch(failed)
    if (d.target) return change(columnPatches(d.target.column, ids, d.target.before))
    let z = Math.max(0, ...[...items.values()].map((i) => i.z))
    change(d.list.map((i) => ({ id: i.id, x: Math.round(i.box.x + d.dx), y: Math.round(i.box.y + d.dy), z: ++z, column: null })))
  }
  function resize(e, id) {
    const it = items.get(id), w = it.w
    let next = w
    track(e, (m) => { next = Math.round(Math.max(140, Math.min(1600, w + (m.clientX - e.clientX) / view.s))); els.get(id).style.width = `${next}px`; drawArrows() },
      (u, cancelled) => { if (cancelled || next === w) draw(); else change([{ id, w: next }]) })
  }

  // fleches : tirer la pastille d'un element vers un autre, ou l'outil Fleche (clic sur le depart, clic sur l'arrivee)
  function startConnect(e, id) {
    connect = { from: id }
    track(e, (m) => { Object.assign(connect, toWorld(m.clientX, m.clientY)); drawArrows() }, (u, cancelled) => { const c = cardAt(u.clientX, u.clientY); endConnect(cancelled || !c ? null : Number(c.dataset.id)) })
  }
  function endConnect(to) {
    const from = connect && connect.from
    connect = null
    setArrowMode(false)
    drawArrows()
    if (from && to && from !== to) create({ kind: 'arrow', from, to })
  }
  function arrowClick(e, id) {
    const card = id !== null && items.get(id).kind !== 'arrow' ? id : null
    if (card === null) return endConnect(null)
    if (connect && connect.from !== card) return endConnect(card)
    connect = { from: card }
    select([card])
    track(e, () => {}, (u) => { const c = cardAt(u.clientX, u.clientY); if (connect && c && Number(c.dataset.id) !== card) endConnect(Number(c.dataset.id)) })
  }
  stage.addEventListener('pointermove', (e) => { if (arrowMode && connect) { Object.assign(connect, toWorld(e.clientX, e.clientY)); drawArrows() } })
  function setArrowMode(on) {
    arrowMode = on
    stage.classList.toggle('arrowing', on)
    document.querySelector('[data-tool="arrow"]').classList.toggle('on', on)
  }

  stage.addEventListener('dblclick', (e) => {
    if (e.target.closest('.bd-field, input, a')) return
    const id = idAt(e.target)
    if (e.target.classList.contains('bd-bend')) { if (e.target.dataset.point !== undefined) unbend(items.get(id), Number(e.target.dataset.point)); return }
    if (id !== null) return openItem(items.get(id))
    const p = toWorld(e.clientX, e.clientY)
    create({ kind: 'note', x: p.x - 20, y: p.y - 20 }, { edit: true })
  })
  const openItem = (it) => { if (it.kind === 'drawing') openDrawing(it); else if (it.missing) toast('Ce board a ete supprime.'); else if (it.kind === 'board' || it.kind === 'ref') location.href = `${cfg.base}/${it.board}`; else edit(it.id) }

  // case a cocher d'une note : modifie la ligne correspondante du Markdown
  stage.addEventListener('change', (e) => {
    const line = e.target.dataset && e.target.dataset.line
    const it = line !== undefined && items.get(idAt(e.target))
    if (!it) return
    const lines = it.text.split('\n')
    lines[Number(line)] = lines[Number(line)].replace(/\[[ xX]\]/, e.target.checked ? '[x]' : '[ ]')
    change([{ id: it.id, text: lines.join('\n') }])
  })

  stage.addEventListener('wheel', (e) => {
    if (e.target.closest('textarea')) return
    e.preventDefault()
    if (e.ctrlKey || e.metaKey) return zoomAt(e.clientX, e.clientY, view.s * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.005))
    const k = e.deltaMode === 1 ? 30 : 1
    view.x -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k
    view.y -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k
    applyView()
  }, { passive: false })
  document.querySelector('.bd-zoom').addEventListener('click', (e) => {
    const z = e.target.dataset.zoom
    if (z === 'fit') fit(); else if (z) zoomCenter(z === 'one' ? 1 : z === 'in' ? view.s * 1.25 : view.s / 1.25)
  })

  // --- outils --------------------------------------------------------------------------------------------------------------------------------------------------------

  function middle(w = 280) {
    const r = stage.getBoundingClientRect()
    const p = toWorld(r.left + r.width / 2, r.top + r.height / 3)
    const at = { x: Math.round(p.x - w / 2), y: Math.round(p.y) }
    while ([...items.values()].some((i) => !i.column && i.x === at.x && i.y === at.y)) { at.x += 24; at.y += 24 } // ne pas cacher l'element ajoute juste avant
    return at
  }
  /** Ou coller : sous la souris si elle est sur le tableau, sinon au milieu. */
  let mouse = null
  stage.addEventListener('pointermove', (e) => { mouse = { clientX: e.clientX, clientY: e.clientY } })
  stage.addEventListener('pointerleave', () => { mouse = null })
  const pasteSpot = () => { if (!mouse) return middle(); const p = toWorld(mouse.clientX, mouse.clientY); return { x: Math.round(p.x), y: Math.round(p.y) } }
  async function addTool(kind, at) {
    if (editing) await finish()
    if (kind === 'arrow') { connect = null; setArrowMode(!arrowMode); if (arrowMode) toast("Clique l'element de depart, puis celui d'arrivee (Echap : annuler)."); return }
    if (kind === 'image') return imageDialog(at)
    if (kind === 'ref') return refDialog(at)
    if (kind === 'link') return linkDialog(null, at)
    if (kind === 'drawing') { const it = await create({ kind, ...at }); if (it) openDrawing(it, undoStack.at(-1)); return }
    create({ kind, ...at }, { edit: true })
  }
  for (const b of document.querySelectorAll('[data-tool]')) {
    const kind = b.dataset.tool
    let ghost = null
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || kind === 'arrow') return
      track(e, (m) => {
        if (!ghost) { if (!far(e, m)) return; ghost = el('div', 'bd-ghost', b.textContent); document.body.append(ghost) }
        ghost.style.left = `${m.clientX}px`; ghost.style.top = `${m.clientY}px`
      }, (u, cancelled) => {
        if (!ghost) return
        ghost.remove(); ghost = null
        b.dataset.skip = '1'; setTimeout(() => { delete b.dataset.skip })
        const over = document.elementFromPoint(u.clientX, u.clientY)
        if (cancelled || !over || !stage.contains(over)) return
        const p = toWorld(u.clientX, u.clientY)
        const t = kind === 'column' ? null : targetAt(u.clientX, u.clientY, false)
        addTool(kind, { x: p.x - 20, y: p.y - 20, ...(t && t.column ? { column: t.column } : {}) })
      })
    })
    b.addEventListener('click', () => { if (!b.dataset.skip) addTool(kind, kind === 'arrow' ? null : middle()) })
  }
  for (const b of document.querySelectorAll('.bd-dialog [data-close]')) b.addEventListener('click', () => b.closest('dialog').close())

  let place = null // ou poser l'image ou le lien choisi dans la fenetre
  let linkItem = null
  function linkDialog(it, at) {
    linkItem = it; place = at
    const f = $('bd-link-form').elements
    f.url.value = it ? it.url : ''; f.text.value = it ? it.text : ''
    $('bd-link').showModal()
  }
  $('bd-link-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target.elements
    const v = { url: f.url.value, text: f.text.value }
    try { if (!/^https?:\/\/./i.test(v.url.trim()) && /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(v.url.trim())) throw 0; new URL(/^https?:/i.test(v.url.trim()) ? v.url.trim() : `https://${v.url.trim()}`) } catch { f.url.setCustomValidity('Indique un lien http(s).'); f.url.reportValidity(); return }
    $('bd-link').close()
    if (linkItem) change([{ id: linkItem.id, ...v }]); else create({ kind: 'link', ...place, ...v })
  })
  $('bd-link-form').elements.url.addEventListener('input', (e) => e.target.setCustomValidity(''))

  // reference : liste de tous les boards du projet, un ou plusieurs a la fois
  let boards = []
  const picked = new Set()
  async function refDialog(at) {
    place = at
    picked.clear(); boards = []
    $('bd-ref-q').value = ''
    $('bd-ref-msg').textContent = 'Chargement…'
    listRefs()
    $('bd-ref').showModal()
    try { boards = (await request(`${cfg.url}/boards`, { cache: 'no-store' })).boards; listRefs() } catch (e) { $('bd-ref-msg').textContent = e.message }
  }
  const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  function listRefs() {
    const words = plain($('bd-ref-q').value).split(/\s+/).filter(Boolean)
    const list = $('bd-ref-list')
    const here = new Set([...items.values()].filter((i) => i.kind === 'ref').map((i) => i.board))
    list.textContent = ''
    for (const b of boards) {
      if (!words.every((w) => plain(`${b.title} ${b.path}`).includes(w))) continue
      const row = el('label', 'bd-ref-row'), box = el('input')
      box.type = 'checkbox'; box.checked = picked.has(b.id)
      box.onchange = () => { if (box.checked) picked.add(b.id); else picked.delete(b.id); refButton() }
      const t = el('span'); t.append(el('strong', '', `${b.icon} ${b.title}`.trim()), el('small', 'muted', [b.path, here.has(b.id) ? 'deja reference ici' : ''].filter(Boolean).join(' · ')))
      row.append(box, t)
      list.append(row)
    }
    if (boards.length) $('bd-ref-msg').textContent = list.childElementCount ? '' : 'Aucun board ne correspond.'
    refButton()
  }
  function refButton() { $('bd-ref-add').disabled = !picked.size; $('bd-ref-add').textContent = picked.size > 1 ? `Ajouter ${picked.size} references` : 'Ajouter' }
  $('bd-ref-q').addEventListener('input', listRefs)
  $('bd-ref-add').addEventListener('click', async () => {
    $('bd-ref').close()
    const undone = undoStack.length
    const made = []
    for (const b of boards.filter((x) => picked.has(x.id))) {
      const item = await create({ kind: 'ref', ...place, y: place.y + 90 * made.length, target: b.id })
      if (!item) break
      made.push(item.id)
    }
    undoStack.splice(undone) // une seule annulation pour tout l'ajout
    if (made.length) { undoStack.push(() => remove(made.filter((id) => items.has(id)), false)); select(made) }
  })

  let iconItem = null
  function iconDialog(it) {
    iconItem = it
    $('bd-icon-form').elements.icon.value = ''
    for (const b of document.querySelectorAll('.bd-icons [data-icon]')) b.classList.toggle('on', b.dataset.icon === it.icon)
    $('bd-icon').showModal()
  }
  const setIcon = (icon) => { $('bd-icon').close(); change([{ id: iconItem.id, icon }]) }
  $('bd-icon').addEventListener('click', (e) => { const b = e.target.closest('[data-icon]'); if (b) setIcon(b.dataset.icon) })
  $('bd-icon-form').addEventListener('submit', (e) => { e.preventDefault(); setIcon(e.target.elements.icon.value.trim()) })

  let pickTimer = null, pickRun = 0
  async function loadPicker() {
    const run = ++pickRun
    const grid = $('bd-grid'), msg = $('bd-msg')
    msg.textContent = 'Chargement…'
    try {
      const { items: list } = await request(`${cfg.picker}?source=${encodeURIComponent($('bd-source').value)}&q=${encodeURIComponent($('bd-q').value.trim())}`, { cache: 'no-store' })
      if (run !== pickRun) return
      grid.textContent = ''
      for (const i of list) {
        const b = el('button', 'picker-item'); b.type = 'button'; b.title = i.title
        const img = el('img'); img.src = i.url; img.alt = i.title; img.loading = 'lazy'
        b.append(img, el('span', '', i.title), el('small', 'muted', i.detail || ''))
        b.onclick = () => { $('bd-image').close(); create({ kind: 'image', ...place, source: i.source, ref: i.id }) }
        grid.append(b)
      }
      msg.textContent = list.length ? '' : $('bd-source').value === 'model' ? 'Aucun modele valide avec une image.' : 'Aucune image triee ne correspond.'
    } catch (e) { msg.textContent = e.message }
  }
  function imageDialog(at) { place = at; $('bd-image').showModal(); loadPicker() }
  $('bd-source').addEventListener('change', loadPicker)
  $('bd-q').addEventListener('input', () => { clearTimeout(pickTimer); pickTimer = setTimeout(loadPicker, 250) })
  $('bd-file').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; $('bd-image').close(); addFiles(files, place) })

  /** Images : televersees. Fichiers .md / .txt : une note avec leur contenu. */
  async function addFiles(files, at) {
    let n = 0
    for (const f of files) {
      const spot = { ...at, x: at.x + 30 * n, y: at.y + 30 * n }
      try {
        if (/^image\/(png|jpeg|webp|gif)$/.test(f.type)) {
          const ref = await queue(() => request(`${cfg.url}/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f }))
          await create({ kind: 'image', ...spot, ...ref })
        } else if (/\.(md|markdown|txt)$/i.test(f.name)) await create({ kind: 'note', ...spot, w: 420, text: await f.text() })
        else { toast(`« ${f.name} » : seuls les images et les fichiers Markdown ou texte peuvent etre poses ici.`); continue }
        n++
      } catch (e) { toast(`« ${f.name} » : ${e.message}`) }
    }
  }
  stage.addEventListener('dragover', (e) => { if (e.dataTransfer && e.dataTransfer.types.includes('Files')) { e.preventDefault(); stage.classList.add('file-over') } })
  stage.addEventListener('dragleave', () => stage.classList.remove('file-over'))
  stage.addEventListener('drop', (e) => {
    e.preventDefault()
    stage.classList.remove('file-over')
    const t = targetAt(e.clientX, e.clientY, false)
    addFiles([...e.dataTransfer.files], { ...toWorld(e.clientX, e.clientY), ...(t && t.column ? { column: t.column } : {}) })
  })

  // --- clavier et presse-papiers -----------------------------------------------------------------------------------------------------------------------------------

  const busy = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'checkbox' || document.querySelector('dialog[open]')
  function pasteText(text) {
    if (!text) return
    if (/^https?:\/\/\S+$/.test(text)) create({ kind: 'link', ...pasteSpot(), url: text })
    else create({ kind: 'note', ...pasteSpot(), w: text.length > 600 ? 420 : 280, text })
  }
  document.addEventListener('paste', (e) => {
    if (busy(e) || !e.clipboardData) return
    const c = copiedClip(e.clipboardData)
    // d'un autre projet aussi : le serveur verifie que le board copie est a cet utilisateur ; sinon (autre compte), seul le texte est colle
    if (c) { e.preventDefault(); const plain = e.clipboardData.getData('text/plain').trim(); return pasteCopied(c, () => pasteText(plain)) } // presse-papiers illisible apres l'evenement : texte lu tout de suite
    const files = [...e.clipboardData.files]
    const text = e.clipboardData.getData('text/plain').trim()
    if (!files.length && !text) return
    e.preventDefault()
    if (files.length) addFiles(files, pasteSpot())
    else pasteText(text)
  })
  document.addEventListener('keydown', (e) => {
    if (busy(e)) return
    const onButton = e.target.closest && e.target.closest('button, a')
    if (e.key === ' ' && !onButton) { e.preventDefault(); spaceDown = true; stage.classList.add('space'); return }
    const mod = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    const one = selected.size === 1 ? items.get([...selected][0]) : null
    if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
    else if (mod && key === 'a') { e.preventDefault(); select([...items.values()].filter((i) => !columnOf(i)).map((i) => i.id)) }
    // declenche l'evenement copy / cut meme si aucun texte n'est selectionne dans la page
    else if (mod && (key === 'c' || key === 'x') && selected.size) { if (document.execCommand(key === 'c' ? 'copy' : 'cut')) e.preventDefault() }
    else if (mod && key === 'd') { e.preventDefault(); duplicate() }
    else if (mod && key === '0') { e.preventDefault(); zoomCenter(1) }
    else if (mod || e.altKey) return
    else if (e.key === 'Escape') { if (arrowMode || connect) endConnect(null); else select([]) }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) { e.preventDefault(); remove([...selected]).catch(failed) }
    else if (e.key === 'F2' && one) { e.preventDefault(); edit(one.id) }
    else if (e.key === 'Enter' && one && !onButton) { e.preventDefault(); openItem(one) }
    else if (/^Arrow/.test(e.key) && selected.size && !onButton) {
      e.preventDefault()
      const d = e.shiftKey ? 24 : 4
      const [dx, dy] = { ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] }[e.key]
      change([...selected].map((id) => items.get(id)).filter((i) => i.kind !== 'arrow' && !columnOf(i)).map((i) => ({ id: i.id, x: i.x + dx, y: i.y + dy })))
    }
  })
  document.addEventListener('keyup', (e) => { if (e.key === ' ') { spaceDown = false; stage.classList.remove('space') } })
  window.addEventListener('blur', () => { spaceDown = false; stage.classList.remove('space') })
  // retour sur la page : ce qui a change dans un autre onglet ou sur un autre appareil
  window.addEventListener('focus', () => { if (!pending && !drag && !editing) reload() })

  // --- depart --------------------------------------------------------------------------------------------------------------------------------------------------------

  let stored = null
  try { stored = JSON.parse(localStorage.getItem(viewKey)) } catch { /* illisible */ }
  if (stored && [stored.x, stored.y, stored.s].every(Number.isFinite) && stored.s > 0) view = stored
  applyView()
  draw()
  if (!stored) fit()
})()
