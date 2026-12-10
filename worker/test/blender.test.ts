import assert from 'node:assert/strict'
import { baseColorImage } from '../src/glb-texture.ts'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildModel, findBlender } from '../src/blender.ts'

const blender = findBlender()
const skip = blender ? false : 'Blender n est pas installe sur cette machine'
const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-blender-'))
const build = (script: string, over: { timeoutMs?: number; maxTriangles?: number } = {}) => buildModel({ blender: blender!, script, dir: tmp(), signal: new AbortController().signal, ...over })

const EPEE = `
import bpy, math
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 1))
lame = bpy.context.active_object
lame.scale = (0.12, 0.02, 1.0)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 0.05))
garde = bpy.context.active_object
garde.scale = (0.5, 0.06, 0.08)
mat = bpy.data.materials.new('acier')
mat.diffuse_color = (0.6, 0.65, 0.7, 1)
lame.data.materials.append(mat)
`

test('recherche de Blender : variable d environnement, installations habituelles, absent', () => {
  assert.equal(findBlender({ BLENDER_PATH: 'C:/x/blender.exe' }, 'win32', (p) => p === 'C:/x/blender.exe'), 'C:/x/blender.exe')
  assert.equal(findBlender({ ProgramFiles: 'C:\\PF' }, 'win32', (p) => p.endsWith('Blender 4.2\\blender.exe') || p.endsWith('Blender 5.3\\blender.exe'), () => ['Blender 4.2', 'Blender 5.3', 'Autre']), 'C:\\PF\\Blender Foundation\\Blender 5.3\\blender.exe', 'la version la plus recente')
  assert.equal(findBlender({}, 'darwin', (p) => p.includes('Blender.app')), '/Applications/Blender.app/Contents/MacOS/Blender')
  assert.equal(findBlender({}, 'linux', () => false), null)
})

test('construction : un script valide donne un GLB, des statistiques et trois rendus', { skip, timeout: 120_000 }, async () => {
  const r = await build(EPEE)
  assert.equal(r.ok, true, String(r.error))
  assert.equal(r.stats!.objects, 2)
  assert.equal(r.stats!.triangles, 24, 'deux cubes : 2 x 12 triangles')
  assert.ok(r.stats!.size[2] > 1.4 && r.stats!.size[2] < 1.6, `hauteur ~1,5 : ${r.stats!.size}`)
  const glb = join(r.dir, r.files.glb)
  const head = readFileSync(glb).subarray(0, 4).toString('latin1')
  assert.equal(head, 'glTF')
  // la couleur donnee par `diffuse_color` doit se retrouver dans le GLB (couleur de base du materiau)
  const raw = readFileSync(glb)
  const json = JSON.parse(raw.subarray(20, 20 + raw.readUInt32LE(12)).toString('utf8')) as { materials?: { name: string; pbrMetallicRoughness?: { baseColorFactor?: number[] } }[] }
  const acier = json.materials?.find((m) => m.name === 'acier')?.pbrMetallicRoughness?.baseColorFactor
  assert.ok(acier && Math.abs(acier[0] - 0.6) < 0.02 && Math.abs(acier[2] - 0.7) < 0.02, `couleur de l acier dans le GLB : ${acier}`)
  assert.ok(statSync(glb).size > 500)
  for (const v of ['iso', 'face', 'cote']) {
    const png = readFileSync(join(r.dir, r.files[v]))
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `rendu ${v} : PNG`)
    assert.ok(png.length > 2000)
  }
  assert.match(r.blender ?? '', /^\d+\.\d+/)
})

test('securite : scripts refuses avant execution (imports, appels, fichiers, dunder) ; rien n est ecrit hors du dossier', { skip, timeout: 240_000 }, async () => {
  const marker = join(tmp(), 'pwned.txt').replace(/\\/g, '/')
  const bad: [string, RegExp][] = [
    ['import os\nos.system("calc")', /import interdit « os »/],
    ['import subprocess', /import interdit/],
    ['from socket import socket', /import interdit/],
    [`f = open("${marker}", "w")`, /appel interdit « open\(\) »/],
    [`import bpy
bpy.data.texts.new("x").write("y")`, /acces interdit/],
    ['exec("print(1)")', /appel interdit « exec\(\) »/],
    ['x = getattr(bpy, "ops")', /appel interdit « getattr\(\) »/],
    ['x = ().__class__.__bases__[0].__subclasses__()', /acces interdit « \.__/],
    ['import bpy\nbpy.ops.wm.save_as_mainfile(filepath="C:/x.blend")', /acces interdit « \.(wm|save_as_mainfile) »/],
    ['import bpy\nbpy.ops.export_scene.fbx(filepath="C:/x.fbx")', /acces interdit « \.export_scene »/],
    ['import bpy\nbpy.data.images.load("C:/secret.png")', /acces interdit « \.load »/],
    ['import bpy\nbpy.ops.script.python_file_run(filepath="C:/x.py")', /acces interdit « \.script »/],
    ['x = __import__("os")', /appel interdit|nom interdit/],
    ['def f(:\n  pass', /Erreur de syntaxe ligne 1/],
  ]
  for (const [script, re] of bad) {
    const r = await build(script)
    assert.equal(r.ok, false, script)
    assert.match(r.error!, re, script)
  }
  assert.equal(existsSync(marker), false, 'aucun fichier ecrit')
})

