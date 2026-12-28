---
name: rpm-3d
description: Creer un modele 3D (objet, arme, decor, personnage) avec Blender ou Sculta, ou a partir d'une image avec Meshy, le rigger et l'animer, VERIFIER son rendu, puis le MONTRER a l'utilisateur dans le chat et l'ajouter a sa bibliotheque de modeles. A utiliser des que l'utilisateur demande un modele 3D, un mesh, un objet 3D, une arme, un prop, un decor en 3D, Meshy, un rig ou une animation.
---

# Creer et montrer un modele 3D

L'utilisateur ne voit PAS ton script : il voit le modele que tu **montres**. Toi, tu **vois** ce que tu construis : l'outil `model_build` te renvoie trois rendus. Travaille en boucle : script → rendu → regard critique → correction → montrer.

## 0. Quel logiciel : Blender ou Sculta ?

`model_build` a un parametre `software` (`"blender"` ou `"sculta"`) :

- L'utilisateur **nomme** un logiciel : utilise celui-la (`software="sculta"` ou `software="blender"`).
- Il n'en nomme **pas** : utilise son **logiciel par defaut** (reglage « Default 3D software », rappele dans le contexte et la description de l'outil) et ne passe pas `software`.
- **Squelette, animation, texture, fichier `.blend`, maillage Meshy** : toujours `software="blender"`, Sculta ne sait pas le faire.
- **Modifier un modele existant** : garde le logiciel de son script (`model_get` l'indique).
- Le logiciel n'est pas installe sur le Worker : l'outil le dit ; ne change jamais de logiciel sans le dire a l'utilisateur.

Les sections 1 (langage), 2, 2 bis, 2 ter, 7 et 8 decrivent Blender ; la section 1 bis decrit Sculta. La boucle de travail et la section 3 valent pour les deux.

## 1. L'outil `model_build(name, script, software?, title?, description?, tags?, base?)`

- `script` : du Python Blender (`bpy`), ou du Sculta-Pipe avec Sculta (section 1 bis), qui construit le modele dans une **scene vide**. Ne cree ni camera, ni lumiere : le rendu s'en occupe.
- `name` : identifiant court (minuscules, chiffres, tirets : `epee-acier`). Le meme `name` fait une **nouvelle version** du meme modele (section 1 ter).
- `changes` : pour une modification, ce qui change en une phrase (affichee dans l'historique). `separate: true` : modele distinct ou fichier intermediaire.
- Il te renvoie : nombre d'objets / triangles / sommets, dimensions, et **trois images** (3/4, face, cote). **Regarde-les vraiment** : proportions, symetrie, parties manquantes ou flottantes, echelle relative, couleurs.
- 8 constructions par reponse au plus. Une erreur de script te renvoie la ligne et l'exception : corrige et recommence.

### Ce que le script peut faire (et ne peut pas)

Le script est **analyse avant d'etre execute**. Autorise : `import bpy, bmesh, mathutils, math, random, colorsys, itertools, functools, collections, numpy`, les primitives (`bpy.ops.mesh.primitive_cube_add`, `..._uv_sphere_add`, `..._cylinder_add`, `..._cone_add`, `..._torus_add`...), les transformations (`bpy.ops.transform.*`, `scale`, `location`, `rotation_euler`), les modificateurs (`bevel`, `mirror`, `array`, `subsurf`, `solidify`), `bmesh`, les materiaux simples (`bpy.data.materials.new`, `diffuse_color`).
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

## 1 bis. Ecrire un script Sculta

Une ligne = une piece nommee : `nom = primitive | operation | operation`. La liste des primitives et operations est dans la description de `model_build`. Meme repere que Blender : Z vers le haut, l'avant regarde vers -Y.

```text
_garde = box(0.5, 0.08, 0.08)                      # _ : piece auxiliaire, non exportee
Lame = box(0.10, 0.03, 1.0, z0=0.04) | bevel(vertical, 0.01) | mat("acier", color=(0.62, 0.66, 0.72), metallic=0.6)
Garde = _garde | bevel(all, 0.015) | mat("laiton", color=(0.7, 0.55, 0.2))
Manche = cyl(0.04, 0.3, segs=8, at=(0, 0, -0.19)) | mat("bois", color=(0.35, 0.22, 0.12))
Rivets = sphere(0.012, segs=8, rings=4, at=[(0, -0.04, -0.1 - i * 0.08) for i in range(3)])
```

- **Toutes les pieces nommees** sont exportees, en objets separes. Nomme-les clairement ; donne un `mat(...)` a chacune.
- Chaque piece doit etre un **volume ferme** : une piece ouverte ou un `cut` qui enleve tout est une erreur, avec la ligne en cause.
- Garde peu de triangles : `segs=8` a `16` sur les ronds, `decimate(ratio=0.5)` si besoin.
- Pas d'import de fichier, sauf `base` (un `.glb` sans squelette) : `load("base.glb")` (une piece) ou `load_scene("base.glb")` (pieces separees).
- **Animer un modele fait dans Sculta** : place le pivot de chaque piece mobile a son articulation (`| pivot((x, y, z))`, en dernier), construis-le, puis `model_build` avec `software="blender"`, le **meme `name`** et, si tu l'as deja montre, `base="_versions/<name>.glb"` (sinon construis d'abord la forme sous `<name>-base` avec `separate: true`, puis `base="_models/<name>-base.glb"`) : chaque piece est un objet du meme nom (`bpy.data.objects["ArmL"]`), a parenter et animer comme en section 2 bis. Pour un personnage a animer sans logiciel impose, fais-le directement dans Blender.

## 1 ter. Modifier un modele existant : une nouvelle VERSION, jamais un nouveau modele

L'utilisateur demande une retouche (« allonge le socle », « change la couleur », « ajoute une animation », « corrige le bras ») : il veut **le meme modele**, avec ce changement et **rien d'autre**. Un modele refait de memoire est different partout, et encombre sa bibliotheque d'un doublon.

1. **Retrouve le script actuel**. Modele de ce chat : `_versions/<name>.py` ou `.sculta` (la derniere version montree). Modele d'un autre chat ou de la bibliotheque : `model_search`, puis `model_get(id)`.
2. **Modifie ce script** : ne change que les lignes concernees. N'en ecris pas un nouveau.
3. `model_build` avec le **meme `name`** (celui du chat, ou celui que donne `model_get`) et `changes`. Pas de `-v2`, `-anime`, `-color` : l'outil refuse un nom qui ferait un doublon.
4. **Compare** : l'outil ajoute aux rendus l'image de la version actuelle. Tout ce qui n'etait pas demande doit etre identique.
5. Montre-le avec un bloc `rpm-model`. L'historique est garde : l'utilisateur peut revoir et restaurer une ancienne version, et `model_get` avec l'id d'une ancienne version te rend son script et son fichier.

- **Partir du maillage** plutot que du script (modele sans script, texture, rig) : `base="_versions/<name>.glb"`. Ce fichier ne bouge pas pendant tes essais, contrairement a `_models/<name>.glb`. `_versions/<name>.base.glb` est le maillage dont le script actuel est parti.
- **Modele en deux temps** (forme dans Sculta, animations dans Blender) : son script finit par une section `# === ORIGINE` : le script de la forme, en commentaires. Pour changer la forme : reconstruis-la sous un nom intermediaire (`<name>-base`, `separate: true`, sans la montrer), puis relance le script principal avec `name="<name>"` et `base="_models/<name>-base.glb"`.
- **`separate: true`** : seulement si l'utilisateur veut un modele de plus (« fais-en un autre, en or ») ou pour un fichier intermediaire.
- Un maillage modifie et deja importe sur Roblox doit etre **reimporte** : il recoit une nouvelle reference, a remplacer dans le jeu. Les animations inchangees gardent la leur.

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

1. `model_search` (mots-cles) trouve le modele ; `model_get(id)` te rend **son script** (et le logiciel, Blender ou Sculta, a repasser dans `software`), ses os et l'etat de ses animations.
2. `model_build` avec **ce script complete** de la nouvelle `animation(...)`, en reprenant le **`name`** indique par `model_get`. Garde les pieces existantes, leurs noms et leurs parents ; ajouter une piece est permis. Les animations deja importees sur Roblox sont conservees telles quelles.
3. Verifie la planche de la nouvelle animation, puis montre le modele avec un bloc `rpm-model` (meme `file`).
4. Si l'utilisateur veut aussi l'importer : `model_publish` avec `mesh: false` et `animations: ["Nouvelle"]` — le maillage n'est pas reimporte.

## 5. Importer sur Roblox (`model_publish`)

Tu peux importer toi-meme, des que l'utilisateur le demande ou que ton travail en a besoin (« fais-moi une map avec ce modele », « importe-le »). Chaque piece a son propre identifiant Roblox :

- Le **maillage** (avec son squelette s'il est rigge) est un asset **Model** ; chaque **animation** est un asset **Animation**. `model_publish({name: "robot", mesh: true, animations: ["*"]})` importe tout ; `animations: ["Wave"]` une seule.
- Tu recois des references `rbxassetid://<id>`. Dans le code du jeu : le maillage se charge avec `InsertService:LoadAsset(id)` (un Model avec son rig) ; une animation se joue ainsi : `local anim = Instance.new("Animation"); anim.AnimationId = "rbxassetid://<id>"; animator:LoadAnimation(anim):Play()` (l'`Animator` est dans l'`AnimationController` du modele).
- Un maillage ou une animation **deja importe n'est jamais renvoye**. Si Roblox examine encore le fichier (moderation) ou si l'utilisateur doit confirmer l'import (reglage de la bibliotheque), **dis-le clairement** : ne pretends pas que c'est fait.
- L'import se fait sur le compte et le groupe du **projet** de ce chat ; sans compte Roblox lie, l'outil te l'explique : transmets-le a l'utilisateur.

## 6. Modele genere par Meshy (a partir d'une image du chat)

Meshy transforme une image en maillage 3D. Ses **credits coutent cher** : chaque etape est decidee par l'utilisateur.

1. **Image** : une image de ce chat : fichier joint par l'utilisateur (son id est donne avec le fichier), image de sa bibliotheque jointe, ou image generee (`image_reference`). Si l'utilisateur te **demande explicitement** un modele Meshy a partir d'une image, c'est sa validation : lance `meshy_generate` sans lui demander de valider l'image. Sans image, propose d'en generer une (personnage ou objet entier, fond uni ; pour un personnage : de face, bras legerement ecartes).
2. **Maillage detaille** : `meshy_generate(image_id, name, pose?)`, sans texture et **sans limite de triangles** (le plus de details possible : souvent des centaines de milliers). `pose: "a-pose"` (ou `"t-pose"`) pour un personnage a rigger. L'outil attend la fin (1 a 5 min), importe le maillage (`_models/<name>.glb`, brut : `_meshy/<name>.glb`, pas de FBX a ce stade) et te montre trois rendus.
3. **Validation 1** : montre-le avec un bloc `rpm-model` ; l'utilisateur clique **« Valider ce maillage »** dans la fenetre du modele.
4. **Texture** : `meshy_texture(name)` (meme name) seulement apres cette validation (l'outil refuse sinon). Le style vient de l'image d'origine (`prompt` pour le remplacer).
5. **Validation 2** : montre le modele texture ; l'utilisateur clique **« Valider ce modele texture »**.
6. **Reduction** : `meshy_reduce(name, polycount?)` : remesh Meshy vers `polycount` triangles (1000 a 20000, limite de Roblox ; 10000 par defaut ; decor 2000-10000, personnage 5000-15000). C'est le **modele final**, avec son FBX : montre-le. Si l'outil signale que la texture a ete perdue, propose de reduire dans Blender a la place (`model_build` avec `base="_meshy/<name>.texture.glb"` et un modificateur Decimate, qui garde UV et texture).
7. **Ne retouche pas** le modele entre les etapes : Meshy repart de ses propres fichiers ; un modele intermediaire retouche dans Blender sort des etapes Meshy.
8. **Rig, animations, variantes de couleur** : toi-meme, dans Blender, sans credits, sur le modele final (sections 7 et 8).
- Si Meshy n'est pas configure (pas de cle), manque de credits ou refuse : **ne reessaie pas**, dis-le en une phrase et propose `model_build`.
- Si l'outil dit que la generation tourne encore, rappelle-le avec `task` : n'en relance jamais une deuxieme.

## 7. Rigger et animer un maillage d'une seule piece (Meshy)

Un maillage organique ne se decoupe pas en pieces : tu crees **une armature** dont les os deforment le maillage (poids calcules par Blender). `model_build(name, base="_models/<name>.glb", script=...)` importe le maillage avant ton script (`base_mesh`).

1. **Mesure d'abord** : boite englobante et coupes du maillage (`base_mesh.matrix_world @ v.co` pour chaque sommet) : hauteur du bassin, des epaules, du cou, largeur des epaules, position des mains et des pieds. Place les os **d'apres ces mesures**, au centre des membres, pas a l'oeil.
2. **Armature** : `bpy.data.armatures.new`, objet lie a la scene, mode EDIT, `edit_bones.new(...)` avec `head`, `tail`, `parent` (et `use_connect` le long d'un membre). Noms clairs ; pour un humanoide, de preference ceux du R15 de Roblox : `LowerTorso` (bassin, racine), `UpperTorso`, `Head`, `LeftUpperArm`, `LeftLowerArm`, `LeftHand`, `RightUpperArm`..., `LeftUpperLeg`, `LeftLowerLeg`, `LeftFoot`, `RightUpperLeg`... Le genou et le coude legerement plies vers l'avant/l'arriere aident le calcul.
3. **Poids** : maillage puis armature selectionnes, armature active, `bpy.ops.object.parent_set(type='ARMATURE_AUTO')`. Le rapport signale les sommets sans poids : corrige les os (trop loin du maillage) ou donne des poids a la main (`vertex_groups[...].add(...)`).
4. **Animations** : `a.key('LeftUpperArm', image, rotation=(x, y, z))` vise l'os **par son nom** ; la rotation est dans les **axes de l'os** (Y = le long de l'os, X = flexion le plus souvent). Verifie les planches : pas de bras qui traverse le corps, pas de deformation en « papier froisse ».
5. Un modele rigge garde **ses os** d'une version a l'autre (memes noms, memes parents) : les animations importees sur Roblox en dependent. Tu peux **ajouter** une piece ; pour en **retirer** une, mets un vide (`empty_add`) du meme nom a sa place.

## 8. Retoucher une texture (variante de couleur, sans credits)

`import numpy as np`, puis pour l'image de la texture (`bpy.data.images`, ou le noeud Image Texture du materiau) : `px = np.empty(w*h*4, np.float32); img.pixels.foreach_get(px)`, modifie, puis `img.pixels.foreach_set(px)`. La version modifiee est exportee (GLB et FBX). Pour changer une zone rouge en verte : passe en teinte/saturation/valeur (vectorise avec numpy), ne decale la **teinte** que des pixels dans la plage du rouge et assez satures, garde la valeur (ombres et plis restent). Si d'autres zones ont la meme couleur, limite-toi aux pixels couverts par les faces de la zone (coordonnees UV de ces faces). Verifie sur les rendus.

**Variante d'un modele de la bibliotheque = une VARIANTE DE TEXTURE, pas un nouveau modele.** L'utilisateur ne veut pas de doublons (meme maillage, autre couleur) dans sa bibliotheque :
1. `model_get(id)` : depose `_library/<slug>.glb` et sa texture `_library/<slug>.texture.png` (regarde-la avec Read).
2. `model_build` avec `base = _library/<slug>.glb`, un **nouveau** `name` et `separate: true` (ex. `<slug>-bleu` ; jamais `<slug>` lui-meme, qui remplacerait le modele) et le script numpy ci-dessus. Ne touche ni au maillage ni aux UV. Regarde les rendus.
3. `model_texture(id, name: "bleu", from: "_models/<slug>-bleu.glb")` : la texture est extraite et ajoutee au modele. Ne montre pas le modele intermediaire avec un bloc `rpm-model` (il entrerait dans la bibliotheque).
4. Dis a l'utilisateur d'ouvrir le modele et de choisir la texture dans la visionneuse. Pour l'importer sur Roblox : `model_publish(id, textures: ["bleu"])` (asset Image, a mettre dans `TextureID` du MeshPart ou `ColorMap` d'une SurfaceAppearance).

Un modele construit dans CE chat et pas encore dans la bibliotheque : tu peux encore en faire une copie a part (`name` different, `separate: true`), mais propose plutot de l'ajouter a la bibliotheque puis d'utiliser les variantes.

## 9. Ce que tu ne fais pas

- Pas d'animation d'echelle.
- Tu peux **toujours** animer un modele : ne dis jamais que tu ne peux pas le faire.
- Pas d'import de fichiers par le script : un maillage existant passe par `base` (modele de l'atelier ou genere par Meshy).
- Pas d'import sur Roblox sans que l'utilisateur l'ait demande, ou que ton travail en ait besoin.
