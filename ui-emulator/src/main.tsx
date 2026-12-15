import './rbx/globals'
import React from 'react'
import { createInstance } from './rbx/instance'
import { MISSING, setViewportSize } from './rbx/services'
import { createRoot } from './shims/reactRoblox'
import { mount } from './view/dom'

// Les stories du projet LIE (lecture seule) : *.story.tsx (convention UI Labs), listees d'apres le profil (vite.config.ts).
// @ts-ignore module virtuel genere par le plugin `stories-index`
import stories, { meta } from 'virtual:stories'
const modules: Record<string, () => Promise<any>> = Object.fromEntries((stories as any[]).map((s) => [s.name, s.load]))
const entries = (stories as any[]).map((s) => ({ key: s.name as string, name: s.name as string })).sort((a, b) => a.name.localeCompare(b.name))

const VIEWPORTS: Record<string, [number, number]> = { 'UI Labs': [960, 480], Desktop: [1280, 720], Tablette: [820, 1180], Telephone: [390, 844] }
// Fond de l'apercu : "dots" = fond sombre a petits points comme l'apercu UI Labs de Studio, sinon un ciel neutre.
const BACKGROUNDS: Record<string, string> = {
  dots: '#141515 radial-gradient(circle, #2a2d2d 1.2px, transparent 1.6px) 0 0 / 26px 26px',
}
// Theme du fond, bascule par le bouton de la barre : "dark" = le fond du profil (points sombres ou ciel), "light" = blanc a petits points gris.
const LIGHT_BG = '#ffffff radial-gradient(circle, #c4c7cc 1.2px, transparent 1.6px) 0 0 / 26px 26px'
type Theme = 'dark' | 'light'
// le choix est retenu d'une visite a l'autre quand le stockage est permis (un cadre isole du chat n'y a pas acces : il repart en sombre)
const store = { get: () => { try { return localStorage.getItem('rbx-theme') } catch { return null } }, set: (v: string) => { try { localStorage.setItem('rbx-theme', v) } catch {} } }

const $ = (id: string) => document.getElementById(id)!
const side = $('side'), bar = $('bar'), errBox = $('err'), vp = $('viewport')

const params = new URLSearchParams(location.search)
;(window as any).__logEv = !!params.get('events') // ?events=1 : journalise les evenements d'entree (diagnostic)
// Mode integre (?embed=1) : apercu dans un cadre du chat, sans liste de stories. Un paquet d'apercu ne contient qu'UNE story : elle est ouverte d'office.
const embed = !!params.get('embed')
if (embed) document.body.classList.add('embed')
let current = params.get('story') ?? (entries.length === 1 ? entries[0].name : '')
let vpName = params.get('vp') ?? (meta as any)?.viewport ?? 'Desktop'
let theme: Theme = params.get('theme') === 'light' || (params.get('theme') !== 'dark' && store.get() === 'light') ? 'light' : 'dark'
let controlValues: Record<string, any> = {}
let dispose: (() => void) | null = null
let rootApi: ReturnType<typeof createRoot> | null = null
const report: any = ((window as any).__report = { story: '', ok: false, errors: [] as string[], missing: [] as string[] })

function showError(msg: string) {
  errBox.textContent = msg
  report.errors.push(msg)
}
window.addEventListener('error', (e) => {
  // message bénin du navigateur (boucle de redimensionnement), pas une erreur de la story
  if (String(e.message).startsWith('ResizeObserver loop')) return
  showError(String(e.error?.stack ?? e.message))
})
window.addEventListener('unhandledrejection', (e) => showError('Promise rejetee: ' + String((e.reason as any)?.stack ?? e.reason)))

function renderSidebar() {
  side.innerHTML = '<h4>Stories (' + entries.length + ')</h4>'
  for (const e of entries) {
    const a = document.createElement('a')
    a.textContent = e.name
    a.className = e.name === current ? 'on' : ''
    a.onclick = () => select(e.name)
    side.appendChild(a)
  }
}

