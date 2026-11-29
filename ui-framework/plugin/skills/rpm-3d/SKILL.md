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

## 2 bis. Squelette et animations (un modele = un maillage + des animations)

Un modele, c'est **deux choses** : un **maillage** (rigge ou non) et des **animations**, chacune dans son **propre fichier**. On peut donc commander une nouvelle animation sur un modele existant sans refaire ni reimporter le maillage dans Roblox.

**Le squelette se construit tout seul** a partir de tes pieces : chaque **piece** (maillage, ou `bpy.ops.object.empty_add()` pour une articulation sans forme) devient **un os du meme nom**, place a son **pivot** (l'origine de l'objet) et **parente comme l'objet** (`piece.parent = torse`). Les maillages sont fusionnes en un seul maillage skinne (une piece = un os). Un os `Root` coiffe le tout. Il est construit des qu'il y a une animation ; appelle `rig()` (fournie, sans import) pour l'avoir **sans animation** (un modele a animer plus tard).

```python
rig()                                                          # facultatif quand il y a deja une animation

tourne = animation('Tourne', fps=24, interpolation='LINEAR')   # nom, images/seconde, interpolation (BEZIER, LINEAR, CONSTANT)
tourne.key(pale, 1,  rotation=(0, 0, 0))                       # piece, numero d'image, puis rotation en DEGRES et/ou location (decalage)
tourne.key(pale, 25, rotation=(0, 180, 0))
tourne.key(pale, 49, rotation=(0, 360, 0))                     # 48 images a 24/s = 2 secondes
```

- **Une animation par mouvement**, avec un **nom clair** (Idle, Marche, Ouvre, Attaque...) : l'utilisateur les choisit et les joue dans la visionneuse. 12 animations et 60 secondes au plus. Chaque animation **commence a sa premiere cle** et devient un fichier a part.
- `rotation=(x, y, z)` en **degres**, autour du **pivot** de la piece, dans les axes du monde (comme sur l'objet). `location=(x, y, z)` est un **decalage depuis la position de repos** (pas une position absolue). **Pas d'echelle** : Roblox n'anime pas l'echelle d'un os.
- Une cle donne l'etat de la piece a cet instant ; les valeurs non precisees gardent la pose de repos. Une meme animation peut animer **plusieurs pieces**. Pour une boucle, la derniere cle reprend la pose de la premiere.
- Place l'**origine** (pivot) de chaque piece mobile la ou elle doit tourner (charniere, epaule, axe) : `bpy.context.scene.cursor.location = ...` puis, l'objet selectionne, `bpy.ops.object.origin_set(type='ORIGIN_CURSOR')`.
- **Noms de pieces** : lettres, chiffres et `_` (`ArmR`, pas `Bras droit`). Ils deviennent les noms des os et ne doivent plus changer d'une version a l'autre (les animations en dependent). 60 pieces au plus : fusionne les petits morceaux.
- `model_build` te renvoie, pour les quatre premieres animations, une **planche de 4 instants** (de gauche a droite) : verifie que le mouvement est le bon et ne traverse pas le modele. Le rendu statique garde la pose de repos.

## 2 ter. Personnages et creatures

Pour un personnage, un monstre, un animal : **ne fais pas un seul bloc**. Construis des **pieces separees et nommees**, avec le **pivot a l'articulation**.

- **Noms** : `Head`, `Torso`, `Hips`, `ArmL`, `ArmR`, `LegL`, `LegR`, plus les extras (`Sword`, `Crown`, `Tail`, `EarL`...).
- **Hierarchie** : un bras est enfant du torse, une main enfant du bras, la tete enfant du torse (`piece.parent = parent`) : quand le torse bouge, tout ce qui en depend suit. Cree d'abord le parent.
- **Accessoires** : une epee ou une couronne est une piece **a part** (`Sword`, `Crown`), enfant de la main ou de la tete, pas fusionnee au corps.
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
- Le modele est alors envoye au Host et affiche en 3D dans le chat ; l'utilisateur le **valide** pour l'ajouter a sa bibliotheque de modeles.
- 6 blocs au plus par reponse. Montre le **meilleur** modele obtenu, pas chaque essai.
- Dis en une phrase ce que tu as construit (triangles, dimensions, squelette, animations) et propose une variante ou un ajustement.

## 4. Ajouter une animation a un modele existant

L'utilisateur a deja un modele (peut-etre deja importe sur Roblox) et en veut **une animation de plus** :

1. `model_search` (mots-cles) trouve le modele ; `model_get(id)` te rend **son script Blender**, ses os et l'etat de ses animations.
2. `model_build` avec **ce script complete** de la nouvelle `animation(...)`, en reprenant le **`name`** indique par `model_get`. Ne change ni les pieces ni leurs noms (le squelette doit rester identique). Les animations deja importees sur Roblox sont conservees telles quelles.
3. Verifie la planche de la nouvelle animation, puis montre le modele avec un bloc `rpm-model` (meme `file`).
4. Si l'utilisateur veut aussi l'importer : `model_publish` avec `mesh: false` et `animations: ["Nouvelle"]` — le maillage n'est pas reimporte.

## 5. Importer sur Roblox (`model_publish`)

Tu peux importer toi-meme, des que l'utilisateur le demande ou que ton travail en a besoin (« fais-moi une map avec ce modele », « importe-le »). Chaque piece a son propre identifiant Roblox :

- Le **maillage** (avec son squelette s'il est rigge) est un asset **Model** ; chaque **animation** est un asset **Animation**. `model_publish({name: "robot", mesh: true, animations: ["*"]})` importe tout ; `animations: ["Wave"]` une seule.
- Tu recois des references `rbxassetid://<id>`. Dans le code du jeu : le maillage se charge avec `InsertService:LoadAsset(id)` (un Model avec son rig) ; une animation se joue ainsi : `local anim = Instance.new("Animation"); anim.AnimationId = "rbxassetid://<id>"; animator:LoadAnimation(anim):Play()` (l'`Animator` est dans l'`AnimationController` du modele).
- Un maillage ou une animation **deja importe n'est jamais renvoye**. Si Roblox examine encore le fichier (moderation) ou si l'utilisateur doit confirmer l'import (reglage de la bibliotheque), **dis-le clairement** : ne pretends pas que c'est fait.
- L'import se fait sur le compte et le groupe du **projet** de ce chat ; sans compte Roblox lie, l'outil te l'explique : transmets-le a l'utilisateur.

## 6. Ce que tu ne fais pas

- Pas de textures peintes, ni de deformation fine de maillage (un os = une piece rigide : c'est suffisant pour un personnage fait de pieces articulees). Pas d'animation d'echelle.
- Tu peux **toujours** animer un modele : ne dis jamais que tu ne peux pas le faire.
- Pas d'import de modeles existants : tu construis a partir de primitives.
- Pas d'import sur Roblox sans que l'utilisateur l'ait demande, ou que ton travail en ait besoin.
