# Execute par Blender (en arriere-plan) pour construire UN modele 3D a partir d'un script ecrit par l'IA, puis l'exporter (GLB pour la visionneuse, FBX pour Roblox) et en faire des rendus.
#   blender -b --factory-startup -noaudio --python runner.py -- args.json
# args.json : { "script": "<chemin du script de l'IA>", "out": "<dossier de sortie>", "maxTriangles": 200000, "name": "<identifiant du modele>", "base": "<GLB de depart, optionnel>" }
# Sortie : <out>/report.json, <out>/model.glb, <out>/model.fbx (maillage, avec son squelette s'il y en a un, SANS animation), <out>/animfbx_<i>.fbx (UN fichier par animation :
#          meme maillage et meme squelette, une seule action), <out>/view_iso.png, view_face.png, view_cote.png, anim_<i>.png (planches)
#
# SQUELETTE : des qu'une animation est declaree (ou que le script appelle `rig()`), le runner construit lui-meme le squelette a partir des pieces : une piece (maillage ou vide) = un os
# du nom de la piece, place a son pivot (l'origine de l'objet), parente comme l'objet ; un os `Root` coiffe le tout. Les maillages sont fusionnes en UN maillage skinne (poids pleins,
# un os par piece). Les os gardent les axes du monde : une rotation (degres) tourne la piece autour de son pivot, comme sur un objet.
#
# MAILLAGE DE DEPART (« base », par exemple un modele genere par Meshy) : le RUNNER l'importe avant le script (le script, lui, n'a toujours pas le droit d'importer quoi que ce soit) ;
# le script le trouve dans `base` (objets importes) et `base_mesh` (le plus gros maillage), et peut le modifier, le simplifier, retoucher ses textures (numpy).
# SQUELETTE DU SCRIPT : si le script cree lui-meme UNE armature (os places a la main, maillage lie par un modificateur Armature, par exemple bpy.ops.object.parent_set(type='ARMATURE_AUTO')),
# le runner la garde telle quelle au lieu de construire le squelette « une piece = un os » ; les cles d'animation visent alors les os par leur NOM (rotation dans les axes de l'os).
# TEXTURES : une image modifiee par le script (pixels) est re-empaquetee avant les exports, pour que le GLB et le FBX contiennent la version modifiee.
#
# SECURITE (defense en profondeur, PAS une frontiere etanche) : le script de l'IA est lu comme une donnee. Il est analyse (AST) AVANT d'etre execute : seuls quelques modules
# de calcul sont importables, les appels dangereux (open, exec, eval, getattr...), les acces « dunder » et les operateurs de fichiers de Blender (import / export / save / load,
# ops.wm, ops.script...) sont refuses ; a l'execution, __import__ est remplace par une version qui n'accepte que la meme liste, et `open` n'existe pas. Un script volontairement
# hostile pourrait peut-etre contourner ces controles : ils visent les erreurs et les consignes cachees dans des donnees, pas un attaquant determine.
import ast
import json
import math
import os
import re
import sys
import time
import traceback

ARGS = json.load(open(sys.argv[sys.argv.index('--') + 1], encoding='utf-8'))
OUT = ARGS['out']
MAX_TRIS = int(ARGS.get('maxTriangles', 200000))
MODEL_NAME = ''.join(p.capitalize() for p in re.split(r'[^A-Za-z0-9]+', str(ARGS.get('name') or 'model')) if p) or 'Model'
if MODEL_NAME[0].isdigit():
    MODEL_NAME = 'M' + MODEL_NAME
REPORT = {'ok': False, 'error': None, 'stats': None, 'files': {}, 'blender': None, 'rig': None}


def finish(code=0):
    with open(os.path.join(OUT, 'report.json'), 'w', encoding='utf-8') as f:
        json.dump(REPORT, f)
    sys.stdout.flush()
    os._exit(code)  # evite qu'un script laisse Blender ouvert