test('erreurs du script : traceback utile, aucun maillage, trop lourd, boucle infinie', { skip, timeout: 240_000 }, async () => {
  const boom = await build('import bpy\nbpy.ops.mesh.primitive_cube_add()\nx = 1 / 0')
  assert.equal(boom.ok, false)
  assert.match(boom.error!, /Erreur dans le script/)
  assert.match(boom.error!, /ZeroDivisionError/)
  assert.match(boom.error!, /script\.py/)
  const none = await build('import bpy\nbpy.ops.object.empty_add()')
  assert.match(none.error!, /aucun objet maillage/)
  const heavy = await build('import bpy\nbpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32)', { maxTriangles: 1000 })
  assert.match(heavy.error!, /trop lourd : \d+ triangles/)
  const loop = await build('while True:\n    pass', { timeoutMs: 8_000 })
  assert.equal(loop.ok, false)
  assert.match(loop.error!, /n'a pas termine/)
})

test('annulation et executable introuvable', async () => {
  const ac = new AbortController()
  ac.abort()
  const r = await buildModel({ blender: 'x', script: 'pass', dir: tmp(), signal: ac.signal })
  assert.deepEqual([r.ok, r.error], [false, 'Annule.'])
  const missing = await buildModel({ blender: join(tmp(), 'absent.exe'), script: 'pass', dir: tmp(), signal: new AbortController().signal })
  assert.match(missing.error!, /introuvable/)
})

const MOULIN = `
import bpy
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 1))
tour = bpy.context.active_object
tour.scale = (0.6, 0.6, 1.0)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, -0.7, 2.1))
pale = bpy.context.active_object
pale.scale = (2.0, 0.05, 0.2)

tourne = animation('Tourne', fps=24, interpolation='LINEAR')
tourne.key(pale, 1, rotation=(0, 0, 0))
tourne.key(pale, 25, rotation=(0, 180, 0))
tourne.key(pale, 49, rotation=(0, 360, 0))

leve = animation('Leve', fps=24)
leve.key(tour, 1, location=(0, 0, 0))
leve.key(tour, 13, location=(0, 0, 0.5))
leve.key(tour, 25, location=(0, 0, 0))
leve.key(pale, 1, rotation=(0, 0, 0))
leve.key(pale, 25, rotation=(0, 90, 0))
`

test('animations : plusieurs animations nommees, exportees dans le GLB avec leur duree, plus des planches de rendu', { skip, timeout: 180_000 }, async () => {
  const r = await build(MOULIN)
  assert.equal(r.ok, true, String(r.error))
  const raw = readFileSync(join(r.dir, r.files.glb))
  const json = JSON.parse(raw.subarray(20, 20 + raw.readUInt32LE(12)).toString('utf8')) as { animations?: { name: string; channels: unknown[] }[] }
  const names = (json.animations ?? []).map((a) => a.name).sort()
  assert.deepEqual(names, ['Leve', 'Tourne'], 'une animation glTF par animation declaree')
  const report = (r as unknown as { animations: { name: string; duration: number; channels: number }[] }).animations
  const tourne = report.find((a) => a.name === 'Tourne')!
  assert.ok(tourne.duration > 1.9 && tourne.duration < 2.2, `Tourne dure ~2 s (48 images a 24/s) : ${tourne.duration}`)
  const leve = report.find((a) => a.name === 'Leve')!
  assert.ok(leve.duration > 0.9 && leve.duration < 1.1, `Leve dure ~1 s : ${leve.duration}`)
  assert.ok(leve.channels >= 2, 'deux objets animes')
  for (const k of ['anim_0', 'anim_1']) {
    const png = readFileSync(join(r.dir, r.files[k]))
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], k)
    assert.equal(png.readUInt32BE(16), 1024, 'planche de 4 instants de 256 px')
    assert.equal(png.readUInt32BE(20), 256)
  }
  const motion = (r as unknown as { motion: Record<string, number> }).motion
  assert.ok(motion.Tourne > 0.0005 && motion.Leve > 0.0005, `mouvement visible dans les deux animations meme quand leurs pistes se superposent : ${JSON.stringify(motion)}`)
  // les pieces sont fusionnees en UN maillage skinne ; les statistiques ne sont pas deformees par l'animation
  assert.equal(r.stats!.objects, 1)
  assert.equal(r.stats!.triangles, 24)
  assert.deepEqual(r.rig!.bones.map((b) => b.name), ['Root', 'Cube', 'Cube_001'])
})