function renderBar(story: any) {
  bar.innerHTML = ''
  for (const n of Object.keys(VIEWPORTS)) {
    const b = document.createElement('button')
    b.textContent = n
    b.className = n === vpName ? 'on' : ''
    b.onclick = () => { vpName = n; select(current, false) }
    bar.appendChild(b)
  }
  const tb = document.createElement('button')
  tb.id = 'theme'
  const label = () => { tb.textContent = theme === 'dark' ? '☀ Fond clair' : '☾ Fond sombre'; tb.title = 'Basculer le fond entre sombre et clair' }
  label()
  tb.onclick = () => { theme = theme === 'dark' ? 'light' : 'dark'; store.set(theme); label(); applyBackground() }
  bar.appendChild(tb)
  const fb = document.createElement('button')
  fb.id = 'fit'
  fb.textContent = 'Recentrer'
  fb.title = 'Molette : zoomer autour du curseur · clic droit enfonce : se deplacer'
  fb.onclick = () => fitView()
  bar.appendChild(fb)
  const ctl = document.createElement('div')
  ctl.id = 'controls'
  for (const [k, c] of Object.entries<any>(story?.controls ?? {})) {
    const l = document.createElement('label')
    l.textContent = k + ' '
    let input: HTMLInputElement | HTMLSelectElement
    if (c.ControlType === 'Boolean') {
      input = document.createElement('input'); input.type = 'checkbox'; input.checked = !!controlValues[k]
      input.onchange = () => { controlValues[k] = (input as HTMLInputElement).checked; draw(story) }
    } else if (c.ControlType === 'Number') {
      input = document.createElement('input'); input.type = 'range'
      input.min = String(c.Min ?? 0); input.max = String(c.Max ?? 100); input.step = String(c.Step ?? 1); input.value = String(controlValues[k])
      input.oninput = () => { controlValues[k] = Number(input.value); draw(story) }
    } else if (c.ControlType === 'Choose') {
      input = document.createElement('select')
      for (const o of c.Options) { const op = document.createElement('option'); op.textContent = String(o); input.appendChild(op) }
      input.value = String(controlValues[k]); input.onchange = () => { controlValues[k] = input.value; draw(story) }
    } else {
      input = document.createElement('input'); input.type = 'text'; input.value = String(controlValues[k] ?? '')
      input.oninput = () => { controlValues[k] = input.value; draw(story) }
    }
    l.appendChild(input)
    ctl.appendChild(l)
  }
  bar.appendChild(ctl)
}

function draw(story: any) {
  dispose?.()
  rootApi?.unmount()
  vp.innerHTML = ''
  const [w, h] = VIEWPORTS[vpName] ?? VIEWPORTS.Desktop
  vp.style.width = w + 'px'
  vp.style.height = h + 'px'
  applyBackground()
  setViewportSize(w, h)
  // recadre seulement quand la taille d'ecran change : un reglage de la story garde le zoom et la position choisis
  if (fitted !== w + 'x' + h) { fitted = w + 'x' + h; fitView() }
  const target = createInstance('ScreenGui')
  target.Name = 'StoryTarget'
  ;(window as any).__tree = (depth = 4) => {
    const walk = (i: any, d: number): any => ({ c: i.ClassName, n: i.Name, k: d >= depth ? i._children.length : i._children.map((x: any) => walk(x, d + 1)) })
    return walk(target, 0)
  }
  dispose = params.get('nodom') ? null : mount(target, vp) // ?nodom=1 : interrupteur de diagnostic
  rootApi = createRoot(target)
  const Comp = story.story
  rootApi.render(React.createElement(Comp, { controls: { ...controlValues }, target, subscribe: () => {}, converted: {} }))
}