def fail(message):
    REPORT['ok'] = False
    REPORT['error'] = message[:3000]
    finish(0)


ALLOWED_IMPORTS = {'bpy', 'bmesh', 'mathutils', 'math', 'random', 'colorsys', 'itertools', 'functools', 'collections', 'numpy'}
BAD_CALLS = {'open', 'exec', 'eval', 'compile', '__import__', 'getattr', 'setattr', 'delattr', 'globals', 'locals', 'vars', 'input', 'breakpoint', 'memoryview', 'help', 'exit', 'quit'}
BAD_NAMES = {'os', 'sys', 'subprocess', 'socket', 'importlib', 'builtins', 'shutil', 'pathlib', 'ctypes', 'urllib', 'http', 'requests', 'pickle', 'marshal'}
# attributs de bpy qui lisent ou ecrivent des fichiers, ou qui executent du code
BAD_ATTRS = {
    'wm', 'script', 'preferences', 'import_scene', 'export_scene', 'import_mesh', 'export_mesh', 'import_curve', 'export_curve', 'import_anim', 'export_anim', 'import_image',
    'libraries', 'load', 'save', 'save_as_mainfile', 'save_mainfile', 'write', 'system', 'popen', 'app', 'utils', 'path', 'texts', 'filepath_raw', 'unpack', 'pack', 'make_local',
    # numpy : lecture / ecriture de fichiers et acces bas niveau
    'fromfile', 'tofile', 'loadtxt', 'savetxt', 'genfromtxt', 'memmap', 'savez', 'savez_compressed', 'ctypeslib', 'f2py', 'distutils', 'DataSource', 'fromregex', 'lib', 'testing', 'ctypes',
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
MAX_BONES = 60
MAX_SCRIPT_BONES = 100


class _Animation:
    """Une animation nommee : des cles de position (decalage depuis le repos) / rotation (degres) sur des pieces. Fournie au script sous le nom `animation(nom, fps=24, interpolation='BEZIER')`."""

    def __init__(self, registry, name, fps, interpolation):
        self.name = str(name)[:40]
        self.fps = fps
        self.interpolation = interpolation
        self.keys = {}  # piece (puis nom d'os, apres la construction du squelette) -> liste de (image, position, rotation)
        self.f0 = 1
        self.f1 = 1
        registry.append(self)

    def key(self, obj, frame, location=None, rotation=None, scale=None):
        if isinstance(obj, str):
            obj = obj[:60]  # nom d'os (squelette cree par le script)
        elif getattr(obj, 'bone', None) is not None and getattr(obj, 'name', None):
            obj = obj.name  # os de pose (arm.pose.bones[...])
        elif obj is None or getattr(obj, 'type', None) is None:
            raise ValueError("key() attend un objet Blender (une piece du modele) ou le NOM d'un os (squelette cree par le script)")
        if scale is not None:
            raise ValueError("scale n'est pas pris en charge : Roblox n'anime pas l'echelle d'un os. Anime la position (location) ou la rotation (rotation, en degres).")
        self.keys.setdefault(obj, []).append((float(frame), location, rotation))
        return self


ANIMATIONS = []
RIG_REQUESTED = [False]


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


def request_rig():
    """`rig()` : demande un squelette meme sans animation (modele a animer plus tard)."""
    RIG_REQUESTED[0] = True


def bone_name(raw, used):
    base = re.sub(r'[^A-Za-z0-9_]', '_', str(raw)).strip('_') or 'Part'
    if base[0].isdigit():
        base = 'P' + base
    if base.lower() == 'root':
        base = base + 'Part'
    name = base[:40]
    i = 2
    while name in used:
        name = '%s_%d' % (base[:36], i)
        i += 1
    used.add(name)
    return name


def build_rig(bpy, mathutils, scene):
    """Squelette a partir des pieces : un os par piece (maillage ou vide, visible), place a son pivot et parente comme l'objet, sous un os `Root`.
    Les maillages sont fusionnes en un seul maillage skinne. Retourne les infos du rig, ou None s'il n'y a rien a skinner."""
    Vector = mathutils.Vector
    objs = [o for o in scene.objects if o.type in ('MESH', 'EMPTY') and not o.hide_get() and not o.hide_render]
    meshes = [o for o in objs if o.type == 'MESH']
    if not meshes:
        return None
    if len(objs) > MAX_BONES:
        raise ValueError('trop de pieces pour un squelette (%d, %d au plus) : fusionne les petits morceaux en une seule piece' % (len(objs), MAX_BONES))
    objset = set(objs)
    used = {'Root'}
    names = {o: bone_name(o.name, used) for o in objs}
    world = {o: o.matrix_world.copy() for o in objs}
    parent_of = {}
    for o in objs:
        p = o.parent
        while p is not None and p not in objset:
            p = p.parent
        parent_of[o] = p
    # les cles d'animation passent des objets aux noms d'os (les objets vont disparaitre dans la fusion)
    for a in ANIMATIONS:
        converted = {}
        for o, ks in a.keys.items():
            if isinstance(o, str):
                raise ValueError("animation « %s » : cle sur l'os « %s », mais le script n'a pas cree d'armature (sans armature, une cle vise une PIECE : l'objet lui-meme)" % (a.name, o))
            if o not in names:
                raise ValueError("animation « %s » : l'objet cle n'est pas une piece visible du modele (maillage ou vide)" % a.name)
            converted.setdefault(names[o], []).extend(ks)
        a.keys = converted
    # geometrie : modificateurs appliques, position du monde incorporee aux sommets
    dg = bpy.context.evaluated_depsgraph_get()
    baked = {o: bpy.data.meshes.new_from_object(o.evaluated_get(dg)) for o in meshes}
    lo = [1e30] * 3
    hi = [-1e30] * 3
    for o in meshes:
        me = baked[o]
        me.transform(world[o])
        for v in me.vertices:
            for i in range(3):
                lo[i] = min(lo[i], v.co[i])
                hi[i] = max(hi[i], v.co[i])
    for o in meshes:
        o.modifiers.clear()
        o.data = baked[o]
    size = max(hi[i] - lo[i] for i in range(3))
    length = max(size * 0.04, 0.02)
    # armature : os aux axes du monde (une rotation en degres = la meme rotation que sur l'objet, autour du pivot)
    arm_name = MODEL_NAME + 'Rig'
    arm_data = bpy.data.armatures.new(arm_name)
    arm = bpy.data.objects.new(arm_name, arm_data)
    scene.collection.objects.link(arm)
    bpy.ops.object.select_all(action='DESELECT')
    arm.select_set(True)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode='EDIT')
    eb = arm_data.edit_bones
    root = eb.new('Root')
    root.head = Vector((0, 0, 0))
    root.tail = Vector((0, length, 0))
    for o in objs:
        b = eb.new(names[o])
        b.head = world[o].translation.copy()
        b.tail = b.head + Vector((0, length, 0))
    for o in objs:
        eb[names[o]].parent = eb[names[parent_of[o]]] if parent_of[o] is not None else root
    bpy.ops.object.mode_set(mode='OBJECT')
    bones = [{'name': 'Root', 'parent': None}] + [{'name': names[o], 'parent': names[parent_of[o]] if parent_of[o] is not None else 'Root'} for o in objs]
    # peau : un groupe de sommets par piece, poids plein ; puis un seul maillage
    ident = mathutils.Matrix.Identity(4)
    for o in meshes:
        o.parent = None
        o.matrix_basis = ident
        o.vertex_groups.new(name=names[o]).add(list(range(len(o.data.vertices))), 1.0, 'REPLACE')
    for o in objs:
        if o.type == 'EMPTY':
            bpy.data.objects.remove(o)
    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    mesh = bpy.context.view_layer.objects.active
    mesh.name = MODEL_NAME
    mesh.data.name = MODEL_NAME + 'Mesh'
    mesh.parent = arm
    mod = mesh.modifiers.new('Armature', 'ARMATURE')
    mod.object = arm
    return {'arm': arm, 'mesh': mesh, 'bones': bones}


