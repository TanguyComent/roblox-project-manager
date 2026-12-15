import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUser } from '../src/auth.ts'
import { deleteModel } from '../src/models.ts'
import { DEFAULT_TITLE, aiTitle, createChat, getChat, renameChat, titleFromFirstMessage, wantsAiTitle } from '../src/chats.ts'
import { createProject } from '../src/projects.ts'
import {
  INDEX_MAX_CHARS, LIMITS, MAX_EDGES, MAX_NOTE_IMAGES, PROGRESS_TITLE, VaultError, getProgress, updateProgress, attachFiles, attachImage, cleanAliases, deleteNote, detachImage, imageCounts, noteImages, pinnedText, setImageCaption, findByTitle, getNote, indexText, isStale, keyFilesOf, listNotes, markStale, noteGraph, saveNoteByUser, searchNotes, stateText, writeNoteByAi,
} from '../src/vault.ts'
import { createWorker, markJobRunning } from '../src/workers.ts'
import { ORIGIN, client, csrfOf, registerAndEnable } from './helpers.ts'

async function setup() {
  const c = client()
  await registerAndEnable(c)
  const csrf = csrfOf((await c.call('GET', '/projects')).text)
  const userId = (c.db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id
  const mk = (name: string) => createProject(c.db, userId, { name, groupId: null, groupName: null, githubRepo: null, robloxAccountId: null })
  const project = mk('Mon Jeu')
  const headers = (extra: Record<string, string> = {}) => ({ host: 'localhost:3000', origin: ORIGIN, cookie: c.getCookie(), ...extra })
  const form = (path: string, fields: Record<string, string>) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: headers({ 'content-type': 'application/x-www-form-urlencoded' }), body: new URLSearchParams({ csrf, ...fields }).toString(), redirect: 'manual' })
  const get = (path: string) => c.app.request(`${ORIGIN}${path}`, { headers: headers() })
  const w = createWorker(c.db, userId, 'PC', null)
  assert.ok(w.ok)
  const chat = createChat(c.db, project.id, 'Test')
  const job = c.hub.enqueue(userId, 'ai.chat', { chatId: chat.id }, { requires: [] })
  markJobRunning(c.db, job, w.id)
  const wpost = (path: string, body: Record<string, unknown>) => c.app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job, ...body }) })
  const wget = (path: string) => c.app.request(`${ORIGIN}${path}${path.includes('?') ? '&' : '?'}jobId=${job}`, { headers: { authorization: `Bearer ${w.token}` } })
  const note = (over: Record<string, unknown> = {}) => saveNoteByUser(c.db, userId, project.id, null, { kind: 'mechanic', title: 'Combat : combos', aliases: 'coups enchaines, enchainements', summary: 'Enchainer des coups pour des degats croissants', body: 'Trois coups max.', aiMayRewrite: true, ...over })
  return { c, csrf, userId, project, mk, form, get, wpost, wget, note, job, chat, token: w.token }
}

test('notes : creation, titres uniques, plafonds, mots-cles nettoyes, suppression', async () => {
  const t = await setup()
  const n = t.note()
  assert.deepEqual([n.kind, n.title, n.locked, n.updated_by], ['mechanic', 'Combat : combos', 0, 'toi'])
  assert.equal(cleanAliases('a, b ,A,, ' + 'x'.repeat(100) + ', c'), 'a, b, ' + 'x'.repeat(40) + ', c', 'doublons (casse) et longueurs')
  assert.throws(() => t.note({ title: 'combat : COMBOS' }), (e: unknown) => e instanceof VaultError && e.status === 409)
  assert.throws(() => t.note({ title: '  ' }), /Titre obligatoire/)
  assert.throws(() => t.note({ kind: 'nimporte', title: 'X' }), /Choisis le type/)
  assert.throws(() => t.note({ title: 'Long', body: 'x'.repeat(LIMITS.body + 1) }), (e: unknown) => e instanceof VaultError && e.status === 413 && /courte/.test(e.message))
  assert.equal(findByTitle(t.c.db, t.userId, t.project.id, 'COMBAT : combos')?.id, n.id)
  // un projet d'un autre utilisateur est invisible
  const other = await createUser(t.c.db, 'autre@example.com', 'correct horse battery')
  assert.deepEqual(listNotes(t.c.db, other.id, t.project.id), [])
  assert.equal(getNote(t.c.db, other.id, t.project.id, n.id), undefined)
  assert.throws(() => saveNoteByUser(t.c.db, other.id, t.project.id, null, { kind: 'tech', title: 'X' }), /Projet introuvable/)
  assert.equal(deleteNote(t.c.db, other.id, t.project.id, n.id), false)
  // 200 notes au plus
  for (let i = 0; i < LIMITS.notes - 1; i++) t.note({ title: `N${i}` })
  assert.throws(() => t.note({ title: 'Une de trop' }), /Trop de notes/)
  assert.equal(deleteNote(t.c.db, t.userId, t.project.id, n.id), true)
  assert.equal(getNote(t.c.db, t.userId, t.project.id, n.id), undefined)
})

test('modification a la main : la note est verrouillee contre les reecritures de l IA, sauf case cochee', async () => {
  const t = await setup()
  const n = t.note({ title: 'Boutique' })
  const edited = saveNoteByUser(t.c.db, t.userId, t.project.id, n.id, { title: 'Boutique', summary: 'Achats avec la monnaie du jeu', body: 'Prix fixes.' })
  assert.equal(edited.locked, 1)
  const ai = writeNoteByAi(t.c.db, t.userId, t.project.id, { id: n.id, body: 'Prix variables selon le niveau', mode: 'replace', by: 'IA (chat 1)' })
  assert.deepEqual([ai.status, ai.note.body], ['appended', `Prix fixes.\n- ${new Date().toISOString().slice(0, 10)} : Prix variables selon le niveau`])
  assert.match(ai.message, /modifiee a la main/)
  assert.equal(ai.note.summary, 'Achats avec la monnaie du jeu', 'le resume n est pas touche')
  const open = saveNoteByUser(t.c.db, t.userId, t.project.id, n.id, { title: 'Boutique', body: 'Prix fixes.', aiMayRewrite: true })
  assert.equal(open.locked, 0)
  const again = writeNoteByAi(t.c.db, t.userId, t.project.id, { id: n.id, summary: 'Nouveau resume', body: 'Texte reecrit.', mode: 'replace', by: 'IA (chat 1)' })
  assert.deepEqual([again.status, again.note.body, again.note.summary, again.note.locked], ['updated', 'Texte reecrit.', 'Nouveau resume', 0])
})