// --- Vue : zoom a la molette (autour du curseur) et deplacement clic droit enfonce --------------------------------------------
const stage = $('stage')
const view = { s: 1, x: 0, y: 0 }
let fitted = ''
const MIN_ZOOM = 0.1, MAX_ZOOM = 8
const applyView = () => { vp.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})` }
/** Ajuste l'ecran emule a la zone d'apercu (sans agrandir au-dela de 100 %) et le centre. ?fit=0 : taille reelle. */
function fitView() {
  const w = vp.offsetWidth, h = vp.offsetHeight
  const pad = embed ? 16 : 32
  view.s = params.get('fit') === '0' ? 1 : Math.max(MIN_ZOOM, Math.min(1, (stage.clientWidth - pad) / w, (stage.clientHeight - pad) / h))
  view.x = Math.round((stage.clientWidth - w * view.s) / 2)
  view.y = Math.round((stage.clientHeight - h * view.s) / 2)
  applyView()
}
/** Un cadre defilant (ScrollingFrame) sous le curseur qui peut encore defiler dans ce sens garde la molette ; Ctrl + molette zoome toujours. */
function scrollsHere(e: WheelEvent): boolean {
  for (let el = e.target as HTMLElement | null; el && el !== vp; el = el.parentElement) {
    if (el.dataset?.cls !== 'ScrollingFrame') continue
    const dy = e.deltaY, dx = e.deltaX
    if ((dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) || (dy < 0 && el.scrollTop > 0)) return true
    if ((dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) || (dx < 0 && el.scrollLeft > 0)) return true
  }
  return false
}
stage.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && scrollsHere(e)) return
  e.preventDefault()
  const r = stage.getBoundingClientRect()
  const cx = e.clientX - r.left, cy = e.clientY - r.top
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
  const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.s * Math.exp(-e.deltaY * unit * 0.0015)))
  // le point sous le curseur reste sous le curseur
  view.x = cx - ((cx - view.x) * next) / view.s
  view.y = cy - ((cy - view.y) * next) / view.s
  view.s = next
  applyView()
}, { passive: false })
let pan: { id: number; x: number; y: number; moved: boolean } | null = null
let panned = false
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 2) return
  pan = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
  panned = false
  stage.setPointerCapture(e.pointerId)
})
stage.addEventListener('pointermove', (e) => {
  if (!pan || e.pointerId !== pan.id) return
  const dx = e.clientX - pan.x, dy = e.clientY - pan.y
  if (!pan.moved && Math.hypot(dx, dy) < 4) return
  if (!pan.moved) { pan.moved = true; stage.classList.add('panning') }
  view.x += dx; view.y += dy
  pan.x = e.clientX; pan.y = e.clientY
  applyView()
})
const endPan = (e: PointerEvent) => {
  if (!pan || e.pointerId !== pan.id) return
  panned = pan.moved
  pan = null
  stage.classList.remove('panning')
}
stage.addEventListener('pointerup', endPan)
stage.addEventListener('pointercancel', endPan)
// pas de menu du navigateur sur l'apercu ; apres un deplacement, le clic droit n'atteint pas l'interface (pas de MouseButton2Click)
stage.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  if (panned) { e.stopPropagation(); panned = false }
}, { capture: true })
window.addEventListener('resize', () => fitView())

function applyBackground() {
  document.body.dataset.theme = theme
  // vide = fond par defaut de la feuille de style (ciel)
  vp.style.background = theme === 'light' ? LIGHT_BG : BACKGROUNDS[(meta as any)?.background ?? ''] ?? ''
}

async function select(name: string, reset = true) {
  current = name
  errBox.textContent = ''
  report.story = name
  report.errors = []
  renderSidebar()
  const e = entries.find((x) => x.name === name)
  if (!e) return
  try {
    const mod = await modules[e.key]()
    const story = mod.default
    if (reset) { controlValues = {}; for (const [k, c] of Object.entries<any>(story.controls ?? {})) controlValues[k] = c.Default }
    renderBar(story)
    draw(story)
    setTimeout(() => { report.ok = report.errors.length === 0; report.missing = [...MISSING] }, 800)
  } catch (err: any) {
    showError('Import/rendu impossible: ' + String(err?.stack ?? err))
    report.ok = false
  }
}

// Lanceur de test : rend chaque story, attend, et renvoie un resume (erreurs, doublures manquantes, nombre de noeuds).
;(window as any).__runAll = async (wait = 1500) => {
  const out: any[] = []
  for (const e of entries) {
    MISSING.clear()
    await select(e.name)
    await new Promise((r) => setTimeout(r, wait))
    out.push({
      story: e.name,
      nodes: vp.querySelectorAll('.rbx').length,
      errors: [...new Set<string>(report.errors.map((x: string) => x.split('\n')[0].slice(0, 200)))],
      missing: [...MISSING],
    })
  }
  return out
}
;(window as any).__select = select
;(window as any).__missing = (clear = false) => { const a = [...MISSING]; if (clear) MISSING.clear(); return a }

// Mode automatique (?auto=1) pour un navigateur sans fenetre : ecrit le bilan dans <pre id="__result">.
if (params.get('auto')) {
  ;(async () => {
    await new Promise((r) => setTimeout(r, 500))
    const res = await (window as any).__runAll(Number(params.get('wait') ?? 400))
    const pre = document.createElement('pre')
    pre.id = '__result'
    pre.textContent = JSON.stringify(res)
    document.body.appendChild(pre)
  })()
}

renderSidebar()
renderBar(null)
applyBackground()
if (current) select(current)
