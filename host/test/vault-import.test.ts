import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createProject } from '../src/projects.ts'
import { LIMITS, findByTitle, listNotes } from '../src/vault.ts'
import { MAX_IMPORT_NOTES, applyImport, firstSentence, planImport } from '../src/vault-import.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

const DOC = `# Mon jeu

## Loop

Les joueurs combattent un boss ensemble. Ensuite le coffre s'ouvre.

## Combo

Chaque coup sur le boss ajoute +1 au combo. Le combo augmente les degats. Voir aussi Strength et Gold.

\`\`\`
Degats = base x combo
\`\`\`

\`\`\`ts
const a = 1
const b = 2
const c = 3
const d = 4
const e = 5
const f = 6
const g = 7
const h = 8
const i = 9
\`\`\`

## Bosses

### Goblin King

Premier boss, stationnaire.

#### Attacks

Coup de massue : attaque de base. Le Goblin King frappe une zone.

### Witch

Une sorcière avec un bâton, boss numero trois.

#### Attacks

Boule de feu : une zone simple.

## Stats

### Strength

Force : les degats infliges au boss.

### Gold

L'or gagne a chaque coup, selon les degats.

## Vide

## Court

abc
`

const none = () => false

test('decoupage : une note par section, titres generiques ou en double prefixes, resume, hierarchie et liens automatiques', () => {
  const plan = planImport(DOC, none)
  const titles = plan.notes.map((n) => n.title)
  assert.deepEqual(titles, ['Loop', 'Combo', 'Goblin King', 'Goblin King : Attacks', 'Witch', 'Witch : Attacks', 'Stats : Strength', 'Gold'], '« Strength » est un titre trop generique : prefixe du titre parent')
  assert.equal(plan.ignored, 5, 'le titre du document, « Bosses » et « Stats » (sans texte), « Vide » et « Court » (3 caracteres)')
  const by = (t: string) => plan.notes.find((n) => n.title === t)!
  // resume : premiere phrase ; texte propre a la section (les sous-sections ont leur propre note)
  assert.equal(by('Loop').summary, 'Les joueurs combattent un boss ensemble.')
  assert.ok(!by('Goblin King').body.includes('Coup de massue'))
  assert.equal(by('Stats : Strength').aliases, 'Strength')
  // formules gardees, long code omis
  assert.match(by('Combo').body, /Degats = base x combo/)
  assert.match(by('Combo').body, /\[bloc de code omis\]/)
  assert.doesNotMatch(by('Combo').body, /const a = 1/)
  assert.equal(plan.omittedCode, 1)
  // hierarchie : « Dans : [[Parent]] » (jamais vers le titre du document), titres generiques : alias = titre d'origine
  assert.match(by('Goblin King : Attacks').body, /^Dans : \[\[Goblin King\]\]\n/)
  assert.equal(by('Goblin King : Attacks').aliases, 'Attacks')
  assert.doesNotMatch(by('Loop').body, /Dans :/)
  assert.doesNotMatch(by('Goblin King').body, /Dans :/, 'le parent « Bosses » n a pas de note : rien a relier')
  // liens automatiques : une mention d'un autre titre, la premiere fois, texte d'origine conserve ; pas vers soi-meme ; « Attacks » est trop courant
  assert.match(by('Combo').body, /Voir aussi \[\[Stats : Strength\|Strength\]\] et \[\[Gold\]\]\./)
  assert.match(by('Loop').body, /boss ensemble/)
  assert.doesNotMatch(by('Goblin King : Attacks').body, /\[\[Goblin King\|/, 'son propre titre n est pas relie')
  assert.equal(plan.linked >= 3, true)
})

test('decoupage : titres uniques, notes existantes ignorees, textes longs coupes en « suite » reliees, limites', () => {
  const para = (i: number) => `Paragraphe ${i} ` + 'mot '.repeat(120)
  const long = `# Doc\n\n## Gros\n\nDebut du gros texte.\n\n${Array.from({ length: 10 }, (_, i) => para(i)).join('\n\n')}\n\n## Doublon\n\nUn texte assez long pour compter.\n\n## Doublon\n\nUn autre texte assez long.\n`
  const plan = planImport(long, (t) => t === 'Doublon')
  const titles = plan.notes.map((n) => n.title)
  assert.ok(titles[0] === 'Gros' && titles.slice(1, -1).every((t) => /^Gros \(suite( \d+)?\)$/.test(t)), titles.join(' | '))
  assert.equal(titles.at(-1), 'Doublon (2)', 'la seconde section du meme titre est numerotee')
  assert.ok(plan.notes.length >= 4)
  assert.ok(plan.notes.every((n) => n.body.length <= LIMITS.body), 'chaque note respecte le plafond')
  assert.match(plan.notes[0].body, /\n\nSuite : \[\[Gros \(suite\)\]\]$/)
  assert.match(plan.notes[1].body, /^Dans : \[\[Gros\]\]\n/)
  assert.deepEqual(plan.skipped, ['Doublon'], 'un titre deja pris par une note existante est ignore')
  // deux sections de meme titre : numerotees
  const twice = planImport('# D\n\n## Regles\n\nPremier jeu de regles du jeu.\n\n## Regles\n\nSecond jeu de regles du jeu.\n', none)
  assert.deepEqual(twice.notes.map((n) => n.title), ['Regles', 'Regles (2)'])
  // trop de sections
  const many = Array.from({ length: MAX_IMPORT_NOTES + 1 }, (_, i) => `## Section ${i}\n\nTexte de la section numero ${i}, assez long.`).join('\n\n')
  assert.throws(() => planImport(many, none), /au plus par import/)
  assert.equal(firstSentence('- **Gras** : une phrase complete ici. La suite.'), 'Gras : une phrase complete ici.')
  assert.equal(firstSentence('```\ncode\n```'), '')
})

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const project = createProject(c.db, userId, { name: 'Mon Jeu', groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const post = (path: string, body: string, headers: Record<string, string> = {}) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), 'x-csrf': csrf, 'content-type': 'text/plain; charset=utf-8', ...headers }, body })
  return { c, csrf, userId, project, post }
}