test('animations : erreurs claires (nom en double, interpolation, fps, objet invalide)', { skip, timeout: 120_000 }, async () => {
  const base = 'import bpy\nbpy.ops.mesh.primitive_cube_add()\no = bpy.context.active_object\n'
  const dup = await build(`${base}animation('A')\nanimation('A')`)
  assert.match(dup.error!, /deja le nom/)
  const interp = await build(`${base}animation('A', interpolation='MAGIE')`)
  assert.match(interp.error!, /interpolation/)
  const fps = await build(`${base}animation('A', fps=500)`)
  assert.match(fps.error!, /fps/)
  const obj = await build(`${base}a = animation('A')\na.key(None, 1)`)
  assert.match(obj.error!, /attend un objet Blender/)
  const none = await build(`${base}a = animation('A')`)
  assert.match(none.error!, /aucune cle/)
  const scale = await build(`${base}a = animation('A')\na.key(o, 1, scale=(2, 2, 2))`)
  assert.match(scale.error!, /scale n'est pas pris en charge/)
  const foreign = await build(`${base}a = animation('A')\nbpy.ops.object.empty_add()\ne = bpy.context.active_object\ne.hide_set(True)\na.key(e, 1, rotation=(0, 0, 10))`)
  assert.match(foreign.error!, /pas une piece visible/)
})

const IMMOBILE = `
import bpy
bpy.ops.mesh.primitive_cube_add()
o = bpy.context.active_object
a = animation('Immobile')
a.key(o, 1, location=(0, 0, 0))
a.key(o, 25, location=(0, 0, 0))
`

test('animations : un mouvement nul est mesure (planche sans changement)', { skip, timeout: 120_000 }, async () => {
  const r = await build(IMMOBILE)
  assert.equal(r.ok, true, String(r.error))
  assert.ok((r as unknown as { motion: Record<string, number> }).motion.Immobile < 0.0005)
})

const ROBOT = `
import bpy
def piece(nom, loc, scale, pivot, parent=None):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    o = bpy.context.active_object
    o.name = nom
    o.scale = scale
    bpy.ops.object.transform_apply(scale=True)
    bpy.context.scene.cursor.location = pivot
    o.select_set(True)
    bpy.ops.object.origin_set(type='ORIGIN_CURSOR')
    o.select_set(False)
    if parent is not None:
        o.parent = parent
    return o
torso = piece('Torso', (0, 0, 1.3), (1.0, 0.7, 1.4), (0, 0, 0.6))
head = piece('Head', (0, 0, 2.5), (0.9, 0.9, 0.9), (0, 0, 2.0), torso)
armr = piece('ArmR', (1.0, 0, 1.8), (1.1, 0.4, 0.4), (0.5, 0, 1.8), torso)
wave = animation('Wave', fps=24)
for f, a in ((1, 0), (7, 80), (13, 50), (19, 80), (25, 0)):
    wave.key(armr, f, rotation=(0, -a, 0))
idle = animation('Idle', fps=24)
idle.key(torso, 5, rotation=(0, 0, 0))
idle.key(torso, 29, rotation=(3, 0, 0))
idle.key(torso, 53, rotation=(0, 0, 0))
`

const asciiOf = (f: string) => readFileSync(f).toString('latin1')

test('squelette : un os par piece (pivot, parente), un maillage skinne, un FBX du maillage et un FBX par animation', { skip, timeout: 240_000 }, async () => {
  const r = await build(ROBOT, { name: 'robot-test' } as never)
  assert.equal(r.ok, true, String(r.error))
  assert.deepEqual(r.rig!.bones, [{ name: 'Root', parent: null }, { name: 'Torso', parent: 'Root' }, { name: 'Head', parent: 'Torso' }, { name: 'ArmR', parent: 'Torso' }])
  assert.equal(r.rig!.mesh, 'RobotTest')
  assert.equal(r.rig!.armature, 'RobotTestRig')
  assert.equal(r.stats!.objects, 1, 'un seul maillage skinne')
  assert.equal(r.stats!.triangles, 36)
  // GLB : un squelette (skin) et les deux animations
  const raw = readFileSync(join(r.dir, r.files.glb))
  const gj = JSON.parse(raw.subarray(20, 20 + raw.readUInt32LE(12)).toString('utf8')) as { skins?: { joints: number[] }[]; animations?: { name: string }[] }
  assert.equal(gj.skins?.length, 1)
  assert.ok((gj.skins?.[0]?.joints.length ?? 0) >= 4)
  assert.deepEqual((gj.animations ?? []).map((a) => a.name).sort(), ['Idle', 'Wave'])
  // FBX : le maillage sans animation ; un fichier par animation, avec sa duree depuis la PREMIERE cle (Idle commence a l'image 5 mais dure 2 s)
  assert.ok(asciiOf(join(r.dir, r.files.fbx)).startsWith('Kaydara FBX Binary'))
  assert.ok(!asciiOf(join(r.dir, r.files.fbx)).includes('AnimationStack'), 'maillage seul : aucune animation')
  const by = Object.fromEntries(r.animations!.map((a) => [a.name, a]))
  assert.deepEqual([by.Wave.duration, by.Idle.duration, by.Wave.fps], [1, 2, 24])
  for (const n of ['Wave', 'Idle']) {
    const f = asciiOf(join(r.dir, by[n].fbx!))
    assert.ok(f.startsWith('Kaydara FBX Binary'))
    assert.ok(f.includes('AnimationStack'), n)
    assert.ok(f.includes('ArmR') && f.includes('Torso'), 'le squelette est dans chaque fichier')
  }
  assert.ok(!asciiOf(join(r.dir, by.Wave.fbx!)).includes('Idle'), 'une seule action par fichier')
})

test('squelette : rig() sans animation (modele pret a animer) ; sans rig ni animation : FBX du maillage seul', { skip, timeout: 180_000 }, async () => {
  const rigged = await build('import bpy\nrig()\nbpy.ops.mesh.primitive_cube_add()\nbpy.context.active_object.name = "Corps"')
  assert.equal(rigged.ok, true, String(rigged.error))
  assert.deepEqual(rigged.rig!.bones.map((b) => b.name), ['Root', 'Corps'])
  assert.deepEqual(rigged.animations, [])
  assert.ok(asciiOf(join(rigged.dir, rigged.files.fbx)).startsWith('Kaydara FBX Binary'))
  const plain = await build(EPEE)
  assert.equal(plain.rig ?? null, null)
  assert.deepEqual(plain.animations, [])
  assert.ok(asciiOf(join(plain.dir, plain.files.fbx)).startsWith('Kaydara FBX Binary'))
  assert.equal(plain.stats!.objects, 2, 'sans squelette, les objets restent separes')
})

// --- maillage de depart (Meshy), squelette cree par le script, retouche de texture -------------------------------------------------------------

/** Un GLB de depart fabrique par Blender : un cylindre subdivise (une seule piece, comme un modele Meshy) avec une texture rouge empaquetee. */
const BASE_SCRIPT = `
import bpy, numpy as np
bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.3, depth=2, location=(0, 0, 1))
o = bpy.context.active_object
bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.subdivide(number_cuts=6); bpy.ops.uv.smart_project(); bpy.ops.object.mode_set(mode='OBJECT')
img = bpy.data.images.new('peau', 32, 32)
px = np.zeros((32, 32, 4), np.float32); px[..., 0] = 0.8; px[..., 3] = 1
img.pixels.foreach_set(px.ravel())
m = bpy.data.materials.new('m'); m.use_nodes = True
t = m.node_tree.nodes.new('ShaderNodeTexImage'); t.image = img
m.node_tree.links.new(t.outputs[0], m.node_tree.nodes['Principled BSDF'].inputs['Base Color'])
o.data.materials.append(m)
`
const pixelsOfGlb = (file: string) => {
  const raw = readFileSync(file)
  const n = raw.readUInt32LE(12)
  const gj = JSON.parse(raw.subarray(20, 20 + n).toString('utf8')) as { images?: { bufferView: number }[]; bufferViews: { byteOffset?: number; byteLength: number }[] }
  const bin = raw.subarray(20 + n + 8)
  const v = gj.bufferViews[gj.images![0].bufferView]
  return bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength)
}

