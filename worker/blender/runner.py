# Execute par Blender (en arriere-plan) pour construire UN modele 3D a partir d'un script ecrit par l'IA, puis l'exporter en GLB et en faire trois rendus.
#   blender -b --factory-startup -noaudio --python runner.py -- args.json
# args.json : { "script": "<chemin du script de l'IA>", "out": "<dossier de sortie>", "maxTriangles": 200000 }
# Sortie : <out>/report.json, <out>/model.glb, <out>/view_iso.png, view_face.png, view_cote.png
#
# SECURITE (defense en profondeur, PAS une frontiere etanche) : le script de l'IA est lu comme une donnee. Il est analyse (AST) AVANT d'etre execute : seuls quelques modules
# de calcul sont importables, les appels dangereux (open, exec, eval, getattr...), les acces « dunder » et les operateurs de fichiers de Blender (import / export / save / load,
# ops.wm, ops.script...) sont refuses ; a l'execution, __import__ est remplace par une version qui n'accepte que la meme liste, et `open` n'existe pas. Un script volontairement
# hostile pourrait peut-etre contourner ces controles : ils visent les erreurs et les consignes cachees dans des donnees, pas un attaquant determine.
import ast
import json
import math
import os
import sys
import time
import traceback

ARGS = json.load(open(sys.argv[sys.argv.index('--') + 1], encoding='utf-8'))
OUT = ARGS['out']
MAX_TRIS = int(ARGS.get('maxTriangles', 200000))
REPORT = {'ok': False, 'error': None, 'stats': None, 'files': {}, 'blender': None}


def finish(code=0):
    with open(os.path.join(OUT, 'report.json'), 'w', encoding='utf-8') as f:
        json.dump(REPORT, f)
    sys.stdout.flush()
    os._exit(code)  # evite qu'un script laisse Blender ouvert


def fail(message):
    REPORT['ok'] = False
    REPORT['error'] = message[:3000]
    finish(0)


ALLOWED_IMPORTS = {'bpy', 'bmesh', 'mathutils', 'math', 'random', 'colorsys', 'itertools', 'functools', 'collections'}
BAD_CALLS = {'open', 'exec', 'eval', 'compile', '__import__', 'getattr', 'setattr', 'delattr', 'globals', 'locals', 'vars', 'input', 'breakpoint', 'memoryview', 'help', 'exit', 'quit'}
BAD_NAMES = {'os', 'sys', 'subprocess', 'socket', 'importlib', 'builtins', 'shutil', 'pathlib', 'ctypes', 'urllib', 'http', 'requests', 'pickle', 'marshal'}
# attributs de bpy qui lisent ou ecrivent des fichiers, ou qui executent du code
BAD_ATTRS = {
    'wm', 'script', 'preferences', 'import_scene', 'export_scene', 'import_mesh', 'export_mesh', 'import_curve', 'export_curve', 'import_anim', 'export_anim', 'import_image',
    'libraries', 'load', 'save', 'save_as_mainfile', 'save_mainfile', 'write', 'system', 'popen', 'app', 'utils', 'path', 'texts', 'filepath_raw', 'unpack', 'pack', 'make_local',
}


