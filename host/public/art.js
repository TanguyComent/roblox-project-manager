// Atelier de visuels (onglet « Thumbnails / Icons », voir src/art.ts) : liste des lots, avancement en direct, galerie a filtrer, analyse, elements du jeu, export pour les pubs.
(() => {
  const cfg = JSON.parse(document.getElementById('art-data').textContent)
  const $ = (id) => document.getElementById(id)
  const main = $('art-main'), list = $('art-list'), toastEl = $('art-toast'), zoom = $('art-zoom')
  const el = (tag, cls, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids.filter((k) => k !== null && k !== undefined)); return e }
  const button = (cls, text, run, title) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = run; if (title) b.title = title; return b }
  const KIND = { icon: 'Icones', thumbnail: 'Thumbnails' }
  const STATUS = { collecting: 'Collecte des jeux', planning: 'Analyse et briefs', rendering: 'Generation', reviewing: 'Controle', done: 'Termine', failed: 'Interrompu', cancelled: 'Arrete' }
  const active = (b) => ['collecting', 'planning', 'rendering', 'reviewing'].includes(b.status)
  const fileUrl = (id) => `${cfg.url}/files/${id}`
  const plural = (n, one, many = one + 's') => `${n} ${n > 1 ? many : one}`
  const ratio = (w, h) => (h ? w / h : 0)

  let batches = [], batch = null, tab = 'images'
  let real = false                                   // taille d'affichage de Roblox
  const filter = { fantasy: '', pattern: '', only: '' } // only : '' | 'favorite' | 'rejected'
  try { real = localStorage.getItem('art-real') === '1' } catch { /* stockage refuse */ }

  // --- serveur -----------------------------------------------------------------------------------------------------------------------------------------
  async function request(path, body, raw) {
    let r
    try {
      r = await fetch(cfg.url + path, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json', 'X-CSRF': cfg.csrf, ...(body && !raw ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { method: 'POST', body: raw ? body : JSON.stringify(body) } : {}) })
    } catch { throw new Error('Connexion impossible.') }
    const j = (r.headers.get('content-type') || '').includes('json') ? await r.json() : null
    if (!r.ok || !j) throw new Error((j && j.error) || (r.redirected ? 'Session expiree : recharge la page.' : `Erreur du serveur (${r.status}).`))
    return j
  }
  let toastTimer = null
  function toast(text) { toastEl.textContent = text; toastEl.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true }, 6000) }
  const attempt = async (run, target) => { if (target) target.disabled = true; try { return await run() } catch (e) { toast(e.message) } finally { if (target) target.disabled = false } }

  const wanted = () => Number(new URLSearchParams(location.search).get('lot')) || 0
  let timer = null, loading = 0, lastList = '', lastBatch = ''
  async function refresh() {
    clearTimeout(timer)
    const turn = ++loading
    try {
      batches = (await request('/batches')).batches
      const id = wanted() || batches[0]?.id || 0
      const next = batches.some((b) => b.id === id) ? await request(`/batches/${id}`) : null
      if (turn !== loading) return
      const key = JSON.stringify(batches), now = JSON.stringify(next)
      if (batch?.id !== next?.id) { Object.assign(filter, { fantasy: '', pattern: '', only: '' }); tab = 'images'; cards.clear() }
      batch = next
      if (key !== lastList || lastBatch !== now) { lastList = key; drawList() }
      if (now !== lastBatch || !main.dataset.ready) { lastBatch = now; draw() }
    } catch (e) { if (turn === loading && !main.dataset.ready) main.replaceChildren(el('p', 'bl-wait muted', e.message)) }
    if (turn === loading && batches.some(active)) timer = setTimeout(refresh, document.hidden ? 15000 : 4000)
  }
  function show(id) { history.replaceState(null, '', id ? `?lot=${id}` : location.pathname); lastBatch = ''; return refresh() }

  // --- liste des lots --------------------------------------------------------------------------------------------------------------------------------------
  function drawList() {
    list.replaceChildren(...batches.map((b) => {
      const a = el('a', `art-lot${b.id === batch?.id ? ' active' : ''}`, el('strong', '', `${KIND[b.kind]} · ${b.genre}`),
        el('span', 'muted small', `${active(b) ? STATUS[b.status] : new Date(b.created).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}${b.seeded ? ' · variantes' : ''} · ${b.ready} / ${b.count}${b.favorites ? ` · ★ ${b.favorites}` : ''}${b.status === 'failed' ? ' · interrompu' : ''}`))
      a.href = `?lot=${b.id}`
      if (b.id === batch?.id) a.setAttribute('aria-current', 'true')
      a.onclick = (e) => { if (e.ctrlKey || e.metaKey) return; e.preventDefault(); show(b.id) }
      return a
    }))
  }

  // --- lot affiche -------------------------------------------------------------------------------------------------------------------------------------------
  const nameOf = (kind, key) => (batch.analysis[kind] || []).find((x) => x.key === key)?.name || key
  const shown = () => batch.images.filter((i) => (filter.only === 'rejected' ? i.rejected : !i.rejected) && (filter.only !== 'favorite' || i.favorite) && (!filter.fantasy || i.brief.fantasy === filter.fantasy) && (!filter.pattern || i.brief.pattern === filter.pattern))
  const ready = (l) => l.filter((i) => i.status === 'ready')

  function draw() {
    main.dataset.ready = '1'
    if (!batch) {
      main.replaceChildren(el('div', 'empty art-empty', el('h2', '', 'Aucun visuel pour ce projet'), el('p', '', "Choisis un type, un genre et une quantite : l'agent etudie ton jeu et les meilleurs jeux du genre, puis genere des images toutes differentes."), button('primary', 'Nouveau lot', openCreate)))
      return
    }
    const view = `${batch.id}/${tab}/${JSON.stringify(filter)}`
    const keep = main.dataset.view === view ? main.querySelector('.art-scroll')?.scrollTop || 0 : 0
    main.dataset.view = view
    const live = batch.images.filter((i) => !i.rejected)
    const done = ready(live).length
    const distinct = (f) => new Set(live.map(f).filter(Boolean)).size
    const left = batch.images.some((i) => i.status !== 'ready' && !i.rejected) || !batch.images.length

    const head = el('div', 'art-head',
      el('div', 'art-title', el('h1', '', `${KIND[batch.kind]} · ${batch.genre}`), el('span', `pill ${batch.status === 'done' ? 'ok' : active(batch) ? '' : 'warn'}`, STATUS[batch.status]), batch.seed ? el('span', 'chip', `Autour de « ${batch.seed.brief.title} »`) : null),
      el('div', 'art-actions',
        active(batch) ? button('ghost', 'Arreter', (e) => attempt(async () => { await request(`/batches/${batch.id}/cancel`, {}); await refresh() }, e.currentTarget)) : left ? button('primary', 'Reprendre', (e) => attempt(async () => { await request(`/batches/${batch.id}/resume`, {}); await refresh() }, e.currentTarget)) : null,
        done ? button(active(batch) || left ? '' : 'primary', `Exporter (${ready(shown()).length})`, (e) => attempt(exportZip, e.currentTarget), 'Les images affichees, a la taille demandee par Roblox, avec un tableau de leurs differences') : null,
        button('ghost', 'Supprimer', async (e) => { if (!confirm(`Supprimer ce lot et ses ${plural(batch.images.length, 'image')} ? Cette action est definitive.`)) return; await attempt(async () => { await request(`/batches/${batch.id}/delete`, {}); await show(0) }, e.currentTarget) })))
    const status = []
    if (active(batch) && batch.images.length) {
      const bar = el('progress'); bar.max = Math.max(1, live.length); bar.value = done
      bar.setAttribute('aria-label', 'Avancement')
      status.push(bar)
    }
    const facts = batch.images.length ? `${plural(done, 'image')} sur ${live.length} · ${plural(distinct((i) => i.brief.subject), 'sujet')} · ${plural(distinct((i) => i.brief.axes.composition), 'arrangement')} · ${plural(distinct((i) => i.brief.axes.palette), 'palette')}` : ''
    status.push(el('p', 'muted small', [facts, active(batch) ? batch.activity : ''].filter(Boolean).join(' — ')))
    if (batch.message) status.push(el('p', `alert ${batch.status === 'failed' ? 'warn' : ''}`, batch.message))

    const tabs = el('div', 'art-tabs')
    for (const [id, label] of [['images', 'Images'], ['analysis', 'Analyse'], ['refs', `Jeux etudies (${new Set(batch.refs.map((r) => r.name)).size})`]]) {
      const b = button(`ghost${tab === id ? ' active' : ''}`, label, () => { tab = id; draw() })
      b.setAttribute('aria-pressed', String(tab === id))
      tabs.append(b)
    }
    if (tab === 'images' && batch.images.length) tabs.append(filters())
    const scroll = el('div', 'art-scroll', tab === 'images' ? gallery() : tab === 'analysis' ? analysis() : refs())
    main.replaceChildren(head, el('div', 'art-status', ...status), tabs, scroll)
    scroll.scrollTop = keep
  }

  function filters() {
    const select = (key, kind, all) => {
      const s = el('select'); s.setAttribute('aria-label', all)
      s.append(new Option(all, ''), ...(batch.analysis[kind] || []).map((x) => new Option(`${x.name} (${batch.images.filter((i) => !i.rejected && i.brief[key] === x.key).length})`, x.key)))
      s.value = filter[key]; s.onchange = () => { filter[key] = s.value; draw() }
      return s
    }
    const toggle = (value, label) => { const b = button(`ghost${filter.only === value ? ' active' : ''}`, label, () => { filter.only = filter.only === value ? '' : value; draw() }); b.setAttribute('aria-pressed', String(filter.only === value)); return b }
    const out = batch.images.filter((i) => i.rejected).length
    const size = button(`ghost${real ? ' active' : ''}`, 'Taille Roblox', () => { real = !real; try { localStorage.setItem('art-real', real ? '1' : '0') } catch { /* stockage refuse */ } draw() }, 'Voir les images a la taille ou les joueurs les voient')
    size.setAttribute('aria-pressed', String(real))
    return el('div', 'art-filters', select('fantasy', 'fantasies', 'Toutes les fantasies'), select('pattern', 'patterns', 'Tous les patterns'), toggle('favorite', `★ ${batch.images.filter((i) => i.favorite).length}`), out ? toggle('rejected', `Ecartees (${out})`) : null, size)
  }

  const cards = new Map() // cartes reutilisees d'un rafraichissement a l'autre : les images ne clignotent pas
  function card(i) {
    const key = JSON.stringify(i)
    const known = cards.get(i.id)
    if (known?.key === key) return known.node
    const open = button('art-open', '', () => openZoom(i.id))
    open.setAttribute('aria-label', i.brief.title)
    if (i.status === 'ready') { const img = el('img'); img.src = fileUrl(i.id); img.alt = i.brief.title; img.loading = 'lazy'; img.decoding = 'async'; open.append(img) }
    else open.append(el('span', `art-wait${i.status === 'failed' ? ' bad' : ''}`, i.status === 'failed' ? 'Echec' : batch.status === 'rendering' ? 'A venir' : 'En attente'))
    const star = button(`art-star${i.favorite ? ' on' : ''}`, i.favorite ? '★' : '☆', () => mark(i.id, { favorite: !i.favorite }), i.favorite ? 'Retirer des favoris' : 'Ajouter aux favoris')
    const node = el('figure', `art-card${i.rejected ? ' out' : ''}`, open, i.status === 'ready' ? star : null, el('figcaption', '', el('strong', '', i.brief.title), el('span', 'muted', i.rejected || nameOf('fantasies', i.brief.fantasy))))
    cards.set(i.id, { key, node })
    return node
  }
  function gallery() {
    if (!batch.images.length) return el('p', 'bl-wait muted', active(batch) ? "Les briefs apparaitront ici des que l'agent les aura ecrits, puis les images une par une." : 'Ce lot n\'a pas encore de briefs.')
    const l = shown()
    return l.length ? el('div', `art-grid ${batch.kind}${real ? ' real' : ''}`, ...l.map(card)) : el('p', 'bl-wait muted', 'Aucune image avec ces filtres.')
  }
  async function mark(id, f) {
    await attempt(async () => { await request(`/images/${id}/mark`, f); await refresh() })
    if (zoom.open) openZoom(id)
  }

  function analysis() {
    const a = batch.analysis
    if (!a.fantasies?.length) return el('p', 'bl-wait muted', active(batch) ? "L'agent etudie le jeu…" : 'Pas encore d\'analyse.')
    const idea = (x, key) => {
      const n = batch.images.filter((i) => !i.rejected && i.brief[key] === x.key).length
      const pics = (x.examples || []).flatMap((e) => batch.refs.find((r) => r.n === e) ?? []).slice(0, 4).map((r) => { const img = el('img'); img.src = fileUrl(r.id); img.alt = r.name; img.title = r.name; img.loading = 'lazy'; return img })
      return el('article', 'art-idea', el('h3', '', x.name), el('p', '', x.why), pics.length ? el('div', `art-ex ${batch.kind}`, ...pics) : null,
        n ? button('ghost', `Voir ${plural(n, 'image')}`, () => { Object.assign(filter, { fantasy: '', pattern: '', only: '' }, { [key]: x.key }); tab = 'images'; draw() }) : el('span', 'muted small', 'Pas encore utilise'))
    }
    return el('div', 'art-analysis', a.summary ? el('p', '', a.summary) : null,
      el('h2', '', 'Core fantasies : pourquoi les joueurs voudraient jouer'), el('div', 'art-ideas', ...a.fantasies.map((x) => idea(x, 'fantasy'))),
      el('h2', '', 'Patterns : ce qui marche dans le genre'), el('div', 'art-ideas', ...a.patterns.map((x) => idea(x, 'pattern'))))
  }
  function refs() {
    if (!batch.refs.length) return el('p', 'bl-wait muted', active(batch) ? 'Recherche des meilleurs jeux du genre…' : 'Aucun jeu collecte.')
    return el('div', `art-grid ${batch.kind}`, ...batch.refs.map((r) => {
      const img = el('img'); img.src = fileUrl(r.id); img.alt = r.name; img.loading = 'lazy'
      const link = el('a', 'art-open', img)
      if (r.place) { link.href = `https://www.roblox.com/games/${r.place}`; link.target = '_blank'; link.rel = 'noopener noreferrer' }
      return el('figure', 'art-card', link, el('figcaption', '', el('strong', '', `${r.n}. ${r.name}`), el('span', 'muted', [`${r.players.toLocaleString('fr-FR')} joueurs`, r.rating ? `${Math.round(r.rating * 100)} %` : '', r.why].filter(Boolean).join(' · '))))
    }))
  }

  // --- une image en grand ------------------------------------------------------------------------------------------------------------------------------------
  let current = null
  function openZoom(id) {
    const i = batch?.images.find((x) => x.id === id)
    if (!i) return zoom.close()
    current = id
    const b = i.brief
    const values = cfg.axes.map((a) => [a.label, a.values[b.axes[a.id]]]).filter(([, v]) => v)
    const facts = el('dl', 'art-facts')
    for (const [k, v] of [['Fantasy', nameOf('fantasies', b.fantasy)], ['Pattern', nameOf('patterns', b.pattern)], ['Sujet', b.subject.replaceAll('-', ' ')], ...values, ['Ecrit', b.overlay]]) if (v) facts.append(el('dt', '', k), el('dd', '', v))
    let picture
    if (i.status === 'ready') { picture = el('img'); picture.src = fileUrl(i.id); picture.alt = b.title } else picture = el('p', 'bl-wait muted', i.error || 'Image pas encore generee.')
    const ok = i.status === 'ready'
    $('art-zoom-body').replaceChildren(el('div', `art-view ${batch.kind}`, picture), el('div', 'art-side',
      el('h2', '', b.title), i.rejected ? el('p', 'alert warn', `Ecartee : ${i.rejected}`) : null, facts,
      el('details', '', el('summary', '', 'Prompt'), el('p', 'small', b.prompt)),
      el('div', 'actions',
        ok ? button(i.favorite ? 'primary' : '', i.favorite ? '★ Favori' : '☆ Favori', () => mark(i.id, { favorite: !i.favorite })) : null,
        ok ? button('', "D'autres comme celle-ci", openMore) : null,
        ok ? button('ghost', 'Telecharger', (e) => attempt(async () => { const f = await convert(i); save(f.blob, f.name) }, e.currentTarget)) : null,
        ok ? button('ghost', 'Ajouter a la bibliotheque', (e) => attempt(async () => { await request(`/images/${i.id}/library`, { name: `${b.title}.png` }); toast('Image ajoutee a la bibliotheque.') }, e.currentTarget)) : null,
        button('ghost', i.rejected ? 'Remettre' : 'Ecarter', () => mark(i.id, { rejected: !i.rejected })),
        button('ghost', 'Fermer', () => zoom.close()))))
    if (!zoom.open) zoom.showModal()
  }
  zoom.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const l = shown(), at = l.findIndex((x) => x.id === current)
    const next = l[(at + (e.key === 'ArrowRight' ? 1 : -1) + l.length) % l.length]
    if (next) { e.preventDefault(); openZoom(next.id) }
  })

  // --- export -----------------------------------------------------------------------------------------------------------------------------------------------------
  const SIZE = { icon: [1024, 1024], thumbnail: [1920, 1080] }
  const MAX_BYTES = 3 * 1024 * 1024
  const stem = (i) => `${String(i.n).padStart(2, '0')}-${i.brief.title.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50)}`
  const blobOf = (canvas, type, quality) => new Promise((ok, ko) => { canvas.toBlob((b) => (b ? ok(b) : ko(new Error('Conversion impossible.'))), type, quality) })
  /** L'image aux dimensions de Roblox (recadree au centre si son format differe), sous la taille maximale. */
  async function convert(i) {
    const img = new Image()
    img.src = fileUrl(i.id)
    try { await img.decode() } catch { throw new Error(`Image illisible : ${i.brief.title}`) }
    const [w, h] = SIZE[batch.kind]
    const canvas = el('canvas'); canvas.width = w; canvas.height = h
    const g = canvas.getContext('2d')
    g.imageSmoothingQuality = 'high'
    const k = ratio(img.naturalWidth, img.naturalHeight) > w / h ? h / img.naturalHeight : w / img.naturalWidth
    g.drawImage(img, (w - img.naturalWidth * k) / 2, (h - img.naturalHeight * k) / 2, img.naturalWidth * k, img.naturalHeight * k)
    if (batch.kind === 'icon') { const blob = await blobOf(canvas, 'image/png'); if (blob.size <= MAX_BYTES) return { blob, name: `${stem(i)}.png` } }
    for (const q of [0.93, 0.85, 0.7]) { const blob = await blobOf(canvas, 'image/jpeg', q); if (blob.size <= MAX_BYTES || q === 0.7) return { blob, name: `${stem(i)}.jpg` } }
  }
  function save(blob, name) {
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = name
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
  }
  const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c })
  const crc = (d) => { let c = 0xffffffff; for (const b of d) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  /** Archive ZIP sans compression (les images le sont deja). */
  function zip(files) {
    const parts = [], central = []
    let at = 0
    const now = new Date()
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
    for (const f of files) {
      const name = new TextEncoder().encode(f.name), sum = crc(f.data)
      const entry = (sig, extra) => {
        const v = new DataView(new ArrayBuffer(extra ? 46 : 30)), o = extra ? 2 : 0
        v.setUint32(0, sig, true); if (extra) v.setUint16(4, 20, true)
        v.setUint16(4 + o, 20, true); v.setUint16(6 + o, 0x800, true); v.setUint16(10 + o, time, true); v.setUint16(12 + o, date, true)
        v.setUint32(14 + o, sum, true); v.setUint32(18 + o, f.data.length, true); v.setUint32(22 + o, f.data.length, true); v.setUint16(26 + o, name.length, true)
        if (extra) v.setUint32(42, at, true)
        return new Uint8Array(v.buffer)
      }
      central.push(entry(0x02014b50, true), name)
      parts.push(entry(0x04034b50, false), name, f.data)
      at += 30 + name.length + f.data.length
    }
    const size = central.reduce((n, c) => n + c.length, 0)
    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, at, true)
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' })
  }
  async function exportZip() {
    const l = ready(shown())
    if (!l.length) return toast('Aucune image a exporter avec ces filtres.')
    const files = []
    const cell = (v) => `"${String(v ?? '').replaceAll('"', '""').replace(/^([=+\-@])/, "'$1")}"`
    const rows = [['fichier', 'titre', 'fantasy', 'pattern', 'sujet', ...cfg.axes.map((a) => a.label), 'ecrit', 'favori']]
    for (const [k, i] of l.entries()) {
      toast(`Preparation de l'export : ${k + 1} / ${l.length}`)
      const f = await convert(i), b = i.brief
      files.push({ name: f.name, data: new Uint8Array(await f.blob.arrayBuffer()) })
      rows.push([f.name, b.title, nameOf('fantasies', b.fantasy), nameOf('patterns', b.pattern), b.subject, ...cfg.axes.map((a) => a.values[b.axes[a.id]] || ''), b.overlay, i.favorite ? 'oui' : ''])
    }
    files.push({ name: 'images.csv', data: new TextEncoder().encode('\ufeff' + rows.map((r) => r.map(cell).join(';')).join('\r\n')) })
    save(zip(files), `${cfg.slug}-${batch.kind === 'icon' ? 'icones' : 'thumbnails'}-lot${batch.id}.zip`)
    toast(`${plural(l.length, 'image')} exportee${l.length > 1 ? 's' : ''}.`)
  }

  // --- formulaires -------------------------------------------------------------------------------------------------------------------------------------------------
  const submit = (dialog, run) => {
    const form = dialog.querySelector('form'), error = form.querySelector('.error'), go = form.querySelector('[type=submit]')
    form.onsubmit = async (e) => {
      e.preventDefault(); error.textContent = ''; go.disabled = true
      try { const { id } = await run(Object.fromEntries(new FormData(form))); dialog.close(); zoom.close(); form.reset(); await show(id) } catch (x) { error.textContent = x.message }
      go.disabled = false
    }
  }
  function openCreate() { $('art-create').showModal() }
  function openMore() { $('art-more').showModal() }
  submit($('art-create'), (f) => request('/batches', { ...f, count: Number(f.count) }))
  submit($('art-more'), (f) => request(`/images/${current}/more`, { count: Number(f.count), note: f.note }))
  $('art-new').onclick = openCreate
  for (const b of document.querySelectorAll('.art-app [data-close]')) b.onclick = () => b.closest('dialog').close()

  // --- elements du jeu ----------------------------------------------------------------------------------------------------------------------------------------------
  async function loadElements() {
    const { elements } = await request('/elements')
    $('art-els').replaceChildren(...elements.map((e) => {
      const img = el('img'); img.src = `${cfg.url}/elements/${e.key.replace(':', '/')}`; img.alt = ''; img.loading = 'lazy'
      return el('figure', 'art-el', img, el('figcaption', 'small', e.name), e.asset ? button('art-drop', '×', () => attempt(async () => { await request(`/assets/${e.asset}/delete`, {}); await loadElements() }), `Retirer ${e.name}`) : null)
    }))
    if (!elements.length) $('art-els').append(el('p', 'muted small', 'Aucun element pour le moment.'))
  }
  let searchTimer = null, searchTurn = 0
  async function search() {
    const turn = ++searchTurn
    try {
      const r = await fetch(`${cfg.picker}?source=${$('art-source').value}&q=${encodeURIComponent($('art-q').value)}`, { credentials: 'same-origin', cache: 'no-store' })
      const { items } = await r.json()
      if (turn !== searchTurn) return
      $('art-grid').replaceChildren(...items.map((i) => {
        const img = el('img'); img.src = i.url; img.alt = ''; img.loading = 'lazy'
        const b = button('picker-item', '', () => attempt(async () => { await request('/assets', { source: i.source, ref: i.id }); await loadElements(); $('art-msg').textContent = `« ${i.title} » ajoute.` }, b))
        b.append(img, el('span', '', i.title)); return b
      }))
      $('art-msg').textContent = items.length ? '' : 'Rien a proposer ici.'
    } catch { $('art-msg').textContent = 'Recherche impossible.' }
  }
  $('art-elements').onclick = () => { $('art-assets').showModal(); attempt(loadElements); search() }
  $('art-source').onchange = search
  $('art-q').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 250) }
  $('art-file').onchange = async (e) => {
    const files = [...e.target.files]
    e.target.value = ''
    for (const [k, f] of files.entries()) {
      $('art-msg').textContent = `Envoi ${k + 1} / ${files.length}…`
      try { await request(`/assets/upload?name=${encodeURIComponent(f.name)}`, f, true) } catch (x) { $('art-msg').textContent = `${f.name} : ${x.message}`; await attempt(loadElements); return }
    }
    $('art-msg').textContent = `${plural(files.length, 'capture')} ajoutee${files.length > 1 ? 's' : ''}.`
    await attempt(loadElements)
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden && batches.some(active)) refresh() })
  refresh()
})()
