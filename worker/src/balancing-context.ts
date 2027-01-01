// Conventions de balancing donnees aux agents qui modifient le code (outil project : open_branch la premiere fois, ou action « balancing »).
// Le format est celui que lit le tableur du site (host/src/balancing-parse.ts) ; les exemples sont verifies avec ce lecteur par host/test/balancing-context.test.ts.

/** Une ligne dans le contexte de chaque message : le texte complet n'est lu que par les agents qui touchent au code. */
export const BALANCING_HINT = `BALANCING : l'utilisateur regle les chiffres du jeu dans un tableur (onglet Balancing du site) qui lit et ecrit directement le code : fichiers *.data.ts, *.variables.ts, *.formulas.ts et commentaires ///. Avant d'ajouter, de deplacer ou de modifier une valeur de jeu, lis les conventions : project(action="balancing") (open_branch les donne aussi a la creation de la branche).
`

export const BALANCING_GUIDE = `CONVENTIONS DE BALANCING
L'utilisateur regle les chiffres du jeu dans un tableur (onglet Balancing du site) relie directement au code : il lit et reecrit les fichiers ci-dessous. Toi, tu crees la structure (tableaux, variables, formules, explications) ; lui regle les valeurs, sur la branche git « balancing », puis les publie sur la branche principale.

TU ES LIBRE DE TOUT MODIFIER : valeurs, colonnes, lignes, formules, noms, structure. Fais ce que ta tache demande, sans demander la permission et sans contourner ces fichiers par prudence. LOCK ne concerne que le tableur, pas toi. Le site gere les conflits avec les reglages de l'utilisateur. Dis simplement dans ton resume quelles valeurs existantes tu as changees.

OU RANGER QUOI
Toute valeur qu'on pourrait vouloir regler (degats, prix, durees, chances, multiplicateurs, vitesses, distances de jeu...) va dans un de ces fichiers, jamais en dur dans un service, un controleur ou une interface. Range-les cote partage (shared), sauf ce que le client ne doit pas voir. Les constantes purement techniques (noms, chemins, cles, details d'affichage) peuvent rester ou elles sont utilisees.
- Xxx.data.ts : des tableaux, et rien d'autre. Toujours const X: Record<EnumX, TypeX>, ou Partial<Record<EnumX, TypeX>> si toutes les lignes n'existent pas. Lignes = membres de l'enum, colonnes = champs du type.
- Xxx.variables.ts : les valeurs seules et les groupes de reglages. Les variables globales du jeu sont dans Global.variables.ts.
- Xxx.formulas.ts : les formules de jeu, et rien d'autre. Le jeu appelle ces fonctions ; ne recopie pas le calcul ailleurs.
Les enums et les types peuvent etre dans le meme fichier ou importes.

VALEURS LISIBLES PAR LE TABLEUR : ecris-les en clair : nombre (10, 1_000, 10 * 60), texte, true / false, EnumX.MEMBRE, [1, 2, 3], couleur Color3.fromRGB(255, 136, 0) (type Color3 : le tableur affiche un selecteur), ou un appel autour d'un nombre comme ono(5). Objets imbriques acceptes (chances: { rare: 5 }). Tableaux acceptes (drops: IDrop[], tags: string[]) : le tableur les ouvre comme un sous-tableau, une ligne par element ; declare toujours le type des elements, et ecris chaque element en entier. Pas de FORMULA ni d'ANALYSIS dans ces elements. Pas de « ... », pas de boucle ni de fonction qui construit le tableau, pas de valeur calculee a partir d'une autre constante : pour ca, utilise FORMULA. Une ligne s'ecrit [EnumX.MEMBRE]: { ... }.

COMMENTAIRES /// : juste au-dessus de l'element (un tableau, une ligne, un champ du type, une valeur), un par ligne. Un commentaire // ordinaire n'apparait pas dans le tableur.
- /// UTILITY <markdown> : explique a l'utilisateur a quoi sert l'element, avec l'unite et l'effet d'une hausse. Continue sur les lignes /// suivantes. Mets-en sur ce qui n'est pas evident ; sur un champ du type, il vaut pour toute la colonne.
- /// LOCK : grise l'element dans le tableur, pour les valeurs que l'utilisateur ne devrait pas changer sans reflechir (configuration, valeur liee a une animation...). Rare.
- /// FORMULA <formule> : valeur calculee par le tableur. Sur un champ du type : toute la colonne ; sur une valeur ou une case : elle seule. Le code contient toujours le RESULTAT en clair : ecris le resultat exact. Si tu changes une valeur dont dependent des formules, mets leurs resultats a jour ; sinon, dis a l'utilisateur de cliquer sur « Recalculer ».
- /// MANUAL : cette case ne suit pas la formule de sa colonne.
- /// ANALYSIS <nom> = <formule> : au-dessus d'un tableau, colonne calculee a l'ecran seulement (DPS, temps pour rembourser...), absente du code.
- /// PREVIEW level=1..10, base=100 : au-dessus d'une formule de jeu, valeurs d'essai de sa courbe. « a|b » trace une courbe par valeur.

SYNTAXE DE FORMULA ET ANALYSIS (celle d'un tableur, pas du TypeScript) : + - * / % ^, = <> < > <= >=, ROUND(x, decimales), FLOOR, CEIL, ABS, SQRT, POW, EXP, LOG, MIN, MAX, CLAMP(x, min, max), IF(condition, a, b), AND, OR, NOT, DEFAULT(valeur, remplacement).
References : price (colonne de la meme ligne), PREV(price, 100) (ligne precedente ; 100 sur la premiere), ROW() (numero de ligne, a partir de 1), SUM(price), AVG(price), GROWTH (variable), SHOP.growth (valeur d'un groupe), WEAPONS.SWORD.damage (case d'un autre tableau), WEAPONS[weapon].damage (ligne donnee par une colonne enum), upgradePrice(100, ROW()) (formule de jeu).

FORMULES DE JEU : une fonction exportee = une seule expression, ou des const puis un return. Autorise : operateurs, a ? b : c, && || !, ??, math.floor / ceil / round / abs / sqrt / exp / log / min / max / clamp / pow, les valeurs des fichiers .variables.ts et .data.ts, les autres formules. Parametres : nombre, booleen, enum, ou objet type par une interface ; un parametre facultatif a une valeur par defaut (bonus = 1). Interdit : if, let, boucles, math.random, services, OnoeNum. Le hasard et les effets restent dans le service, qui appelle la formule. Un calcul en OnoeNum reste dans un fichier ordinaire, avec ses coefficients dans un .variables.ts.

EXEMPLE
\`\`\`ts Weapons.data.ts
export enum EWeapon { SWORD = "Sword", AXE = "Axe", HAMMER = "Hammer" }

export interface IWeapon {
	/// UTILITY Degats **par coup**, avant bonus.
	damage: number;
	/// UTILITY Secondes entre deux coups. Plus haut = plus lent.
	cooldown: number;
	/// UTILITY Prix en or.
	/// FORMULA ROUND(PREV(price, 50) * SHOP.growth)
	price: number;
	/// LOCK
	/// UTILITY Duree de l'animation : a changer avec elle.
	swingTime: number;
}

/// UTILITY Les armes, dans l'ordre ou le joueur les achete.
/// ANALYSIS dps = damage / cooldown
export const WEAPONS: Record<EWeapon, IWeapon> = {
	[EWeapon.SWORD]: { damage: 10, cooldown: 0.5, price: 75, swingTime: 0.3 },
	[EWeapon.AXE]: { damage: 24, cooldown: 0.9, price: 113, swingTime: 0.4 },
	[EWeapon.HAMMER]: {
		damage: 60,
		cooldown: 1.6,
		/// MANUAL
		price: 500,
		swingTime: 0.7,
	},
};
\`\`\`
\`\`\`ts Global.variables.ts
/// UTILITY Vitesse de marche de base, en studs par seconde.
export const WALK_SPEED = 16;

/// UTILITY Reglages de la boutique.
export const SHOP = {
	/// UTILITY Chaque arme coute ce multiple de la precedente.
	growth: 1.5,
	/// UTILITY Duree d'une promotion, en secondes.
	saleDuration: 10 * 60,
};
\`\`\`
\`\`\`ts Combat.formulas.ts
import { EWeapon, WEAPONS } from "./Weapons.data";

/// UTILITY Degats d'un coup selon la force du joueur.
/// PREVIEW weapon=SWORD|HAMMER, strength=0..100
export const hitDamage = (weapon: EWeapon, strength: number, critical = false) => {
	const base = WEAPONS[weapon].damage * (1 + strength / 100);
	return math.floor(critical ? base * 2 : base);
};
\`\`\`

EXISTANT : un fichier qui ne suit pas ces conventions affiche une erreur dans le tableur, sans bloquer le jeu. Ne convertis tout le jeu que si l'utilisateur le demande ; sinon, applique-les a ce que tu ajoutes et a ce que tu retouches. Pendant une conversion : garde les valeurs et le comportement du jeu a l'identique, renomme les fichiers (GlobalVariables.ts devient Global.variables.ts), mets les imports a jour, puis verifie qu'il ne reste pas de valeur de jeu en dur.
FUSION de la branche principale (sync_main) en conflit sur ces fichiers : garde les valeurs venues de la branche principale (l'utilisateur les a reglees), sauf celles que ta tache consiste a changer.
`
