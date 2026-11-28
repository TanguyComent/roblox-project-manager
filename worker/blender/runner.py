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


MAX_ANIMATIONS = 12
MAX_SECONDS = 60


class _Animation:
    """Une animation nommee : des cles de position / rotation (degres) / echelle sur des objets. Fournie au script sous le nom `animation(nom, fps=24, interpolation='BEZIER')`."""

    def __init__(self, registry, name, fps, interpolation):
        self.name = str(name)[:40]
        self.fps = fps
        self.interpolation = interpolation
        self.keys = {}  # objet -> liste de (image, position, rotation, echelle)
        registry.append(self)

    def key(self, obj, frame, location=None, rotation=None, scale=None):
        if obj is None or getattr(obj, 'type', None) is None:
            raise ValueError("key() attend un objet Blender")
        self.keys.setdefault(obj, []).append((float(frame), location, rotation, scale))
        return self


ANIMATIONS = []


def make_animation(name, fps=24, interpolation='BEZIER'):
    if interpolation not in ('BEZIER', 'LINEAR', 'CONSTANT'):
        raise ValueError("interpolation : 'BEZIER', 'LINEAR' ou 'CONSTANT'")
    if not (1 <= int(fps) <= 60):
        raise ValueError('fps : entre 1 et 60')
    if len(ANIMATIONS) >= MAX_ANIMATIONS:
        raise ValueError('trop d animations (%d au plus)' % MAX_ANIMATIONS)
    if any(a.name == str(name)[:40] for a in ANIMATIONS):
        raise ValueError('une animation porte deja le nom « %s »' % name)
    return _Animation(ANIMATIONS, name, int(fps), interpolation)


