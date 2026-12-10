// Visionneuse 3D d'un modele GLB : rotation a la souris / au doigt, zoom, cadrage automatique.
// Charge dans une page du Host (/models/<id>/embed) ; l'adresse du modele est lue dans data-src de #viewer (meme origine uniquement).
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

const root = document.getElementById('viewer')
const withControls = !!root && root.dataset.controls === '1'
// variantes de texture du modele (version agrandie) : [{ name, url }] ; meme origine uniquement
let textures = []
try { textures = JSON.parse((root && root.dataset.textures) || '[]').filter((t) => t && typeof t.name === 'string' && typeof t.url === 'string' && t.url.startsWith('/')) } catch (e) { textures = [] }
const note = document.getElementById('viewer-note')
const say = (t) => { if (note) { note.textContent = t; note.hidden = !t } }

function start() {
  const src = root && root.dataset.src
  if (!src || !src.startsWith('/')) { say('Modele introuvable.'); return }
  let renderer
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
  } catch (e) { say("Ton navigateur n'a pas pu demarrer la 3D (WebGL indisponible)."); return }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.setClearColor(0x1f2128, 1)
  root.appendChild(renderer.domElement)

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000)
  scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3d4a, 1.6))
  const sun = new THREE.DirectionalLight(0xffffff, 2.2)
  sun.position.set(3, 5, 4)
  scene.add(sun)
  const fill = new THREE.DirectionalLight(0x9ab4ff, 0.8)
  fill.position.set(-4, 2, -3)
  scene.add(fill)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.autoRotate = true
  controls.autoRotateSpeed = 1.2
  const stopAuto = () => { controls.autoRotate = false }
  renderer.domElement.addEventListener('pointerdown', stopAuto)
  renderer.domElement.addEventListener('wheel', stopAuto, { passive: true })

  const resize = () => {
    const w = Math.max(root.clientWidth, 1)
    const h = Math.max(root.clientHeight, 1)
    renderer.setSize(w, h, false)
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  new ResizeObserver(resize).observe(root)
  resize()

  const clock = new THREE.Clock()
  let mixer = null
  say('Chargement du modele…')
  new GLTFLoader().load(
    src,
    (gltf) => {
      const model = gltf.scene
      const box = new THREE.Box3().setFromObject(model)
      const size = box.getSize(new THREE.Vector3())
      const center = box.getCenter(new THREE.Vector3())
      model.position.sub(center) // centre le modele sur l'origine
      scene.add(model)
      const radius = Math.max(size.x, size.y, size.z, 0.001) * 0.5 * Math.sqrt(3)
      const dist = radius / Math.sin((camera.fov * Math.PI) / 360)
      camera.near = dist / 100
      camera.far = dist * 100
      camera.position.set(dist * 0.55, dist * 0.35, dist * 0.8)
      camera.updateProjectionMatrix()
      controls.target.set(0, 0, 0)
      controls.minDistance = dist * 0.2
      controls.maxDistance = dist * 4
      controls.update()
      say('')
      if (gltf.animations && gltf.animations.length) {
        mixer = new THREE.AnimationMixer(model)
        if (withControls) buildControls(gltf.animations)
      }
      if (withControls && textures.length) buildTextures(model)
    },
    undefined,
    () => say("Ce modele n'a pas pu etre charge (fichier illisible ?)."),
  )

  // --- barre du bas (version agrandie) : animations, textures ---
  let barEl = null
  const bar = () => {
    if (!barEl) { barEl = document.createElement('div'); barEl.className = 'mv-controls'; root.append(barEl) }
    return barEl
  }

  // --- textures : l'image de couleur de base est remplacee par la variante choisie (memes UV) ---
  function buildTextures(model) {
    const originals = new Map() // materiau -> texture d'origine
    model.traverse((o) => {
      if (!o.isMesh) return
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m && m.map && !originals.has(m)) originals.set(m, m.map)
    })
    if (!originals.size) return
    const ref = originals.values().next().value
    const select = document.createElement('select')
    select.setAttribute('aria-label', 'Texture')
    select.title = 'Texture'
    const first = document.createElement('option')
    first.value = ''
    first.textContent = 'Texture : originale'
    select.append(first)
    textures.forEach((t, i) => { const o = document.createElement('option'); o.value = String(i); o.textContent = 'Texture : ' + t.name; select.append(o) })
    const cache = new Map()
    const loader = new THREE.TextureLoader()
    const apply = (tex) => { for (const [m, orig] of originals) { m.map = tex || orig; m.needsUpdate = true } }
    select.addEventListener('change', () => {
      const i = select.value
      if (i === '') { apply(null); say(''); return }
      const t = textures[Number(i)]
      if (cache.has(i)) { apply(cache.get(i)); return }
      say('Chargement de la texture…')
      loader.load(t.url, (tex) => {
        tex.flipY = ref.flipY
        tex.colorSpace = THREE.SRGBColorSpace
        tex.wrapS = ref.wrapS
        tex.wrapT = ref.wrapT
        tex.channel = ref.channel
        tex.magFilter = ref.magFilter
        tex.minFilter = ref.minFilter
        tex.anisotropy = renderer.capabilities.getMaxAnisotropy()
        if (ref.matrixAutoUpdate === false) { tex.matrixAutoUpdate = false; tex.matrix.copy(ref.matrix) } else { tex.offset.copy(ref.offset); tex.repeat.copy(ref.repeat); tex.rotation = ref.rotation; tex.center.copy(ref.center) }
        cache.set(i, tex)
        if (select.value === i) apply(tex)
        say('')
      }, undefined, () => say('Texture illisible.'))
    })
    bar().prepend(select)
  }

  // --- animations : liste, lecture / pause, boucle (version agrandie seulement) ---
  function buildControls(clips) {
    const bar = barEl = barEl || document.createElement('div')
    bar.className = 'mv-controls'
    const select = document.createElement('select')
    select.setAttribute('aria-label', 'Animation')
    const none = document.createElement('option')
    none.value = ''
    none.textContent = 'Pose de depart (sans animation)'
    select.append(none)
    clips.forEach((c, i) => {
      const o = document.createElement('option')
      o.value = String(i)
      o.textContent = (c.name || 'Animation ' + (i + 1)) + ' · ' + c.duration.toFixed(1) + ' s'
      select.append(o)
    })
    const play = document.createElement('button')
    play.type = 'button'
    play.className = 'mv-play'
    play.textContent = '❚❚'
    play.setAttribute('aria-label', 'Lecture / pause')
    const loopLabel = document.createElement('label')
    const loop = document.createElement('input')
    loop.type = 'checkbox'
    loop.checked = true
    loopLabel.append(loop, document.createTextNode(' Boucle'))
    const time = document.createElement('span')
    time.className = 'mv-time'
    bar.append(select, play, loopLabel, time)
    if (!bar.parentNode) root.append(bar)

    let action = null
    // la fenetre qui contient la visionneuse (import sur Roblox de l'animation jouee) est prevenue de l'animation choisie
    const announce = (i) => { try { window.parent.postMessage({ type: 'rpm-model-anim', name: i === '' ? '' : (clips[Number(i)].name || 'Animation ' + (Number(i) + 1)) }, window.location.origin) } catch (e) { /* hors d'un cadre */ } }
    const stop = () => { if (action) { action.stop(); action = null } mixer.stopAllAction(); mixer.setTime(0) }
    const start = (i) => {
      stop()
      announce(i)
      if (i === '') { play.disabled = true; play.textContent = '▶'; time.textContent = ''; return }
      action = mixer.clipAction(clips[Number(i)])
      action.setLoop(loop.checked ? THREE.LoopRepeat : THREE.LoopOnce, Infinity)
      action.clampWhenFinished = true
      action.reset().play()
      controls.autoRotate = false
      play.disabled = false
      play.textContent = '❚❚'
    }
    select.addEventListener('change', () => start(select.value))
    loop.addEventListener('change', () => { if (action) { action.setLoop(loop.checked ? THREE.LoopRepeat : THREE.LoopOnce, Infinity); if (loop.checked && !action.isRunning()) action.reset().play() } })
    play.addEventListener('click', () => {
      if (!action) return
      if (!loop.checked && action.time >= action.getClip().duration - 0.001) { action.reset().play(); play.textContent = '❚❚'; return }
      action.paused = !action.paused
      play.textContent = action.paused ? '▶' : '❚❚'
    })
    timeUpdate = () => { if (action) time.textContent = action.time.toFixed(1) + ' / ' + action.getClip().duration.toFixed(1) + ' s' }
    select.value = '0'
    start('0') // la premiere animation joue des l'ouverture
  }
  let timeUpdate = null

  renderer.setAnimationLoop(() => {
    const dt = clock.getDelta()
    if (mixer) mixer.update(dt)
    if (timeUpdate) timeUpdate()
    controls.update()
    renderer.render(scene, camera)
  })
}

start()