test('ecriture par l IA : creation (resume obligatoire), notes de fond en ajouts dates, titres retrouves sans id, plafonds', async () => {
  const t = await setup()
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Sans resume', kind: 'mechanic', body: 'x', by: 'IA' }), /resume est obligatoire/)
  const created = writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Style : couleurs', kind: 'art', summary: 'Palette chaude, contours epais', body: 'Orange et brun.', by: 'IA (chat 2)' })
  assert.deepEqual([created.status, created.note.updated_by], ['created', 'IA (chat 2)'])
  // une note de fond n'est jamais reecrite : meme avec mode replace, c'est une ligne datee
  const art = writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'style : COULEURS', body: 'Ajout du bleu pour la glace', mode: 'replace', by: 'IA' })
  assert.deepEqual([art.status, art.note.body.split('\n').length, art.note.body.startsWith('Orange et brun.')], ['appended', 2, true])
  assert.match(art.message, /note de fond/)
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { id: 99999, body: 'x', by: 'IA' }), (e: unknown) => e instanceof VaultError && e.status === 404)
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Style : couleurs', mode: 'append', body: '  ', by: 'IA' }), /Rien a ajouter/)
  // plafond a la creation, et ajouts : les lignes datees les plus anciennes partent
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Enorme', kind: 'tech', summary: 's', body: 'x'.repeat(LIMITS.body + 1), by: 'IA' }), /courte/)
  for (let i = 0; i < 40; i++) writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Style : couleurs', mode: 'append', body: `Ligne numero ${i} ` + 'y'.repeat(80), by: 'IA' })
  const long = getNote(t.c.db, t.userId, t.project.id, created.note.id)!
  assert.ok(long.body.length <= LIMITS.body)
  assert.ok(long.body.startsWith('Orange et brun.'), 'le texte de depart reste')
  assert.ok(long.body.includes('Ligne numero 39') && !long.body.includes('Ligne numero 0 '), 'les plus anciennes lignes datees sont parties')
  // un seul niveau : mecanique non verrouillee, remplacement avec renommage par id
  const mech = writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Combat', kind: 'mechanic', summary: 'Coups et esquives', by: 'IA' })
  const renamed = writeNoteByAi(t.c.db, t.userId, t.project.id, { id: mech.note.id, title: 'Combat : base', body: 'Coup, esquive.', summary: 'Coups et esquives', mode: 'replace', by: 'IA' })
  assert.deepEqual([renamed.note.title, renamed.note.body], ['Combat : base', 'Coup, esquive.'])
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { id: mech.note.id, title: 'Style : couleurs', body: 'x', mode: 'replace', by: 'IA' }), (e: unknown) => e instanceof VaultError && e.status === 409)
})

test('avancement (fait / en cours / a faire), fichiers cles, fichiers disparus', async () => {
  const t = await setup()
  const n = t.note()
  const up = (items: unknown[]) => updateProgress(t.c.db, t.userId, t.project.id, items as never, 'IA (chat 1)')
  up([{ name: 'Combat : combos', status: 'done' }, { name: 'Boutique', status: 'doing' }, { name: 'Esquive', status: 'todo' }])
  // meme element retrouve sans majuscules, accents ni ponctuation ; retrait
  up([{ name: 'combat - COMBOS', status: 'doing' }, { name: 'Esquive', status: 'remove' }, { name: 'Peche', status: 'todo' }])
  assert.deepEqual(getProgress(t.c.db, t.userId, t.project.id), [{ name: 'Boutique', status: 'doing' }, { name: 'combat - COMBOS', status: 'doing' }, { name: 'Peche', status: 'todo' }], 'groupes : en cours, a faire, fait')
  const prog = findByTitle(t.c.db, t.userId, t.project.id, PROGRESS_TITLE)!
  assert.deepEqual([prog.kind, prog.system], ['tracking', 1])
  assert.equal(prog.body, '- [~] Boutique\n- [~] combat - COMBOS\n- [ ] Peche')
  // pas d'historique : un nom trop long (un detail d'implementation) ou un statut inconnu est refuse
  assert.throws(() => up([{ name: 'x'.repeat(LIMITS.progressName + 1), status: 'done' }]), (e: unknown) => e instanceof VaultError && /FONCTIONNALITE/.test(e.message))
  assert.throws(() => up([{ name: 'Boutique', status: 'fini' }]), VaultError)
  assert.throws(() => up([]), VaultError)
  // l'IA ne l'ecrit pas avec vault_write ; l'utilisateur la modifie a la main (elle reste une liste)
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { id: prog.id, body: 'x', by: 'IA' }), (e: unknown) => e instanceof VaultError && e.status === 409)
  saveNoteByUser(t.c.db, t.userId, t.project.id, prog.id, { title: 'autre', body: 'En cours :\n- [~] Boutique\n- [x] Combat : combos\nPeche\nPeche' })
  assert.deepEqual(getProgress(t.c.db, t.userId, t.project.id).map((i) => `${i.status} ${i.name}`), ['doing Boutique', 'todo Peche', 'done Combat : combos'])
  assert.equal(findByTitle(t.c.db, t.userId, t.project.id, PROGRESS_TITLE)!.title, PROGRESS_TITLE)
  // fichiers cles : plus recents d'abord, 12 au plus, chemins sains seulement ; un fichier de nouveau cite n'est plus « a verifier »
  assert.equal(attachFiles(t.c.db, t.userId, t.project.id, [n.id, prog.id], ['src/Combat.ts', '../secret', 'C:\\x\\y.ts', 'bad|name', 'src/Combo.ts']), 1, 'l avancement ne recoit rien')
  assert.deepEqual(keyFilesOf(getNote(t.c.db, t.userId, t.project.id, n.id)!).map((f) => f.path), ['src/Combat.ts', 'src/Combo.ts'])
  attachFiles(t.c.db, t.userId, t.project.id, [n.id], Array.from({ length: 20 }, (_, i) => `f${i}.ts`))
  assert.equal(keyFilesOf(getNote(t.c.db, t.userId, t.project.id, n.id)!).length, LIMITS.keyFiles)
  markStale(t.c.db, t.userId, t.project.id, n.id, ['f3.ts'])
  assert.equal(isStale(getNote(t.c.db, t.userId, t.project.id, n.id)!), true)
  attachFiles(t.c.db, t.userId, t.project.id, [n.id], ['f3.ts'])
  assert.equal(isStale(getNote(t.c.db, t.userId, t.project.id, n.id)!), false)
})