test('import : apercu (dry), creation, verrouillage, notes existantes jamais ecrasees, refus', async () => {
  const t = await setup()
  const base = `/projects/${t.project.id}/context/import`
  const dry = (await (await t.post(`${base}?kind=mechanic&dry=1&file=GDD.md`, DOC)).json()) as { notes: { title: string; chars: number; summary: string }[]; skipped: string[]; linked: number; omittedCode: number }
  assert.deepEqual(dry.notes.map((n) => n.title), ['Loop', 'Combo', 'Goblin King', 'Goblin King : Attacks', 'Witch', 'Witch : Attacks', 'Stats : Strength', 'Gold'])
  assert.equal(listNotes(t.c.db, t.userId, t.project.id).length, 0, 'l apercu ne cree rien')
  const res = await t.post(`${base}?kind=mechanic&lock=1&file=GDD.md`, DOC)
  assert.deepEqual(await res.json(), { created: 8, skipped: 0 })
  const notes = listNotes(t.c.db, t.userId, t.project.id)
  assert.equal(notes.length, 8)
  assert.ok(notes.every((n) => n.kind === 'mechanic' && n.locked === 1 && n.updated_by === 'import GDD.md'))
  assert.match(findByTitle(t.c.db, t.userId, t.project.id, 'Combo')!.body, /\[\[Stats : Strength\|Strength\]\]/)
  // un second import : tout existe deja, rien n'est ecrase ni duplique
  const again = await t.post(`${base}?kind=art&file=GDD.md`, DOC)
  assert.deepEqual(await again.json(), { created: 0, skipped: 8 })
  assert.equal(listNotes(t.c.db, t.userId, t.project.id).length, 8)
  // non verrouillees quand la case est decochee ; autre type
  const t2 = await setup()
  await t2.post(`/projects/${t2.project.id}/context/import?kind=tech&file=Tech.md`, DOC)
  assert.ok(listNotes(t2.c.db, t2.userId, t2.project.id).every((n) => n.kind === 'tech' && n.locked === 0))
  // refus : type, sans titre, jeton, trop long, projet inconnu, plafond de notes
  assert.equal((await t.post(`${base}?kind=nimporte`, DOC)).status, 400)
  const noTitle = await t.post(`${base}?kind=tech`, 'juste du texte sans titre')
  assert.equal(noTitle.status, 400)
  assert.match(((await noTitle.json()) as { error: string }).error, /Aucun titre Markdown/)
  assert.equal((await t.post(`${base}?kind=tech`, DOC, { 'x-csrf': 'faux' })).status, 403)
  assert.equal((await t.post(`${base}?kind=tech`, '# T\n\n## A\n\n' + 'x'.repeat(400_001))).status, 413)
  assert.equal((await t.post('/projects/99999/context/import?kind=tech', DOC)).status, 404)
  const t3 = await setup()
  for (let i = 0; i < LIMITS.notes - 3; i++) t3.c.db.prepare("INSERT INTO project_notes (project_id, kind, title, created_at, updated_at) VALUES (?, 'tech', ?, 1, 1)").run(t3.project.id, `N${i}`)
  const full = await t3.post(`/projects/${t3.project.id}/context/import?kind=tech`, DOC)
  assert.equal(full.status, 413)
  assert.match(((await full.json()) as { error: string }).error, /Trop de notes/)
  assert.equal(listNotes(t3.c.db, t3.userId, t3.project.id).length, LIMITS.notes - 3, 'rien cree quand le plafond serait depasse')
  assert.throws(() => applyImport(t.c.db, t.userId, t.project.id, planImport(DOC, none), { kind: 'nope' as never, lock: false, file: 'x' }), /type des notes/)
  // la page propose l'import
  const page = await (await t.c.app.request(`${ORIGIN}/projects/${t.project.id}/context`, { headers: { host: 'localhost:3000', origin: ORIGIN, cookie: t.c.getCookie() } })).text()
  assert.match(page, new RegExp(`<details class="vault-import" data-url="/projects/${t.project.id}/context/import"`))
  assert.match(page, /class="import-lock" checked/)
})
