// Axes de variete de l'atelier de visuels (voir art.ts) : chaque brief choisit UNE valeur par axe, prise dans ces listes. Comme ce sont des listes fermees, le Worker
// compte les repetitions et renvoie a l'agent un plan trop uniforme (worker/src/art-variety.ts) : la variete est verifiee, pas seulement demandee.
//   label : affiche sur le site ; hint : explique a l'agent ; share : part maximale des images d'un lot qui peuvent avoir la meme valeur.
export interface Axis { id: string; label: string; share: number; values: { id: string; label: string; hint: string }[] }

const v = (id: string, label: string, hint: string) => ({ id, label, hint })

export const AXES: Axis[] = [
  { id: 'composition', label: 'Arrangement', share: 0.14, values: [
    v('hero-closeup', 'Heros en gros plan', 'one character fills the frame, strong expression'),
    v('before-after', 'Avant / apres', 'split image: weak start on one side, powerful result on the other'),
    v('versus', 'Face a face', 'two opponents facing each other, tension in the middle'),
    v('giant-vs-tiny', 'Geant contre petit', 'extreme scale contrast between two elements'),
    v('chase', 'Poursuite', 'someone runs from, or after, something; strong direction'),
    v('reward-pile', 'Montagne de recompenses', 'overflowing pile of the loot, currency or items of the game'),
    v('collection', 'Collection', 'several variants of one thing lined up or fanned out, from common to legendary'),
    v('world-vista', 'Panorama', 'the world is the subject, characters small or absent'),
    v('action-freeze', 'Action figee', 'the climax frozen at its most dynamic instant, debris flying'),
    v('object-showcase', 'Objet en vitrine', 'a single iconic object, no character, lit like a product shot'),
    v('choice', 'Dilemme', 'two or three options side by side, the viewer wonders which one to pick'),
    v('pov', 'Vue subjective', 'first-person view, hands or tool visible in the foreground'),
    v('reaction', 'Reaction', 'a face reacting strongly to something partly out of frame'),
    v('path', 'Progression', 'stairs, road or levels leading from small to huge'),
    v('group', 'Equipe', 'friends or a whole squad acting together'),
    v('base-overview', 'Base vue de haut', 'a base, shop or plot seen as a diorama, everything visible'),
  ] },
  { id: 'camera', label: 'Cadrage', share: 0.34, values: [
    v('front', 'De face', 'eye level, frontal'), v('three-quarter', 'Trois quarts', 'classic 3/4 view'), v('low-angle', 'Contre-plongee', 'from below, subject looks huge'),
    v('high-angle', 'Plongee', 'from above, looking down'), v('top-down', 'Vue du dessus', 'vertical or isometric'), v('side', 'De profil', 'side view, platformer-like'),
    v('macro', 'Tres gros plan', 'extreme close-up on a detail'), v('wide', 'Grand angle', 'very wide lens, exaggerated perspective'), v('tilted', 'Penchee', 'dutch tilt, unstable horizon'),
  ] },
  { id: 'palette', label: 'Couleurs', share: 0.24, values: [
    v('warm', 'Chaudes', 'orange, red, yellow'), v('cool', 'Froides', 'blue, cyan, teal'), v('neon', 'Neon sur sombre', 'glowing colors on a dark scene'), v('candy', 'Bonbon', 'pink, mint, lilac pastels'),
    v('gold', 'Or', 'gold and deep contrast, luxury'), v('toxic', 'Vert toxique', 'acid green accents'), v('blue-orange', 'Bleu / orange', 'strong complementary contrast'), v('purple', 'Violet magique', 'purple and magenta glow'),
    v('primary', 'Primaires vives', 'saturated toy-like red, blue, yellow'), v('natural', 'Naturelles', 'greens, browns, daylight'), v('icy', 'Glacees', 'white, pale blue'), v('one-accent', 'Un seul accent', 'almost monochrome scene with one bright accent color'),
  ] },
  { id: 'setting', label: 'Decor', share: 0.28, values: [
    v('plain', 'Fond uni', 'flat or soft gradient, nothing else'), v('burst', 'Rayons', 'radial rays or speed lines'), v('game-world', 'Monde du jeu', 'a recognizable place of the game'), v('interior', 'Interieur', 'room, shop, cave, lab'),
    v('sky', 'Ciel', 'clouds, heights, floating'), v('dark', 'Obscurite', 'darkness with one light source'), v('water', 'Eau', 'on, in or under water'), v('city', 'Ville', 'streets, rooftops'),
    v('nature', 'Nature', 'forest, desert, mountains'), v('arena', 'Arene', 'arena, stage, podium'), v('space', 'Espace', 'space, planets, void'), v('abstract', 'Abstrait', 'shapes, particles, energy'),
  ] },
  { id: 'mood', label: 'Emotion', share: 0.28, values: [
    v('joy', 'Joie', 'pure fun'), v('awe', 'Emerveillement', 'wow, grandeur'), v('greed', 'Envie', 'I want that'), v('fear', 'Peur', 'danger, horror'), v('tension', 'Tension', 'about to happen'), v('rage', 'Rage', 'aggressive energy'),
    v('pride', 'Fierte', 'winner, status'), v('curiosity', 'Curiosite', 'what is this?'), v('cute', 'Mignon', 'adorable'), v('chaos', 'Chaos', 'everything goes wrong, funny'), v('calm', 'Calme', 'cozy'),
  ] },
  { id: 'render', label: 'Rendu', share: 0.4, values: [
    v('roblox-3d', '3D Roblox', 'clean 3D render with blocky avatars'), v('cinematic', '3D cinema', 'cinematic 3D lighting, depth of field'), v('glossy', '3D brillante', 'glossy mobile-game 3D'), v('clay', 'Pate a modeler', 'soft clay / toy look'),
    v('outline', 'Cartoon a contours', 'thick dark outlines, flat shading'), v('anime', 'Anime', 'cel shading, anime energy'), v('painted', 'Peinture', 'digital painting'), v('low-poly', 'Low poly', 'faceted low-poly'), v('flat', 'Graphique plat', 'vector, bold shapes'), v('comic', 'BD', 'comic halftones, panels'),
  ] },
  { id: 'people', label: 'Personnages', share: 0.6, values: [
    v('none', 'Aucun', 'no character at all'), v('solo', 'Un seul', 'exactly one'), v('duo', 'Deux', 'exactly two'), v('many', 'Plusieurs', 'three or more'),
  ] },
  { id: 'text', label: 'Texte', share: 0.6, values: [
    v('none', 'Sans texte', 'no lettering at all'), v('word', 'Un mot', 'one big word'), v('hook', 'Accroche', 'two to four words'), v('number', 'Chiffre', 'a number: +1, x100, LVL 999'), v('marks', 'Fleche ou cercle', 'arrow or circle pointing at something, no words'),
  ] },
]

/** Parts maximales des axes libres (ce que l'agent nomme lui-meme). `element` : un meme element du jeu (un boss, une arme), meme a l'arriere-plan ou sous un autre sujet. */
export const FREE_SHARES = { subject: 0.12, fantasy: 0.5, pattern: 0.34, element: 0.25 }

export const axisLabel = (axis: string, value: string) => AXES.find((a) => a.id === axis)?.values.find((x) => x.id === value)?.label ?? value
