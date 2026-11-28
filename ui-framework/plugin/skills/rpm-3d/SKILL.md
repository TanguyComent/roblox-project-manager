---
name: rpm-3d
description: Creer un modele 3D (objet, arme, decor, personnage simple) avec Blender, VERIFIER son rendu sur trois vues, puis le MONTRER a l'utilisateur dans le chat et l'ajouter a sa bibliotheque de modeles. A utiliser des que l'utilisateur demande un modele 3D, un mesh, un objet 3D, une arme, un prop ou un decor en 3D.
---

# Creer et montrer un modele 3D

L'utilisateur ne voit PAS ton script : il voit le modele que tu **montres**. Toi, tu **vois** ce que tu construis : l'outil `model_build` te renvoie trois rendus. Travaille en boucle : script → rendu → regard critique → correction → montrer.

## 1. L'outil `model_build(name, script, title?, description?, tags?)`

- `script` : du Python Blender (`bpy`) qui construit le modele dans une **scene vide**. Ne cree ni camera, ni lumiere : le rendu s'en occupe.
- `name` : identifiant court (minuscules, chiffres, tirets : `epee-acier`). Le meme `name` **remplace** la version precedente.
- Il te renvoie : nombre d'objets / triangles / sommets, dimensions, et **trois images** (3/4, face, cote). **Regarde-les vraiment** : proportions, symetrie, parties manquantes ou flottantes, echelle relative, couleurs.
- 8 constructions par reponse au plus. Une erreur de script te renvoie la ligne et l'exception : corrige et recommence.

### Ce que le script peut faire (et ne peut pas)

Le script est **analyse avant d'etre execute**. Autorise : `import bpy, bmesh, mathutils, math, random, colorsys, itertools, functools, collections`, les primitives (`bpy.ops.mesh.primitive_cube_add`, `..._uv_sphere_add`, `..._cylinder_add`, `..._cone_add`, `..._torus_add`...), les transformations (`bpy.ops.transform.*`, `scale`, `location`, `rotation_euler`), les modificateurs (`bevel`, `mirror`, `array`, `subsurf`, `solidify`), `bmesh`, les materiaux simples (`bpy.data.materials.new`, `diffuse_color`).
Refuse : tout import d'un autre module (`os`, `sys`, `subprocess`...), `open`, `exec`, `eval`, `getattr`, les acces `__xxx__`, les operateurs de fichiers (import / export / save / load, `bpy.ops.wm`, `bpy.ops.script`, `bpy.data.images.load`...). Pas de reseau, pas de fichiers : tu ne fais que **construire la geometrie**.

## 2. Qualite d'un modele pour un jeu Roblox

- **Poids** : vise 500 a 5 000 triangles ; jamais plus de 20 000 pour un objet. Pas de sphere a 64 segments pour une poignee.
- **Echelle** : 1 unite Blender ≈ 1 metre ; un stud Roblox vaut environ 0,28 m. Un objet tenu en main fait 0,3 a 1 m ; un personnage environ 1,8 m.
- **Orientation** : Z vers le haut dans Blender, l'avant du modele vers **−Y**. L'origine au centre de la base (ou de la poignee pour une arme).
- **Style** : formes simples et lisibles, silhouettes claires (low poly). Plusieurs objets simples bien assembles valent mieux qu'un seul objet complique.
- **Couleurs** : un **materiau par couleur** (`diffuse_color`), peu de materiaux (≤ 6). Pas de textures externes.
- **Proprete** : rien ne doit flotter ni se chevaucher par erreur ; applique les echelles (`bpy.ops.object.transform_apply(scale=True)`) avant d'assembler plusieurs pieces.

Squelette type :

```python
import bpy, math

def materiau(nom, couleur):
    m = bpy.data.materials.new(nom)
    m.diffuse_color = (*couleur, 1)
    return m

acier = materiau("acier", (0.62, 0.66, 0.72))
bois = materiau("bois", (0.35, 0.22, 0.12))

bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 1.0))
lame = bpy.context.active_object
lame.scale = (0.10, 0.02, 1.0)
lame.data.materials.append(acier)

bpy.ops.mesh.primitive_cylinder_add(vertices=8, radius=0.04, depth=0.3, location=(0, 0, -0.2))
manche = bpy.context.active_object
manche.data.materials.append(bois)
```

## 2 bis. Animations

Si l'utilisateur veut un modele **anime** (moulin qui tourne, porte qui s'ouvre, coffre, arme qui frappe, personnage fait de pieces), declare des animations **dans le script**, sans import :

```python
tourne = animation('Tourne', fps=24, interpolation='LINEAR')   # nom, images/seconde, interpolation (BEZIER, LINEAR, CONSTANT)
tourne.key(pale, 1,  rotation=(0, 0, 0))                       # objet, numero d'image, puis position / rotation (DEGRES) / echelle
tourne.key(pale, 25, rotation=(0, 180, 0))
tourne.key(pale, 49, rotation=(0, 360, 0))                     # 48 images a 24/s = 2 secondes

ouvre = animation('Ouvre')
ouvre.key(porte, 1,  rotation=(0, 0, 0))
ouvre.key(porte, 13, rotation=(0, 0, 100))
```

