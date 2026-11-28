import assert from 'node:assert/strict'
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
