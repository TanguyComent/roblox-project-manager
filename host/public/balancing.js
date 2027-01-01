// Tableur de balancing : dessine les tableaux lus dans le code du jeu (voir src/balancing-parse.ts) et garde les modifications en attente jusqu'a
// « Enregistrer » (un commit sur la branche balancing). Les formules sont calculees ici par balancing-core.js, puis refaites a l'identique par le serveur.
(async () => {
  const { recalc, parseFormula, isPlainArithmetic, formulaOf, previewSpecs, previewPlan, previewRun, formatPreview, usedInputs, namesIn } = await import('/static/balancing-core.js')
  const cfg = JSON.parse(document.getElementById('bl-data').textContent)
  const $ = (id) => document.getElementById(id)
  const view = $('bl-view'), list = $('bl-list'), bar = $('bl-input'), info = $('bl-info'), pop = $('bl-pop'), toastEl = $('bl-toast')
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e }
  const button = (cls, text, run) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = run; return b }

  let sheet = null          // { files } : le modele, modifie sur place
  let calc = null           // resultat de recalc(sheet)
  let table = null, file = null, formula = null
  let trail = []            // listes ouvertes : [{ table, r, c, sel }], du tableau a la case de la liste affichee (alors dans `table`)
  let base = null           // calculs de l'etat enregistre : l'ancienne courbe
  let sel = { r: 0, c: 0, r2: 0, c2: 0 }
  let editor = null         // saisie en cours dans une case
  let busy = false
  const cellEdits = new Map()    // cle de case -> modification envoyee au serveur
  const colEdits = new Map()     // cle de colonne -> modification
  const analysisEdits = new Map()
  const formulaEdits = new Map() // formules de jeu et leurs essais
  const memberEdits = new Map()  // lignes ajoutees : membre d'enum -> { name, value, fresh (membre cree), tables }
  const badInputs = new Map()    // champs de formule illisibles : bloquent l'enregistrement
  const unlocked = new Set()
  const undoStack = []
  const k = (...a) => a.join('\n')

  // --- serveur -----------------------------------------------------------------------------------------------------------------------------------------

  async function request(path, body) {
    let r
    try {
      r = await fetch(cfg.url + path, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json', 'X-CSRF': cfg.csrf, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })
    } catch { throw new Error('Connexion impossible : rien n\'a ete enregistre.') }
    const j = (r.headers.get('content-type') || '').includes('json') ? await r.json() : null
    if (!r.ok || !j) throw Object.assign(new Error((j && j.error) || (r.redirected ? 'Session expiree : recharge la page.' : `Erreur du serveur (${r.status}).`)), { status: r.status })
    return j
  }

  let toastTimer = null, toastText = ''
  function toast(text, action) {
    toastEl.textContent = toastText = text
    if (action) toastEl.append(button('ghost', action.label, () => { toastEl.hidden = true; action.run() }))
    toastEl.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toastEl.hidden = true }, action ? 12000 : 6000)
  }

  async function load() {
    busy = true; refreshBar()
    if (!sheet) view.replaceChildren(el('p', 'bl-wait muted', 'Lecture du depot…'))
    try { show(await request('/sheet')); if (sheet) loadSync() } catch (e) { sheet ? toast(e.message) : message('Tableur indisponible', e.message) }
    busy = false; refreshBar()
  }
  function show(reply) {
    if (reply.state === 'nobranch') {
      message('Aucune branche de balancing', `Tes reglages vivent sur une branche a part, « ${reply.branch} », creee a partir de « ${reply.base} ». Rien ne change dans le jeu tant qu'elle n'est pas fusionnee.`,
        button('primary', `Creer la branche ${reply.branch}`, async (e) => {
          e.target.disabled = true
          try { show(await request('/branch', {})); refreshBar(); loadSync() } catch (x) { toast(x.message); e.target.disabled = false }
        }))
      return
    }
    setSheet(reply.sheet)
  }
  function setSheet(next) {
    const at = root()?.id ?? formula?.id ?? decodeURIComponent(location.hash.slice(1)), was = file?.path
    const list = where(), cell = { ...sel }
    sheet = next
    for (const m of [cellEdits, colEdits, analysisEdits, formulaEdits, memberEdits, badInputs, unlocked]) m.clear()
    undoStack.length = 0
    calc = recalc(sheet)
    const saved = structuredClone(sheet)
    base = { calc: recalc(saved), formulas: new Map(saved.files.flatMap((f) => f.formulas).map((g) => [g.id, g])) }
    const all = sheet.files.flatMap((f) => entries(f).map((t) => ({ f, t })))
    const found = all.find((x) => x.t.id === at)
    const f = !found && sheet.files.find((x) => x.path === was)
    if (found) { open(found.f, found.t, !list.length); descend(list, cell) }
    else if (f) open(f, entries(f)[0] ?? null)
    else if (all.length) open(all[0].f, all[0].t)
    else if (sheet.files.length) open(sheet.files[0], null)
    else { message('Aucun fichier de balancing', 'Ce jeu n\'a pas encore de fichier xxx.data.ts, xxx.variables.ts ou xxx.formulas.ts. Demande a un agent de ranger les donnees du jeu dans ces fichiers.'); drawList() }
  }
  function message(title, text, action) {
    table = formula = null
    trail = []
    $('bl-fx').hidden = info.hidden = true
    const box = el('div', 'bl-msg')
    box.append(el('h2', '', title), el('p', 'muted', text))
    if (action) box.append(action)
    view.replaceChildren(box)
  }

  // --- liste des tableaux ----------------------------------------------------------------------------------------------------------------------------------

  /** Ce qu'on peut ouvrir dans un fichier : ses tableaux, ses formules de jeu. */
  const entries = (f) => [...f.tables, ...f.formulas]
  const titleOf = (t) => t.parts ? `ƒ ${t.name}` : (t.kind === 'vars' ? `${t.name} (valeurs)` : t.name)
  function drawList() {
    const q = $('bl-q').value.trim().toLowerCase()
    const out = []
    const fileRow = (f) => {
      const group = el('div', 'bl-file')
      const name = f.path.split('/').pop()
      const errors = f.problems.length
      const head = button(`bl-fname${f === file && !table && !formula ? ' on' : ''}`, name.replace(/\.ts$/, ''), () => open(f, entries(f)[0] ?? null))
      head.title = f.path
      if (errors) head.append(el('span', `bl-badge${f.problems.some((p) => p.level === 'error') ? ' err' : ''}`, '!'))
      group.append(head)
      for (const t of entries(f)) {
        const b = button(`bl-tname${t === root() || t === formula ? ' on' : ''}`, titleOf(t), () => open(f, t))
        if (dirty(t.id)) b.append(el('span', 'bl-dot'))
        group.append(b)
      }
      return group
    }
    const match = (f) => !q || f.path.toLowerCase().includes(q) || entries(f).some((t) => t.name.toLowerCase().includes(q))
    const files = (sheet?.files ?? []).filter(match)
    const good = files.filter((f) => entries(f).length), bad = files.filter((f) => !entries(f).length)
    out.push(...good.map(fileRow))
    if (bad.length) {
      const d = el('details', 'bl-bad')
      d.open = !good.length || !!q || bad.includes(file)
      d.append(el('summary', '', `Fichiers mal configures (${bad.length})`), ...bad.map(fileRow))
      out.push(d)
    }
    if (!out.length) out.push(el('p', 'muted small', sheet ? 'Aucun resultat.' : ''))
    list.replaceChildren(...out)
  }
  const dirty = (id) => [...memberEdits.values()].some((m) => m.tables.includes(id)) || [cellEdits, colEdits, analysisEdits, formulaEdits].some((m) => [...m.values()].some((e) => (e.table ?? e.id) === id))

  function open(f, t, keep) {
    commitEditor()
    trail = []
    file = f; table = t?.parts ? null : t; formula = t?.parts ? t : null
    if (!keep) sel = { r: 0, c: 0, r2: 0, c2: 0 }
    drawList()
    draw()
    if (t) history.replaceState(null, '', `#${encodeURIComponent(t.id)}`)
  }

  // --- listes ----------------------------------------------------------------------------------------------------------------------------------------------
  // Un tableau du code (T[]) s'ouvre comme un sous-tableur : `table` devient une copie de ses lignes, reportee dans la case d'ou elle vient apres chaque
  // modification (lift). Une ligne garde son element d'origine (`from`), pour que le serveur ne reecrive que ce qui change ; `uid` la suit quand elle bouge.

  const root = () => trail[0]?.table ?? table
  /** Un tableau a colonnes nommees (par opposition aux variables, affichees en liste de valeurs). */
  const wide = (t = table) => t.kind === 'data' || t.kind === 'list'
  const NUMBERS = { plain: true, columns: [{ key: 'value', type: { kind: 'number' } }] }
  const isList = (cell, col) => !!cell && (cell.kind === 'list' || cell.kind === 'numbers' && !col.type.tuple || cell.kind === 'empty' && ['list', 'numbers'].includes(col.type.kind))
  const shapeOf = (cell, col) => (cell.kind === 'numbers' || cell.kind === 'empty' && col.type.kind === 'numbers' ? { ...NUMBERS, inferred: col.type.kind !== 'numbers' } : cell.list ?? col.type.list)
  const itemsOf = (cell) => (cell?.kind === 'numbers' ? cell.value.map((value, i) => ({ key: String(i), cells: { value: { kind: 'number', value, text: String(value) } } })) : cell?.items ?? [])
  let uids = 0
  const copyRow = (r) => ({ ...r, cells: { ...r.cells } })
  const number_ = (rows) => rows.forEach((r, i) => { r.key = String(i) })

  function enterList(r, c) {
    const parent = table, row = parent.rows[r], col = parent.columns[c], cell = row.cells[col.key], shape = shapeOf(cell, col), id = cellKey(r, c)
    // l'etat du code, pour marquer ce qui change
    const saved = trail.length ? parent.saved[row.from]?.cells[col.key] : origin(id, cell, row, col)
    const locked = isLocked(r, c) && !unlocked.has(id)
    trail.push({ table: parent, r, c, sel })
    table = {
      id, name: wide(parent) ? `${row.key} · ${col.key}` : row.key, kind: 'list', help: cell.help, locked, columns: shape.columns, analysis: [], plain: !!shape.plain, inferred: !!shape.inferred, saved: itemsOf(saved),
      rows: itemsOf(cell).map((x, i) => ({ ...copyRow(x), key: String(i), from: x.added ? undefined : x.from ?? i, uid: x.uid ?? String(i) })),
    }
    sel = { r: 0, c: 0, r2: 0, c2: 0 }
  }
  function openList(r, c) { enterList(r, c); draw(); view.focus({ preventScroll: true }) }
  /** Revient a un niveau du chemin : 0, le tableau. */
  function closeList(level) {
    if (!trail[level] || !commitEditor()) return
    ;({ table, sel } = trail[level])
    trail.length = level
    draw()
    view.focus({ preventScroll: true })
  }
  /** Chemin de la liste ouverte : ligne et colonne de chaque niveau ; descend() la rouvre. */
  const where = () => trail.map((l) => [l.table.rows[l.r].key, l.table.columns[l.c].key])
  function descend(path, at) {
    for (const [i, [row, col]] of path.entries()) {
      const r = table.rows.findIndex((x) => x.key === row), c = table.columns.findIndex((x) => x.key === col)
      if (r < 0 || c < 0 || !isList(cellAt(r, c), table.columns[c])) break
      sel = { r, c, r2: r, c2: c }
      enterList(r, c)
      if (i === path.length - 1) sel = { ...at }
    }
    if (trail.length) draw()
  }

  /** Ce qui differe d'une case du code (`was` absent : ligne nouvelle) : { value } a envoyer au serveur ; null : rien. */
  function cellDiff(cell, was) {
    if (cell === was) return null
    if (cell.kind === 'list') {
      const old = itemsOf(was)
      let changed = !was || was.kind !== 'list' || cell.items.length !== old.length
      const value = cell.items.map((row, i) => {
        const o = row.from === undefined ? null : old[row.from], cells = {}
        if (!o || row.from !== i) changed = true
        for (const [key, x] of Object.entries(row.cells)) { const d = cellDiff(x, o?.cells[key]); if (d) { cells[key] = d.value; changed = true } }
        return { ...(o ? { from: row.from } : {}), cells }
      })
      return changed ? { value } : null
    }
    if (cell.kind === 'empty') return was && was.kind !== 'empty' ? { value: null } : null
    if (was && cell.kind === was.kind && !cell.expr && !was.expr && same(cell.value, was.value)) return null
    return { value: cell.expr ? cell.text : cell.value }
  }

  /** Reporte la liste affichee dans la case d'ou elle vient, de proche en proche jusqu'au tableau. */
  function lift() {
    let t = table
    for (let i = trail.length - 1; i >= 0; i--) {
      const { table: p, r, c } = trail[i], row = p.rows[r], col = p.columns[c], cell = row.cells[col.key], key = t.id
      const from = i ? cell : origin(key, cell, row, col)
      const numbers = from.kind === 'numbers' || from.kind === 'empty' && col.type.kind === 'numbers'
      const next = numbers ? { ...from, kind: 'numbers', value: t.rows.map((x) => x.cells.value.value) } : { ...from, kind: 'list', items: t.rows.map(copyRow) }
      if (i) row.cells[col.key] = next
      else {
        const d = from.kind === 'empty' && !t.rows.length ? null : cellDiff(next, from)
        row.cells[col.key] = d ? next : from
        if (d) cellEdits.set(key, { op: 'set', table: p.id, row: row.key, col: col.key, value: d.value, old: from.text, unlock: unlocked.has(key) || [...unlocked].some((u) => u.startsWith(`${key}\n`)), from, fresh: !!row.added })
        else cellEdits.delete(key)
      }
      t = p
    }
  }

  /** Une case neuve : la valeur la plus simple de son type. */
  function blankCell(col, plain = table.plain) {
    const { kind, options = [] } = col.type, cell = (value, more) => ({ kind, value, text: '', ...more })
    if (col.optional || col.nested) return col.nested || col.key.includes('.') ? undefined : cell(undefined, { kind: 'empty' })
    if (kind === 'number') return cell(0)
    if (kind === 'string') return cell('')
    if (kind === 'boolean') return cell(false)
    if (kind === 'color') return cell('#ffffff')
    if (kind === 'numbers') return cell([])
    if (kind === 'list') return cell(undefined, { items: [] })
    if ((kind === 'enum' || kind === 'union') && options.length) return cell(options[0])
    throw new Error(`${plain ? 'Ces valeurs sont ecrites' : `« ${col.key} » est ecrit`} par le code : duplique une ligne existante.`)
  }
  const blankCells = (t) => Object.fromEntries(t.columns.map((col) => [col.key, blankCell(col, t.plain)]).filter(([, x]) => x))
  const blankRow = () => ({ key: '', uid: `n${++uids}`, added: true, cells: blankCells(table) })

  /** Change les lignes de la liste : `run` recoit les lignes et la selection, et renvoie les nouvelles lignes et la ligne a selectionner. */
  function changeRows(run) {
    if (!commitEditor()) return
    const { r1, r2 } = range()
    let next = null
    if (change(() => {
      if (table.locked) throw new Error('Liste verrouillee (LOCK) : deverrouille-la d\'abord dans son tableau.')
      next = run(table.rows, r1, r2)
      if (!next.rows.length && table.inferred) throw new Error('Garde au moins une ligne : sans type declare, une liste vide ne serait plus lisible.')
      table.rows = next.rows
      number_(table.rows)
    })) { const c = sel.c; sel = { r: next.at, c, r2: next.at + (next.n ?? 1) - 1, c2: c }; const keep = sel; done(true); if (table.rows.length) { select(keep.r, keep.c); select(keep.r2, keep.c2, true) } }
    view.focus({ preventScroll: true })
  }
  const addItem = () => changeRows((rows) => ({ rows: [...rows, blankRow()], at: rows.length }))
  const copyItems = () => changeRows((rows, r1, r2) => ({ rows: [...rows.slice(0, r2 + 1), ...rows.slice(r1, r2 + 1).map((r) => ({ ...copyRow(r), uid: `n${++uids}` })), ...rows.slice(r2 + 1)], at: r2 + 1, n: r2 - r1 + 1 }))
  const removeItems = () => changeRows((rows, r1, r2) => {
    for (let r = r1; r <= r2; r++) if (rows[r].locked && !table.columns.some((_, c) => unlocked.has(cellKey(r, c)))) throw new Error(`Ligne ${r} verrouillee (LOCK) : deverrouille-la d'abord.`)
    return { rows: [...rows.slice(0, r1), ...rows.slice(r2 + 1)], at: Math.max(0, Math.min(r1, rows.length - (r2 - r1) - 2)) }
  })
  const moveItems = (by) => {
    const { r1, r2 } = range()
    if (r1 + by < 0 || r2 + by >= table.rows.length) return
    changeRows((rows) => { const rest = [...rows.slice(0, r1), ...rows.slice(r2 + 1)]; rest.splice(r1 + by, 0, ...rows.slice(r1, r2 + 1)); return { rows: rest, at: r1 + by, n: r2 - r1 + 1 } })
  }

  /** Chemin et boutons au-dessus d'une liste ouverte. */
  function listHead() {
    const head = el('div', 'bl-crumbs'), nav = el('nav')
    nav.setAttribute('aria-label', 'Liste ouverte')
    trail.forEach((l, i) => nav.append(button('link', i ? l.table.name : titleOf(l.table), () => closeList(i)), el('span', 'muted', '›')))
    nav.append(el('strong', table.locked ? 'locked' : '', table.name))
    const actions = el('div', 'bl-rows')
    const act = (text, title, run, off) => { const b = button('ghost', text, run); b.title = title; b.setAttribute('aria-label', title); b.disabled = table.locked || !!off; actions.append(b) }
    const none = !table.rows.length
    act('+ Ligne', 'Ajouter une ligne a la fin', addItem)
    act('Dupliquer', 'Dupliquer les lignes selectionnees', copyItems, none)
    act('↑', 'Monter les lignes selectionnees', () => moveItems(-1), none)
    act('↓', 'Descendre les lignes selectionnees', () => moveItems(1), none)
    act('Supprimer', 'Supprimer les lignes selectionnees', removeItems, none)
    head.append(button('ghost', '← Retour', () => closeList(trail.length - 1)), nav, actions)
    return head
  }

  // --- grille -----------------------------------------------------------------------------------------------------------------------------------------------

  const cellAt = (r, c) => table?.rows[r]?.cells[table.columns[c]?.key]
  // LOCK protege les valeurs du code : une ligne qu'on vient d'ajouter a un tableau se remplit librement
  const isLocked = (r, c) => { const row = table.rows[r], col = table.columns[c]; if (row.added && table.kind === 'data') return false; return !!(table.locked || row.locked || col.locked || row.cells[col.key]?.locked) }
  const cellKey = (r, c) => k(table.id, table.rows[r].uid ?? table.rows[r].key, table.columns[c].key)
  const open_ = (r, c) => !isLocked(r, c) || unlocked.has(cellKey(r, c))
  const fmt = (n) => (Math.abs(n) >= 1e15 || (n !== 0 && Math.abs(n) < 1e-6) ? String(n) : n.toLocaleString('fr-FR', { maximumFractionDigits: 10 }))
  /** Valeur actuelle : le resultat de la formule, sinon la valeur du code. */
  function valueOf(r, c) {
    const cell = cellAt(r, c)
    if (!cell) return undefined
    const res = calc.result(table.id, table.rows[r].key, table.columns[c].key)
    return res ? res.value : cell.value
  }
  function display(cell, v) {
    if (!cell || cell.kind === 'empty' && v === undefined) return ''
    if (cell.kind === 'code') return cell.text.replace(/\s+/g, ' ').slice(0, 60)
    if (cell.kind === 'list') { // nombre de lignes, puis un apercu : [3] 10 SWORD · 5 AXE
      const some = cell.items.slice(0, 6).map((x) => (x.code !== undefined ? '…' : Object.values(x.cells).map((y) => display(y, y.value)).filter(Boolean).join(' '))).join(' · ')
      return `[${cell.items.length}] ${some.length > 60 || cell.items.length > 6 ? `${some.slice(0, 60)}…` : some}`.trim()
    }
    if (typeof v === 'number') return fmt(v)
    if (typeof v === 'boolean') return v ? 'oui' : 'non'
    return Array.isArray(v) ? v.join(', ') : String(v ?? '')
  }

  const tds = []            // cases affichees, par ligne puis colonne
  function draw() {
    editor?.pick?.remove()
    editor = null
    const box = el('div', 'bl-doc-wrap')
    const problems = file?.problems ?? []
    if (problems.length) {
      const p = el('div', 'bl-problems')
      p.setAttribute('role', 'alert')
      p.append(el('strong', '', problems.some((x) => x.level === 'error') ? 'Fichier mal configure' : 'A verifier'), el('code', '', file.path))
      const ul = el('ul')
      for (const x of problems) ul.append(el('li', x.level, `${x.line ? `Ligne ${x.line} — ` : ''}${x.message}`))
      p.append(ul, el('p', 'muted small', 'Demande a un agent de corriger ce fichier.'))
      box.append(p)
    }
    tds.length = 0
    if (formula) { $('bl-fx').hidden = info.hidden = true; view.replaceChildren(box); drawFormula(box); refreshBar(); return }
    if (!table) { $('bl-fx').hidden = info.hidden = true; view.replaceChildren(box); refreshBar(); return }
    const data = table.kind === 'data', inList = table.kind === 'list'
    if (inList) box.append(listHead())
    const g = el('table', `bl-grid${data || inList ? '' : ' bl-values'}`)
    const hr = el('tr'), thead = el('thead')
    const corner = el('th', 'bl-corner', inList ? 'Index' : data ? table.name : table.kind === 'group' ? table.name : 'Variable')
    if (table.help) corner.dataset.help = table.help
    if (table.locked) corner.classList.add('locked')
    hr.append(corner)
    table.columns.forEach((col, c) => {
      const th = el('th', col.locked ? 'locked' : '', data || inList && !table.plain ? col.key : 'Valeur')
      th.scope = 'col'; th.dataset.c = c
      if (col.help) th.dataset.help = col.help
      if (col.formula) { th.classList.add('fx'); th.append(el('small', '', `= ${col.formula}`)) }
      hr.append(th)
    })
    if (data) {
      table.analysis.forEach((a, i) => { const th = el('th', 'bl-an'); th.scope = 'col'; const b = button('link', a.name, () => editAnalysis(i)); b.title = 'Modifier cette colonne d\'analyse'; th.append(b, el('small', '', `= ${a.formula}`)); hr.append(th) })
      const add = el('th', 'bl-add'); add.append(button('ghost', '+ Analyse', () => editAnalysis(-1))); hr.append(add)
    }
    thead.append(hr)
    const body = el('tbody')
    table.rows.forEach((row, r) => {
      const tr = el('tr')
      const fresh = data && row.added
      const th = el('th', fresh ? 'fresh' : row.locked ? 'locked' : '', row.key); th.scope = 'row'; th.dataset.r = r
      if (fresh) { const b = button('ghost', '✕', () => removeMember(r)); b.title = 'Retirer cette nouvelle ligne'; b.setAttribute('aria-label', `Retirer la nouvelle ligne ${row.key}`); th.append(b) }
      if (row.help) th.dataset.help = row.help
      tr.append(th)
      if (row.code !== undefined) {
        const td = el('td', 'code', row.code.replace(/\s+/g, ' ').slice(0, 160)); td.colSpan = Math.max(1, table.columns.length); td.title = 'Ligne calculee par le code'
        tds.push([]); tr.append(td)
      } else tds.push(table.columns.map((_, c) => { const td = el('td'); td.dataset.r = r; td.dataset.c = c; tr.append(td); return td }))
      if (data) for (let i = 0; i < table.analysis.length; i++) tr.append(el('td', 'bl-an'))
      body.append(tr)
    })
    g.append(thead, body)
    if (data) {
      const foot = el('tfoot'), tr = el('tr'), th = el('th', 'bl-more'), b = button('ghost', '+ Ligne', askMember)
      b.title = `Ajouter un membre a ${table.keyEnum.enumName}`
      th.append(b); tr.append(th); foot.append(tr); g.append(foot)
    }
    box.append(g)
    if (!table.rows.length) box.append(el('p', 'muted bl-empty', inList ? 'Cette liste est vide.' : 'Ce tableau est vide.'))
    view.replaceChildren(box)
    $('bl-fx').hidden = false
    paint()
    select(Math.min(sel.r, Math.max(0, table.rows.length - 1)), Math.min(sel.c, Math.max(0, table.columns.length - 1)))
  }

  /** Met a jour le contenu et l'etat de toutes les cases affichees. */
  function paint() {
    tds.forEach((line, r) => line.forEach((td, c) => {
      const cell = cellAt(r, c), col = table.columns[c]
      const res = calc.result(table.id, table.rows[r].key, col.key)
      const v = valueOf(r, c)
      td.textContent = res?.error ? '#ERREUR' : display(cell, v)
      if (cell?.wrap || cell?.expr) td.title = cell.wrap ? `${cell.wrap}(${cell.text})` : cell.text
      else if (res?.error) td.title = res.error
      else if (isList(cell, col)) td.title = 'Liste : double-clique (ou Entree) pour l\'ouvrir'
      else td.removeAttribute('title')
      if (cell && isChoice(cell, col)) td.dataset.choice = ''; else delete td.dataset.choice
      if (cell?.kind === 'color') tint(td, cell.value); else if (td.style.length) td.removeAttribute('style')
      const cls = [{ list: 'bl-items', empty: 'bl-void' }[cell?.kind] ?? cell?.kind ?? 'none'] // .list et .empty ont deja un style sur le site
      if (typeof v === 'number') cls.push('num')
      if (cell && isLocked(r, c)) cls.push('locked')
      if (cell && formulaOf(col, cell) !== null) cls.push('fx')
      if (cell?.manual) cls.push('manual')
      if (res?.error || (res && res.value < 0)) cls.push(res.error ? 'err' : 'warn')
      const row = table.rows[r]
      if (table.kind === 'list' ? cell && (row.from === undefined || cellDiff(cell, table.saved[row.from]?.cells[col.key])) : row.added || cellEdits.has(cellKey(r, c)) || (res && res.value !== undefined && res.value !== cell.value)) cls.push('changed')
      if (cell?.help) td.dataset.help = cell.help
      td.className = cls.join(' ')
    }))
    if (table.kind === 'data') table.analysis.forEach((_, i) => view.querySelectorAll('tbody tr').forEach((tr, r) => {
      const td = tr.querySelectorAll('td.bl-an')[i], res = calc.analysis(table.id, i, table.rows[r].key)
      td.textContent = res.error ? '—' : fmt(Math.round(res.value * 1000) / 1000)
      td.title = res.error ?? ''
    }))
    mark()
    refreshBar()
  }
  function mark() {
    const [r1, r2] = [Math.min(sel.r, sel.r2), Math.max(sel.r, sel.r2)], [c1, c2] = [Math.min(sel.c, sel.c2), Math.max(sel.c, sel.c2)]
    tds.forEach((line, r) => line.forEach((td, c) => {
      td.classList.toggle('in', r >= r1 && r <= r2 && c >= c1 && c <= c2)
      td.classList.toggle('sel', r === sel.r && c === sel.c)
    }))
  }

  /** Ce qu'on edite pour une case : sa formule, un calcul (10 * 60), sinon sa valeur. */
  function source(r, c) {
    const cell = cellAt(r, c)
    if (!cell) return ''
    const f = formulaOf(table.columns[c], cell)
    if (f !== null) return `= ${f}`
    if (cell.kind === 'code') return cell.text
    if (cell.kind === 'list') return display(cell)
    if (cell.expr) return `= ${cell.text}`
    return Array.isArray(cell.value) ? cell.value.join(', ') : typeof cell.value === 'boolean' ? (cell.value ? 'oui' : 'non') : String(cell.value ?? '')
  }
  function select(r, c, extend, still) {
    if (!table?.rows.length) { bar.value = ''; bar.readOnly = true; $('bl-addr').textContent = ''; for (const b of ['bl-unlock', 'bl-auto', 'bl-drop']) $(b).hidden = true; info.hidden = true; return }
    sel = extend ? { ...sel, r2: r, c2: c } : { r, c, r2: r, c2: c }
    mark()
    if (!still) tds[sel.r2]?.[sel.c2]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    refreshCell()
  }
  function refreshCell() {
    const { r, c } = sel, cell = cellAt(r, c), row = table.rows[r], col = table.columns[c]
    $('bl-addr').textContent = wide() && !table.plain ? `${row.key} · ${col.key}` : row.key
    bar.value = source(r, c)
    const locked = !!cell && isLocked(r, c), canEdit = !!cell && cell.kind !== 'code' && (!locked || unlocked.has(cellKey(r, c)))
    bar.readOnly = !canEdit || cell.kind === 'list' || cell.kind === 'empty' && col.type.kind === 'list'
    $('bl-unlock').hidden = !locked || canEdit || cell.kind === 'code'
    $('bl-auto').hidden = !(cell?.manual && col.formula && canEdit)
    $('bl-drop').hidden = !(table.kind === 'data' && col.formula && canEdit)
    const res = cell && calc.result(table.id, row.key, col.key)
    const notes = []
    if (res?.error) notes.push(['err', `Formule : ${res.error}.`])
    else if (res && res.value < 0) notes.push(['warn', 'Le resultat est negatif : verifie la formule.'])
    if (cell?.kind === 'code') notes.push(['', 'Calcule par le code : a modifier dans le code, ou par un agent.'])
    if (locked && !canEdit) notes.push(['', 'Entree verrouillee (LOCK).'])
    if (cell?.manual) notes.push(['', 'Exception : cette case ne suit pas la formule de la colonne.'])
    info.replaceChildren(...notes.map(([cls, t]) => el('span', cls, t)))
    for (const h of [col.help, row.help !== cell?.help ? row.help : '', cell?.help]) if (h) { const d = el('div', 'bl-md'); d.innerHTML = h; info.append(d) } // HTML sur, rendu par le serveur
    info.hidden = !info.childNodes.length
  }

  // --- modifications ----------------------------------------------------------------------------------------------------------------------------------------

  /** Fait `run` en gardant de quoi l'annuler (cases, colonnes et colonnes d'analyse du tableau courant, modifications en attente). */
  function change(run) {
    const t = root(), f = file, list = where(), at = { ...sel }
    const before = { cells: t.rows.map((r) => ({ ...r.cells })), formulas: t.columns.map((c) => c.formula), analysis: t.analysis, maps: [cellEdits, colEdits, analysisEdits].map((m) => new Map(m)) }
    const undo = () => {
      t.rows.forEach((r, i) => { r.cells = before.cells[i] })
      t.columns.forEach((c, i) => { c.formula = before.formulas[i] })
      t.analysis = before.analysis
      ;[cellEdits, colEdits, analysisEdits].forEach((m, i) => { m.clear(); for (const [a, b] of before.maps[i]) m.set(a, b) })
      calc = recalc(sheet)
      if (root() !== t || trail.length || list.length) { open(f, t, !list.length); descend(list, at) }
      else { drawList(); draw() }
    }
    try { run(); lift() } catch (e) { undo(); toast(e.message); return false }
    undoStack.push(undo)
    if (undoStack.length > 100) undoStack.shift()
    calc = recalc(sheet)
    return true
  }
  const done = (structure) => { drawList(); if (structure) draw(); else { paint(); refreshCell() } }

  /** Lit un texte tape ou colle selon le type de la case ; leve une erreur a afficher. */
  function parseValue(text, cell, col) {
    const s = text.trim()
    const kind = cell.kind === 'empty' || (cell.kind === 'string' && col.type.kind === 'union') ? col.type.kind : cell.kind
    const options = cell.options ?? col.type.options ?? []
    if (!s && kind !== 'string') { if (col.optional && wide() && !col.key.includes('.') && !col.formula) return null; throw new Error('Une valeur est obligatoire ici.') }
    const number = (x) => { // 1 234,5 et 1234.5
      const n = Number(x.replace(/[\s\u00a0\u202f_]/g, '').replace(/^([-+]?\d+),(\d+)$/, '$1.$2'))
      if (!x.trim() || !Number.isFinite(n)) throw new Error(`« ${x.trim().slice(0, 30)} » n'est pas un nombre.`)
      return n
    }
    switch (kind) {
      case 'number': return number(s)
      case 'numbers': return s.split(/[;,]/).map(number)
      case 'boolean': if (/^(oui|true|vrai|1)$/i.test(s)) return true; if (/^(non|false|faux|0)$/i.test(s)) return false; throw new Error('Ecris oui ou non.')
      case 'enum': case 'union': { const o = options.find((x) => x.toLowerCase() === s.toLowerCase()); if (o === undefined) throw new Error(`« ${s.slice(0, 40)} » n'est pas une valeur possible.`); return o }
      case 'color': { const x = parseColor(s); if (!x) throw new Error(`« ${s.slice(0, 30)} » n'est pas une couleur : ecris #ff8800 ou 255, 136, 0.`); return x }
      case 'string': return text
      case 'list': throw new Error('Double-clique cette liste pour la modifier.')
      default: throw new Error('Cette case est calculee par le code.')
    }
  }
  const same = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b)
  /** L'etat d'origine d'une case, garde a sa premiere modification ; dans une ligne copiee : la case du code qui a ete copiee. */
  const origin = (key, cell, row, col) => cellEdits.get(key)?.from ?? row?.was?.[col.key] ?? cell

  function setCell(r, c, value, extra = {}) {
    const row = table.rows[r], col = table.columns[c], cell = cellAt(r, c), key = cellKey(r, c)
    if (!cell || cell.kind === 'code') throw new Error('Cette case est calculee par le code.')
    if (!open_(r, c)) throw new Error('Entree verrouillee (LOCK) : deverrouille-la d\'abord.')
    const from = table.kind === 'list' ? cell : origin(key, cell, row, col)
    const manual = !!(col.formula && from.kind !== 'code' && table.kind === 'data')
    const { formula: _f, expr: _e, manual: _m, items: _i, ...rest } = from
    const kind = value === null ? 'empty' : from.kind === 'empty' ? col.type.kind : from.kind
    row.cells[col.key] = { ...rest, kind, value: value === null ? undefined : extra.value ?? value, ...(extra.expr ? { expr: true, text: extra.expr } : {}), ...(manual ? { manual: true } : {}) }
    if (table.kind === 'list') return // reportee dans son tableau par change()
    if (!extra.expr && !from.expr && !from.formula && kind === from.kind && same(from.value, value ?? undefined) && !!from.manual === manual) { row.cells[col.key] = from; cellEdits.delete(key); return }
    cellEdits.set(key, { op: 'set', table: table.id, row: row.key, col: col.key, value: extra.expr ?? value, old: from.text, unlock: unlocked.has(key), from, fresh: !!row.added })
  }
  function setFormula(r, c, formula) {
    const row = table.rows[r], col = table.columns[c]
    if (table.kind === 'data') {
      if (!open_(r, c)) throw new Error('Entree verrouillee (LOCK) : deverrouille-la d\'abord.')
      if (!col.declared) throw new Error('Cette colonne n\'est pas declaree dans une interface : la formule n\'a pas d\'endroit ou s\'ecrire.')
      if (!table.rows.some((x) => x.cells[col.key]?.kind === 'number') && col.type.kind !== 'number') throw new Error('Cette colonne ne contient pas de nombres.')
      col.formula = formula
      colEdits.set(k(table.id, col.key), { op: 'columnFormula', table: table.id, col: col.key, formula, unlock: isLocked(r, c) && unlocked.has(cellKey(r, c)) })
      for (const x of table.rows) { // les valeurs tapees avant cette formule, pas encore enregistrees, sont abandonnees
        const key = k(table.id, x.key, col.key), e = cellEdits.get(key)
        if (e && !e.from.manual) { x.cells[col.key] = e.from; cellEdits.delete(key) }
      }
      return
    }
    const cell = cellAt(r, c), key = cellKey(r, c)
    if (cell.kind !== 'number') throw new Error('Une formule remplace un nombre.')
    if (!open_(r, c)) throw new Error('Entree verrouillee (LOCK) : deverrouille-la d\'abord.')
    const from = origin(key, cell)
    row.cells[col.key] = { ...from, formula }
    cellEdits.set(key, { op: 'cellFormula', table: table.id, row: row.key, col: col.key, formula, old: from.text, unlock: unlocked.has(key), from })
  }
  /** Retire la formule d'une colonne : les valeurs du code restent. */
  function dropFormula(r, c) {
    const col = table.columns[c], key = k(table.id, col.key)
    if (!open_(r, c)) throw new Error('Entree verrouillee (LOCK) : deverrouille-la d\'abord.')
    col.formula = undefined
    colEdits.set(key, { op: 'columnFormula', table: table.id, col: col.key, formula: null, unlock: isLocked(r, c) && unlocked.has(cellKey(r, c)) })
    for (const x of table.rows) if (x.cells[col.key]?.manual) x.cells[col.key] = { ...x.cells[col.key], manual: false }
  }
  /** Remet une case sous la formule de sa colonne. */
  function setAuto(r, c) {
    const row = table.rows[r], col = table.columns[c], key = cellKey(r, c), cell = cellAt(r, c)
    if (!open_(r, c)) throw new Error('Entree verrouillee (LOCK) : deverrouille-la d\'abord.')
    const from = origin(key, cell, row, col)
    if (!from.manual) { row.cells[col.key] = from; cellEdits.delete(key); return }
    row.cells[col.key] = { ...from, manual: false }
    cellEdits.set(key, { op: 'auto', table: table.id, row: row.key, col: col.key, from, fresh: !!row.added })
  }

  /** Valide ce qui a ete tape dans une case. true : la case est a jour. */
  function enter(r, c, text) {
    const cell = cellAt(r, c), col = table.columns[c]
    if (!cell || text === source(r, c)) return true
    const s = text.trim()
    let columnWide = false, structure = false
    const good = change(() => {
      if (!s.startsWith('=')) {
        if (!s && col.formula && table.kind === 'data') return setAuto(r, c)
        return setCell(r, c, parseValue(text, cell, col))
      }
      const f = s.slice(1).trim()
      let tree
      try { tree = parseFormula(f) } catch (e) { throw new Error(`Formule : ${e.message}.`) }
      const number = cell.kind === 'number' || col.type.kind === 'number'
      if (!number) throw new Error('Une formule remplace un nombre.')
      if (isPlainArithmetic(tree)) { // un calcul sur des nombres reste tel quel dans le code
        const probe = recalc({ files: [{ path: '', tables: [{ id: 'x', name: 'x', kind: 'group', columns: [{ key: 'value' }], analysis: [], rows: [{ key: 'a', cells: { value: { kind: 'number', value: 0, formula: f } } }] }] }] }).result('x', 'a', 'value')
        if (probe.error) throw new Error(`Formule : ${probe.error}.`)
        return setCell(r, c, probe.value, { expr: f, value: probe.value })
      }
      if (table.kind === 'list') throw new Error('Dans une liste, seul un calcul sur des nombres est possible, comme = 10 * 60.')
      columnWide = structure = table.kind === 'data'
      setFormula(r, c, f)
      const now = recalc(sheet)
      for (const row of table.rows) if (columnWide || row === table.rows[r]) {
        const err = now.result(table.id, row.key, col.key)?.error
        if (err) throw new Error(`Formule${columnWide ? ` (ligne ${row.key})` : ''} : ${err}.`)
      }
    })
    if (good) { done(structure); if (columnWide) toast(`Formule appliquee a toute la colonne ${col.key}.`, { label: 'Annuler', run: undo }) }
    return good
  }
  function undo() { const u = undoStack.pop(); if (!u) return toast('Rien a annuler.'); toastEl.hidden = true; u(); refreshBar() }

  // --- nouveaux membres d'enum ------------------------------------------------------------------------------------------------------------------------------
  // Une ligne de tableau est un membre d'enum. En ajouter une cree le membre, et sa ligne dans chaque tableau qui exige tous les membres. Ces lignes se
  // remplissent comme les autres ; a l'enregistrement, chacune part en entier (memberOps) et non case par case (cellEdits.fresh).

  const allTables = () => sheet.files.flatMap((f) => f.tables)
  const enumTables = (e) => allTables().filter((t) => t.keyEnum && t.keyEnum.path === e.path && t.keyEnum.enumName === e.enumName)
  const memberKey = (e, name) => k(e.path, e.enumName, name)
  const textEnum = (e) => !e.values.length || e.values.some((v) => typeof v === 'string')

  /** `copy` : la ligne du code que le serveur copiera ; `was` : ses cases dans le code, pour n'envoyer que ce qui change. */
  function newRow(t, name, source) {
    if (!source) return { key: name, added: true, cells: blankCells(t) }
    const was = source.added ? source.was : Object.fromEntries(t.columns.filter((c) => source.cells[c.key]).map((c) => [c.key, origin(k(t.id, source.key, c.key), source.cells[c.key])]))
    return { key: name, added: true, ...(was ? { was, copy: source.copy ?? source.key } : {}), ...(source.code !== undefined ? { code: source.code } : {}), cells: { ...source.cells } }
  }
  const memberOps = () => [...memberEdits.values()].map((m) => ({
    op: 'member', name: m.name, ...(m.value === undefined ? {} : { value: m.value }),
    rows: m.tables.map((id) => {
      const row = allTables().find((t) => t.id === id).rows.find((r) => r.key === m.name), cells = {}
      for (const [key, cell] of Object.entries(row.cells)) { const d = cellDiff(cell, row.was?.[key]); if (d) cells[key] = d.value }
      return { table: id, ...(row.copy === undefined ? {} : { from: row.copy }), cells, manual: Object.keys(row.cells).filter((key) => row.cells[key].manual) }
    }),
  }))

  /** Comme change(), pour une modification qui touche les lignes de plusieurs tableaux. Leve l'erreur de `run` apres avoir tout remis. */
  function changeTables(run) {
    const f = file, t = table, tables = allTables().map((x) => [x, x.rows]), maps = [cellEdits, memberEdits].map((m) => [m, new Map(m)]), options = []
    const restore = () => {
      for (const [x, rows] of tables) x.rows = rows
      for (const [x, o, v] of options) { x.options = o; if (v) x.values = v }
      for (const [m, old] of maps) { m.clear(); for (const [a, b] of old) m.set(a, b) }
      calc = recalc(sheet)
    }
    /** Change les choix d'un enum partout ou il est propose. */
    const setOptions = (name, edit) => {
      const seen = new Set()
      const walk = (x) => {
        if (!x || typeof x !== 'object' || seen.has(x)) return
        seen.add(x)
        if (x.enumName === name && x.options) { options.push([x, x.options, x.values]); edit(x) }
        for (const y of Object.values(x)) walk(y)
      }
      walk(sheet.files)
      for (const e of cellEdits.values()) walk(e.from)
    }
    try { run(setOptions) } catch (e) { restore(); throw e }
    undoStack.push(() => { restore(); open(f, t, true) })
    if (undoStack.length > 100) undoStack.shift()
    calc = recalc(sheet)
  }

  const memberForm = $('bl-member-form'), field = memberForm.elements
  let typedValue = false // la valeur suit le nom tant qu'elle n'est pas tapee
  const cap = (w) => w[0].toUpperCase() + w.slice(1).toLowerCase()
  const STYLES = [(w) => w.map(cap).join(''), (w) => w.join('_'), (w) => w.map(cap).join(' '), (w) => cap(w.join(' ')), ...['_', '-', '', ' '].map((s) => (w) => w.join(s).toLowerCase()), (w) => w[0].toLowerCase() + w.slice(1).map(cap).join('')]
  /** La valeur d'un membre, ecrite comme celles des autres : FIRE_SWORD donne FireSword, fire_sword... */
  function valueFor(e, name) {
    const words = (n) => n.split('_').filter(Boolean)
    const score = (s) => e.options.filter((o, i) => words(o).length && s(words(o)) === e.values[i]).length
    const best = STYLES.reduce((a, b) => (score(b) > score(a) ? b : a))
    return words(name).length ? best(words(name)) : ''
  }
  /** « épée de feu » devient EPEE_DE_FEU ; les minuscules restent si l'enum en utilise. */
  function memberName(text, e) {
    const s = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '_')
    return e.options.every((o) => o === o.toUpperCase()) ? s.toUpperCase() : s
  }
  const others = (e) => enumTables(e).filter((t) => t !== table && !t.partial)
  function refreshMember() {
    const e = table.keyEnum, name = memberName(field.name.value.trim(), e), exists = e.options.includes(name)
    $('bl-member-value').hidden = exists || !textEnum(e)
    if (!typedValue) field.value.value = valueFor(e, name)
    const also = exists ? [] : others(e).map((t) => t.name)
    $('bl-member-note').textContent = also.length ? `Aussi ajoute dans ${also.join(', ')}, qui ${also.length > 1 ? 'demandent' : 'demande'} tous les membres.` : ''
    $('bl-member-err').textContent = ''
  }
  function askMember() {
    if (!commitEditor()) return
    const e = table.keyEnum, absent = e.options.filter((o) => !table.rows.some((r) => r.key === o)), here = table.rows[sel.r]?.key
    $('bl-member-title').textContent = `Ajouter a ${e.enumName}`
    memberForm.reset()
    typedValue = false
    field.name.placeholder = e.options.every((o) => o === o.toUpperCase()) ? 'NOUVEAU_MEMBRE' : 'NouveauMembre'
    $('bl-member-absent').hidden = !absent.length
    $('bl-member-absent').replaceChildren(el('span', 'muted small', 'Deja dans l\'enum, sans ligne ici'), ...absent.slice(0, 30).map((o) => button('ghost', o, () => { field.name.value = o; refreshMember(); field.from.focus() })))
    const option = (value, text) => { const o = el('option', '', text); o.value = value; o.selected = value === (here ?? ''); return o }
    field.from.replaceChildren(...table.rows.map((r) => option(r.key, `Copie de ${r.key}`)), ...(table.inferred && table.rows.length ? [] : [option('', 'Valeurs vides')]))
    refreshMember()
    $('bl-member').showModal()
    field.name.focus()
  }
  function addMember() {
    const t = table, e = t.keyEnum, name = memberName(field.name.value.trim(), e), exists = e.options.includes(name), from = field.from.value
    if (!/^[A-Za-z_]\w{0,59}$/.test(name)) throw new Error(name ? 'Lettres, chiffres et _ seulement, sans commencer par un chiffre.' : 'Donne un nom.')
    if (t.rows.some((r) => r.key === name)) throw new Error(`${name} a deja une ligne.`)
    const value = exists || !textEnum(e) ? undefined : field.value.value.trim()
    if (value === '') throw new Error('Donne une valeur.')
    if (value !== undefined && e.values.includes(value)) throw new Error(`« ${value} » est deja la valeur de ${e.options[e.values.indexOf(value)]}.`)
    const targets = [t, ...(exists ? [] : others(e))]
    const make = (x) => {
      const last = x.rows.at(-1), source = from && (x.rows.find((r) => r.key === from) ?? last)
      if (source) return newRow(x, name, source)
      if (x.inferred && last) return newRow(x, name, last)
      try { return newRow(x, name) } catch (err) { if (x === t || !last) throw err; return newRow(x, name, last) } // un autre tableau, avec des valeurs ecrites par le code
    }
    changeTables((setOptions) => {
      const rows = targets.map(make), key = memberKey(e, name), known = memberEdits.get(key), ids = targets.map((x) => x.id)
      targets.forEach((x, i) => { x.rows = [...x.rows, rows[i]] })
      memberEdits.set(key, known ? { ...known, tables: [...known.tables, ...ids] } : { name, value, fresh: !exists, tables: ids })
      if (!exists) setOptions(e.enumName, (x) => { x.options = [...x.options, name]; if (x.values) x.values = [...x.values, value ?? null] })
    })
    return { name, also: targets.slice(1).map((x) => x.name) }
  }
  memberForm.addEventListener('submit', (ev) => {
    ev.preventDefault()
    let r
    try { r = addMember() } catch (x) { $('bl-member-err').textContent = x.message; return }
    $('bl-member').close()
    const at = table.rows.length - 1
    sel = { r: at, c: 0, r2: at, c2: 0 }
    done(true)
    view.focus({ preventScroll: true })
    if (r.also.length) toast(`${r.name} est aussi a regler dans ${r.also.join(', ')}.`)
  })
  field.name.addEventListener('input', refreshMember)
  field.name.addEventListener('blur', () => { if (table?.keyEnum) field.name.value = memberName(field.name.value.trim(), table.keyEnum) })
  field.value.addEventListener('input', () => { typedValue = !!field.value.value; $('bl-member-err').textContent = '' })

  /** Retire une ligne ajoutee, pas encore enregistree ; le membre part avec elle s'il a ete cree ici. */
  function removeMember(r) {
    if (!commitEditor()) return
    const t = table, e = t.keyEnum, { key: name } = t.rows[r], key = memberKey(e, name), m = memberEdits.get(key)
    const whole = m.fresh && (!t.partial || m.tables.length === 1), ids = whole ? m.tables : [t.id]
    const uses = (rows, columns) => rows.some((row) => columns.some((col) => {
      const x = row.cells[col.key]
      return !!x && (x.kind === 'enum' ? (x.enumName ?? col.type.enumName) === e.enumName && x.value === name : !!x.items && uses(x.items, (x.list ?? col.type.list)?.columns ?? []))
    }))
    try {
      changeTables((setOptions) => {
        for (const x of allTables()) if (ids.includes(x.id)) x.rows = x.rows.filter((row) => row.key !== name)
        const user = whole && allTables().find((x) => uses(x.rows, x.columns))
        if (user) throw new Error(`${name} est choisi dans ${titleOf(user)} : change d'abord cette valeur.`)
        for (const [a, x] of cellEdits) if (x.fresh && x.row === name && ids.includes(x.table)) cellEdits.delete(a)
        if (whole) memberEdits.delete(key); else memberEdits.set(key, { ...m, tables: m.tables.filter((id) => id !== t.id) })
        if (!whole && m.tables.length === 1) memberEdits.delete(key)
        if (whole) setOptions(e.enumName, (x) => { const i = x.options.indexOf(name); x.options = x.options.filter((_, j) => j !== i); if (x.values) x.values = x.values.filter((_, j) => j !== i) })
      })
    } catch (x) { return toast(x.message) }
    done(true)
    toast(`${name} retire.`, { label: 'Annuler', run: undo })
  }

  // --- saisie dans une case -------------------------------------------------------------------------------------------------------------------------------

  /** Une valeur d'enum (ou d'une union de textes) : elle se choisit dans une liste avec recherche. */
  const isChoice = (cell, col) => (cell.kind === 'empty' ? ['enum', 'union'].includes(col.type.kind) : ['enum', 'union'].includes(cell.kind) || cell.kind === 'string' && col.type.kind === 'union')
  /** Pose un volet sous une case, ou au-dessus s'il n'y a pas la place. */
  function placeAt(box, td) {
    const b = td.getBoundingClientRect(), h = box.offsetHeight
    box.style.minWidth = `${Math.max(220, b.width)}px`
    box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, b.left))}px`
    box.style.top = `${b.bottom + h + 8 > innerHeight && b.top - h > 8 ? b.top - h - 2 : b.bottom + 2}px`
  }
  /** Liste deroulante d'une case. Les choix sont les noms des membres de l'enum (X_X_X), jamais leur valeur. */
  function openPicker(td, r, c, choices, query) {
    const now = source(r, c), box = el('div', 'bl-pick'), input = el('input'), ul = el('ul')
    input.type = 'text'; input.placeholder = 'Rechercher…'; input.maxLength = 100; input.spellcheck = false; input.autocomplete = 'off'; input.value = query
    for (const [a, v] of Object.entries({ role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'bl-pick-list', 'aria-autocomplete': 'list', 'aria-label': `Rechercher une valeur pour ${$('bl-addr').textContent}` })) input.setAttribute(a, v)
    ul.id = 'bl-pick-list'; ul.setAttribute('role', 'listbox')
    let shown = [], active = -1
    const setActive = (i) => {
      ul.children[active]?.classList.remove('on')
      active = i
      const li = shown.length ? ul.children[i] : null
      if (li) { li.classList.add('on'); li.scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', li.id) } else input.removeAttribute('aria-activedescendant')
    }
    const fill = () => {
      const words = input.value.toLowerCase().split(/[\s_]+/).filter(Boolean) // « gold sw » trouve GOLD_SWORD
      shown = choices.filter((o) => words.every((w) => o.toLowerCase().includes(w)))
      ul.replaceChildren(...(shown.length ? shown.map((o, i) => {
        const li = el('li', o ? '' : 'muted', o || '(vide)')
        li.id = `bl-pick-${i}`; li.dataset.i = i; li.setAttribute('role', 'option'); li.setAttribute('aria-selected', String(o === now))
        return li
      }) : [el('li', 'none muted', 'Aucun resultat')]))
      active = -1
      setActive(shown.length ? Math.max(0, words.length ? 0 : shown.indexOf(now)) : -1)
    }
    const place = () => placeAt(box, td)
    const choose = (i) => { if (!shown.length) return false; const value = shown[i]; closeEditor(); return enter(r, c, value) }
    box.append(input, ul)
    document.querySelector('.bl-app').append(box)
    td.classList.add('picking')
    editor = { input, r, c, pick: box, place }
    pop.hidden = true
    fill(); place(); setActive(active)
    input.focus({ preventScroll: true })
    input.addEventListener('input', () => { fill(); place() })
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key]
      if (step) { e.preventDefault(); if (shown.length) setActive(Math.abs(step) === 1 ? (active + step + shown.length) % shown.length : Math.max(0, Math.min(shown.length - 1, active + step))) }
      else if (e.key === 'Escape') { e.preventDefault(); closeEditor() }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); if (choose(active)) move(e.key === 'Enter' ? 1 : 0, e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : 0) }
    })
    box.addEventListener('mousedown', (e) => { if (e.target !== input) e.preventDefault() }) // le champ garde le focus
    ul.addEventListener('mousemove', (e) => { const li = e.target.closest('li[data-i]'); if (li && +li.dataset.i !== active) setActive(+li.dataset.i) })
    ul.addEventListener('click', (e) => { const li = e.target.closest('li[data-i]'); if (li) choose(+li.dataset.i) })
    input.addEventListener('blur', () => setTimeout(() => { if (editor?.input === input && document.activeElement !== input && document.hasFocus()) commitEditor() }, 0))
  }
  // --- couleurs (Color3) : la valeur est « #rrggbb » ; teinte, saturation et luminosite (0 a 1) ne servent que dans le selecteur ---

  const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const hexOf = (rgb) => `#${rgb.map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`
  /** #f80, ff8800, « 255, 136, 0 » ou rgb(255 136 0) ; null si ce n'est pas une couleur. */
  function parseColor(text) {
    const hex = /^#?([\da-f]{3}|[\da-f]{6})$/i.exec(text.trim())?.[1].toLowerCase()
    if (hex) return `#${hex.length === 3 ? hex.replace(/./g, '$&$&') : hex}`
    const rgb = /^(?:(?:Color3\.from)?rgb)?\s*\(?\s*(\d{1,3})[\s,;]+(\d{1,3})[\s,;]+(\d{1,3})\s*\)?$/i.exec(text.trim())?.slice(1).map(Number)
    return rgb?.every((x) => x <= 255) ? hexOf(rgb) : null
  }
  const fromHsv = (h, s, v) => hexOf([5, 3, 1].map((n) => { const x = (n + h * 6) % 6; return 255 * (v - v * s * Math.max(0, Math.min(x, 4 - x, 1))) }))
  function toHsv(hex) {
    const [r, g, b] = rgbOf(hex).map((x) => x / 255), v = Math.max(r, g, b), d = v - Math.min(r, g, b)
    const h = !d ? 0 : v === r ? ((g - b) / d + 6) % 6 : v === g ? (b - r) / d + 2 : (r - g) / d + 4
    return [h / 6, v ? d / v : 0, v]
  }
  /** Peint une case de sa couleur, avec un texte lisible dessus. */
  function tint(td, hex) {
    const [r, g, b] = rgbOf(hex)
    td.style.setProperty('--c', hex)
    td.style.setProperty('--ink', r * 0.299 + g * 0.587 + b * 0.114 > 140 ? '#000' : '#fff')
  }
  /** Couleurs deja utilisees, celles du tableau affiche d'abord. */
  function usedColors() {
    const out = new Set(), walk = (rows) => { for (const r of rows) for (const x of Object.values(r.cells)) { if (x.kind === 'color') out.add(x.value); else if (x.items) walk(x.items) } }
    walk(table.rows)
    for (const f of sheet.files) for (const t of f.tables) walk(t.rows)
    return [...out].slice(0, 18)
  }

  /** Selecteur de couleur d'une case. La case suit en direct ; cliquer ailleurs (ou Entree) garde la couleur, Echap l'abandonne. Une seule annulation par ouverture. */
  function openColor(td, r, c, first) {
    const cell = cellAt(r, c), col = table.columns[c], label = $('bl-addr').textContent
    let [h, s, v] = toHsv(cell.value ?? '#ffffff')
    const box = el('div', 'bl-pick bl-color'), area = el('div', 'bl-sv'), dot = el('i'), hue = el('input', 'bl-hue'), row = el('div', 'bl-colrow'), chip = el('span', 'bl-chip'), text = el('input'), rgb = el('output', 'muted small')
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', `Couleur de ${label}`)
    area.tabIndex = 0
    area.setAttribute('role', 'slider'); area.setAttribute('aria-label', 'Saturation et luminosite (fleches)')
    area.append(dot)
    hue.type = 'range'; hue.min = 0; hue.max = 360; hue.step = 1; hue.setAttribute('aria-label', 'Teinte')
    text.type = 'text'; text.maxLength = 40; text.spellcheck = false; text.autocomplete = 'off'; text.setAttribute('aria-label', 'Couleur en hexadecimal ou en RGB')
    row.append(chip, text, rgb)
    const show = (hex, typing) => {
      area.style.setProperty('--h', h * 360); area.style.setProperty('--s', s); area.style.setProperty('--v', v)
      area.setAttribute('aria-valuenow', Math.round(v * 100)); area.setAttribute('aria-valuetext', `Saturation ${Math.round(s * 100)} %, luminosite ${Math.round(v * 100)} %`)
      hue.value = Math.round(h * 360)
      chip.style.background = hex
      rgb.textContent = rgbOf(hex).join(', ')
      if (!typing) { text.value = hex; text.removeAttribute('aria-invalid') }
    }
    const pick = (hex, typing) => { editor.color = hex; show(hex, typing); td.classList.add('color'); td.textContent = hex; tint(td, hex) }
    const take = (hex, typing) => { const next = toHsv(hex); if (next[1]) h = next[0]; [, s, v] = next; pick(hex, typing) } // un gris garde la teinte choisie
    const unit = (x) => Math.max(0, Math.min(1, x))
    const at = (e) => { const b = area.getBoundingClientRect(); s = unit((e.clientX - b.left) / b.width); v = unit(1 - (e.clientY - b.top) / b.height); pick(fromHsv(h, s, v)) }
    area.addEventListener('pointerdown', (e) => { if (e.button !== 0) return; area.setPointerCapture(e.pointerId); at(e) })
    area.addEventListener('pointermove', (e) => { if (area.hasPointerCapture(e.pointerId)) at(e) })
    area.addEventListener('keydown', (e) => {
      const step = ARROWS[e.key]
      if (!step) return
      e.preventDefault()
      const by = e.shiftKey ? 0.1 : 0.01
      s = unit(s + step[1] * by); v = unit(v - step[0] * by)
      pick(fromHsv(h, s, v))
    })
    hue.addEventListener('input', () => { h = (hue.value % 360) / 360; pick(fromHsv(h, s, v)) })
    text.addEventListener('input', () => { const hex = parseColor(text.value); if (hex) { text.removeAttribute('aria-invalid'); take(hex, true) } else text.setAttribute('aria-invalid', 'true') })
    box.append(area, hue, row)
    const used = usedColors()
    if (used.length) {
      const list = el('div', 'bl-swatches')
      for (const x of used) { const b = button('', '', () => take(x)); b.style.background = x; b.title = x; b.setAttribute('aria-label', `Reprendre ${x}`); list.append(b) }
      box.append(list)
    }
    if (cell.kind !== 'empty' && col.optional && wide() && !col.key.includes('.')) box.append(button('ghost', 'Vider la case', () => { closeEditor(); enter(r, c, '') }))
    box.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey) return
      e.stopPropagation()
      if (e.key === 'Escape') { e.preventDefault(); closeEditor() }
      else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); if (text.hasAttribute('aria-invalid')) toast('Ecris #ff8800 ou 255, 136, 0.'); else commitEditor() }
    })
    box.addEventListener('focusout', () => setTimeout(() => { if (editor?.pick === box && !box.contains(document.activeElement) && document.hasFocus()) commitEditor() }, 0))
    box.addEventListener('mousedown', (e) => { if (!e.target.closest('input, button, .bl-sv')) e.preventDefault() })
    document.querySelector('.bl-app').append(box)
    td.classList.add('picking')
    editor = { input: text, r, c, pick: box, place: () => placeAt(box, td) }
    pop.hidden = true
    show(cell.value ?? '#ffffff')
    placeAt(box, td)
    text.focus({ preventScroll: true })
    if (first === undefined) text.select()
    else { text.value = first; text.dispatchEvent(new Event('input')) }
  }
  const isColor = (cell, col) => (cell.kind === 'empty' ? col.type.kind : cell.kind) === 'color'

  for (const [target, type] of [[view, 'scroll'], [window, 'resize']]) target.addEventListener(type, () => editor?.place?.())

  function edit(first) {
    const { r, c } = sel, cell = cellAt(r, c), td = tds[r]?.[c], col = table?.columns[c]
    if (!cell || !td || editor) return
    if (cell.kind === 'code') return toast('Calcule par le code : a modifier dans le code, ou par un agent.')
    if (isList(cell, col) && (first === undefined || cell.kind === 'list' || col.type.kind === 'list')) return openList(r, c)
    if (!open_(r, c)) return toast('Entree verrouillee (LOCK).', { label: 'Deverrouiller', run: askUnlock })
    const kind = cell.kind === 'empty' || cell.kind === 'string' && col.type.kind === 'union' ? col.type.kind : cell.kind
    if (kind === 'other') return toast('Type inconnu : renseigne cette case dans le code.')
    if (isColor(cell, col)) return openColor(td, r, c, first)
    if (isChoice(cell, col)) return openPicker(td, r, c, [...(cell.kind === 'empty' || col.optional && wide() ? [''] : []), ...(cell.options ?? col.type.options ?? [])], first ?? '')
    const choices = kind === 'boolean' ? ['oui', 'non'] : null
    let input
    if (choices) {
      input = el('select')
      const now = source(r, c)
      for (const o of [...(cell.kind === 'empty' || col.optional && wide() ? [''] : []), ...choices]) { const x = el('option', '', o || '(vide)'); x.value = o; x.selected = o === now; input.append(x) }
    } else {
      input = el('input'); input.type = 'text'; input.maxLength = 5000; input.spellcheck = false
      input.value = first ?? source(r, c)
    }
    input.setAttribute('aria-label', $('bl-addr').textContent)
    td.classList.add('editing')
    td.replaceChildren(input)
    editor = { input, r, c }
    input.focus()
    if (!choices && first === undefined) input.select()
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEditor() }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); if (commitEditor()) move(e.key === 'Enter' ? 1 : 0, e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : 0) }
      else e.stopPropagation()
    })
    input.addEventListener('input', () => { bar.value = input.value })
    if (choices) input.addEventListener('change', () => { if (commitEditor()) view.focus() })
    input.addEventListener('blur', () => setTimeout(() => { if (editor?.input === input && document.activeElement !== input && document.hasFocus()) commitEditor() }, 0))
  }
  function closeEditor() { if (!editor) return; editor.pick?.remove(); editor = null; paint(); refreshCell(); view.focus({ preventScroll: true }) }
  function commitEditor() {
    if (!editor) return true
    if (editor.color) { const { r, c, color } = editor; closeEditor(); return enter(r, c, color) }
    if (editor.pick) { closeEditor(); return true } // quitter la liste sans choisir ne change rien
    const { input, r, c } = editor
    editor = null
    const good = enter(r, c, input.value)
    paint(); refreshCell()
    view.focus({ preventScroll: true })
    return good
  }
  const move = (dr, dc, extend) => {
    if (!table?.rows.length) return
    const r = extend ? sel.r2 : sel.r, c = extend ? sel.c2 : sel.c
    select(Math.max(0, Math.min(table.rows.length - 1, r + dr)), Math.max(0, Math.min(table.columns.length - 1, c + dc)), extend)
  }

  /** Champ ou une formule est en cours de saisie : cliquer une colonne y ecrit son nom. */
  const formulaField = () => { const a = document.activeElement; return (a === bar && !bar.readOnly || a === editor?.input && !editor.pick) && a.value?.trim().startsWith('=') ? a : null }
  let dragging = false
  view.addEventListener('mousedown', (e) => {
    const at = e.target.closest('td[data-c], th[data-c], th[data-r]')
    if (!at || e.button !== 0 || e.target.closest('input, select, button')) return
    const field = formulaField()
    if (field) {
      e.preventDefault()
      const name = wide() ? table.columns[at.dataset.c]?.key : table.rows[at.dataset.r]?.key
      if (name) { field.setRangeText(name, field.selectionStart, field.selectionEnd, 'end'); field.dispatchEvent(new Event('input')) }
      return
    }
    if (editor?.pick?.classList.contains('bl-color') && +at.dataset.r === editor.r && +at.dataset.c === editor.c) return e.preventDefault() // second clic d'un double-clic
    if (at.tagName === 'TH') { if (at.dataset.c !== undefined && table.rows.length) { select(0, +at.dataset.c, false, true); select(table.rows.length - 1, +at.dataset.c, true, true) } else if (at.dataset.r !== undefined) { select(+at.dataset.r, 0, false, true); select(+at.dataset.r, table.columns.length - 1, true, true) } return }
    commitEditor()
    const arrow = at.dataset.choice !== undefined && !e.shiftKey && e.clientX > at.getBoundingClientRect().right - 24
    select(+at.dataset.r, +at.dataset.c, e.shiftKey)
    if (arrow) { e.preventDefault(); return edit() } // la fleche ouvre la liste en un clic
    dragging = true
  })
  // un simple clic sur une couleur ouvre son selecteur (pas apres avoir glisse sur plusieurs cases)
  view.addEventListener('click', (e) => {
    const td = e.target.closest('td[data-c]')
    if (!td || editor || !table || e.shiftKey || formulaField() || sel.r !== sel.r2 || sel.c !== sel.c2 || +td.dataset.r !== sel.r || +td.dataset.c !== sel.c) return
    const cell = cellAt(sel.r, sel.c)
    if (cell && isColor(cell, table.columns[sel.c]) && open_(sel.r, sel.c)) edit()
  })
  view.addEventListener('mouseover', (e) => { const td = dragging && e.buttons === 1 && e.target.closest('td[data-c]'); if (td) select(+td.dataset.r, +td.dataset.c, true) })
  addEventListener('mouseup', () => { dragging = false })
  // double-clic : sur la case du premier clic, meme si l'aide apparue au-dessus a decale la grille entre les deux
  let pressed = false
  document.addEventListener('mousedown', (e) => {
    if (e.button === 0 && e.detail === 2 && pressed && !editor && table) { e.preventDefault(); e.stopPropagation(); edit() }
    pressed = e.button === 0 && e.detail === 1 && !!e.target.closest('#bl-view td[data-c]') && !formulaField()
  }, true)

  const ARROWS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }
  view.addEventListener('keydown', (e) => {
    if (!table || editor || e.target !== view) return
    const mod = e.ctrlKey || e.metaKey
    if (e.key === 'Escape' && trail.length) { e.preventDefault(); closeList(trail.length - 1) }
    else if (ARROWS[e.key]) { e.preventDefault(); move(...ARROWS[e.key], e.shiftKey) }
    else if (e.key === 'Tab' && !(e.shiftKey ? sel.c === 0 : sel.c === table.columns.length - 1)) { e.preventDefault(); move(0, e.shiftKey ? -1 : 1) }
    else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); edit() }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); clear() }
    else if (e.key.length === 1 && !mod && !e.altKey) { e.preventDefault(); edit(e.key) }
  })
  addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (commitEditor()) save() }
    else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey && !editor && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) { e.preventDefault(); undo() }
  })

  const range = () => ({ r1: Math.min(sel.r, sel.r2), r2: Math.max(sel.r, sel.r2), c1: Math.min(sel.c, sel.c2), c2: Math.max(sel.c, sel.c2) })
  function clear() {
    const { r1, r2, c1, c2 } = range()
    if (change(() => { for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) { const cell = cellAt(r, c), col = table.columns[c]; if (!cell || cell.kind === 'empty') continue; if (col.formula && table.kind === 'data') setAuto(r, c); else setCell(r, c, parseValue('', cell, col)) } })) done()
  }
  // copier / coller : texte tabule, compatible avec Excel et Google Sheets
  document.addEventListener('copy', (e) => {
    if (document.activeElement !== view || !table?.rows.length) return
    const { r1, r2, c1, c2 } = range(), lines = []
    for (let r = r1; r <= r2; r++) { const line = []; for (let c = c1; c <= c2; c++) { const v = valueOf(r, c); line.push(typeof v === 'number' ? String(v) : display(cellAt(r, c), v).replace(/[\t\n]/g, ' ')) } lines.push(line.join('\t')) }
    e.clipboardData.setData('text/plain', lines.join('\n'))
    e.preventDefault()
  })
  document.addEventListener('paste', (e) => {
    if (document.activeElement !== view || !table?.rows.length) return
    e.preventDefault()
    const lines = e.clipboardData.getData('text/plain').replace(/\r?\n$/, '').split(/\r?\n/).map((l) => l.split('\t'))
    const { r1, r2, c1, c2 } = range()
    const fill = lines.length === 1 && lines[0].length === 1 // une seule valeur : dans toute la selection
    const h = fill ? r2 - r1 + 1 : lines.length, w = fill ? c2 - c1 + 1 : Math.max(...lines.map((l) => l.length))
    const longer = table.kind === 'list' && r1 + h > table.rows.length // une liste s'allonge pour recevoir tout ce qui est colle
    if (change(() => {
      if (longer && table.locked) throw new Error('Liste verrouillee (LOCK).')
      while (table.kind === 'list' && table.rows.length < r1 + h) table.rows.push(blankRow())
      number_(table.kind === 'list' ? table.rows : [])
      for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) {
        const text = fill ? lines[0][0] : lines[i][j], cell = cellAt(r1 + i, c1 + j)
        if (text === undefined || !cell) continue
        try { setCell(r1 + i, c1 + j, parseValue(text, cell, table.columns[c1 + j])) } catch (x) { throw new Error(`${table.rows[r1 + i].key} · ${table.columns[c1 + j].key} : ${x.message}`) }
      }
    })) { sel = { r: r1, c: c1, r2: Math.min(table.rows.length, r1 + h) - 1, c2: Math.min(table.columns.length, c1 + w) - 1 }; done(longer) }
  })

  bar.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (enter(sel.r, sel.c, bar.value)) view.focus() }
    else if (e.key === 'Escape') { refreshCell(); view.focus() }
  })
  bar.addEventListener('blur', () => setTimeout(() => { if (table && document.hasFocus() && !bar.readOnly && bar.value !== source(sel.r, sel.c) && !editor) { if (!enter(sel.r, sel.c, bar.value)) refreshCell() } }, 0))

  // --- formules de jeu ------------------------------------------------------------------------------------------------------------------------------------------
  // Chaque frappe est prise en compte tout de suite : la courbe et les tableaux qui utilisent la formule suivent. En pointilles : l'etat enregistre.

  const SVG = 'http://www.w3.org/2000/svg'
  const svg = (tag, attrs, text) => { const e = document.createElementNS(SVG, tag); for (const [a, v] of Object.entries(attrs)) e.setAttribute(a, v); if (text !== undefined) e.textContent = text; return e }
  const say = (v) => (typeof v === 'number' ? fmt(Number(v.toPrecision(7))) : typeof v === 'boolean' ? (v ? 'oui' : 'non') : String(v ?? ''))
  const specsOf = (g) => (g.specs ??= previewSpecs(g))

  function drawFormula(box) {
    const g = formula, origin = base.formulas.get(g.id)
    const locked = g.locked && !unlocked.has(g.id)
    const page = el('div', 'bl-formula')
    const head = el('div', 'bl-fhead')
    head.append(el('h2', g.locked ? 'locked' : '', g.name))
    if (locked) head.append(button('ghost', 'Deverrouiller', askUnlock))
    head.append(button('ghost', 'Aide', () => $('bl-helpbox').showModal()))
    page.append(head)
    if (g.help) { const d = el('div', 'bl-md'); d.innerHTML = g.help; page.append(d) } // HTML sur, rendu par le serveur
    const results = el('div', 'bl-results')
    const refresh = () => { calc = recalc(sheet); drawTries(); drawResults(results); drawUses(uses); refreshBar(); drawList() }

    /** Un champ de saisie : `write` applique le texte (ou leve une erreur affichee dessous). Une seule annulation par passage dans le champ. */
    const field = (label, value, write, readOnly) => {
      const l = el('label'), input = el('input'), err = el('span', 'error small')
      const key = k(g.id, label)
      let started = false
      input.type = 'text'; input.value = value; input.spellcheck = false; input.autocomplete = 'off'; input.maxLength = 1000; input.readOnly = !!readOnly
      err.setAttribute('role', 'alert')
      input.addEventListener('focus', () => { started = false })
      input.addEventListener('input', () => {
        if (!started) { started = true; pushFormulaUndo(g) }
        try { write(input.value); err.textContent = ''; badInputs.delete(key) } catch (e) { err.textContent = `${e.message}.`; badInputs.set(key, g.name) }
        refresh()
      })
      l.append(el('span', '', label), input, err)
      return l
    }

    const code = el('div', 'bl-parts')
    g.parts.forEach((p, i) => code.append(field(p.name || 'Resultat', p.formula, (text) => {
      const f = text.trim().replace(/^=\s*/, ''), was = origin.parts[i], key = k(g.id, 'part', p.name)
      parseFormula(f)
      p.formula = f
      if (f === was.formula) formulaEdits.delete(key)
      else formulaEdits.set(key, { op: 'gameFormula', id: g.id, part: p.name, formula: f, old: was.text, unlock: unlocked.has(g.id) })
    }, locked)))
    page.append(code)
    if (g.inputs.length && !locked) { // tout ce que la formule recoit : un clic l'ecrit dans le champ en cours
      const given = el('div', 'bl-uses')
      let target = [...code.querySelectorAll('input')].at(-1)
      code.addEventListener('focusin', (e) => { target = e.target })
      given.append(el('span', 'muted small', 'Disponible'), ...g.inputs.filter((i) => !i.nested).map((i) => {
        const b = button('ghost', i.key, () => {
          target.focus()
          target.setRangeText(i.optional ? `DEFAULT(${i.key}, 0)` : i.key, target.selectionStart, target.selectionEnd, 'end')
          target.dispatchEvent(new Event('input'))
        })
        if (i.help) b.dataset.help = i.help
        return b
      }))
      page.append(given)
    }
    const uses = el('div', 'bl-uses')
    page.append(uses)
    const tries = el('div', 'bl-tries')
    let shown = null
    /** Un champ d'essai par entree que la formule lit ; redessine seulement quand cette liste change. */
    function drawTries() {
      const used = usedInputs(g), list = used.map((i) => i.key).join('\n')
      if (list === shown) return
      for (const key of (shown ?? '').split('\n')) badInputs.delete(k(g.id, key))
      shown = list
      const fields = el('div', 'bl-tryrow')
      for (const i of used) {
        const l = field(i.key, specsOf(g)[i.key], (text) => {
          g.specs = { ...specsOf(g), [i.key]: text }
          const next = formatPreview(usedInputs(g), g.specs), key = k(g.id, 'preview')
          if (next === formatPreview(usedInputs(origin), previewSpecs(origin))) formulaEdits.delete(key)
          else formulaEdits.set(key, { op: 'preview', id: g.id, text: next })
          previewPlan(g, g.specs)
        })
        if (i.help) l.dataset.help = i.help
        fields.append(l)
      }
      tries.replaceChildren(...(used.length ? [el('h3', '', "Valeurs d'essai"), el('p', 'muted small', "Une valeur (100), une plage (1..10, 0..1/0.1) ou une liste (1|5|10, * pour tout un enum). Elles ne changent rien au jeu."), fields] : []))
    }
    drawTries()
    page.append(tries)
    page.append(results)
    box.append(page)
    drawUses(uses)
    drawResults(results)
  }

  function pushFormulaUndo(g) {
    const f = file, parts = g.parts.map((p) => p.formula), specs = g.specs, edits = new Map(formulaEdits)
    undoStack.push(() => {
      g.parts.forEach((p, i) => { p.formula = parts[i] })
      g.specs = specs
      formulaEdits.clear(); for (const [a, b] of edits) formulaEdits.set(a, b)
      for (const key of [...badInputs.keys()]) if (key.startsWith(`${g.id}\n`)) badInputs.delete(key)
      calc = recalc(sheet)
      open(f, g, true)
    })
    if (undoStack.length > 100) undoStack.shift()
  }

  /** Variables, tableaux et formules utilises : un clic les ouvre. */
  function drawUses(box) {
    const names = new Set()
    for (const p of formula.parts) try { namesIn(parseFormula(p.formula), names) } catch { /* saisie en cours */ }
    const out = []
    for (const n of names) {
      if (formula.params.includes(n) || formula.parts.some((p) => p.name === n)) continue
      for (const f of sheet.files) for (const t of entries(f)) {
        const row = t.kind === 'vars' ? t.rows.findIndex((r) => r.key === n) : -1
        if (row < 0 && (t.kind === 'vars' || t.name !== n)) continue
        const v = row < 0 ? undefined : calc.value(t.id, n, 'value')
        out.push(button('ghost', v === undefined ? n : `${n} = ${say(v)}`, () => { open(f, t); if (row >= 0) { select(row, 0); view.focus() } }))
      }
    }
    box.replaceChildren(...(out.length ? [el('span', 'muted small', 'Utilise'), ...out] : []))
  }

  function drawResults(box) {
    const g = formula, origin = base.formulas.get(g.id)
    let plan
    try { plan = previewPlan(g, specsOf(g)) } catch (e) { box.replaceChildren(el('p', 'error small', `${e.message}.`)); return }
    const now = previewRun(calc, g, plan), was = previewRun(base.calc, origin, plan)
    const differs = now.some((line, i) => line.some((x, j) => x.value !== was[i][j].value))
    const errors = [...new Set(now.flat().filter((x) => x.error).map((x) => x.error))]
    const out = [el('h3', '', 'Resultats')]
    if (errors.length) out.push(el('p', 'error small', `Formule : ${errors[0]}.`))
    if (now.flat().some((x) => typeof x.value === 'number' && x.value < 0)) out.push(el('p', 'bl-warn small', 'Attention : certains resultats sont negatifs.'))
    const numeric = now.flat().every((x) => x.error || typeof x.value === 'number')
    if (plan.x?.numeric && numeric && now.length > 1 && now.flat().some((x) => !x.error)) out.push(chart(plan, now, differs ? was : null))

    // tableau des memes valeurs, avec l'ancien resultat quand il change
    const t = el('table', 'bl-grid bl-try'), hr = el('tr'), body = el('tbody')
    hr.append(el('th', '', plan.x ? plan.x.key : ''))
    for (const s of plan.series) { const th = el('th', '', s.label || 'resultat'); th.scope = 'col'; hr.append(th); if (differs) { const o = el('th', 'old', 'avant'); o.scope = 'col'; hr.append(o, el('th', 'old', 'ecart')) } }
    now.forEach((line, i) => {
      const tr = el('tr'), th = el('th', '', plan.x ? say(plan.x.values[i]) : 'essai')
      th.scope = 'row'; tr.append(th)
      line.forEach((x, j) => {
        const td = el('td', `num${x.error ? ' err' : ''}`, x.error ? '#ERREUR' : say(x.value)); if (x.error) td.title = x.error
        tr.append(td)
        if (!differs) return
        const o = was[i][j], both = typeof o.value === 'number' && typeof x.value === 'number'
        const gap = both && o.value ? (x.value / o.value - 1) * 100 : null
        tr.append(el('td', 'num old', o.error ? '—' : say(o.value)), el('td', 'num old', gap === null || !Number.isFinite(gap) ? '' : `${gap > 0 ? '+' : ''}${fmt(Math.round(gap * 10) / 10)} %`))
      })
      body.append(tr)
    })
    const thead = el('thead'); thead.append(hr); t.append(thead, body)
    const scroll = el('div', 'bl-tryscroll'); scroll.append(t)
    out.push(scroll)
    box.replaceChildren(...out)
  }

  /** Graduations rondes couvrant [lo, hi]. */
  function ticks(lo, hi, n) {
    const raw = (hi - lo) / n || 1, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find((s) => s * mag >= raw * 0.999) * mag
    const out = []
    for (let v = Math.floor(lo / step + 1e-9) * step; ; v += step) { out.push(Number(v.toPrecision(12))); if (v >= hi - step * 1e-9 || out.length > 20) return out }
  }
  const short = (v) => (Math.abs(v) >= 1e15 ? v.toExponential(1) : v.toLocaleString('fr-FR', Math.abs(v) >= 1e4 ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumFractionDigits: 4 }))

  /** Courbes : une couleur par serie ; `was` en pointilles de la meme couleur. */
  function chart(plan, now, was) {
    const W = 760, H = 280, L = 64, R = 16, T = 12, B = 40
    const xs = plan.x.values, values = [...now.flat(), ...(was?.flat() ?? [])].map((x) => x.value).filter((v) => typeof v === 'number')
    const ys = ticks(Math.min(0, ...values), Math.max(...values, 0) || 1, 5), y0 = ys[0], y1 = ys.at(-1)
    const X = (v) => L + ((v - xs[0]) / (xs.at(-1) - xs[0])) * (W - L - R), Y = (v) => H - B - ((v - y0) / (y1 - y0)) * (H - T - B)
    const box = el('figure', 'bl-chart')
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${formula.name} selon ${plan.x.key}. Les memes valeurs sont dans le tableau dessous.` })
    for (const v of ys) s.append(svg('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: v === 0 ? 'axis' : 'grid' }), svg('text', { x: L - 8, y: Y(v) + 4, 'text-anchor': 'end' }, short(v)))
    const every = Math.ceil(xs.length / 12)
    xs.forEach((v, i) => { if (i % every === 0) s.append(svg('text', { x: X(v), y: H - B + 18, 'text-anchor': 'middle' }, short(v))) })
    s.append(svg('text', { x: (L + W - R) / 2, y: H - 4, 'text-anchor': 'middle', class: 'name' }, plan.x.key))
    const line = (rows, j, cls) => {
      let d = '', pen = false
      rows.forEach((r, i) => { const v = r[j].value; if (typeof v !== 'number') { pen = false; return } d += `${pen ? 'L' : 'M'}${X(xs[i]).toFixed(1)} ${Y(v).toFixed(1)}`; pen = true })
      s.append(svg('path', { d, class: `${cls} s${j + 1}` }))
    }
    if (was) plan.series.forEach((_, j) => line(was, j, 'was'))
    plan.series.forEach((_, j) => line(now, j, 'now'))

    // lecture au survol (ou aux fleches) : toutes les courbes au point le plus proche
    const cross = svg('line', { y1: T, y2: H - B, class: 'cross', visibility: 'hidden' })
    const dots = plan.series.map((_, j) => svg('circle', { r: 4, class: `dot s${j + 1}`, visibility: 'hidden' }))
    s.append(cross, ...dots)
    const tip = el('div', 'bl-tip'); tip.hidden = true
    let at = -1
    const point = (i) => {
      at = Math.max(0, Math.min(xs.length - 1, i))
      const x = X(xs[at])
      cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible')
      dots.forEach((d, j) => { const v = now[at][j].value; d.setAttribute('visibility', typeof v === 'number' ? 'visible' : 'hidden'); if (typeof v === 'number') { d.setAttribute('cx', x); d.setAttribute('cy', Y(v)) } })
      tip.replaceChildren(el('div', 'muted', `${plan.x.key} = ${say(xs[at])}`), ...plan.series.map((q, j) => {
        const row = el('div'); row.append(el('i', `key s${j + 1}`), el('strong', '', now[at][j].error ? 'erreur' : say(now[at][j].value)))
        if (q.label) row.append(el('span', '', q.label))
        if (was) row.append(el('span', 'muted', `avant ${was[at][j].error ? '—' : say(was[at][j].value)}`))
        return row
      }))
      tip.hidden = false
      const f = box.getBoundingClientRect(), px = (x / W) * s.getBoundingClientRect().width
      tip.style.left = `${px + tip.offsetWidth + 24 > f.width ? px - tip.offsetWidth - 12 : px + 12}px`
    }
    const leave = () => { tip.hidden = true; for (const e of [cross, ...dots]) e.setAttribute('visibility', 'hidden') }
    s.setAttribute('tabindex', '0')
    s.addEventListener('pointermove', (e) => { const b = s.getBoundingClientRect(), v = ((e.clientX - b.left) / b.width) * W; let best = 0; xs.forEach((q, i) => { if (Math.abs(X(q) - v) < Math.abs(X(xs[best]) - v)) best = i }); point(best) })
    s.addEventListener('pointerleave', leave)
    s.addEventListener('blur', leave)
    s.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); point(at + (e.key === 'ArrowRight' ? 1 : -1)) } })
    if (plan.series.length > 1 || was) {
      const legend = el('figcaption')
      plan.series.forEach((q, j) => { const i = el('span'); i.append(el('i', `key s${j + 1}`), q.label || 'nouveau'); legend.append(i) })
      if (was) { const i = el('span'); i.append(el('i', `key was${plan.series.length > 1 ? '' : ' s1'}`), 'avant'); legend.append(i) }
      box.append(legend)
    }
    box.append(s, tip)
    return box
  }

  // --- verrou, analyse, aide ---------------------------------------------------------------------------------------------------------------------------------

  function askUnlock() {
    $('bl-lock-text').textContent = formula ? formula.name : $('bl-addr').textContent
    $('bl-lock').showModal()
  }
  $('bl-unlock').onclick = askUnlock
  $('bl-lock-ok').onclick = () => { if (formula) { unlocked.add(formula.id); $('bl-lock').close(); draw(); return } unlocked.add(cellKey(sel.r, sel.c)); $('bl-lock').close(); refreshCell(); view.focus() }
  $('bl-auto').onclick = () => { if (change(() => setAuto(sel.r, sel.c))) done(); view.focus() }
  $('bl-drop').onclick = () => { if (change(() => dropFormula(sel.r, sel.c))) done(true); view.focus() }
  $('bl-help').onclick = () => $('bl-helpbox').showModal()
  document.querySelectorAll('.bl-app dialog [data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close() })

  const form = $('bl-analysis-form')
  let analysisIndex = -1
  function editAnalysis(i) {
    analysisIndex = i
    const a = table.analysis[i]
    form.elements.name.value = a?.name ?? ''
    form.elements.formula.value = a?.formula ?? ''
    $('bl-analysis-err').textContent = ''
    $('bl-analysis-del').hidden = !a
    $('bl-analysis').showModal()
  }
  function setAnalysis(next) {
    if (!change(() => { table.analysis = next; analysisEdits.set(table.id, { op: 'analysis', table: table.id, list: next }) })) return
    $('bl-analysis').close()
    done(true)
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const name = form.elements.name.value.replace(/[\s=]+/g, ' ').trim(), formula = form.elements.formula.value.trim().replace(/^=\s*/, '')
    const err = (t) => { $('bl-analysis-err').textContent = t }
    if (!name) return err('Donne un nom a la colonne.')
    try { parseFormula(formula) } catch (x) { return err(`Formule : ${x.message}.`) }
    const next = [...table.analysis]
    next[analysisIndex < 0 ? next.length : analysisIndex] = { name, formula }
    const probe = recalc({ files: sheet.files.map((f) => ({ ...f, tables: f.tables.map((t) => (t === table ? { ...t, analysis: next } : t)) })) })
    const at = analysisIndex < 0 ? next.length - 1 : analysisIndex
    const results = table.rows.map((r) => probe.analysis(table.id, at, r.key))
    if (results.length && results.every((x) => x.error)) return err(`Formule : ${results[0].error}.`)
    setAnalysis(next)
  })
  $('bl-analysis-del').onclick = () => setAnalysis(table.analysis.filter((_, i) => i !== analysisIndex))

  let popTimer = null
  view.addEventListener('mouseover', (e) => {
    const at = e.target.closest('[data-help]')
    clearTimeout(popTimer)
    if (!at) { pop.hidden = true; return }
    popTimer = setTimeout(() => {
      pop.innerHTML = at.dataset.help // HTML sur, rendu par le serveur
      pop.hidden = false
      const b = at.getBoundingClientRect(), p = pop.getBoundingClientRect()
      pop.style.left = `${Math.max(8, Math.min(innerWidth - p.width - 8, b.left))}px`
      pop.style.top = `${b.bottom + p.height + 8 > innerHeight ? Math.max(8, b.top - p.height - 6) : b.bottom + 6}px`
    }, 350)
  })
  view.addEventListener('mouseleave', () => { clearTimeout(popTimer); pop.hidden = true })
  view.addEventListener('scroll', () => { pop.hidden = true })

  // --- enregistrement ----------------------------------------------------------------------------------------------------------------------------------------

  /** Resultats de formules qui different du code (une valeur dont ils dependent a change). */
  const stale = () => {
    let n = 0
    for (const f of sheet?.files ?? []) for (const t of f.tables) for (const r of t.rows) if (!r.added) for (const c of Object.keys(r.cells)) { const v = calc.result(t.id, r.key, c)?.value; if (v !== undefined && v !== r.cells[c].value) n++ }
    return n
  }
  const count = () => [...cellEdits.values()].filter((e) => !e.fresh).length + memberEdits.size + colEdits.size + analysisEdits.size + formulaEdits.size
  function refreshBar() {
    const n = count(), s = sheet ? stale() : 0
    $('bl-save').disabled = busy || !(n || s || badInputs.size)
    $('bl-save').textContent = busy ? 'Un instant…' : n ? `Enregistrer (${n})` : s ? 'Recalculer' : 'Enregistrer'
    $('bl-undo').disabled = busy || !undoStack.length
    $('bl-reload').disabled = busy
    $('bl-publish').hidden = !sheet
    $('bl-publish').disabled = busy
    refreshSync()
    $('bl-status').textContent = !sheet ? '' : [n ? `${n} modification${n > 1 ? 's' : ''} en attente` : '', s ? `${s} resultat${s > 1 ? 's' : ''} de formule a ecrire` : ''].filter(Boolean).join(' · ') || 'A jour'
  }
  /** Vrai si la branche contient tout ce qui est affiche. */
  async function save() {
    if (busy || !sheet) return false
    if (!(count() || stale() || badInputs.size)) return true
    if (badInputs.size) { toast(`Corrige d'abord la formule de ${[...badInputs.values()].join(', ')}.`); return false }
    let ok = false
    busy = true; refreshBar()
    const edits = [...memberOps(), ...[...cellEdits.values(), ...colEdits.values(), ...analysisEdits.values(), ...formulaEdits.values()].filter((e) => !e.fresh).map(({ from: _, fresh: _f, ...e }) => e)]
    try {
      const r = await request('/save', { edits, recalc: true })
      busy = false
      ok = true
      setSheet(r.sheet)
      if (r.files.length) loadSync()
      toast(r.files.length ? `Enregistre : ${r.files.length} fichier${r.files.length > 1 ? 's' : ''}${r.recalculated ? `, ${r.recalculated} case${r.recalculated > 1 ? 's' : ''} recalculee${r.recalculated > 1 ? 's' : ''}` : ''}.${r.filled.length ? ` A regler, mis a vide : ${r.filled.slice(0, 5).join(', ')}${r.filled.length > 5 ? '…' : ''}.` : ''}` : 'Rien a enregistrer.')
    } catch (e) { busy = false; toast(e.message, e.status === 409 ? { label: 'Recharger', run: load } : undefined) }
    refreshBar()
    return ok
  }
  $('bl-save').onclick = () => { if (commitEditor()) save() }
  $('bl-undo').onclick = undo
  $('bl-reload').onclick = () => {
    if (count()) toast(`${count()} modification(s) seront perdues.`, { label: 'Recharger quand meme', run: load })
    else load()
  }
  $('bl-q').oninput = drawList
  addEventListener('beforeunload', (e) => { if (count()) e.preventDefault() })

  // --- publication sur une place -------------------------------------------------------------------------------------------------------------------------------

  const pub = $('bl-pub'), pubForm = $('bl-pub-form')
  const RUNNING = ['queued', 'running'], ORDER = ['bench', 'dev', 'release']
  let targets = [], chosen = null, pubTimer = null, followed = null
  const pubError = (t) => { $('bl-pub-err').textContent = t }

  /** Choix possibles : une place, ou toutes celles d'une experience quand elles sont distinctes. */
  function drawTargets() {
    const box = $('bl-pub-list')
    const keep = chosen && `${chosen.t.experienceId}/${chosen.slots.join()}`
    chosen = null
    box.replaceChildren()
    if (!targets.length) box.append(el('p', 'muted', 'Ce projet n\'a pas encore d\'experience : ajoute-la dans l\'onglet Experiences.'))
    // les places de test d'abord, le jeu des joueurs en dernier
    for (const t of [...targets].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.experienceId - b.experienceId)) {
      const group = el('div', 'bl-pub-exp')
      const head = el('p', 'bl-pub-name', t.label)
      if (!t.label.startsWith(t.kindLabel)) head.append(el('span', 'muted small', ` ${t.kindLabel}`))
      group.append(head)
      if (t.blocked) group.append(el('p', 'muted small', t.blocked))
      const all = t.places.length > 1 && new Set(t.places.map((p) => p.placeId)).size === t.places.length
      const options = [...t.places.map((p) => ({ slots: [p.slot], name: p.slot ?? 'Place de depart', id: `place ${p.placeId}` })), ...(all ? [{ slots: t.places.map((p) => p.slot), name: 'Toutes ses places', id: '' }] : [])]
      const line = el('div', 'bl-pub-options')
      for (const o of options) {
        const row = el('label', 'bl-pub-row'), input = el('input')
        input.type = 'radio'; input.name = 'place'; input.disabled = !!t.blocked
        const pick = () => { chosen = { t, slots: o.slots }; refreshPublish() }
        input.onchange = pick
        if (!t.blocked && keep === `${t.experienceId}/${o.slots.join()}`) { input.checked = true; pick() }
        row.append(input, el('span', '', o.name), el('span', 'muted small', o.id))
        line.append(row)
      }
      group.append(line)
      box.append(group)
    }
    refreshPublish()
  }
  function refreshPublish() {
    const kind = chosen?.t.kind, n = count() + (sheet ? stale() : 0)
    const notes = [
      kind === 'release' ? 'C\'est le jeu des joueurs : ils auront ces reglages dans les nouveaux serveurs.' : '',
      kind === 'dev' ? 'DEVELOP gardera ces reglages jusqu\'a sa prochaine construction, et les agents partiront de cette version.' : '',
      n ? 'Tes modifications en attente seront enregistrees avant.' : '',
    ].filter(Boolean)
    $('bl-pub-note').hidden = !notes.length
    $('bl-pub-note').textContent = notes.join(' ')
    $('bl-pub-confirm').hidden = kind !== 'release'
    $('bl-pub-go').disabled = busy || !chosen || RUNNING.includes(followed?.status) || (kind === 'release' && pubForm.elements.confirm.value.trim() !== cfg.name)
    $('bl-pub-go').textContent = n ? 'Enregistrer et publier' : 'Publier'
  }

  const link = (p, name) => { const a = el('a', 'button primary', name); a.href = p.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a }
  const TITLE = { queued: 'En attente d\'un Worker', running: 'Publication en cours', succeeded: 'Publie', failed: 'Publication impossible', cancelled: 'Publication annulee' }
  function drawJob(job, worker) {
    const box = $('bl-pub-job')
    box.hidden = !job
    if (!job) return
    const done = job.places.filter((p) => p.done), over = !RUNNING.includes(job.status)
    const partial = job.status === 'succeeded' && done.length < job.places.length
    box.className = `bl-pub-job ${job.status === 'succeeded' && !partial ? 'ok' : over ? 'ko' : ''}`
    box.replaceChildren(el('p', 'bl-pub-state', `${partial ? 'Publie en partie' : TITLE[job.status]} : ${job.label}${job.places.length === 1 && job.places[0].slot ? ` (${job.places[0].slot})` : ''}`))
    if (job.status === 'queued' && !worker) box.append(el('p', 'small', 'Aucun Worker avec git n\'est connecte : la publication partira a sa connexion.'))
    const lines = job.status === 'succeeded' && !partial ? job.events.slice(-1) : over ? job.events.filter((e) => e.level === 'error') : job.events.slice(-3)
    if (job.error && !lines.length) lines.push({ text: job.error })
    for (const e of lines) box.append(el('p', 'small bl-pub-line', e.text))
    const actions = el('p', 'bl-pub-links')
    for (const p of done) actions.append(link(p, p.slot && job.places.length > 1 ? `Tester ${p.slot}` : 'Tester en jeu'))
    const more = el('a', 'small', 'Details'); more.href = `/jobs/${job.id}`; more.target = '_blank'
    actions.append(more)
    box.append(actions)
  }

  /** Etat recu du serveur : la page suit la publication tant qu'elle n'est pas finie, dialogue ouvert ou non. */
  function onPublish(r) {
    const was = followed
    followed = r.job
    targets = r.targets
    drawJob(r.job, r.worker)
    clearTimeout(pubTimer)
    const active = RUNNING.includes(r.job?.status)
    $('bl-publish').textContent = active ? 'Publication…' : 'Publier sur une place'
    if (active) pubTimer = setTimeout(follow, 2500)
    else if (was && was.id === r.job?.id && RUNNING.includes(was.status) && !pub.open) toast(`${TITLE[r.job.status]} : ${r.job.label}.`, { label: 'Voir', run: openPublish })
    if (was && RUNNING.includes(was.status) !== active) drawTargets(); else refreshPublish()
  }
  async function follow() { try { onPublish(await request('/publish')) } catch { clearTimeout(pubTimer); if (RUNNING.includes(followed?.status)) pubTimer = setTimeout(follow, 10_000) } }
  async function openPublish() {
    pubError('')
    pubForm.elements.confirm.value = ''
    try { onPublish(await request('/publish')) } catch (e) { return toast(e.message) }
    drawTargets()
    if (!pub.open) pub.showModal()
  }
  $('bl-publish').onclick = () => { if (commitEditor()) openPublish() }
  pubForm.elements.confirm.oninput = refreshPublish
  pubForm.addEventListener('submit', async (e) => {
    e.preventDefault()
    if (!chosen || $('bl-pub-go').disabled) return
    const { t, slots } = chosen
    $('bl-pub-go').disabled = true
    pubError('')
    if (!await save()) { pubError(toastText); return refreshPublish() }
    try { onPublish(await request('/publish', { experienceId: t.experienceId, slots, ...(t.kind === 'release' ? { confirm: pubForm.elements.confirm.value.trim() } : {}) })); pubForm.elements.confirm.value = ''; $('bl-pub-job').scrollIntoView({ block: 'nearest' }) } catch (x) { pubError(x.message) }
    refreshPublish()
  })

  // --- branche principale : recuperer, publier, conflits ---------------------------------------------------------------------------------------------------

  let sync = null, syncTimer = null, syncing = false
  const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`
  function refreshSync() {
    const pull = $('bl-pull'), push = $('bl-push')
    pull.hidden = push.hidden = !sheet || !sync
    if (!sync) return
    pull.textContent = syncing ? 'Recuperation…' : `Recuperer depuis ${sync.base}${sync.behind ? ` (${sync.behind})` : ''}`
    pull.disabled = busy || syncing || !sync.behind || !!sync.resolve
    pull.title = sync.resolve ? 'Un agent regle deja les conflits' : sync.behind ? `${plural(sync.behind, 'commit')} de ${sync.base} a recuperer` : `Tu as deja tout ${sync.base}`
    push.textContent = `Publier sur ${sync.base}`
    push.disabled = busy || syncing || !(sync.ahead && sync.files.length || count() || stale())
    push.title = push.disabled ? `${sync.base} a deja tous tes reglages` : `Envoyer tes reglages sur ${sync.base}`
  }
  async function loadSync() {
    clearTimeout(syncTimer)
    try { sync = await request('/sync') } catch (e) { toast(e.message); return }
    drawResolve()
    refreshBar()
    // un agent travaille sur les conflits : la page attend son resultat
    if (['running', 'queued'].includes(sync.resolve?.state)) syncTimer = setTimeout(loadSync, 15_000)
  }
  function drawResolve() {
    const box = $('bl-sync'), r = sync?.resolve
    box.hidden = !r
    if (!r) return
    const chat = el('a', '', 'Ouvrir le chat')
    chat.href = `${cfg.url.replace(/\/balancing$/, '')}/chats/${r.chatId}`
    const going = ['running', 'queued'].includes(r.state)
    box.replaceChildren(el('span', '', going ? `Un agent regle les conflits avec ${sync.base}…` : r.ready ? 'L\'agent a regle les conflits. Lis ses choix dans le chat, puis applique-les.' : 'L\'agent s\'est arrete avant la fin : reponds-lui dans son chat.'), chat)
    if (r.ready) box.append(button('primary', 'Appliquer', () => bring('/resolve/apply', { chatId: r.chatId })))
  }

  /** Fait entrer des changements dans la branche (recuperation, ou resultat de l'agent), puis relit le tableur. */
  async function bring(path, body) {
    if (syncing || !commitEditor() || !await save()) return
    syncing = true; refreshBar()
    let r = null
    try { r = await request(path, body) } catch (e) { toast(e.message) }
    if (r && !r.conflict) { await load(); toast(r.pulled ? `${plural(r.pulled, 'commit')} de ${sync.base} recupere${r.pulled > 1 ? 's' : ''}.${stale() ? ' Des formules sont a recalculer : enregistre.' : ''}` : 'Rien a recuperer.') }
    syncing = false; refreshBar()
    if (r?.conflict) {
      $('bl-conf-text').textContent = `${sync.base} et tes reglages ont change les memes endroits. Rien n'a ete modifie.`
      $('bl-conf-err').textContent = ''
      $('bl-conf').showModal()
    }
  }
  $('bl-pull').onclick = () => bring('/pull', {})
  $('bl-conf-ok').onclick = async (e) => {
    e.target.disabled = true
    try { await request('/resolve', {}); $('bl-conf').close(); await loadSync() } catch (x) { $('bl-conf-err').textContent = x.message }
    e.target.disabled = false
  }

  // publier sur la branche principale : le commit affiche est d'abord compile par un Worker, puis envoye
  const out = $('bl-out')
  let checking = null       // commit en cours de verification, pour cette fenetre
  const outError = (t) => { $('bl-out-err').textContent = t }
  function drawOut(k) {
    const blocked = sync.behind > 0, job = $('bl-out-job'), state = k?.check?.status
    $('bl-out-title').textContent = `Publier sur ${sync.base}`
    $('bl-out-text').textContent = blocked ? `${sync.base} a avance de ${plural(sync.behind, 'commit')} : recupere d'abord ses changements, puis teste.` : `Tes reglages arrivent sur ${sync.base}, puis dans DEVELOP. Le code est compile avant, pour ne rien casser.`
    $('bl-out-files').replaceChildren(...sync.files.slice(0, 12).map((f) => { const li = el('li', '', f.name.split('/').pop()); li.title = f.name; li.append(el('span', 'muted', ` +${f.additions} −${f.deletions}`)); return li }), ...(sync.files.length > 12 ? [el('li', 'muted', `et ${sync.files.length - 12} autres`)] : []))
    job.hidden = !checking && !['failed', 'cancelled'].includes(state)
    job.className = `bl-pub-job ${state === 'failed' ? 'ko' : ''}`
    if (!job.hidden) {
      const more = el('a', 'small', 'Details')
      if (k?.check) { more.href = `/jobs/${k.check.id}`; more.target = '_blank' }
      job.replaceChildren(el('p', 'bl-pub-state', state === 'failed' ? 'Le code ne compile pas' : state === 'cancelled' ? 'Verification annulee' : state === 'queued' ? 'En attente d\'un Worker' : 'Verification du code…'),
        el('p', 'small bl-pub-line', state === 'failed' ? k.check.error ?? '' : state === 'queued' && !k.worker ? 'Aucun Worker avec git n\'est connecte.' : k?.line ?? ''), ...(k?.check ? [more] : []))
    }
    $('bl-out-go').disabled = blocked || !!checking
    $('bl-out-go').textContent = checking ? 'Verification…' : state === 'failed' ? 'Verifier a nouveau' : 'Publier'
    $('bl-out-force').hidden = blocked || !(state === 'failed' || state === 'cancelled' || (state === 'queued' && !k.worker))
  }
  async function send(force) {
    const head = sync.head
    checking = null
    $('bl-out-go').disabled = $('bl-out-force').disabled = true
    try {
      const r = await request('/push', { head, force })
      out.close()
      await loadSync()
      toast(`Publie sur ${r.base}.${r.build ? ' DEVELOP est en cours de construction.' : ''}`)
    } catch (e) { drawOut(null); outError(e.message) }
    $('bl-out-force').disabled = false
  }
  /** Suit la verification du commit affiche ; la fenetre fermee, rien n'est envoye. */
  async function watchCheck(first) {
    const head = checking
    let k = first
    while (checking === head && out.open) {
      drawOut(k)
      const s = k.check?.status
      if (s === 'succeeded') return send(false)
      if (s === 'failed' || s === 'cancelled') { checking = null; return drawOut(k) }
      await new Promise((r) => setTimeout(r, 2000))
      try { k = await request(`/check?head=${head}`) } catch (e) { outError(e.message) }
    }
  }
  out.addEventListener('close', () => { checking = null })
  $('bl-push').onclick = async () => {
    if (!commitEditor() || !await save()) return
    await loadSync()
    if (!sync) return
    if (!sync.behind && !(sync.ahead && sync.files.length)) return toast(`${sync.base} a deja tous tes reglages.`)
    outError('')
    checking = null
    drawOut(sync.check ? { check: sync.check, worker: true } : null)
    out.showModal()
  }
  $('bl-out-go').onclick = async () => {
    outError('')
    checking = sync.head
    drawOut(null)
    try { await watchCheck(await request('/check', { head: sync.head })) } catch (e) { checking = null; drawOut(null); outError(e.message) }
  }
  $('bl-out-force').onclick = () => send(true)
  // de retour sur la page (apres le chat de l'agent, par exemple) : la situation a pu changer
  document.addEventListener('visibilitychange', () => { if (!document.hidden && sheet && !busy && !syncing && !out.open) loadSync() })

  load()
  follow()
})()