test('maillage de depart : importe avant le script, armature du script gardee (poids automatiques), cles par nom d os, texture retouchee exportee', { skip, timeout: 300_000 }, async () => {
  const src = await build(BASE_SCRIPT)
  assert.equal(src.ok, true, String(src.error))
  const base = join(src.dir, src.files.glb)
  const before = pixelsOfGlb(base)
  const script = `
import numpy as np
m = base_mesh
arm = bpy.data.objects.new('Rig', bpy.data.armatures.new('Rig'))
bpy.context.scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode='EDIT')
a = arm.data.edit_bones.new('Bas'); a.head = (0, 0, 0); a.tail = (0, 0, 1)
b = arm.data.edit_bones.new('Haut'); b.head = (0, 0, 1); b.tail = (0, 0, 2); b.parent = a
bpy.ops.object.mode_set(mode='OBJECT')
bpy.ops.object.select_all(action='DESELECT')
m.select_set(True); arm.select_set(True); bpy.context.view_layer.objects.active = arm
bpy.ops.object.parent_set(type='ARMATURE_AUTO')
plie = animation('Plie')
plie.key('Haut', 1, rotation=(0, 0, 0)); plie.key('Haut', 12, rotation=(60, 0, 0)); plie.key('Haut', 24, rotation=(0, 0, 0))
for im in bpy.data.images:
    if im.size[0]:
        p = np.empty(im.size[0] * im.size[1] * 4, np.float32); im.pixels.foreach_get(p); p = p.reshape(-1, 4); p[:, [0, 2]] = p[:, [2, 0]]; im.pixels.foreach_set(p.ravel())
`
  const r = await buildModel({ blender: blender!, script, dir: tmp(), signal: new AbortController().signal, name: 'tube', base })
  assert.equal(r.ok, true, String(r.error))
  assert.deepEqual(r.rig!.bones, [{ name: 'Bas', parent: null }, { name: 'Haut', parent: 'Bas' }])
  assert.equal(r.rig!.armature, 'Rig')
  assert.equal(r.warnings, undefined, 'tous les sommets ont des poids')
  assert.ok((r.motion?.Plie ?? 0) > 0.01, 'le haut du tube se plie')
  assert.ok(asciiOf(join(r.dir, r.animations![0].fbx!)).includes('AnimationStack'))
  assert.ok(!pixelsOfGlb(join(r.dir, r.files.glb)).equals(before), 'la texture modifiee est dans le GLB')
  const variant = baseColorImage(readFileSync(join(r.dir, r.files.glb)))
  assert.equal(variant.count, 1, 'une seule texture : model_texture peut en faire une variante')
  assert.ok(variant.image && !variant.image.data.equals(before))
  // sans script : simple reimport (modele Meshy tel quel)
  const plain = await buildModel({ blender: blender!, script: '', dir: tmp(), signal: new AbortController().signal, name: 'tube', base })
  assert.equal(plain.ok, true, String(plain.error))
  assert.equal(plain.rig, null)
})