def check(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.split('.')[0] not in ALLOWED_IMPORTS:
                    return 'ligne %d : import interdit « %s » (autorises : %s)' % (node.lineno, a.name, ', '.join(sorted(ALLOWED_IMPORTS)))
        elif isinstance(node, ast.ImportFrom):
            if (node.module or '').split('.')[0] not in ALLOWED_IMPORTS or node.level:
                return 'ligne %d : import interdit « %s »' % (node.lineno, node.module)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in BAD_CALLS:
            return 'ligne %d : appel interdit « %s() »' % (node.lineno, node.func.id)
        elif isinstance(node, ast.Name) and (node.id in BAD_NAMES or (node.id.startswith('__') and node.id.endswith('__') and node.id != '__name__')):
            return 'ligne %d : nom interdit « %s »' % (node.lineno, node.id)
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith('__') or node.attr in BAD_ATTRS:
                return 'ligne %d : acces interdit « .%s » (operations de fichiers et de systeme refusees : le script ne fait que construire la geometrie)' % (node.lineno, node.attr)
    return None


def safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level or name.split('.')[0] not in ALLOWED_IMPORTS:
        raise ImportError('import interdit : ' + name)
    return __import__(name, globals, locals, fromlist, level)


try:
    import bpy
    import bmesh  # noqa: F401
    import mathutils
    REPORT['blender'] = bpy.app.version_string
    os.makedirs(OUT, exist_ok=True)
    source = open(ARGS['script'], encoding='utf-8').read()
    try:
        tree = ast.parse(source, filename='script.py')
    except SyntaxError as e:
        fail('Erreur de syntaxe ligne %s : %s' % (e.lineno, e.msg))
    problem = check(tree)
    if problem:
        fail('Script refuse : ' + problem)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    import builtins as _b
    safe_builtins = {k: getattr(_b, k) for k in dir(_b) if k not in BAD_CALLS and not k.startswith('_')}
    safe_builtins['__import__'] = safe_import
    safe_builtins['__build_class__'] = _b.__build_class__
    namespace = {'__builtins__': safe_builtins, '__name__': '__main__', 'bpy': bpy, 'bmesh': bmesh, 'mathutils': mathutils, 'math': math}
    t0 = time.time()
    try:
        exec(compile(tree, 'script.py', 'exec'), namespace)
    except SystemExit:
        pass
    except Exception:
        tb = traceback.format_exc().strip().splitlines()
        fail('Erreur dans le script : ' + '\n'.join(tb[-14:]))

    scene = bpy.context.scene

    # Les scripts donnent souvent seulement `diffuse_color` (couleur de la vue 3D) : ni le rendu ni l'export glTF ne la lisent, ils lisent la couleur de base du nuanceur Principled.
    # On la synchronise quand le nuanceur est reste a sa valeur par defaut.
    for m in bpy.data.materials:
        try:
            if not m.use_nodes:
                m.use_nodes = True
            bsdf = m.node_tree.nodes.get('Principled BSDF')
            if bsdf is None:
                continue
            inp = bsdf.inputs['Base Color']
            dc = tuple(m.diffuse_color)
            default_dc = abs(dc[0] - 0.8) < 1e-4 and abs(dc[1] - 0.8) < 1e-4 and abs(dc[2] - 0.8) < 1e-4
            untouched = abs(inp.default_value[0] - 0.8) < 1e-4 and abs(inp.default_value[1] - 0.8) < 1e-4 and abs(inp.default_value[2] - 0.8) < 1e-4
            if not inp.is_linked and untouched and not default_dc:
                inp.default_value = dc
        except Exception:
            pass

    dg = bpy.context.evaluated_depsgraph_get()
    meshes = [o for o in scene.objects if o.type == 'MESH' and not o.hide_get() and not o.hide_render]
    if not meshes:
        fail("Le script n'a cree aucun objet maillage visible (bpy.ops.mesh.primitive_*, bmesh...).")
    verts = tris = 0
    mn = [1e30] * 3
    mx = [-1e30] * 3
    for o in meshes:
        ev = o.evaluated_get(dg)
        me = ev.to_mesh()
        me.calc_loop_triangles()
        tris += len(me.loop_triangles)
        verts += len(me.vertices)
        for v in me.vertices:
            w = ev.matrix_world @ v.co
            for i in range(3):
                mn[i] = min(mn[i], w[i])
                mx[i] = max(mx[i], w[i])
        ev.to_mesh_clear()
    if tris > MAX_TRIS:
        fail('Modele trop lourd : %d triangles (maximum %d). Simplifie la geometrie.' % (tris, MAX_TRIS))
    size = [mx[i] - mn[i] for i in range(3)]
    REPORT['stats'] = {
        'objects': len(meshes), 'vertices': verts, 'triangles': tris,
        'size': [round(x, 4) for x in size], 'materials': len({s.material.name for o in meshes for s in o.material_slots if s.material}),
    }

    # export GLB (modificateurs appliques)
    glb = os.path.join(OUT, 'model.glb')
    bpy.ops.export_scene.gltf(filepath=glb, export_format='GLB', export_apply=True, use_selection=False)
    REPORT['files']['glb'] = 'model.glb'

    # trois rendus : cadrage automatique, lumiere simple
    center = [(mn[i] + mx[i]) / 2 for i in range(3)]
    radius = max(max(size), 0.001) * 0.5 * math.sqrt(3)
    cam_data = bpy.data.cameras.new('cam')
    cam_data.lens = 50
    cam = bpy.data.objects.new('cam', cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    sun = bpy.data.objects.new('sun', bpy.data.lights.new('sun', 'SUN'))
    sun.data.energy = 3.0
    sun.rotation_euler = (math.radians(50), math.radians(10), math.radians(35))
    scene.collection.objects.link(sun)
    world = bpy.data.worlds.new('w')
    world.use_nodes = True
    bg = world.node_tree.nodes.get('Background')
    bg.inputs[0].default_value = (0.20, 0.21, 0.24, 1)
    bg.inputs[1].default_value = 1.0
    scene.world = world
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.render.resolution_x = 384
    scene.render.resolution_y = 384
    scene.render.image_settings.file_format = 'PNG'
    dist = radius * 2.6
    views = {'iso': (35, 25), 'face': (0, 8), 'cote': (90, 8)}
    for name, (az, el) in views.items():
        a, e = math.radians(az), math.radians(el)
        # Blender : Z vers le haut ; l'avant du modele regarde vers -Y
        cam.location = (center[0] + dist * math.sin(a) * math.cos(e), center[1] - dist * math.cos(a) * math.cos(e), center[2] + dist * math.sin(e))
        direction = mathutils.Vector(center) - cam.location
        cam.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        path = os.path.join(OUT, 'view_%s.png' % name)
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        REPORT['files'][name] = 'view_%s.png' % name
    REPORT['ok'] = True
    REPORT['seconds'] = round(time.time() - t0, 2)
    finish(0)
except SystemExit:
    raise
except Exception:
    fail('Erreur interne : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-10:]))
