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
/** Au-dela, le modele est « lourd » : rendu economique. */
const HEAVY_TRIANGLES = 200000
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
  controls.autoRotate = false // demarre une fois le modele charge, s'il est leger
  controls.autoRotateSpeed = 1.2
  let userMoved = false
  const stopAuto = () => { controls.autoRotate = false; userMoved = true }
  renderer.domElement.addEventListener('pointerdown', stopAuto)
  renderer.domElement.addEventListener('wheel', stopAuto, { passive: true })
  // rendu A LA DEMANDE : une image seulement quand quelque chose change (camera, animation, texture, taille) ;
  // une visionneuse immobile ne coute rien, meme avec un maillage d'un million de triangles
  let dirty = true
  const invalidate = () => { dirty = true }
  controls.addEventListener('change', invalidate)

  const resize = () => {
    const w = Math.max(root.clientWidth, 1)
    const h = Math.max(root.clientHeight, 1)
    renderer.setSize(w, h, false)
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    invalidate()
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
      // maillage lourd (Meshy non reduit...) : pas de rotation automatique (elle redessine sans arret) ni de rendu en haute densite de pixels
      let triangles = 0
      model.traverse((o) => { if (o.isMesh && o.geometry) { const g = o.geometry; triangles += (g.index ? g.index.count : g.attributes.position ? g.attributes.position.count : 0) / 3 } })
      if (triangles > HEAVY_TRIANGLES) { renderer.setPixelRatio(1); resize() } else if (!userMoved) controls.autoRotate = true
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
      invalidate()
      if (gltf.animations && gltf.animations.length) {
        mixer = new THREE.AnimationMixer(model)
        if (withControls) buildControls(gltf.animations)
      }
      setupChecker(model, Math.max(size.x, size.y, size.z, 0.001) / 16)
      if (withControls) { buildTextures(model); buildRig(model, Math.max(size.x, size.y, size.z, 0.001)) }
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

  // --- damier gris : texture par defaut d'un modele sans couleurs (maillage brut), et choix possible pour tout modele ---
  // Damier 3D calcule dans le shader a partir de la position (pose de repos) : il marche sans UV et fait ressortir
  // les defauts du maillage (trous, faces retournees, zones ecrasees ou trop denses), quelles que soient les couleurs du modele.
  const checker = { on: { value: 0 }, cell: { value: 1 } }
  let checkerDefault = false
  function setupChecker(model, cell) {
    checker.cell.value = cell
    const mats = new Set()
    let colored = false
    model.traverse((o) => {
      if (!o.isMesh) return
      if (o.geometry && o.geometry.attributes.color) colored = true
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) mats.add(m)
    })
    for (const m of mats) {
      // un modele a des couleurs s'il a une texture, des couleurs de sommets ou une couleur de base non grise
      if (m.map || m.vertexColors) colored = true
      if (m.color && Math.max(m.color.r, m.color.g, m.color.b) - Math.min(m.color.r, m.color.g, m.color.b) > 0.05) colored = true
      m.onBeforeCompile = (shader) => {
        shader.uniforms.ckOn = checker.on
        shader.uniforms.ckCell = checker.cell
        shader.vertexShader = 'varying vec3 vCkPos;\n' + shader.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\n  vCkPos = (modelMatrix * vec4(position, 1.0)).xyz;')
        shader.fragmentShader = 'uniform float ckOn;\nuniform float ckCell;\nvarying vec3 vCkPos;\n' + shader.fragmentShader
          .replace('#include <color_fragment>', '#include <color_fragment>\n  if (ckOn > 0.5) { vec3 ckP = floor(vCkPos / ckCell + 1e-4); diffuseColor.rgb = mix(vec3(0.16), vec3(0.42), mod(ckP.x + ckP.y + ckP.z, 2.0)); }')
          .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\n  if (ckOn > 0.5) metalnessFactor = 0.0;')
          .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n  if (ckOn > 0.5) roughnessFactor = 0.85;')
          .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  if (ckOn > 0.5) totalEmissiveRadiance = vec3(0.0);')
      }
      m.customProgramCacheKey = () => 'rpm-checker'
      m.needsUpdate = true
    }
    checkerDefault = !colored
    checker.on.value = checkerDefault ? 1 : 0
  }

  // --- textures : l'image de couleur de base est remplacee par la variante choisie (memes UV) ; ou le damier ---
  function buildTextures(model) {
    const originals = new Map() // materiau -> texture d'origine
    model.traverse((o) => {
      if (!o.isMesh) return
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m && m.map && !originals.has(m)) originals.set(m, m.map)
    })
    const ref = originals.size ? originals.values().next().value : null
    const select = document.createElement('select')
    select.setAttribute('aria-label', 'Texture')
    select.title = 'Texture'
    const option = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; select.append(o) }
    const CHECKER = 'checker'
    if (checkerDefault) option(CHECKER, 'Texture : damier gris')
    option('', ref ? 'Texture : originale' : 'Couleurs du modele')
    if (ref) textures.forEach((t, i) => option(String(i), 'Texture : ' + t.name))
    if (!checkerDefault) option(CHECKER, 'Texture : damier gris')
    select.value = checkerDefault ? CHECKER : ''
    const cache = new Map()
    const loader = new THREE.TextureLoader()
    const apply = (tex) => { for (const [m, orig] of originals) { m.map = tex || orig; m.needsUpdate = true } invalidate() }
    select.addEventListener('change', () => {
      const i = select.value
      checker.on.value = i === CHECKER ? 1 : 0
      invalidate()
      if (i === CHECKER) { say(''); return }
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
    const stop = () => { if (action) { action.stop(); action = null } mixer.stopAllAction(); mixer.setTime(0); invalidate() }
    isPlaying = () => !!action && action.isRunning()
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
      timeUpdate()
      invalidate()
    })
    timeUpdate = () => { if (action) time.textContent = action.time.toFixed(1) + ' / ' + action.getClip().duration.toFixed(1) + ' s' }
    select.value = '0'
    start('0') // la premiere animation joue des l'ouverture
  }

  // --- squelette (version agrandie) : case « Show rig », decochee au depart ---
  // Une bille par articulation, un os en pointe du parent vers l'enfant, dessines PAR-DESSUS le maillage ; ils suivent l'animation.
  function buildRig(model, size) {
    const bones = []
    model.traverse((o) => { if (o.isBone) bones.push(o) })
    const label = document.createElement('label')
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = false
    label.append(box, document.createTextNode(' Show rig'))
    const el = bar()
    el.insertBefore(label, el.querySelector('.mv-time'))
    if (!bones.length) { box.disabled = true; label.title = "Ce modele n'a pas de rig"; label.style.opacity = '.5'; return }

    const links = bones.filter((b) => b.parent && b.parent.isBone)
    const overlay = (geometry, color, count, order) => {
      const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.35, flatShading: true, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false }), count)
      mesh.frustumCulled = false // les instances bougent avec l'animation
      mesh.renderOrder = order
      return mesh
    }
    // os : octaedre de hauteur 1 le long de +Y, le plus large a 15 % du cote du parent
    const shape = new THREE.OctahedronGeometry(1, 0)
    const pos = shape.attributes.position
    for (let i = 0; i < pos.count; i++) { const y = pos.getY(i); pos.setY(i, y > 0.5 ? 1 : y < -0.5 ? 0 : 0.15) }
    const links3d = overlay(shape, 0x4da3ff, links.length, 1000)
    const joints3d = overlay(new THREE.SphereGeometry(size * 0.011, 12, 8), 0xffb020, bones.length, 1001)
    const rig = new THREE.Group()
    rig.visible = false
    rig.add(links3d, joints3d)
    scene.add(rig)

    const up = new THREE.Vector3(0, 1, 0)
    const a = new THREE.Vector3()
    const b = new THREE.Vector3()
    const dir = new THREE.Vector3()
    const scale = new THREE.Vector3()
    const q = new THREE.Quaternion()
    const m = new THREE.Matrix4()
    rigUpdate = () => {
      if (!rig.visible) return
      model.updateMatrixWorld()
      bones.forEach((bone, i) => joints3d.setMatrixAt(i, m.makeTranslation(a.setFromMatrixPosition(bone.matrixWorld))))
      links.forEach((bone, i) => {
        a.setFromMatrixPosition(bone.parent.matrixWorld)
        dir.subVectors(b.setFromMatrixPosition(bone.matrixWorld), a)
        const length = dir.length()
        const width = Math.min(length * 0.12, size * 0.02)
        if (length > 1e-6) q.setFromUnitVectors(up, dir.divideScalar(length)); else q.identity()
        links3d.setMatrixAt(i, m.compose(a, q, scale.set(width, length, width)))
      })
      joints3d.instanceMatrix.needsUpdate = true
      links3d.instanceMatrix.needsUpdate = true
    }
    box.addEventListener('change', () => { rig.visible = box.checked; invalidate() })
  }
  let rigUpdate = null
  let timeUpdate = null
  let isPlaying = () => false

  const frame = () => {
    const dt = clock.getDelta()
    const playing = isPlaying()
    if (mixer && playing) mixer.update(dt)
    if (playing && timeUpdate) timeUpdate()
    controls.update() // amorti et rotation automatique : emet « change » tant que la camera bouge
    if (!dirty && !playing) return
    dirty = false
    if (rigUpdate) rigUpdate()
    renderer.render(scene, camera)
  }
  // rien du tout quand la visionneuse n'est pas visible (cadre sorti de l'ecran, onglet cache)
  let onScreen = true
  const run = () => {
    const on = onScreen && document.visibilityState !== 'hidden'
    if (on) { clock.getDelta(); invalidate() }
    renderer.setAnimationLoop(on ? frame : null)
  }
  if ('IntersectionObserver' in window) new IntersectionObserver((entries) => { onScreen = entries[entries.length - 1].isIntersecting; run() }).observe(root)
  document.addEventListener('visibilitychange', run)
  run()
}

start()