test('squelette du script : erreurs claires (os inconnu, cle par nom sans armature) ; numpy sans acces aux fichiers', { skip, timeout: 240_000 }, async () => {
  const noArm = await build(`${EPEE}\na = animation('X')\na.key('Lame', 1, rotation=(0, 0, 0))\n`)
  assert.equal(noArm.ok, false)
  assert.match(String(noArm.error), /n'a pas cree d'armature/)
  const unknown = await build(`
import bpy
bpy.ops.mesh.primitive_cube_add()
m = bpy.context.active_object
arm = bpy.data.objects.new('Rig', bpy.data.armatures.new('Rig'))
bpy.context.scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode='EDIT')
b = arm.data.edit_bones.new('Os'); b.head = (0, 0, 0); b.tail = (0, 0, 1)
bpy.ops.object.mode_set(mode='OBJECT')
m.select_set(True); arm.select_set(True)
bpy.ops.object.parent_set(type='ARMATURE_AUTO')
a = animation('X'); a.key('Fantome', 1, rotation=(10, 0, 0))
`)
  assert.equal(unknown.ok, false)
  assert.match(String(unknown.error), /os inconnu « Fantome »/)
  for (const bad of ['import numpy as np\nnp.fromfile("x")', 'import numpy as np\nnp.save("x", [1])', 'import numpy\nnumpy.ctypeslib']) {
    const r = await build(bad)
    assert.equal(r.ok, false)
    assert.match(String(r.error), /Script refuse/, bad)
  }
})