def script_rig(arm, scene):
    """Squelette cree par le script : on le garde. Les cles d'animation doivent viser ses os par leur nom. Retourne les infos du rig."""
    bones = [{'name': b.name, 'parent': b.parent.name if b.parent else None} for b in arm.data.bones]
    if not bones:
        raise ValueError("l'armature « %s » n'a aucun os" % arm.name)
    if len(bones) > MAX_SCRIPT_BONES:
        raise ValueError('trop d os (%d, %d au plus)' % (len(bones), MAX_SCRIPT_BONES))
    names = {b['name'] for b in bones}
    for a in ANIMATIONS:
        for o in a.keys:
            if not isinstance(o, str):
                raise ValueError("animation « %s » : avec une armature creee par le script, une cle vise un OS par son nom (a.key('Bras_L', ...)), pas un objet" % a.name)
            if o not in names:
                raise ValueError("animation « %s » : os inconnu « %s » (os de l'armature : %s)" % (a.name, o, ', '.join(sorted(names))[:600]))
    skinned = [o for o in scene.objects if o.type == 'MESH' and any(m.type == 'ARMATURE' and m.object == arm for m in o.modifiers)]
    if not skinned:
        raise ValueError("l'armature « %s » ne deforme aucun maillage : lie le maillage (par exemple bpy.ops.object.parent_set(type='ARMATURE_AUTO') avec le maillage puis l'armature selectionnes)" % arm.name)
    # sommets sans poids : ils ne suivront aucun os (le calcul automatique des poids echoue parfois sur un maillage genere)
    warnings = []
    for o in skinned:
        groups = {g.index for g in o.vertex_groups if g.name in names}
        loose = sum(1 for v in o.data.vertices if not any(g.group in groups and g.weight > 0.0 for g in v.groups))
        if loose:
            warnings.append("%d sommet(s) sur %d du maillage « %s » n'ont aucun poids d'os (ils resteront immobiles) : verifie le placement des os ou donne-leur des poids" % (loose, len(o.data.vertices), o.name))
    return {'arm': arm, 'mesh': skinned[0], 'meshes': skinned, 'bones': bones, 'warnings': warnings}