def bake_animations(bpy, math):
    """Transforme les animations declarees en actions Blender rangees dans des pistes NLA (une piste par animation, du nom de l'animation) : c'est ce que l'export glTF lit.
    Les objets retrouvent ensuite leur pose de depart."""
    rest = {}
    for anim in ANIMATIONS:
        for obj in anim.keys:
            if obj not in rest:
                obj.rotation_mode = 'XYZ'
                rest[obj] = (tuple(obj.location), tuple(obj.rotation_euler), tuple(obj.scale))
    for anim in ANIMATIONS:
        for obj, keys in anim.keys.items():
            ad = obj.animation_data_create()
            ad.action = None
            act = bpy.data.actions.new('%s__%s' % (anim.name, obj.name))
            ad.action = act
            loc0, rot0, sc0 = rest[obj]
            for frame, location, rotation, scale in sorted(keys, key=lambda k: k[0]):
                # une cle donne l'etat de TOUS les canaux (ceux non precises gardent la pose de depart) : l'animation reste coherente
                obj.location = tuple(location) if location is not None else loc0
                obj.rotation_euler = tuple(math.radians(a) for a in rotation) if rotation is not None else rot0
                obj.scale = tuple(scale) if scale is not None else sc0
                obj.keyframe_insert('location', frame=frame)
                obj.keyframe_insert('rotation_euler', frame=frame)
                obj.keyframe_insert('scale', frame=frame)
            if hasattr(act, 'fcurves'):
                for fc in act.fcurves:
                    for kp in fc.keyframe_points:
                        kp.interpolation = anim.interpolation
            first = int(min(k[0] for k in keys))
            track = ad.nla_tracks.new()
            track.name = anim.name
            strip = track.strips.new(anim.name, first, act)
            strip.name = anim.name
            ad.action = None
    for obj, (loc, rot, sc) in rest.items():
        obj.location, obj.rotation_euler, obj.scale = loc, rot, sc
    if ANIMATIONS:
        bpy.context.scene.render.fps = ANIMATIONS[0].fps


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
    namespace = {'__builtins__': safe_builtins, '__name__': '__main__', 'bpy': bpy, 'bmesh': bmesh, 'mathutils': mathutils, 'math': math, 'animation': make_animation}
    t0 = time.time()
    try:
        exec(compile(tree, 'script.py', 'exec'), namespace)
    except SystemExit:
        pass
    except Exception:
        tb = traceback.format_exc().strip().splitlines()
        fail('Erreur dans le script : ' + '\n'.join(tb[-14:]))

    scene = bpy.context.scene
    try:
        bake_animations(bpy, math)
    except Exception:
        fail('Erreur dans les animations : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-8:]))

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
    try:
        bpy.ops.export_scene.gltf(filepath=glb, export_format='GLB', export_apply=True, use_selection=False, export_animations=True, export_animation_mode='NLA_TRACKS', export_force_sampling=True)
    except TypeError:
        bpy.ops.export_scene.gltf(filepath=glb, export_format='GLB', export_apply=True, use_selection=False)
    # animations effectivement presentes dans le fichier (nom, duree en secondes)
    REPORT['animations'] = []
    try:
        raw = open(glb, 'rb').read()
        n = int.from_bytes(raw[12:16], 'little')
        gj = json.loads(raw[20:20 + n].decode('utf-8'))
        accs = gj.get('accessors', [])
        for a in gj.get('animations', []):
            dur = 0.0
            for smp in a.get('samplers', []):
                acc = accs[smp['input']]
                if acc.get('max'):
                    dur = max(dur, float(acc['max'][0]))
            REPORT['animations'].append({'name': a.get('name', 'animation'), 'duration': round(dur, 3), 'channels': len(a.get('channels', []))})
    except Exception:
        pass
    for a in REPORT['animations']:
        if a['duration'] > MAX_SECONDS:
            fail("L'animation « %s » dure %.1f s (maximum %d s)." % (a['name'], a['duration'], MAX_SECONDS))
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
    # planche d'une animation : 4 instants du mouvement cote a cote (les quatre premieres animations seulement)
    strip_size = 256
    scene.render.resolution_x = strip_size
    scene.render.resolution_y = strip_size
    for idx, anim in enumerate(ANIMATIONS[:4]):
        frames = [k[0] for ks in anim.keys.values() for k in ks]
        if not frames:
            continue
        f0, f1 = min(frames), max(frames)
        a, e = math.radians(35), math.radians(25)
        cam.location = (center[0] + dist * math.sin(a) * math.cos(e), center[1] - dist * math.cos(a) * math.cos(e), center[2] + dist * math.sin(e))
        cam.rotation_euler = (mathutils.Vector(center) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        # une seule animation a la fois : les pistes NLA se superposent, celle du dessus l'emporterait sur les autres
        for other in ANIMATIONS:
            for obj in other.keys:
                for tr in obj.animation_data.nla_tracks:
                    tr.mute = (tr.name != anim.name)
        pieces = []
        for i in range(4):
            # instants non alignes sur la boucle (0, 22 %, 50 %, 78 %) : un mouvement symetrique (roue, pales) ne retombe pas sur la meme pose a chaque image
            fr = int(round(f0 + (f1 - f0) * (0.0, 0.22, 0.5, 0.78)[i]))
            scene.frame_set(fr)
            tmp = os.path.join(OUT, 'tmp_%d_%d.png' % (idx, i))
            scene.render.filepath = tmp
            bpy.ops.render.render(write_still=True)
            img = bpy.data.images.load(tmp)
            pieces.append(list(img.pixels[:]))
            bpy.data.images.remove(img)
            os.remove(tmp)
        # mouvement visible : part des pixels qui changent entre le premier instant et les autres (un mouvement nul est signale a l'IA)
        base = pieces[0]
        motion = 0.0
        for px in pieces[1:]:
            diff = 0
            total = 0
            for k in range(0, len(base), 16):  # un pixel sur quatre
                total += 1
                if abs(px[k] - base[k]) > 0.02 or abs(px[k + 1] - base[k + 1]) > 0.02 or abs(px[k + 2] - base[k + 2]) > 0.02:
                    diff += 1
            motion = max(motion, diff / max(total, 1))
        REPORT.setdefault('motion', {})[anim.name] = round(motion, 5)
        W = strip_size * 4
        combined = [0.0] * (W * strip_size * 4)
        for i, px in enumerate(pieces):
            for row in range(strip_size):
                dst = (row * W + i * strip_size) * 4
                combined[dst:dst + strip_size * 4] = px[row * strip_size * 4:(row + 1) * strip_size * 4]
        out_img = bpy.data.images.new('strip%d' % idx, W, strip_size, alpha=False)
        out_img.pixels = combined
        out_img.filepath_raw = os.path.join(OUT, 'anim_%d.png' % idx)
        out_img.file_format = 'PNG'
        out_img.save()
        REPORT['files']['anim_%d' % idx] = 'anim_%d.png' % idx
        REPORT.setdefault('strips', []).append(anim.name)
    for other in ANIMATIONS:
        for obj in other.keys:
            for tr in obj.animation_data.nla_tracks:
                tr.mute = False
    scene.frame_set(scene.frame_start)
    REPORT['ok'] = True
    REPORT['seconds'] = round(time.time() - t0, 2)
    finish(0)
except SystemExit:
    raise
except Exception:
    fail('Erreur interne : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-10:]))
