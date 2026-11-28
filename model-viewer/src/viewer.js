// Visionneuse 3D d'un modele GLB : rotation a la souris / au doigt, zoom, cadrage automatique.
// Charge dans une page du Host (/models/<id>/embed) ; l'adresse du modele est lue dans data-src de #viewer (meme origine uniquement).
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

const root = document.getElementById('viewer')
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
    },
    undefined,
    () => say("Ce modele n'a pas pu etre charge (fichier illisible ?)."),
  )

  renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera) })
}

start()