def bake_animations(bpy, math, arm):
    """Une action par animation sur l'armature, rangee dans une piste NLA du nom de l'animation (c'est ce que lit l'export glTF). Chaque animation commence a l'image 1.
    Un os sans cle reste au repos ; une cle donne l'etat de TOUS les canaux de l'os (position et rotation non precisees = repos)."""
    ad = arm.animation_data_create()
    prefs = bpy.context.preferences.edit
    for anim in ANIMATIONS:
        frames = [k[0] for ks in anim.keys.values() for k in ks]
        if not frames:
            raise ValueError("animation « %s » : aucune cle (utilise a.key(piece, image, rotation=...))" % anim.name)
        base = min(frames)
        anim.f0 = 1
        anim.f1 = max(1, int(round(max(frames) - base))) + 1
        act = bpy.data.actions.new(anim.name)
        ad.action = act
        prefs.keyframe_new_interpolation_type = anim.interpolation
        for bone, keys in anim.keys.items():
            pb = arm.pose.bones[bone]
            pb.rotation_mode = 'XYZ'
            for frame, location, rotation in sorted(keys, key=lambda k: k[0]):
                f = frame - base + 1
                pb.location = tuple(location) if location is not None else (0.0, 0.0, 0.0)
                pb.rotation_euler = tuple(math.radians(a) for a in rotation) if rotation is not None else (0.0, 0.0, 0.0)
                pb.keyframe_insert('location', frame=f)
                pb.keyframe_insert('rotation_euler', frame=f)
        for pb in arm.pose.bones:
            pb.location = (0.0, 0.0, 0.0)
            pb.rotation_euler = (0.0, 0.0, 0.0)
        track = ad.nla_tracks.new()
        track.name = anim.name
        strip = track.strips.new(anim.name, 1, act)
        strip.name = anim.name
        anim.action = act
        ad.action = None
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
    base_objects = []
    if ARGS.get('base'):
        try:
            bpy.ops.import_scene.gltf(filepath=ARGS['base'])
        except Exception:
            fail('Import du maillage de depart impossible : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-4:]))
        base_objects = list(bpy.context.scene.objects)
        if not any(o.type == 'MESH' for o in base_objects):
            fail('Le maillage de depart ne contient aucun maillage.')
    base_meshes = sorted([o for o in base_objects if o.type == 'MESH'], key=lambda o: -len(o.data.vertices))
    import builtins as _b
    safe_builtins = {k: getattr(_b, k) for k in dir(_b) if k not in BAD_CALLS and not k.startswith('_')}
    safe_builtins['__import__'] = safe_import
    safe_builtins['__build_class__'] = _b.__build_class__
    namespace = {'__builtins__': safe_builtins, '__name__': '__main__', 'bpy': bpy, 'bmesh': bmesh, 'mathutils': mathutils, 'math': math, 'animation': make_animation, 'rig': request_rig,
                 'base': base_objects, 'base_mesh': base_meshes[0] if base_meshes else None}
    t0 = time.time()
    try:
        exec(compile(tree, 'script.py', 'exec'), namespace)
    except SystemExit:
        pass
    except Exception:
        tb = traceback.format_exc().strip().splitlines()
        fail('Erreur dans le script : ' + '\n'.join(tb[-14:]))

    scene = bpy.context.scene
    if bpy.context.object is not None and bpy.context.object.mode != 'OBJECT':
        bpy.ops.object.mode_set(mode='OBJECT')
    rig = None
    arm = None
    armatures = [o for o in scene.objects if o.type == 'ARMATURE']
    if len(armatures) > 1:
        fail('Le script a cree %d armatures : une seule est possible (un squelette par modele).' % len(armatures))
    if armatures:
        try:
            rig = script_rig(armatures[0], scene)
            arm = rig['arm']
            if ANIMATIONS:
                bake_animations(bpy, math, arm)
        except Exception:
            fail('Erreur dans le squelette ou les animations : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-8:]))
        REPORT['rig'] = {'bones': rig['bones'], 'armature': arm.name, 'mesh': rig['mesh'].name}
        if rig['warnings']:
            REPORT['warnings'] = rig['warnings']
    elif ANIMATIONS or RIG_REQUESTED[0]:
        try:
            rig = build_rig(bpy, mathutils, scene)
            if rig is None:
                fail("Le script n'a cree aucun objet maillage visible (bpy.ops.mesh.primitive_*, bmesh...).")
            arm = rig['arm']
            if ANIMATIONS:
                bake_animations(bpy, math, arm)
        except Exception:
            fail('Erreur dans le squelette ou les animations : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-8:]))
        REPORT['rig'] = {'bones': rig['bones'], 'armature': arm.name, 'mesh': rig['mesh'].name}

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
    for a in ANIMATIONS:
        if (a.f1 - a.f0) / a.fps > MAX_SECONDS:
            fail("L'animation « %s » dure %.1f s (maximum %d s)." % (a.name, (a.f1 - a.f0) / a.fps, MAX_SECONDS))

    # textures modifiees par le script : re-empaquetees (sinon le FBX garderait l'image d'origine)
    for im in bpy.data.images:
        try:
            if im.is_dirty and im.size[0] > 0:
                im.pack()
        except Exception:
            pass

    # export GLB (visionneuse) : modificateurs appliques, animations = pistes NLA
    glb = os.path.join(OUT, 'model.glb')
    try:
        bpy.ops.export_scene.gltf(filepath=glb, export_format='GLB', export_apply=True, use_selection=False, export_animations=True, export_animation_mode='NLA_TRACKS', export_force_sampling=True)
    except TypeError:
        bpy.ops.export_scene.gltf(filepath=glb, export_format='GLB', export_apply=True, use_selection=False)
    channels = {}
    try:
        raw = open(glb, 'rb').read()
        n = int.from_bytes(raw[12:16], 'little')
        gj = json.loads(raw[20:20 + n].decode('utf-8'))
        for a in gj.get('animations', []):
            channels[a.get('name', '')] = len(a.get('channels', []))
    except Exception:
        pass
    REPORT['files']['glb'] = 'model.glb'

    # export FBX pour Roblox : reglages de la documentation de Roblox (Z avant, Y haut, echelle FBX, pas d'os « feuille »). Le maillage SANS animation, puis UN fichier par animation
    # (meme maillage et squelette + une seule action : c'est ainsi que l'API des animations de Roblox calcule des mouvements propres).
    def select_for_fbx():
        bpy.ops.object.select_all(action='DESELECT')
        if arm is not None:
            arm.select_set(True)
            for o in rig.get('meshes') or [rig['mesh']]:
                o.select_set(True)
            return {'ARMATURE', 'MESH'}
        for o in meshes:
            o.select_set(True)
        return {'MESH'}

    def export_fbx(path, animated):
        kinds = select_for_fbx()
        bpy.ops.export_scene.fbx(
            filepath=path, use_selection=True, apply_scale_options='FBX_SCALE_UNITS', axis_forward='Z', axis_up='Y', add_leaf_bones=False, path_mode='COPY', embed_textures=True,
            object_types=kinds, use_mesh_modifiers=True, bake_anim=animated, bake_anim_use_all_actions=False, bake_anim_use_nla_strips=False, bake_anim_simplify_factor=0,
        )

    if arm is not None:
        for tr in arm.animation_data.nla_tracks if arm.animation_data else []:
            tr.mute = True
    export_fbx(os.path.join(OUT, 'model.fbx'), False)
    REPORT['files']['fbx'] = 'model.fbx'
    REPORT['animations'] = []
    for i, anim in enumerate(ANIMATIONS):
        arm.animation_data.action = anim.action
        scene.frame_start = anim.f0
        scene.frame_end = anim.f1
        scene.render.fps = anim.fps
        fname = 'animfbx_%d.fbx' % i
        export_fbx(os.path.join(OUT, fname), True)
        REPORT['animations'].append({'name': anim.name, 'duration': round((anim.f1 - anim.f0) / anim.fps, 3), 'fps': anim.fps, 'channels': channels.get(anim.name, 0), 'fbx': fname})
    if arm is not None and arm.animation_data:
        arm.animation_data.action = None
        for tr in arm.animation_data.nla_tracks:
            tr.mute = False
    if ANIMATIONS:
        scene.frame_start = 1
        scene.frame_end = max(a.f1 for a in ANIMATIONS)
        scene.render.fps = ANIMATIONS[0].fps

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
    scene.frame_set(1)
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
        f0, f1 = anim.f0, anim.f1
        a, e = math.radians(35), math.radians(25)
        cam.location = (center[0] + dist * math.sin(a) * math.cos(e), center[1] - dist * math.cos(a) * math.cos(e), center[2] + dist * math.sin(e))
        cam.rotation_euler = (mathutils.Vector(center) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        # une seule animation a la fois : les pistes NLA se superposent, celle du dessus l'emporterait sur les autres
        for tr in arm.animation_data.nla_tracks:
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
    if arm is not None and arm.animation_data:
        for tr in arm.animation_data.nla_tracks:
            tr.mute = False
    scene.frame_set(scene.frame_start)
    REPORT['ok'] = True
    REPORT['seconds'] = round(time.time() - t0, 2)
    finish(0)
except SystemExit:
    raise
except Exception:
    fail('Erreur interne : ' + '\n'.join(traceback.format_exc().strip().splitlines()[-10:]))