test('recherche : titre > mots-cles > resume > texte, sans accents ; index des titres borne ; etat du suivi', async () => {
  const t = await setup()
  const combos = t.note()
  t.note({ title: 'Boutique', kind: 'mechanic', aliases: 'magasin, achats', summary: 'Acheter des objets', body: 'Le joueur depense des pieces.' })
  t.note({ title: 'Arme de feu', kind: 'tech', aliases: '', summary: 'Tir', body: 'Les combos tirent plusieurs balles.' })
  t.note({ title: 'Etat : combat', kind: 'tracking', aliases: '', summary: 'Combos faits, esquive en cours', body: '' })
  const hits = (q: string) => searchNotes(t.c.db, t.userId, t.project.id, q).map((n) => n.title)
  assert.deepEqual(hits('combos'), ['Combat : combos', 'Etat : combat', 'Arme de feu'], 'titre, puis resume, puis texte')
  assert.deepEqual(hits('enchainements des coups'), ['Combat : combos'], 'mots-cles et accents')
  assert.deepEqual(hits('magasin'), ['Boutique'])
  assert.deepEqual(hits('zzz'), [])
  assert.ok(hits('').length >= 4, 'sans mot : les notes')
  const idx = indexText(listNotes(t.c.db, t.userId, t.project.id))
  assert.equal(idx.count, 4)
  assert.match(idx.text, /^Mecaniques :\n- #\d+ Boutique — Acheter des objets\n- #\d+ Combat : combos — Enchainer/)
  assert.match(idx.text, /Technique :\n- #\d+ Arme de feu/)
  assert.match(idx.text, /Suivi :\n- #\d+ Etat : combat/)
  assert.doesNotMatch(idx.text, /Avancement/, 'l avancement n est pas dans la liste des titres')
  // beaucoup de notes : l'index reste dans son plafond et renvoie vers la recherche
  for (let i = 0; i < 150; i++) t.note({ title: `Mecanique numero ${i}`, summary: 'Une mecanique avec un resume assez long pour remplir la liste des titres. '.repeat(2) })
  const big = indexText(listNotes(t.c.db, t.userId, t.project.id))
  assert.ok(big.text.length <= INDEX_MAX_CHARS + 600, `index borne : ${big.text.length}`)
  assert.match(big.text, /\(\+ \d+ autre\(s\) note\(s\) : utilise vault_search\)/)
  assert.equal(stateText(listNotes(t.c.db, t.userId, t.project.id)), '', 'pas d avancement : rien')
  updateProgress(t.c.db, t.userId, t.project.id, [{ name: 'Combos', status: 'done' }, { name: 'Esquive', status: 'doing' }, { name: 'Parade', status: 'todo' }, { name: 'Boutique', status: 'done' }], 'IA')
  assert.equal(stateText(listNotes(t.c.db, t.userId, t.project.id)), 'En cours : Esquive\nA faire : Parade\nFait : Combos ; Boutique', 'trois listes de noms, rien d autre')
  void combos
})

test('page Contexte : liste, creation, modification, suppression, recherche, projet d un autre refuse', async () => {
  const t = await setup()
  const page = await (await t.get(`/projects/${t.project.id}/context`)).text()
  assert.match(page, /Contexte du projet/)
  assert.match(page, /Avancement/, 'la note d avancement existe des la premiere visite')
  assert.match(page, /\/static\/vault\.js/)
  // creation
  const created = await t.form(`/projects/${t.project.id}/context`, { kind: 'mechanic', title: 'Combat : combos', aliases: 'enchainements', summary: 'Coups enchaines', body: 'Trois coups.', ai_may_rewrite: '1' })
  assert.equal(created.status, 303)
  const loc = created.headers.get('location')!
  assert.match(loc, new RegExp(`/projects/${t.project.id}/context\\?note=\\d+`))
  const list = await (await t.get(`/projects/${t.project.id}/context`)).text()
  assert.match(list, /Combat : combos/)
  const edit = await (await t.get(loc)).text()
  assert.match(edit, /name="title"[^>]*value="Combat : combos"/)
  assert.match(edit, /name="ai_may_rewrite" value="1" checked/)
  assert.match(edit, /Aucun pour l'instant : ils s'ajoutent tout seuls/)
  const id = Number(/note=(\d+)/.exec(loc)![1])
  // modification a la main : verrouillee (case decochee)
  const upd = await t.form(`/projects/${t.project.id}/context`, { nid: String(id), kind: 'mechanic', title: 'Combat : combos', aliases: '', summary: 'Coups', body: 'Deux coups.' })
  assert.equal(upd.status, 303)
  assert.equal(getNote(t.c.db, t.userId, t.project.id, id)!.locked, 1)
  assert.match(await (await t.get(loc)).text(), /🔒/)
  // erreurs : doublon, trop long, jeton
  const dup = await t.form(`/projects/${t.project.id}/context`, { kind: 'art', title: 'combat : combos', summary: 'x' })
  assert.equal(dup.status, 409)
  assert.match(await dup.text(), /Une note s(&#39;|')appelle deja/)
  const big = await t.form(`/projects/${t.project.id}/context`, { kind: 'art', title: 'Long', body: 'x'.repeat(LIMITS.body + 1) })
  assert.equal(big.status, 400)
  assert.equal((await t.c.app.request(`${ORIGIN}/projects/${t.project.id}/context`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: t.c.getCookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: 'csrf=faux&title=x&kind=art' })).status, 403)
  // recherche et nouvelle note
  assert.match(await (await t.get(`/projects/${t.project.id}/context?q=enchainements`)).text(), /Combat : combos/)
  assert.match(await (await t.get(`/projects/${t.project.id}/context?q=zzz`)).text(), /Aucune note pour l'instant|Combat/)
  assert.match(await (await t.get(`/projects/${t.project.id}/context?new=art`)).text(), /Nouvelle note · Artistique/)
  // avancement : pas de suppression
  const j = findByTitle(t.c.db, t.userId, t.project.id, PROGRESS_TITLE)!
  assert.equal((await t.form(`/projects/${t.project.id}/context/${j.id}/delete`, {})).status, 409)
  // suppression
  assert.equal((await t.form(`/projects/${t.project.id}/context/${id}/delete`, {})).status, 303)
  assert.equal(getNote(t.c.db, t.userId, t.project.id, id), undefined)
  assert.equal((await t.form(`/projects/${t.project.id}/context/${id}/delete`, {})).status, 404)
  // pas le projet d'un autre
  assert.equal((await t.get('/projects/99999/context')).status, 404)
  // liens de navigation
  assert.match(await (await t.get(`/projects/${t.project.id}`)).text(), new RegExp(`href="/projects/${t.project.id}/context">Contexte`))
  assert.match(await (await t.get(`/projects/${t.project.id}/chats/${t.chat.id}`)).text(), /Contexte/)
})

test('Worker : titres et etat, recherche, lecture, ecriture, fin de tour ; garde-fous (jeton, tache, projet du chat)', async () => {
  const t = await setup()
  const n = t.note()
  const idx = (await (await t.wget('/api/worker/vault')).json()) as { index: string; count: number; state: string }
  assert.equal(idx.count, 1)
  assert.match(idx.index, /Combat : combos/)
  // recherche et lecture
  const found = (await (await t.wget('/api/worker/vault-search?q=enchainements')).json()) as { notes: { id: number; title: string; body?: string }[] }
  assert.deepEqual(found.notes.map((x) => x.title), ['Combat : combos'])
  assert.equal(found.notes[0].body, undefined, 'la recherche ne renvoie pas les textes')
  const read = (await (await t.wget(`/api/worker/vault-search?id=${n.id}`)).json()) as { notes: { body: string; key_files: unknown[] }[] }
  assert.equal(read.notes[0].body, 'Trois coups max.')
  assert.deepEqual((await (await t.wget('/api/worker/vault-search?id=99999')).json()), { notes: [] })
  // ecriture : creation, puis note de fond en ajout date
  const w1 = await t.wpost('/api/worker/vault-write', { title: 'Boutique', kind: 'mechanic', summary: 'Acheter des objets', body: 'Prix fixes.' })
  assert.deepEqual(((await w1.json()) as { status: string }).status, 'created')
  const w2 = await t.wpost('/api/worker/vault-write', { title: 'Style', kind: 'art', summary: 'Palette chaude', body: 'Orange.' })
  assert.equal(w2.status, 200)
  const w3 = (await (await t.wpost('/api/worker/vault-write', { title: 'Style', mode: 'replace', body: 'Du bleu aussi' })).json()) as { status: string; message: string }
  assert.equal(w3.status, 'appended')
  assert.equal(findByTitle(t.c.db, t.userId, t.project.id, 'Style')!.updated_by, `IA (chat ${t.chat.id})`)
  assert.equal((await t.wpost('/api/worker/vault-write', { title: 'Sans resume', kind: 'tech', body: 'x' })).status, 400)
  assert.equal((await t.wpost('/api/worker/vault-write', { id: 99999, body: 'x' })).status, 404)
  // avancement
  const p1 = await t.wpost('/api/worker/vault-progress', { items: [{ name: 'Combat : combos', status: 'doing' }, { name: 'Boutique', status: 'todo' }] })
  assert.deepEqual(await p1.json(), { items: [{ name: 'Combat : combos', status: 'doing' }, { name: 'Boutique', status: 'todo' }] })
  assert.equal((await t.wpost('/api/worker/vault-progress', { items: [{ name: 'Boutique', status: 'fini' }] })).status, 400)
  assert.equal(((await (await t.wget('/api/worker/vault')).json()) as { state: string }).state, 'En cours : Combat : combos\nA faire : Boutique')
  // fin de tour : fichiers, fichiers disparus ; aucun historique
  const touch = await t.wpost('/api/worker/vault-touch', { noteIds: [n.id, 99999], files: ['src/Combat.ts', 'src/Combo.ts'], summary: 'Combos de base ajoutes', missing: [{ id: n.id, paths: ['src/Combo.ts'] }] })
  assert.deepEqual(await touch.json(), { ok: true, attached: 1 })
  const after = getNote(t.c.db, t.userId, t.project.id, n.id)!
  assert.deepEqual(keyFilesOf(after), [{ path: 'src/Combat.ts' }, { path: 'src/Combo.ts', stale: true }])
  assert.equal(findByTitle(t.c.db, t.userId, t.project.id, 'Journal'), undefined, 'plus de journal')
  // garde-fous
  const raw = (path: string, token: string, jobId: unknown) => t.c.app.request(`${ORIGIN}${path}?jobId=${jobId}`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal((await raw('/api/worker/vault', 'faux', t.job)).status, 403)
  assert.equal((await raw('/api/worker/vault', t.token, 99999)).status, 403, 'tache inconnue')
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/vault`, { headers: { authorization: 'Bearer rpmw_inconnu' } })).status, 403)
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/vault-write`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
  // la tache d'un autre projet ne voit pas ces notes : le projet est celui du chat de la tache
  const p2 = t.mk('Autre Jeu')
  const chat2 = createChat(t.c.db, p2.id, 'Chat 2')
  const w = t.c.db.prepare('SELECT worker_id FROM jobs WHERE id = ?').get(t.job) as { worker_id: number }
  const job2 = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: chat2.id }, { requires: [] })
  markJobRunning(t.c.db, job2, w.worker_id)
  const other = (await (await t.c.app.request(`${ORIGIN}/api/worker/vault?jobId=${job2}`, { headers: { authorization: `Bearer ${t.token}` } })).json()) as { count: number }
  assert.equal(other.count, 0, 'l autre projet n a aucune note')
})


test('graphe : liens [[Titre]] (titre, mot-cle, texte avec |), fichiers cles partages, avancement absent, plafonds', async () => {
  const t = await setup()
  const combat = t.note({ title: 'Combat : combos', aliases: 'coups enchaines', summary: 'Enchainer des coups', body: 'Voir [[Boutique]] pour les armes.' })
  const shop = t.note({ title: 'Boutique', aliases: 'magasin', summary: 'Acheter', body: 'Cite [[combat : COMBOS|les combos]] et [[Inconnue]] et [[Boutique]] lui-meme.' })
  const eco = t.note({ title: 'Economie', kind: 'tech', aliases: '', summary: 'Pieces, voir [[magasin]]', body: '' })
  const lone = t.note({ title: 'Isolee', aliases: '', summary: 'Rien', body: 'Pas de lien.' })
  const art = t.note({ title: 'Style', kind: 'art', aliases: '', summary: 'Couleurs', body: '[[coups enchaines]]' })
  updateProgress(t.c.db, t.userId, t.project.id, [{ name: 'Combat : combos', status: 'done' }], 'IA')
  // fichiers cles : partage par 2 notes (lien), partage par 7 notes (ignore)
  attachFiles(t.c.db, t.userId, t.project.id, [combat.id, lone.id], ['src/Shared.ts'])
  const many = Array.from({ length: 7 }, (_, i) => t.note({ title: `M${i}`, aliases: '', summary: 's' }))
  attachFiles(t.c.db, t.userId, t.project.id, many.map((n) => n.id), ['src/Trop.ts'])
  markStale(t.c.db, t.userId, t.project.id, lone.id, ['src/Shared.ts'])
  const g = noteGraph(listNotes(t.c.db, t.userId, t.project.id))
  const title = (id: number) => g.nodes.find((n) => n.id === id)!.title
  const edge = (e: { source: number; target: number; type: string; label?: string }) => `${title(e.source)} > ${title(e.target)} (${e.type}${e.label ? ' ' + e.label : ''})`
  assert.deepEqual(g.edges.map(edge).sort(), [
    'Boutique > Combat : combos (link)',
    'Combat : combos > Isolee (file src/Shared.ts)',
    'Economie > Boutique (link)',
    'Style > Combat : combos (link)',
  ].sort(), 'liens par titre (casse et accents), mot-cle (alias), dans le resume ; [[Boutique]] -> Combat deja lie : un seul trait ; lien vers soi-meme et inconnu ignores')
  assert.ok(!g.nodes.some((n) => n.title === PROGRESS_TITLE), 'l avancement n est pas un noeud')
  assert.equal(g.nodes.length, 5 + 7)
  assert.deepEqual(g.nodes.filter((n) => n.degree > 0).map((n) => [n.title, n.degree]).sort(), [['Boutique', 2], ['Combat : combos', 3], ['Economie', 1], ['Isolee', 1], ['Style', 1]].sort())
  const lonely = g.nodes.find((n) => n.id === lone.id)!
  assert.deepEqual([lonely.stale, lonely.files], [true, [{ path: 'src/Shared.ts', stale: true }]])
  assert.equal(g.nodes.find((n) => n.id === shop.id)!.body.includes('[[Inconnue]]'), true, 'le texte est renvoye tel quel')
  void eco; void art
  // le nombre de liens est plafonne
  for (let i = 0; i < 60; i++) t.note({ title: `Lien ${i}`, aliases: '', summary: 's', body: Array.from({ length: 20 }, (_, j) => `[[M${j % 7}]] [[Boutique]] [[Isolee]] [[Combat : combos]]`).join(' ') })
  assert.ok(noteGraph(listNotes(t.c.db, t.userId, t.project.id)).edges.length <= MAX_EDGES)
})

test('graphe : page, donnees JSON, isolation des projets, bascule Liste / Graphe', async () => {
  const t = await setup()
  const a = t.note({ title: 'Combat : combos', body: 'Voir [[Boutique]]' })
  t.note({ title: 'Boutique', summary: 'Acheter' })
  const page = await t.get(`/projects/${t.project.id}/context/graph`)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /Graphe du contexte/)
  assert.match(html, /<canvas id="graph-canvas"/)
  assert.match(html, new RegExp(`data-src="/projects/${t.project.id}/context/graph\.json"`))
  assert.match(html, /\/static\/vault-graph\.js/)
  assert.match(html, /data-kind="mechanic" checked/)
  assert.match(html, new RegExp(`href="/projects/${t.project.id}/context/graph" class="active"`))
  const json = (await (await t.get(`/projects/${t.project.id}/context/graph.json`)).json()) as { nodes: { id: number; title: string; body: string }[]; edges: { source: number; target: number; type: string }[] }
  assert.deepEqual(json.nodes.map((n) => n.title).sort(), ['Boutique', 'Combat : combos'])
  assert.deepEqual(json.edges, [{ source: a.id, target: json.nodes.find((n) => n.title === 'Boutique')!.id, type: 'link' }])
  assert.equal((await t.get(`/projects/${t.project.id}/context/graph.json`)).headers.get('cache-control'), 'no-store')
  // liste : le lien vers le graphe
  assert.match(await (await t.get(`/projects/${t.project.id}/context`)).text(), new RegExp(`href="/projects/${t.project.id}/context/graph">Graphe</a>`))
  assert.match(await (await t.get(`/projects/${t.project.id}/context?new=mechanic`)).text(), /\[\[Titre d'une note\]\]/)
  // un autre projet / pas connecte
  const p2 = t.mk('Autre')
  assert.deepEqual(((await (await t.get(`/projects/${p2.id}/context/graph.json`)).json()) as { nodes: unknown[] }).nodes, [])
  assert.equal((await t.get('/projects/99999/context/graph.json')).status, 404)
  assert.equal((await t.get('/projects/99999/context/graph')).status, 404)
  assert.notEqual((await t.c.app.request(`${ORIGIN}/projects/${t.project.id}/context/graph.json`, { headers: { host: 'localhost:3000' } })).status, 200, 'pas de session : refuse')
})

// --- images des notes ------------------------------------------------------------------------------------------------------------------------

const PNG = (tag = 'a') => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png-${tag}`)])
const PNG_IHDR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
function tinyGlb(tag: string): Buffer {
  const json = { asset: { version: '2.0', generator: tag }, meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ count: 4, type: 'VEC3', componentType: 5126, min: [0, 0, 0], max: [1, 2, 3] }, { count: 6, type: 'SCALAR', componentType: 5123 }], materials: [{ name: 'm' }] }
  const body = Buffer.from(JSON.stringify(json))
  const chunk = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12); head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + chunk.length, 8)
  const ch = Buffer.alloc(8); ch.writeUInt32LE(chunk.length, 0); ch.writeUInt32LE(0x4e4f534a, 4)
  return Buffer.concat([head, ch, chunk])
}

async function withImages() {
  const t = await setup()
  const { addImage, getImage } = await import('../src/library.ts')
  const { addModel } = await import('../src/models.ts')
  const lib = (tag: string, sorted = true) => {
    const img = addImage(t.c.db, t.userId, `${tag}.png`, PNG(tag))
    if (sorted) t.c.db.prepare("UPDATE library_images SET status = 'sorted', scope = 'decoration', title = ? WHERE id = ?").run(`Image ${tag}`, img.id)
    return getImage(t.c.db, t.userId, img.id)!
  }
  const model = (title: string, over: Record<string, unknown> = {}) => addModel(t.c.db, t.userId, { title, glb: tinyGlb(title), thumb: PNG_IHDR, source: 'ai', inLibrary: true, ...over })
  return { ...t, lib, model }
}

test('images de notes : images triees et rendus de modeles valides seulement, legende, plafond, retrait, suppression avec l element', async () => {
  const t = await withImages()
  const note = t.note({ title: 'Map', kind: 'art', summary: 'Plan general' })
  const sorted = t.lib('map')
  const pending = t.lib('attente', false)
  const m = t.model('Gobelin')
  const draft = t.model('Brouillon', { inLibrary: false })
  const noThumb = t.model('Sans vignette', { thumb: null })
  const a = attachImage(t.c.db, t.userId, t.project.id, note.id, { source: 'library', ref: sorted.id, caption: '  Vue   du dessus ' }, 'toi')
  assert.deepEqual([a.created, a.image.caption, a.image.position, a.image.added_by], [true, 'Vue du dessus', 1, 'toi'])
  const b = attachImage(t.c.db, t.userId, t.project.id, note.id, { source: 'model', ref: m.id, caption: 'Premier gobelin valide' }, 'IA (chat 2)')
  assert.deepEqual([b.created, b.image.position], [true, 2])
  // la meme image : legende mise a jour, pas de doublon
  const again = attachImage(t.c.db, t.userId, t.project.id, note.id, { source: 'library', ref: sorted.id, caption: 'Plan de la map' }, 'IA')
  assert.deepEqual([again.created, again.image.caption], [false, 'Plan de la map'])
  const views = noteImages(t.c.db, t.userId, [note.id]).get(note.id)!
  assert.deepEqual(views.map((v) => [v.source, v.title, v.url, v.mime, v.caption]), [['library', 'Image map', `/library/${sorted.id}/file`, 'image/png', 'Plan de la map'], ['model', 'Gobelin', `/models/${m.id}/thumb`, 'image/png', 'Premier gobelin valide']])
  // refus clairs
  const refuse = (input: Record<string, unknown>, status: number, re: RegExp) => assert.throws(() => attachImage(t.c.db, t.userId, t.project.id, note.id, input, 'IA'), (e: unknown) => e instanceof VaultError && e.status === status && re.test(e.message))
  refuse({ source: 'library', ref: pending.id }, 409, /pas encore triee/)
  refuse({ source: 'model', ref: draft.id }, 409, /pas encore valide/)
  refuse({ source: 'model', ref: noThumb.id }, 409, /pas d'image/)
  refuse({ source: 'library', ref: '0'.repeat(32) }, 404, /introuvable/)
  refuse({ source: 'model', ref: '0'.repeat(32) }, 404, /introuvable/)
  refuse({ source: 'autre', ref: sorted.id }, 400, /Source/)
  refuse({ source: 'library', ref: '../../etc' }, 400, /invalide/)
  assert.throws(() => attachImage(t.c.db, t.userId, t.project.id, 99999, { source: 'library', ref: sorted.id }, 'IA'), (e: unknown) => e instanceof VaultError && e.status === 404)
  // l'element d'un autre utilisateur
  const other = await createUser(t.c.db, 'autre2@example.com', 'correct horse battery')
  const { addImage } = await import('../src/library.ts')
  const foreign = addImage(t.c.db, other.id, 'x.png', PNG('x'))
  t.c.db.prepare("UPDATE library_images SET status = 'sorted' WHERE id = ?").run(foreign.id)
  refuse({ source: 'library', ref: foreign.id }, 404, /introuvable/)
  // legende, compteur, liste des titres
  assert.equal(imageCounts(t.c.db, t.project.id).get(note.id), 2)
  assert.match(indexText(listNotes(t.c.db, t.userId, t.project.id), imageCounts(t.c.db, t.project.id)).text, /- #\d+ Map — Plan general \[2 images\]/)
  assert.equal(setImageCaption(t.c.db, t.userId, t.project.id, note.id, views[1].id, 'Gobelin'), true)
  assert.equal(setImageCaption(t.c.db, other.id, t.project.id, note.id, views[1].id, 'x'), false)
  // plafond
  for (let i = 0; i < MAX_NOTE_IMAGES - 2; i++) attachImage(t.c.db, t.userId, t.project.id, note.id, { source: 'library', ref: t.lib(`p${i}`).id }, 'toi')
  refuse({ source: 'library', ref: t.lib('trop').id }, 413, /12 au plus/)
  // retrait (utilisateur) ; supprimer l'element de sa bibliotheque retire l'image des notes
  assert.equal(detachImage(t.c.db, t.userId, t.project.id, note.id, views[0].id), true)
  assert.equal(detachImage(t.c.db, t.userId, t.project.id, note.id, views[0].id), false)
  deleteModel(t.c.db, t.userId, m.id)
  assert.equal(noteImages(t.c.db, t.userId, [note.id]).get(note.id)!.some((v) => v.source === 'model'), false)
  const first = noteImages(t.c.db, t.userId, [note.id]).get(note.id)![0]
  const { deleteImage } = await import('../src/library.ts')
  deleteImage(t.c.db, t.userId, first.ref_id)
  assert.ok(!noteImages(t.c.db, t.userId, [note.id]).get(note.id)!.some((v) => v.ref_id === first.ref_id))
  assert.equal((t.c.db.prepare('SELECT COUNT(*) AS n FROM note_images WHERE ref_id = ?').get(first.ref_id) as { n: number }).n, 0, 'ligne supprimee par le declencheur')
  // supprimer la note supprime ses images
  deleteNote(t.c.db, t.userId, t.project.id, note.id)
  assert.equal((t.c.db.prepare('SELECT COUNT(*) AS n FROM note_images WHERE note_id = ?').get(note.id) as { n: number }).n, 0)
})

test('images de notes : page, selecteur, ajout et retrait par l utilisateur, graphe', async () => {
  const t = await withImages()
  const note = t.note({ title: 'Map', kind: 'art', summary: 'Plan general' })
  const img = t.lib('plan')
  t.model('Gobelin')
  const base = `/projects/${t.project.id}/context`
  // selecteur : images triees (avec mots) et modeles valides
  const picker = async (q: string) => ((await (await t.get(`${base}/picker.json?${q}`)).json()) as { items: { source: string; id: string; title: string; url: string }[] }).items
  assert.deepEqual((await picker('source=library')).map((i) => [i.source, i.title, i.url]), [['library', 'Image plan', `/library/${img.id}/file`]])
  assert.deepEqual(await picker('source=library&q=zzz'), [])
  assert.deepEqual((await picker('source=model')).map((i) => i.title), ['Gobelin'])
  assert.deepEqual(await picker('source=model&q=gobelin'), (await picker('source=model')))
  assert.deepEqual(await picker('source=model&q=zzz'), [])
  // ajout (JSON) puis page
  const add = await t.c.app.request(`${ORIGIN}${base}/${note.id}/images`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: t.c.getCookie(), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams({ csrf: t.csrf, source: 'library', ref: img.id, caption: 'Plan de la map' }).toString() })
  assert.deepEqual(await add.json(), { ok: true })
  const html = await (await t.get(`${base}?note=${note.id}`)).text()
  assert.match(html, /<h3>Images <span class="muted small">1\/12<\/span><\/h3>/)
  assert.match(html, new RegExp(`<img src="/library/${img.id}/file" alt="Plan de la map"`))
  assert.match(html, new RegExp(`data-attach="${base}/${note.id}/images"`))
  assert.match(html, /<details class="vault-picker"/)
  assert.match(await (await t.get(base)).text(), /🖼 1/, 'la liste signale les notes qui ont des images')
  // erreurs : non triee (409), jeton (403)
  const pending = t.lib('attente', false)
  const bad = await t.form(`${base}/${note.id}/images`, { source: 'library', ref: pending.id })
  assert.equal(bad.status, 409)
  assert.match(await bad.text(), /pas encore triee/)
  assert.equal((await t.c.app.request(`${ORIGIN}${base}/${note.id}/images`, { method: 'POST', headers: { host: 'localhost:3000', origin: ORIGIN, cookie: t.c.getCookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: 'csrf=faux' })).status, 403)
  // graphe : les images sont dans les donnees
  const g = (await (await t.get(`${base}/graph.json`)).json()) as { nodes: { title: string; images: { url: string; caption: string }[] }[] }
  assert.deepEqual(g.nodes.find((n) => n.title === 'Map')!.images.map((i) => [i.url, i.caption]), [[`/library/${img.id}/file`, 'Plan de la map']])
  // retrait
  const imageId = noteImages(t.c.db, t.userId, [note.id]).get(note.id)![0].id
  assert.equal((await t.form(`${base}/${note.id}/images/${imageId}/caption`, { caption: 'Autre legende' })).status, 303)
  assert.equal(noteImages(t.c.db, t.userId, [note.id]).get(note.id)![0].caption, 'Autre legende')
  assert.equal((await t.form(`${base}/${note.id}/images/${imageId}/delete`, {})).status, 303)
  assert.equal(noteImages(t.c.db, t.userId, [note.id]).get(note.id), undefined)
  assert.equal((await t.form(`${base}/${note.id}/images/${imageId}/delete`, {})).status, 404)
})

test('images de notes : Worker (lecture avec images, fichier d une image attachee, attachement par l IA, notes verrouillees acceptees)', async () => {
  const t = await withImages()
  const note = t.note({ title: 'Map', kind: 'art', summary: 'Plan general' })
  t.c.db.prepare('UPDATE project_notes SET locked = 1 WHERE id = ?').run(note.id)
  const img = t.lib('plan')
  const m = t.model('Gobelin')
  const att = (body: Record<string, unknown>) => t.wpost('/api/worker/vault-attach', { note: note.id, ...body })
  assert.deepEqual(await (await att({ source: 'library', ref: img.id, caption: 'Plan' })).json(), { status: 'attached', image: noteImages(t.c.db, t.userId, [note.id]).get(note.id)![0].id })
  assert.equal(((await (await att({ source: 'model', ref: m.id, caption: 'Gobelin' })).json()) as { status: string }).status, 'attached')
  assert.equal(((await (await att({ source: 'library', ref: img.id, caption: 'Nouvelle legende' })).json()) as { status: string }).status, 'updated')
  const nope = await att({ source: 'library', ref: t.lib('attente', false).id })
  assert.equal(nope.status, 409)
  assert.equal((await att({ source: 'model', ref: '0'.repeat(32) })).status, 404)
  assert.equal((await t.wpost('/api/worker/vault-attach', { note: 99999, source: 'library', ref: img.id })).status, 404)
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/vault-attach`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
  // lecture : les images attachees sont listees avec leur identifiant
  const read = (await (await t.wget(`/api/worker/vault-search?id=${note.id}`)).json()) as { notes: { images: { id: number; caption: string; title: string; source: string }[] }[] }
  assert.deepEqual(read.notes[0].images.map((i) => [i.caption, i.title, i.source]), [['Nouvelle legende', 'Image plan', 'library'], ['Gobelin', 'Gobelin', 'model']])
  // fichier : seulement une image ATTACHEE a une note du projet de la tache
  const [i1, i2] = read.notes[0].images
  const file = await t.wget(`/api/worker/vault-image?note=${note.id}&image=${i1.id}`)
  assert.equal(file.status, 200)
  assert.deepEqual([file.headers.get('x-image-mime'), (await file.arrayBuffer()).byteLength], ['image/png', PNG('plan').length])
  const thumb = await t.wget(`/api/worker/vault-image?note=${note.id}&image=${i2.id}`)
  assert.deepEqual([thumb.status, Buffer.from(await thumb.arrayBuffer()).equals(PNG_IHDR)], [200, true])
  assert.equal((await t.wget(`/api/worker/vault-image?note=${note.id}&image=99999`)).status, 404)
  assert.equal((await t.wget(`/api/worker/vault-image?note=99999&image=${i1.id}`)).status, 404)
  // les titres annoncent les images
  const idx = (await (await t.wget('/api/worker/vault')).json()) as { index: string }
  assert.match(idx.index, /Map — Plan general \[2 images\]/)
  // le projet d'une autre tache : l'image n'est pas la
  const p2 = t.mk('Autre Jeu')
  const chat2 = createChat(t.c.db, p2.id, 'Chat 2')
  const job2 = t.c.hub.enqueue(t.userId, 'ai.chat', { chatId: chat2.id }, { requires: [] })
  markJobRunning(t.c.db, job2, (t.c.db.prepare('SELECT worker_id FROM jobs WHERE id = ?').get(t.job) as { worker_id: number }).worker_id)
  const foreign = await t.c.app.request(`${ORIGIN}/api/worker/vault-image?jobId=${job2}&note=${note.id}&image=${i1.id}`, { headers: { authorization: `Bearer ${t.token}` } })
  assert.equal(foreign.status, 404)
})

// --- notes epinglees -------------------------------------------------------------------------------------------------------------------------

test('notes epinglees : texte entier dans le contexte, plafonds (par note et au total), pas dans la liste des titres, l IA ne peut pas epingler et respecte le plafond', async () => {
  const t = await setup()
  const rules = t.note({ title: 'Regles de code', kind: 'tech', summary: 'Conventions', body: 'Enum + data pour tout contenu.\nJamais GetDescendants() par tick.', pinned: true })
  const art = t.note({ title: 'Direction artistique', kind: 'art', summary: 'Palette et formes', body: 'Danger = rouge. Zone sure = blanc.', pinned: true })
  const normal = t.note({ title: 'Combat : combos', summary: 'Enchainer des coups', body: 'Trois coups.' })
  assert.deepEqual([rules.pinned, art.pinned, normal.pinned], [1, 1, 0])
  const notes = listNotes(t.c.db, t.userId, t.project.id)
  const pin = pinnedText(notes)
  assert.equal(pin.count, 2)
  assert.equal(pin.text, '### Direction artistique\nDanger = rouge. Zone sure = blanc.\n\n### Regles de code\nEnum + data pour tout contenu.\nJamais GetDescendants() par tick.')
  const idx = indexText(notes)
  assert.doesNotMatch(idx.text, /Regles de code|Direction artistique/, 'deja en entier : pas repete dans la liste des titres')
  assert.match(idx.text, /Combat : combos/)
  assert.equal(idx.count, 3, 'le compte inclut les notes epinglees')
  // plafonds : par note (1 500) et pour l'ensemble (3 000)
  assert.throws(() => t.note({ title: 'Trop long', body: 'x'.repeat(LIMITS.pinnedBody + 1), pinned: true }), (e: unknown) => e instanceof VaultError && e.status === 413 && /1500 caracteres au plus, car elle est epinglee/.test(e.message))
  t.note({ title: 'Une autre', body: 'y'.repeat(1400), pinned: true })
  assert.throws(() => t.note({ title: 'La derniere', body: 'z'.repeat(1490), pinned: true }), (e: unknown) => e instanceof VaultError && e.status === 413 && /Trop de texte epingle/.test(e.message))
  t.note({ title: 'Non epinglee longue', body: 'z'.repeat(1900) })
  // desepingler libere la place ; epingler une note existante passe par les memes plafonds
  const another = findByTitle(t.c.db, t.userId, t.project.id, 'Une autre')!
  assert.equal(saveNoteByUser(t.c.db, t.userId, t.project.id, another.id, { title: 'Une autre', body: another.body, pinned: false }).pinned, 0)
  const long = findByTitle(t.c.db, t.userId, t.project.id, 'Non epinglee longue')!
  assert.throws(() => saveNoteByUser(t.c.db, t.userId, t.project.id, long.id, { title: long.title, body: long.body, pinned: true }), /1500 caracteres/)
  // l'IA ne peut ni epingler ni depasser le plafond d'une note epinglee
  const created = writeNoteByAi(t.c.db, t.userId, t.project.id, { title: 'Creee par IA', kind: 'tech', summary: 's', body: 'x', pinned: true, by: 'IA' } as never)
  assert.equal(created.note.pinned, 0)
  t.c.db.prepare('UPDATE project_notes SET locked = 0 WHERE id = ?').run(rules.id)
  const meca = t.note({ title: 'Regle meca', kind: 'mechanic', summary: 's', body: 'Texte', pinned: true, aiMayRewrite: true })
  assert.throws(() => writeNoteByAi(t.c.db, t.userId, t.project.id, { id: meca.id, body: 'a'.repeat(LIMITS.pinnedBody + 1), summary: 's', mode: 'replace', by: 'IA' }), /1500 caracteres/)
  for (let i = 0; i < 30; i++) writeNoteByAi(t.c.db, t.userId, t.project.id, { id: rules.id, mode: 'append', body: `Ligne ${i} ` + 'w'.repeat(80), by: 'IA' })
  assert.ok(getNote(t.c.db, t.userId, t.project.id, rules.id)!.body.length <= LIMITS.pinnedBody, 'les ajouts de l IA restent sous le plafond d une note epinglee')
  assert.equal(getNote(t.c.db, t.userId, t.project.id, rules.id)!.pinned, 1, 'l IA n a pas desepingle')
})

test('notes epinglees : page (case, marque) et donnees du Worker', async () => {
  const t = await setup()
  const fields = { kind: 'tech', title: 'Regles de code', aliases: '', summary: 'Conventions', body: 'Enum + data.', ai_may_rewrite: '1' }
  const r = await t.form(`/projects/${t.project.id}/context`, { ...fields, pinned: '1' })
  assert.equal(r.status, 303)
  const note = findByTitle(t.c.db, t.userId, t.project.id, 'Regles de code')!
  assert.equal(note.pinned, 1)
  const page = await (await t.get(`/projects/${t.project.id}/context?note=${note.id}`)).text()
  assert.match(page, /name="pinned" value="1" checked/)
  assert.match(page, /📌/)
  assert.match(await (await t.get(`/projects/${t.project.id}/context?new=tech`)).text(), /name="pinned" value="1"> Epingler/)
  // trop long : message
  const big = await t.form(`/projects/${t.project.id}/context`, { ...fields, title: 'Longue', body: 'x'.repeat(1600), pinned: '1' })
  assert.equal(big.status, 400)
  assert.match(await big.text(), /car elle est epinglee/)
  // le Worker recoit le texte epingle (et la liste des titres sans cette note)
  const v = (await (await t.wget('/api/worker/vault')).json()) as { index: string; count: number; pinned: string; pinnedCount: number }
  assert.deepEqual([v.pinnedCount, v.pinned, v.count], [1, '### Regles de code\nEnum + data.', 1])
  assert.equal(v.index, '')
  // decocher : plus epinglee
  await t.form(`/projects/${t.project.id}/context`, { ...fields, nid: String(note.id) })
  assert.equal(getNote(t.c.db, t.userId, t.project.id, note.id)!.pinned, 0)
})

test('nom du chat choisi par l IA : remplace le titre provisoire et la branche ; jamais apres un renommage ni une branche ouverte', async () => {
  const t = await setup()
  const db = t.c.db
  // la tache du setup porte sur t.chat : on le remet a l etat « nouveau chat »
  db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(DEFAULT_TITLE, t.chat.id)
  titleFromFirstMessage(db, getChat(db, t.project.id, t.chat.id)!, 'Est-ce que tu peux ajouter un systeme de combos au combat ?')
  assert.equal(wantsAiTitle(db, t.chat.id), true)
  const r = (await (await t.wpost('/api/worker/chat-title', { title: '  Systeme de combos\n' })).json()) as { title: string; branch: string; renamed: boolean }
  assert.deepEqual(r, { title: 'Systeme de combos', branch: `ai/chat-${t.chat.id}-systeme-de-combos`, renamed: true })
  const after = getChat(db, t.project.id, t.chat.id)!
  assert.deepEqual([after.title, after.branch], ['Systeme de combos', `ai/chat-${t.chat.id}-systeme-de-combos`])
  assert.equal(wantsAiTitle(db, t.chat.id), false, 'une seule fois')
  assert.equal(aiTitle(db, t.chat.id, 'Autre nom')!.renamed, false)
  // renomme par l utilisateur avant la reponse de l IA : son titre reste
  const c2 = createChat(db, t.project.id)
  titleFromFirstMessage(db, c2, 'Une palette pour le lobby')
  renameChat(db, t.project.id, c2.id, 'Mon titre')
  assert.equal(wantsAiTitle(db, c2.id), false)
  assert.deepEqual(aiTitle(db, c2.id, 'Palette du lobby'), { title: 'Mon titre', branch: getChat(db, t.project.id, c2.id)!.branch, renamed: false })
  // branche deja ouverte : le nom ne change plus
  const c3 = createChat(db, t.project.id)
  titleFromFirstMessage(db, c3, 'Une boutique')
  db.prepare('UPDATE chats SET branch_open = 1 WHERE id = ?').run(c3.id)
  assert.equal(aiTitle(db, c3.id, 'Boutique')!.renamed, false)
  // garde-fous : jeton
  assert.equal((await t.c.app.request(`${ORIGIN}/api/worker/chat-title`, { method: 'POST', headers: { authorization: 'Bearer faux', 'content-type': 'application/json' }, body: '{}' })).status, 403)
})