- **Une animation par mouvement**, avec un **nom clair** (Idle, Marche, Ouvre, Attaque...) : l'utilisateur les choisit et les joue dans la visionneuse. 12 animations et 60 secondes au plus.
- **Animation par PARTIES** : chaque piece mobile est **un objet** (pas de squelette ni de deformation). Pour une boucle, la derniere cle reprend la pose de la premiere.
- Une cle donne l'etat de la piece a cet instant ; les valeurs non precisees gardent la pose de depart. Une meme animation peut animer **plusieurs objets**.
- Place l'**origine** (point de pivot) de chaque piece mobile la ou elle doit tourner (charniere, axe) : `bpy.context.scene.cursor.location = ...` puis `bpy.ops.object.origin_set(type='ORIGIN_CURSOR')`.
- `model_build` te renvoie, pour les quatre premieres animations, une **planche de 4 instants** (de gauche a droite) : verifie que le mouvement est le bon et ne traverse pas le modele.
- Le rendu statique et le GLB gardent la pose de depart ; les animations sont ajoutees au fichier.

## 2 ter. Personnages et creatures (pret a animer, pret a rigger dans Roblox)

Pour un personnage, un monstre, un animal : **ne fais pas un seul bloc**. Construis des **pieces separees et nommees**, avec le **pivot a l'articulation**, puis anime ces pieces avec `animation()`.

- **Noms** (`obj.name = "ArmL"`) : `Head`, `Torso`, `Hips`, `ArmL`, `ArmR`, `LegL`, `LegR`, plus les extras (`Sword`, `Crown`, `Tail`, `EarL`...). Ces noms servent ensuite a rigger le modele dans Roblox (Motor6D) : garde-les stables d'une version a l'autre.
- **Pivots** : place l'origine de chaque piece a son articulation (epaule, hanche, cou, poignet) avec `bpy.context.scene.cursor.location = (...)` puis `bpy.ops.object.origin_set(type='ORIGIN_CURSOR')` (selectionne l'objet avant). Sans pivot juste, un bras tourne autour de son centre au lieu de l'epaule.
- **Accessoires** : une epee ou une couronne est une piece **a part** (`Sword`, `Crown`), pas fusionnee au corps : on peut l'animer ou la detacher. Pour qu'elle suive la main, donne-lui les memes cles de mouvement que le bras, ou anime-la separement.
- **Animations usuelles** : `Idle` (respiration : le torse monte et descend de quelques centimetres, boucle de 2 s), `Walk` (jambes et bras en opposition de phase, 1 s, boucle), `Attack` (le bras arme monte puis frappe, 0,6 s). Premiere et derniere cle identiques pour une boucle.
- Verifie les planches de rendu : les bras ne traversent pas le corps, les pieds ne flottent pas.

Exemple de marche (apres avoir construit et nomme `LegL`, `LegR`, `ArmL`, `ArmR` avec pivot aux hanches et epaules) :

```python
walk = animation('Walk', fps=24, interpolation='LINEAR')
for frame, a in ((1, 25), (13, -25), (25, 25)):   # 1 s en boucle
    walk.key(LegL, frame, rotation=(a, 0, 0)); walk.key(LegR, frame, rotation=(-a, 0, 0))
    walk.key(ArmL, frame, rotation=(-a, 0, 0)); walk.key(ArmR, frame, rotation=(a, 0, 0))
```

## 3. Montrer le modele

Quand le modele te convient, termine ta reponse par un bloc `rpm-model` (apres ton texte, jamais dans un autre bloc de code) :

````
```rpm-model
{"file": "_models/epee-acier.glb", "title": "Epee en acier"}
```
````

- `file` : toujours `_models/<name>.glb` (le `name` donne a `model_build`).
- Le modele est alors **ajoute a la bibliotheque de modeles de l'utilisateur** et affiche en 3D dans le chat (il peut le tourner et zoomer).
- 6 blocs au plus par reponse. Montre le **meilleur** modele obtenu, pas chaque essai.
- Dis en une phrase ce que tu as construit (triangles, dimensions, choix de style) et propose une variante ou un ajustement.

## 4. Ce que tu ne fais pas

- Pas de textures peintes, ni de squelette (os) ni de deformation de maillage : les animations sont des mouvements de pieces (c'est suffisant pour un personnage fait de pieces articulees : voir 2 ter).
- Tu peux **toujours** animer un modele : ne dis jamais que tu ne peux pas le faire. Le rigging Motor6D et les animations Roblox se font ensuite dans Roblox a partir de tes pieces nommees.
- Pas d'import de modeles existants : tu construis a partir de primitives.
- Pas de publication sur Roblox : l'utilisateur gere cela depuis sa bibliotheque.
