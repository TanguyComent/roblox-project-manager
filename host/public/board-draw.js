// Dessins du contexte v2 : rendu des traits (apercu d'une carte) et editeur plein ecran, pense pour un iPad et un stylet. Utilise par boards.js, qui s'occupe de l'enregistrement.
//
// Un dessin est une liste de traits vectoriels sur une feuille sans bord. Format enregistre (voir cleanDrawing dans src/boards.ts) :
//   { bg: 'dark' | 'light', strokes: [{ t: 'pen' | 'marker', c: 'ink' | '#rrggbb', s: epaisseur, p: [x, y, pression, dx, dy, pression...] }] }   (dixiemes de pixel, pression sur 100)
// A l'ecran, p contient les positions reelles : [x, y, pression 0-1, ...].
//
// Gestes : le stylet dessine toujours. Des qu'un stylet a servi, le doigt deplace la feuille au lieu de dessiner (et la paume est ignoree). Deux doigts : deplacer et zoomer ;
// tape a deux doigts : annuler ; a trois doigts : retablir.
window.BoardInk = (() => {
  const INK = { dark: '#f1f3fa', light: '#14161f' }
  const PAPER = { dark: '#12141c', light: '#fbfbf7' }
  const COLORS = [['ink', 'Encre'], ['#8b7bff', 'Violet'], ['#4f8dff', 'Bleu'], ['#2fc08a', 'Vert'], ['#f2c230', 'Jaune'], ['#ff8a3c', 'Orange'], ['#ff5468', 'Rouge'], ['#8a90a6', 'Gris']]
  const SIZES = { pen: [2, 4, 8, 16], marker: [12, 20, 32, 48], eraser: [12, 24, 48, 90] }
  const MARGIN = 14, MIN_W = 300, MIN_H = 180 // memes valeurs que src/boards.ts (proportions de la carte)

  // --- format ----------------------------------------------------------------------------------------------------------------------------------------------

  function decode(data) {
    return ((data && data.strokes) || []).map((s) => {
      const p = new Array(s.p.length)
      let x = 0, y = 0
      for (let i = 0; i < s.p.length; i += 3) { x += s.p[i]; y += s.p[i + 1]; p[i] = x / 10; p[i + 1] = y / 10; p[i + 2] = s.p[i + 2] / 100 }
      return { t: s.t, c: s.c, s: s.s, p }
    })
  }
  function encode(bg, strokes) {
    return { bg, strokes: strokes.map((s) => {
      const p = new Array(s.p.length)
      let x = 0, y = 0
      for (let i = 0; i < s.p.length; i += 3) { const nx = Math.round(s.p[i] * 10), ny = Math.round(s.p[i + 1] * 10); p[i] = nx - x; p[i + 1] = ny - y; p[i + 2] = Math.round(s.p[i + 2] * 100); x = nx; y = ny }
      return { t: s.t, c: s.c, s: s.s, p }
    }) }
  }

  // --- rendu --------------------------------------------------------------------------------------------------------------------------------------------------

  /** Rectangle occupe par un trait, epaisseur comprise (garde en memoire : un trait ne change jamais, il est remplace). */
  function boxOf(s) {
    if (s.box) return s.box
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (let i = 0; i < s.p.length; i += 3) { const x = s.p[i], y = s.p[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
    return (s.box = { x0: x0 - s.s, y0: y0 - s.s, x1: x1 + s.s, y1: y1 + s.s })
  }
  /** Cadre de tout le dessin, jamais trop petit (un point ne doit pas remplir la carte). */
  function frame(strokes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const s of strokes) { const b = boxOf(s); x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0); x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1) }
    if (!strokes.length) { x0 = y0 = x1 = y1 = 0 }
    const w = Math.max(MIN_W, x1 - x0 + 2 * MARGIN), h = Math.max(MIN_H, y1 - y0 + 2 * MARGIN)
    return { x: (x0 + x1 - w) / 2, y: (y0 + y1 - h) / 2, w, h }
  }
  const widthAt = (s, pr) => (s.t === 'marker' ? s.s : Math.max(0.4, Math.round(s.s * (0.3 + 1.2 * pr) * 5) / 5))

  /**
   * Trace les segments d'un trait, du point `from` jusqu'a la fin ; courbes passant par le milieu de deux points voisins, pour un trait lisse. Les segments voisins de meme
   * epaisseur partagent un chemin. `end` : le trait est fini, aller jusqu'au dernier point. Renvoie le point ou reprendre.
   */
  function segments(g, s, from, end) {
    const p = s.p, n = p.length / 3
    if (n === 1) {
      if (!end && from) return from
      g.beginPath(); g.arc(p[0], p[1], widthAt(s, p[2]) / 2, 0, 7); g.fill()
      return 0
    }
    const mx = (i) => (p[3 * i - 3] + p[3 * i]) / 2, my = (i) => (p[3 * i - 2] + p[3 * i + 1]) / 2
    let width = 0
    const at = (pr, x, y) => { const w = widthAt(s, pr); if (w === width) return; if (width) g.stroke(); width = w; g.lineWidth = w; g.beginPath(); g.moveTo(x, y) }
    let i = Math.max(1, from)
    if (i === 1) { at(p[2], p[0], p[1]); g.lineTo(mx(1), my(1)) }
    for (; i < n - 1; i++) {
      // la pression change d'un point a l'autre : la courbe est coupee en morceaux, pour une epaisseur qui varie sans crans
      const ax = mx(i), ay = my(i), cx = p[3 * i], cy = p[3 * i + 1], bx = mx(i + 1), by = my(i + 1)
      const pa = (p[3 * i - 1] + p[3 * i + 2]) / 2, pb = (p[3 * i + 2] + p[3 * i + 5]) / 2
      const k = Math.min(12, Math.max(1, Math.ceil(Math.abs(widthAt(s, pb) - widthAt(s, pa)) / 0.3)))
      let x = ax, y = ay
      for (let j = 0; j < k; j++) {
        const t = j / k, u = (j + 1) / k, v = 1 - u
        at(pa + (pb - pa) * (t + u) / 2, x, y)
        x = v * v * ax + 2 * u * v * cx + u * u * bx; y = v * v * ay + 2 * u * v * cy + u * u * by
        g.quadraticCurveTo((1 - t) * (v * ax + u * cx) + t * (v * cx + u * bx), (1 - t) * (v * ay + u * cy) + t * (v * cy + u * by), x, y)
      }
    }
    if (end) { at(p[3 * n - 1], mx(n - 1), my(n - 1)); g.lineTo(p[3 * n - 3], p[3 * n - 2]) }
    if (width) g.stroke()
    return i
  }
  function brush(g, s, bg) { g.lineCap = g.lineJoin = 'round'; g.strokeStyle = g.fillStyle = s.c === 'ink' ? INK[bg] : s.c }
  const MARKER = 0.38 // opacite du feutre
  function paint(g, s, bg) {
    brush(g, s, bg)
    g.globalAlpha = s.t === 'marker' ? MARKER : 1
    segments(g, s, 0, true)
    g.globalAlpha = 1
  }

  /** Apercu dans une carte : tout le dessin, sur sa feuille. */
  function preview(canvas, data, width, ratio) {
    const strokes = decode(data), f = frame(strokes), k = Math.min(2, 1600 / width)
    canvas.width = Math.round(width * k); canvas.height = Math.round(width * ratio * k)
    const g = canvas.getContext('2d'), s = Math.min(canvas.width / f.w, canvas.height / f.h)
    g.fillStyle = PAPER[data.bg] || PAPER.dark
    g.fillRect(0, 0, canvas.width, canvas.height)
    g.setTransform(s, 0, 0, s, canvas.width / 2 - (f.x + f.w / 2) * s, canvas.height / 2 - (f.y + f.h / 2) * s)
    for (const t of strokes) paint(g, t, data.bg)
  }

  // --- gomme -------------------------------------------------------------------------------------------------------------------------------------------------

  function near(x, y, a, b, r) {
    const dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy
    const t = l ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / l)) : 0
    return Math.hypot(x - a.x - t * dx, y - a.y - t * dy) < r
  }
  /** Ce qui reste d'un trait apres un passage de gomme de a vers b : le trait lui-meme s'il n'est pas touche, sinon ses morceaux. */
  function cut(s, a, b, r) {
    const box = boxOf(s)
    if (box.x1 < Math.min(a.x, b.x) - r || box.x0 > Math.max(a.x, b.x) + r || box.y1 < Math.min(a.y, b.y) - r || box.y0 > Math.max(a.y, b.y) + r) return [s]
    const reach = r + s.s / 3, step = Math.max(1, r / 2), p = s.p, parts = []
    let run = [], hit = false
    const put = (x, y, pr) => { if (near(x, y, a, b, reach)) { hit = true; if (run.length > 3) parts.push(run); run = [] } else run.push(x, y, pr) }
    put(p[0], p[1], p[2])
    for (let i = 3; i < p.length; i += 3) { // un long segment droit est d'abord decoupe, pour n'effacer que ce que touche la gomme
      const n = Math.max(1, Math.ceil(Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2]) / step))
      for (let j = 1; j <= n; j++) { const t = j / n; put(p[i - 3] + (p[i] - p[i - 3]) * t, p[i - 2] + (p[i + 1] - p[i - 2]) * t, p[i - 1] + (p[i + 2] - p[i - 1]) * t) }
    }
    if (!hit) return [s]
    if (run.length > 3) parts.push(run)
    return parts.map((q) => ({ t: s.t, c: s.c, s: s.s, p: q }))
  }

  // --- editeur -----------------------------------------------------------------------------------------------------------------------------------------------

  const PREFS = 'bd-draw'
  const prefs = { tool: 'pen', color: 'ink', sizes: { pen: 1, marker: 1, eraser: 1 }, finger: true, pen: false }
  try { const p = JSON.parse(localStorage.getItem(PREFS)); if (p && SIZES[p.tool] && p.sizes && typeof p.color === 'string') Object.assign(prefs, p) } catch { /* illisible */ }
  const keep = () => { try { localStorage.setItem(PREFS, JSON.stringify(prefs)) } catch { /* stockage indisponible */ } }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e }

  /**
   * Ouvre l'editeur. o : { dialog, data, save(data) -> Promise, done(vide) }. Enregistre tout seul apres chaque pause, et a la fermeture.
   */
  function open(o) {
    const { dialog } = o
    const area = dialog.querySelector('.bd-draw-area'), [base, live] = area.querySelectorAll('canvas'), bar = dialog.querySelector('.bd-draw-bar')
    const g = base.getContext('2d'), lg = live.getContext('2d')
    const abort = new AbortController()
    const on = (target, type, run, opts) => target.addEventListener(type, run, { signal: abort.signal, ...opts })
    let bg = o.data && o.data.bg === 'light' ? 'light' : 'dark'
    let strokes = decode(o.data)
    let undone = [], done = []          // listes de traits precedentes / suivantes : les traits ne changent jamais, une copie de la liste suffit
    let view = { x: 0, y: 0, s: 1 }
    let shown = view                    // vue avec laquelle `base` a ete dessine
    let dpr = 1, W = 0, H = 0

    // --- affichage

    const matrix = (c) => c.setTransform(dpr * view.s, 0, 0, dpr * view.s, dpr * view.x, dpr * view.y)
    function redraw(r) {
      g.save()
      matrix(g)
      if (r) { // bords ronds au pixel : sinon chaque passage de gomme laisserait un lisere
        const px = (v, o, f) => (f((v * view.s + o) * dpr) / dpr - o) / view.s
        r = { x0: px(r.x0, view.x, Math.floor), y0: px(r.y0, view.y, Math.floor), x1: px(r.x1, view.x, Math.ceil), y1: px(r.y1, view.y, Math.ceil) }
        g.beginPath(); g.rect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0); g.clip()
      }
      g.clearRect(-view.x / view.s, -view.y / view.s, W / view.s, H / view.s)
      const v = r || { x0: -view.x / view.s, y0: -view.y / view.s, x1: (W - view.x) / view.s, y1: (H - view.y) / view.s }
      for (const s of strokes) { const b = boxOf(s); if (b.x1 > v.x0 && b.x0 < v.x1 && b.y1 > v.y0 && b.y0 < v.y1) paint(g, s, bg) }
      g.restore()
      if (!r) { shown = view; base.style.transform = '' }
    }
    let frameId = 0, cost = 0
    /** Pendant un geste, un gros dessin est d'abord deplace tel quel, puis redessine net a la fin. */
    function moved(final) {
      const k = view.s / shown.s
      base.style.transform = `translate(${view.x - shown.x * k}px, ${view.y - shown.y * k}px) scale(${k})`
      paper()
      if (!final && cost > 12) return
      if (!frameId) frameId = requestAnimationFrame(() => { frameId = 0; const t = performance.now(); redraw(); cost = performance.now() - t })
    }
    function paper() {
      const step = 32 * view.s * (view.s < 0.4 ? 4 : view.s > 2.5 ? 0.25 : 1)
      area.style.backgroundColor = PAPER[bg]
      area.style.backgroundImage = `radial-gradient(circle, ${bg === 'dark' ? '#2a2e3d' : '#d9d9d0'} 1px, transparent 1.4px)`
      area.style.backgroundSize = `${step}px ${step}px`
      area.style.backgroundPosition = `${view.x}px ${view.y}px`
    }
    function resize() {
      const r = area.getBoundingClientRect()
      if (!r.width || (r.width === W && r.height === H && dpr === Math.min(3, devicePixelRatio || 1))) return
      W = r.width; H = r.height; dpr = Math.min(3, devicePixelRatio || 1)
      for (const c of [base, live]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr) }
      paper(); redraw()
    }
    function fit() {
      if (!strokes.length) view = { x: W / 2, y: H / 2, s: 1 }
      else { const f = frame(strokes), s = Math.max(0.1, Math.min(1, (W - 40) / f.w, (H - 40) / f.h)); view = { s, x: W / 2 - (f.x + f.w / 2) * s, y: H / 2 - (f.y + f.h / 2) * s } }
      moved(true)
    }
    function zoomAt(x, y, s) { s = Math.max(0.1, Math.min(10, s)); const k = s / view.s; view = { s, x: x - (x - view.x) * k, y: y - (y - view.y) * k } }
    const local = (e) => { const r = area.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top } }
    const world = (e) => { const p = local(e); return { x: (p.x - view.x) / view.s, y: (p.y - view.y) / view.s } }

    // --- enregistrement

    let version = 0, saved = 0, saving = null, timer = null
    const status = el('span', 'bd-draw-status'); status.setAttribute('role', 'status')
    function changed() { version++; status.textContent = ''; buttons(); clearTimeout(timer); timer = setTimeout(() => flush().catch(() => {}), 1500) }
    function flush() {
      clearTimeout(timer)
      if (saving) return saving.then(flush)
      if (version === saved) return Promise.resolve()
      const v = version
      status.textContent = 'Enregistrement…'
      saving = o.save(encode(bg, strokes)).then(() => { saved = v; if (version === v) status.textContent = 'Enregistre' }, (e) => {
        status.textContent = `Non enregistre : ${e.message}`
        timer = setTimeout(() => flush().catch(() => {}), 5000)
        throw e
      }).finally(() => { saving = null })
      return saving
    }
    let closing = false
    async function close() {
      if (closing) return
      closing = true
      if (stroke) finish()
      try { await flush() } catch { if (!window.confirm("Ce dessin n'est pas enregistre (connexion ?). Fermer quand meme et perdre les derniers traits ?")) { closing = false; return } }
      clearTimeout(timer)
      abort.abort(); observer.disconnect()
      dialog.close()
      bar.textContent = ''; status.remove()
      base.width = live.width = 0 // rend la memoire tout de suite (iPad)
      o.done(!strokes.length)
    }

    // --- historique

    function replace(next) { done.push(strokes); if (done.length > 200) done.shift(); undone = []; strokes = next }
    function undo() { if (stroke || !done.length) return; undone.push(strokes); strokes = done.pop(); redraw(); changed() }
    function redo() { if (stroke || !undone.length) return; done.push(strokes); strokes = undone.pop(); redraw(); changed() }

    // --- trait en cours

    let stroke = null // { id, type, eraser, s (trait), drawn, last, before }
    function begin(e) {
      const eraser = prefs.tool === 'eraser' || e.button === 2 || e.button === 5 || (e.buttons & 32) !== 0 // 5 / 32 : bout gomme ou bouton du stylet
      const p = world(e)
      stroke = { id: e.pointerId, type: e.pointerType, eraser, last: p, before: strokes }
      if (eraser) { wipe(p); return }
      const t = prefs.tool === 'marker' ? 'marker' : 'pen'
      stroke.s = { t, c: prefs.color, s: SIZES[t][prefs.sizes[t]], p: [p.x, p.y, force(e, null)] }
      stroke.drawn = 0
      live.style.opacity = t === 'marker' ? MARKER : 1
      ink()
    }
    /** Pression lissee ; la souris et le doigt n'en donnent pas. */
    function force(e, before) {
      const raw = e.pointerType === 'pen' ? e.pressure || 0.05 : 0.5
      return before === null ? raw : before * 0.6 + raw * 0.4
    }
    function extend(e) {
      const list = e.getCoalescedEvents ? e.getCoalescedEvents() : []
      for (const m of list.length ? list : [e]) {
        const p = world(m)
        if (stroke.eraser) { wipe(p); continue }
        const q = stroke.s.p, n = q.length
        if (Math.hypot(p.x - q[n - 3], p.y - q[n - 2]) * view.s < 1.2) { if (n === 3) q[2] = Math.max(q[2], force(m, q[2])); continue }
        q.push(p.x, p.y, force(m, q[n - 1]))
      }
      if (!stroke.eraser) ink()
    }
    function ink() {
      matrix(lg)
      brush(lg, stroke.s, bg)
      stroke.drawn = segments(lg, stroke.s, stroke.drawn, false)
    }
    const clearLive = () => { lg.setTransform(1, 0, 0, 1, 0, 0); lg.clearRect(0, 0, live.width, live.height) }
    function wipe(p) {
      const r = SIZES.eraser[prefs.sizes.eraser] / 2 / view.s, a = stroke.last
      stroke.last = p
      const next = strokes.flatMap((s) => cut(s, a, p, r))
      showEraser(p, r)
      if (next.length === strokes.length && next.every((s, i) => s === strokes[i])) return
      strokes = next
      const m = r + 50 // au-dela du plus gros trait
      redraw({ x0: Math.min(a.x, p.x) - m, y0: Math.min(a.y, p.y) - m, x1: Math.max(a.x, p.x) + m, y1: Math.max(a.y, p.y) + m })
    }
    function showEraser(p, r) {
      clearLive(); matrix(lg)
      live.style.opacity = 1
      lg.beginPath(); lg.arc(p.x, p.y, r, 0, 7); lg.lineWidth = 1.5 / view.s; lg.strokeStyle = '#8a90a6'; lg.stroke()
    }
    function finish() {
      const s = stroke
      stroke = null
      clearLive()
      if (s.eraser) { if (strokes !== s.before) { const now = strokes; strokes = s.before; replace(now); changed() } return }
      replace([...strokes, s.s])
      matrix(g); paint(g, s.s, bg)
      changed()
    }
    function drop() { // geste abandonne : rien ne doit rester
      const s = stroke
      stroke = null
      clearLive()
      if (s.eraser && strokes !== s.before) { strokes = s.before; redraw() }
    }

    // --- pointeurs

    const touches = new Map()
    let move = null      // { from: vue de depart, points, on } : deplacement ou zoom en cours
    let tap = null       // { n, t, moved } : tape a plusieurs doigts
    let penUp = -1e9, space = false
    const points = () => [...touches.values()].slice(0, 2)
    const startMove = () => { move = { from: view, points: points().map((p) => ({ ...p })), on: !!(move && move.on) } }

    function down(e) {
      e.preventDefault()
      const mode = e.pointerType
      if (mode === 'touch') {
        if ((stroke && stroke.type === 'pen') || performance.now() - penUp < 400) return // la paume, pendant que le stylet ecrit
        try { area.setPointerCapture(e.pointerId) } catch { /* pointeur deja parti */ }
        touches.set(e.pointerId, local(e))
        if (touches.size === 1) { tap = { n: 1, t: performance.now(), moved: false }; if (prefs.finger && !stroke) return begin(e) } else { tap.n = Math.max(tap.n, touches.size); if (stroke && stroke.type === 'touch') drop() }
        return startMove()
      }
      if (stroke) { if (mode !== 'pen' || stroke.type === 'pen') return; drop() }
      try { area.setPointerCapture(e.pointerId) } catch { /* pointeur deja parti */ }
      if (mode === 'pen') {
        if (move) { view = move.from; moved(true) } // la paume etait posee avant la pointe : oublier son geste
        touches.clear(); move = tap = null
        if (!prefs.pen) { prefs.pen = true; prefs.finger = false; keep(); buttons() }
      } else if (e.button === 1 || space) { touches.set(e.pointerId, local(e)); tap = null; return startMove() }
      begin(e)
    }
    function onMove(e) {
      if (stroke && e.pointerId === stroke.id) return extend(e)
      if (!touches.has(e.pointerId)) return
      touches.set(e.pointerId, local(e))
      if (!move) return
      const a = move.points, b = points()
      if (a.length !== b.length) return
      if (!move.on && b.every((p, i) => Math.hypot(p.x - a[i].x, p.y - a[i].y) < 8)) return
      move.on = true
      if (tap) tap.moved = true
      const mid = (p) => (p.length > 1 ? { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 } : p[0])
      const m0 = mid(a), m1 = mid(b), gap = (p) => Math.max(20, Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y))
      view = move.from
      if (b.length > 1) zoomAt(m0.x, m0.y, view.s * gap(b) / gap(a))
      view = { s: view.s, x: view.x + m1.x - m0.x, y: view.y + m1.y - m0.y }
      moved(false)
    }
    function up(e) {
      if (stroke && e.pointerId === stroke.id) {
        if (e.pointerType === 'pen') penUp = performance.now()
        touches.delete(e.pointerId)
        return e.type === 'pointercancel' && e.pointerType === 'touch' ? drop() : finish()
      }
      if (!touches.delete(e.pointerId)) return
      if (touches.size) return startMove()
      const was = move && move.on
      move = null
      if (was) moved(true)
      else if (tap && e.type === 'pointerup' && performance.now() - tap.t < 350) { if (tap.n === 2) undo(); else if (tap.n === 3) redo() }
      tap = null
    }
    on(area, 'pointerdown', down); on(area, 'pointermove', onMove); on(area, 'pointerup', up); on(area, 'pointercancel', up)
    on(area, 'contextmenu', (e) => e.preventDefault())
    // Safari : pas de loupe, de selection, d'ecriture manuscrite (Scribble) ni de zoom de page pendant un trait
    for (const t of ['touchstart', 'touchmove', 'touchend']) on(area, t, (e) => e.preventDefault(), { passive: false })
    for (const t of ['gesturestart', 'gesturechange']) on(dialog, t, (e) => e.preventDefault(), { passive: false })
    on(area, 'wheel', (e) => {
      e.preventDefault()
      const k = e.deltaMode === 1 ? 30 : 1, p = local(e)
      if (e.ctrlKey || e.metaKey) zoomAt(p.x, p.y, view.s * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.005))
      else view = { s: view.s, x: view.x - (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k, y: view.y - (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k }
      moved(true)
    }, { passive: false })

    on(dialog, 'cancel', (e) => { e.preventDefault(); close() })
    on(dialog, 'keydown', (e) => {
      const key = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey
      if (key === ' ' && !e.target.closest('button, input')) { e.preventDefault(); space = true } else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); redo() } else if (mod && key === 'z') { e.preventDefault(); undo() } else if (!mod && { p: 1, f: 1, g: 1 }[key]) tool({ p: 'pen', f: 'marker', g: 'eraser' }[key])
    })
    on(dialog, 'keyup', (e) => { if (e.key === ' ') space = false })
    on(document, 'visibilitychange', () => { if (document.hidden) flush().catch(() => {}) }) // iPad : on passe a une autre app
    on(window, 'beforeunload', (e) => { if (version !== saved) { flush().catch(() => {}); e.preventDefault() } })

    // --- barre d'outils

    const icon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
    const TOOLS = [['pen', 'Stylo', 'Stylo (P)', '<path d="m4 20 1-5L16 4l4 4L9 19z"/><path d="m13.5 6.5 4 4"/>'], ['marker', 'Feutre', 'Feutre translucide (F)', '<path d="m9 14 8-10 4 3-8 10z"/><path d="m9 14-2 4 2 1 4-2M3 21h8"/>'], ['eraser', 'Gomme', 'Gomme (G)', '<path d="m4 15 9-10 7 6-8 9H8z"/><path d="m9 10 7 6M8 20h12"/>']]
    function add(parent, cls, title, html, run) { const b = el('button', cls); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.innerHTML = html; b.onclick = run; parent.append(b); return b } // html : constantes de ce fichier
    function group(cls = '') { const e = el('div', `bd-draw-group ${cls}`); bar.append(e); return e }
    function tool(t) { prefs.tool = t; keep(); buttons() }
    bar.textContent = ''
    add(group(), 'primary', 'Fermer et enregistrer (Echap)', 'Terminer', close)
    const tools = group(), sizes = group(), colors = group('bd-draw-colors'), history = group(), more = group()
    const toolButtons = TOOLS.map(([t, label, title, d]) => [t, add(tools, 'ghost', title, `${icon(d)}<span>${label}</span>`, () => tool(t))])
    const sizeButtons = [0, 1, 2, 3].map((i) => add(sizes, 'ghost bd-draw-size', `Epaisseur ${i + 1} sur 4`, '<i></i>', () => { prefs.sizes[prefs.tool] = i; keep(); buttons() }))
    const pick = (c) => { prefs.color = c; if (prefs.tool === 'eraser') prefs.tool = 'pen'; keep(); buttons() }
    const colorButtons = COLORS.map(([c, name]) => [c, add(colors, 'bd-draw-color', name, '', () => pick(c))])
    const custom = el('label', 'bd-draw-color bd-draw-custom'); custom.title = 'Autre couleur'
    const input = el('input'); input.type = 'color'; input.setAttribute('aria-label', 'Autre couleur'); input.value = /^#/.test(prefs.color) ? prefs.color : '#ff5468'
    input.oninput = () => pick(input.value.toLowerCase())
    custom.append(input); colors.append(custom)
    const undoButton = add(history, 'ghost', 'Annuler (tape a deux doigts, Ctrl+Z)', icon('<path d="M8 5 4 9l4 4"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'), undo)
    const redoButton = add(history, 'ghost', 'Retablir (tape a trois doigts, Ctrl+Y)', icon('<path d="m16 5 4 4-4 4"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>'), redo)
    const finger = add(more, 'ghost', 'Ce que fait un doigt seul', '', () => { prefs.finger = !prefs.finger; keep(); buttons() })
    add(more, 'ghost', 'Cadrer tout le dessin', icon('<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>'), fit)
    add(more, 'ghost', 'Feuille claire ou sombre', icon('<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>'), () => { bg = bg === 'dark' ? 'light' : 'dark'; paper(); redraw(); changed() })
    area.append(status)
    function buttons() {
      for (const [t, b] of toolButtons) { b.classList.toggle('on', t === prefs.tool); b.setAttribute('aria-pressed', t === prefs.tool) }
      sizeButtons.forEach((b, i) => { const d = [5, 9, 14, 20][i]; b.firstChild.style.width = b.firstChild.style.height = `${d}px`; b.classList.toggle('on', prefs.sizes[prefs.tool] === i) })
      for (const [c, b] of colorButtons) { b.style.background = c === 'ink' ? INK[bg] : c; b.classList.toggle('on', c === prefs.color) }
      const other = !COLORS.some(([c]) => c === prefs.color)
      custom.classList.toggle('on', other); custom.style.background = other ? prefs.color : ''
      undoButton.disabled = !done.length; redoButton.disabled = !undone.length
      finger.textContent = prefs.finger ? 'Doigt : dessine' : 'Doigt : deplace'
    }

    // --- depart

    buttons()
    dialog.showModal()
    area.focus({ preventScroll: true })
    const observer = new ResizeObserver(() => { if (!stroke) resize() }) // rotation de l'iPad, partage de l'ecran
    observer.observe(area)
    resize()
    fit()
  }

  return { preview, open }
})()
