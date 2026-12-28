import type { Context, Hono } from 'hono'
import type { Env } from './app.ts'
import type { Db } from './db.ts'
import { getConnection, getToken } from './github-connection.ts'
import { GithubError, type GithubFactory } from './github.ts'
import { experiencesPage, newProjectPage, projectPage, projectsPage, type ExperiencePlaces, type NewProjectForm, type PlacesByAccount } from './project-views.ts'
import {
  addExperience, createProject, deleteExperience, deleteProject, getExperience, getProject, listExperiences, listProjects, parseRepo, parseRobloxId,
  slugify, updateExperiencePlace, updateProject, type ExperienceKind, type Project,
} from './projects.ts'
import { resolvePlace } from './place-choice.ts'
import { publishLastSaved } from './place-publish.ts'
import { listBenches, releaseTestingBench } from './place-leases.ts'
import { activateRogit, commitTestingPlace, rogitIgnore, rogitRepos, rojoProjectPath, type RogitCtx } from './place-rogit.ts'
import { repoName, type Rogit } from './rogit.ts'
import { buildableSlots, buildPayload } from './place-build.ts'
import { checkGroupAccess, getAccount, listAccounts, listAuthorizedGroups, listKnownPlaces, manageableGroups, ownerKey, usableKey, type RobloxAccount } from './roblox-accounts.ts'
import type { RobloxClient } from './roblox.ts'
import { SlotError, addSlot, forgetSlot, getSlot, listSlots, placeSlots, setPlaceSlot, setSlotJob, syncSlots } from './slots.ts'
import { deleteSoundsOfProject } from './sounds.ts'
import { messagePage } from './views.ts'
import type { WorkerHub } from './worker-hub.ts'

type Status = 200 | 400 | 403 | 404 | 409 | 502
type Auth = NonNullable<Context<Env>['var']['auth']>

interface Ctx {
  db: Db
  githubFor: GithubFactory
  roblox: RobloxClient
  hub: WorkerHub
  rogit: Rogit
  publishOpts?: RogitCtx['publishOpts']
  html: (c: Context, body: string, status?: Status) => Response
  form: (c: Context) => Promise<{ s: (k: string) => string }>
  csrfOk: (c: Context, given: string) => boolean
  requireFull: (c: Context) => Auth | Response
}

const GROUP_UNVERIFIED = "Projet cree. L'acces du compte au groupe n'a pas pu etre verifie (sa cle n'a pas le droit de lire les appartenances) : verifie que ce compte est bien membre du groupe."

const NOTICES: Record<string, string> = {
  slotadding: 'Emplacement enregistre : son dossier est en cours de creation dans le depot par un Worker.', slotremoving: "Suppression de l'emplacement en cours dans le depot.", slotforgotten: 'Emplacement oublie.', slotlinked: 'Association enregistree.',
  created: 'Projet cree.', updated: 'Projet mis a jour.', added: 'Experience ajoutee.', placechanged: 'Place mise a jour.', removed: 'Experience retiree.', deleted: 'Projet supprime.',
  leasereleased: 'Place de test liberee (son etat est commite sur la branche RoGit du chat) : elle est de nouveau disponible.',
  publishing: "Publication envoyee a Roblox, encore en cours de traitement : verifie l'historique des versions de la place dans quelques instants.",
}
/** Message apres « Publish last saved » : ?n=published&p=<place>&v=<version> (valeurs verifiees : chiffres seulement). */
const publishedNotice = (place: string | undefined, version: string | undefined) =>
  `Derniere version sauvegardee publiee${/^\d{1,20}$/.test(place ?? '') ? ` sur la place ${place}` : ''}${/^\d{1,12}$/.test(version ?? '') ? ` (version ${version})` : ''}.`

export function projectRoutes(app: Hono<Env>, ctx: Ctx) {
  const { db, githubFor, roblox, hub, rogit, html, form, csrfOk, requireFull } = ctx

  // Garde commune : session complete + jeton CSRF (pour les POST) + projet appartenant a l'utilisateur.
  const guard = async (c: Context, opts: { post?: boolean; project?: boolean } = {}) => {
    const a = requireFull(c)
    if (a instanceof Response) return { res: a } as const
    const f = opts.post ? await form(c) : { s: (_: string) => '' }
    if (opts.post && !csrfOk(c, f.s('csrf'))) return { res: c.text('Jeton invalide', 403) } as const
    let project: Project | undefined
    if (opts.project) {
      const id = c.req.param('id')
      project = /^\d{1,12}$/.test(id ?? '') ? getProject(db, a.user.id, Number(id)) : undefined
      if (!project) {
        const m = messagePage('Projet introuvable', 'Ce projet n\'existe pas ou ne t\'appartient pas.', 404)
        return { res: html(c, m.html, 404) } as const
      }
    }
    return { a, f, project } as const
  }

  const pendingWarnings = new Map<number, string>()
  const viewer = (a: Auth) => ({ email: a.user.email, csrf: a.session.csrf })

  // --- liste ----------------------------------------------------------------------------------------------------------------
  app.get('/projects', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    return html(c, projectsPage({ ...viewer(g.a), projects: listProjects(db, g.a.user.id), notice: NOTICES[c.req.query('n') ?? ''] }))
  })

  // --- creation -------------------------------------------------------------------------------------------------------------
  // Comptes Roblox de l'utilisateur et, pour aider a choisir un groupe, ceux que chaque compte a autorise (lecture au mieux, 4 s max).
  const robloxChoices = async (userId: number) => {
    const accounts = listAccounts(db, userId)
    const timeout = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000).unref())])
    return Promise.all(accounts.map(async (acc) => ({
      id: acc.id, label: acc.label, invalid: acc.status !== 'ok',
      groups: acc.status === 'ok' ? await timeout(listAuthorizedGroups(db, roblox, acc).then(manageableGroups)).catch(() => null) : null,
    })))
  }

  // Places connues de chaque compte (lecture au mieux : 4 s au maximum, mise en cache 5 min) ; null = liste indisponible.
  const placeChoices = async (userId: number, onlyAccountId?: number | null, owner?: string): Promise<PlacesByAccount[]> => {
    const timeout = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000).unref())])
    const accounts = listAccounts(db, userId).filter((a) => a.status === 'ok' && (onlyAccountId == null || a.id === onlyAccountId))
    return Promise.all(accounts.map(async (a) => ({ accountId: a.id, label: a.label, places: await timeout(listKnownPlaces(db, roblox, a).then((l) => (owner ? l.filter((p) => ownerKey(p.owner) === owner) : l))).catch(() => null) })))
  }

  const newPage = async (c: Context, a: Auth, form: NewProjectForm, error?: string, status: Status = 200) =>
    html(c, newProjectPage({
      ...viewer(a), error, form, accounts: await robloxChoices(a.user.id), places: await placeChoices(a.user.id), githubLogin: getConnection(db, a.user.id)?.login ?? null,
      defaults: (() => {
        const gc = getConnection(db, a.user.id)
        return { template: gc?.template_repo ?? '', branch: gc?.template_branch ?? '', owner: gc?.default_owner ?? gc?.login ?? '' }
      })(),
    }), status)

  app.get('/projects/new', async (c) => {
    const g = await guard(c)
    if ('res' in g) return g.res
    return newPage(c, g.a, {})
  })

  app.post('/projects', async (c) => {
    const g = await guard(c, { post: true })
    if ('res' in g) return g.res
    const { a, f } = g
    const s = f.s
    const mode = (['template', 'existing', 'none'].includes(s('repoMode')) ? s('repoMode') : 'none') as 'template' | 'existing' | 'none'
    const values: NewProjectForm = {
      releaseKnown: s('releaseKnown').trim(), releaseUniverseId: s('releaseUniverseId').trim(), releasePlaceId: s('releasePlaceId').trim(),
      devKnown: s('devKnown').trim(), devUniverseId: s('devUniverseId').trim(), devPlaceId: s('devPlaceId').trim(),
      name: s('name').trim(), robloxAccountId: s('robloxAccountId').trim(), groupId: s('groupId').trim() || s('groupIdManual').trim(), groupIdManual: s('groupIdManual').trim(), repoMode: mode,
      template: s('template').trim(), branch: s('branch').trim(), owner: s('owner').trim(), isPrivate: s('isPrivate') === '1', existing: s('existing').trim(),
    }
    const fail = (msg: string, status: Status = 400) => newPage(c, a, values, msg, status)

    if (!values.name || values.name.length > 60) return fail('Le nom doit faire entre 1 et 60 caracteres.')

    // compte Roblox obligatoire, et le groupe (facultatif) doit etre accessible via SON jeton ; verifie AVANT de creer quoi que ce soit
    if (listAccounts(db, a.user.id).length === 0) return fail('Connecte d\'abord un compte Roblox (page Compte) : un projet en a besoin pour publier.')
    const account = /^\d{1,12}$/.test(values.robloxAccountId ?? '') ? getAccount(db, a.user.id, Number(values.robloxAccountId)) : undefined
    if (!account) return fail('Choisis un compte Roblox parmi ceux que tu as connectes.')
    if (account.status !== 'ok') return fail(`La cle du compte Roblox « ${account.label} » n'est plus valide : mets-la a jour (page Compte).`)
    let groupId: number | null = null
    let groupName: string | null = null
    let groupWarning: string | undefined
    if (values.groupId) {
      groupId = parseRobloxId(values.groupId)
      if (groupId === null) return fail('Identifiant de groupe invalide (chiffres uniquement).')
      const check = await checkGroupAccess(db, roblox, account, groupId)
      if (!check.ok) return fail(check.error, check.status)
      groupName = check.name
      if (!check.verified) groupWarning = GROUP_UNVERIFIED
    }

    // places Release / Dev (facultatives) : verifiees avant de creer quoi que ce soit
    const release = await resolvePlace(db, roblox, account, { known: values.releaseKnown ?? '', universeId: values.releaseUniverseId ?? '', placeId: values.releasePlaceId ?? '' }, 'Release', groupId)
    if (!release.ok) return fail(release.error, release.status)
    const dev = await resolvePlace(db, roblox, account, { known: values.devKnown ?? '', universeId: values.devUniverseId ?? '', placeId: values.devPlaceId ?? '' }, 'Dev', groupId)
    if (!dev.ok) return fail(dev.error, dev.status)
    if (release.place && dev.place && release.place.placeId === dev.place.placeId) return fail('La release et la dev ne peuvent pas etre la meme place.')

    let githubRepo: string | null = null
    let warning: string | undefined
    if (mode === 'existing') {
      githubRepo = parseRepo(values.existing ?? '')
      if (!githubRepo) return fail('Depot invalide : attendu « proprietaire/depot » ou une URL GitHub.')
    } else if (mode === 'template') {
      const token = getToken(db, a.user.id)
      if (!token) return fail("Connecte d'abord ton compte GitHub (page Compte) pour creer un depot depuis un template.")
      if (!/^[\w.-]+\/[\w.-]+$/.test(values.template ?? '')) return fail('Depot template invalide : attendu « proprietaire/depot ».')
      if (values.owner && !/^[A-Za-z0-9-]{1,39}$/.test(values.owner)) return fail('Proprietaire GitHub invalide.')
      if (values.branch && !/^[\w./-]{1,200}$/.test(values.branch)) return fail('Nom de branche invalide.')
      const gh = githubFor(token)
      try {
        const repo = await gh.createFromTemplate({
          template: values.template!, branch: values.branch || undefined, name: slugify(values.name), owner: values.owner || undefined,
          description: `${values.name} (projet Roblox)`, isPrivate: values.isPrivate !== false,
        })
        githubRepo = repo.fullName
        warning = repo.warning
      } catch (e) {
        let msg = e instanceof GithubError ? e.message : 'GitHub ne repond pas.'
        // « 404 Not Found » ne dit pas lequel de plusieurs problemes se pose : on cherche lequel
        if (e instanceof GithubError && e.status === 404) {
          const why = await gh.diagnoseTemplate(values.template!, values.owner || undefined).catch(() => null)
          if (why) msg = `${why} (reponse de GitHub : ${e.message})`
        }
        return fail(`Creation du depot impossible : ${msg}`.replace(/\.?$/, '.'), 502)
      }
    }

    const project = createProject(db, a.user.id, { name: values.name, groupId, groupName, githubRepo, robloxAccountId: account.id })
    if (release.place) addExperience(db, project.id, { kind: 'release', universeId: release.place.universeId, placeId: release.place.placeId })
    if (dev.place) addExperience(db, project.id, { kind: 'dev', universeId: dev.place.universeId, placeId: dev.place.placeId })
    // l'avertissement (branche non appliquee) est garde le temps d'un affichage, sans passer par l'URL
    if (warning || groupWarning) pendingWarnings.set(project.id, [groupWarning, warning].filter(Boolean).join(' '))
    return c.redirect(`/projects/${project.id}?n=created`, 303)
  })

  const takeWarning = (id: number) => { const w = pendingWarnings.get(id); pendingWarnings.delete(id); return w }

  // --- detail ---------------------------------------------------------------------------------------------------------------
  const notice = (c: Context) => (c.req.query('n') === 'published' ? publishedNotice(c.req.query('p'), c.req.query('v')) : NOTICES[c.req.query('n') ?? ''])
  const detail = async (c: Context, a: Auth, project: Project, extra: { error?: string; slotError?: string; notice?: string } = {}, status: Status = 200) => {
    syncSlots(db, project.id)
    const slots = listSlots(db, project.id)
    const repos = await rogitRepos(rogit)
    const rogitState = { installed: !!rogit.bin, active: [...(slots.length ? slots.map((s) => s.name) : [null])].filter((s) => repos.has(repoName(project.id, s))) }
    return html(c, projectPage({
      ...viewer(a), project, accounts: await robloxChoices(a.user.id), slots, rogit: rogitState,
      notice: extra.notice ?? notice(c), error: extra.error ?? takeWarning(project.id), slotError: extra.slotError,
    }), status)
  }

  // Onglet Experiences : les places de chaque univers (API publique de Roblox, gardee une minute) et leur emplacement.
  const placesCache = new Map<string, { at: number; places: { placeId: string; name: string }[] }>()
  const universePlaces = async (universeId: string) => {
    const hit = placesCache.get(universeId)
    if (hit && Date.now() - hit.at < 60_000) return hit.places
    const places = await roblox.listUniversePlaces(universeId)
    placesCache.set(universeId, { at: Date.now(), places })
    return places
  }
  const expPage = async (c: Context, a: Auth, project: Project, extra: { experienceError?: string; notice?: string } = {}, status: Status = 200) => {
    syncSlots(db, project.id)
    const experiences = listExperiences(db, project.id)
    const expPlaces = new Map<number, ExperiencePlaces>()
    await Promise.all(experiences.map(async (e) => {
      const links = placeSlots(db, e.id)
      let places = await universePlaces(String(e.universe_id))
      if (!places.some((p) => p.placeId === String(e.place_id))) places = [{ placeId: String(e.place_id), name: e.label }, ...places] // l'API n'a pas tout liste
      expPlaces.set(e.id, { places, bySlot: new Map(links.map((l) => [l.slot_id, String(l.place_id)])), slotOf: new Map(links.map((l) => [String(l.place_id), l.slot_id])) })
    }))
    return html(c, experiencesPage({
      ...viewer(a), project, experiences, benches: listBenches(db, project.id), slots: listSlots(db, project.id), expPlaces,
      places: await placeChoices(a.user.id, project.roblox_account_id ?? -1, project.roblox_group_id ? `group:${project.roblox_group_id}` : 'user'),
      notice: extra.notice ?? notice(c), experienceError: extra.experienceError,
    }), status)
  }

  app.get('/projects/:id{[0-9]+}', async (c) => {
    const g = await guard(c, { project: true })
    if ('res' in g) return g.res
    return detail(c, g.a, g.project!)
  })

  app.post('/projects/:id{[0-9]+}', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    const name = f.s('name').trim()
    const groupRaw = f.s('groupId').trim() || f.s('groupIdManual').trim()
    const repoRaw = f.s('repo').trim()
    const accountRaw = f.s('robloxAccountId').trim()
    if (!name || name.length > 60) return detail(c, a, project!, { error: 'Le nom doit faire entre 1 et 60 caracteres.' }, 400)
    const account: RobloxAccount | undefined = /^\d{1,12}$/.test(accountRaw) ? getAccount(db, a.user.id, Number(accountRaw)) : undefined
    if (!account) return detail(c, a, project!, { error: 'Choisis un compte Roblox parmi ceux que tu as connectes.' }, 400)
    if (account.status !== 'ok') return detail(c, a, project!, { error: `La cle du compte Roblox « ${account.label} » n'est plus valide : mets-la a jour (page Compte).` }, 400)
    let groupId = groupRaw ? parseRobloxId(groupRaw) : null
    if (groupRaw && groupId === null) return detail(c, a, project!, { error: 'Identifiant de groupe invalide (chiffres uniquement).' }, 400)
    let resolvedName: string | null = null
    if (groupId !== null) {
      const check = await checkGroupAccess(db, roblox, account, groupId)
      if (!check.ok) return detail(c, a, project!, { error: check.error }, check.status)
      resolvedName = check.name
    }
    const githubRepo = repoRaw ? parseRepo(repoRaw) : null
    if (repoRaw && !githubRepo) return detail(c, a, project!, { error: 'Depot invalide : attendu « proprietaire/depot » ou une URL GitHub.' }, 400)
    updateProject(db, a.user.id, project!.id, { name, groupId, groupName: resolvedName, githubRepo, robloxAccountId: account.id })
    return c.redirect(`/projects/${project!.id}?n=updated`, 303)
  })

  app.post('/projects/:id{[0-9]+}/delete', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    if (f.s('confirm').trim() !== project!.name) return detail(c, a, project!, { error: 'Le nom saisi ne correspond pas : le projet n\'a pas ete supprime.' }, 400)
    deleteSoundsOfProject(db, project!.id) // sauf ceux de la bibliotheque, qui appartiennent au compte
    deleteProject(db, a.user.id, project!.id)
    return c.redirect('/projects?n=deleted', 303)
  })

  // --- emplacements du jeu (lobby, game...) : une tache git sur un Worker cree ou supprime places/<nom> dans le depot, commite et pousse -------------
  const slotJob = (a: Auth, project: Project, action: 'add' | 'remove', name: string, port: number) =>
    hub.enqueue(a.user.id, 'git.slot', { project: project.slug, url: `https://github.com/${project.github_repo}.git`, action, name, port }, { requires: ['git'] })

  app.post('/projects/:id{[0-9]+}/slots', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    if (!project!.github_repo) return detail(c, a, project!, { slotError: "Ce projet n'a pas de depot GitHub." }, 400)
    let slot
    try { slot = addSlot(db, project!.id, f.s('name').trim()) } catch (e) {
      if (e instanceof SlotError) return detail(c, a, project!, { slotError: e.message }, e.status)
      throw e
    }
    setSlotJob(db, slot.id, 'creating', slotJob(a, project!, 'add', slot.name, slot.rojo_port))
    return c.redirect(`/projects/${project!.id}?n=slotadding#slots`, 303)
  })

  app.post('/projects/:id{[0-9]+}/slots/:sid{[0-9]+}/delete', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, project } = g
    syncSlots(db, project!.id)
    const slot = getSlot(db, project!.id, Number(c.req.param('sid')))
    if (!slot) return detail(c, a, project!, { slotError: 'Emplacement introuvable.' }, 404)
    if (slot.status !== 'ready') return detail(c, a, project!, { slotError: 'Cet emplacement a deja une operation en cours.' }, 409)
    if (!project!.github_repo) return detail(c, a, project!, { slotError: "Ce projet n'a pas de depot GitHub." }, 400)
    setSlotJob(db, slot.id, 'removing', slotJob(a, project!, 'remove', slot.name, slot.rojo_port))
    return c.redirect(`/projects/${project!.id}?n=slotremoving#slots`, 303)
  })

  // Activation de RoGit pour un emplacement (ou pour le projet sans emplacements) : voir activateRogit (DEVELOP republiee avec ses identifiants).
  app.post('/projects/:id{[0-9]+}/rogit', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    syncSlots(db, project!.id)
    const slots = listSlots(db, project!.id).filter((s) => s.status === 'ready')
    const raw = f.s('slot').trim()
    const slot = raw ? slots.find((s) => s.name === raw)?.name : null
    if (slot === undefined || (!raw && slots.length)) return detail(c, a, project!, { slotError: 'Emplacement introuvable.' }, 404)
    // le .rogitignore exclut ce que Rojo gere : lu dans le fichier projet de l'emplacement, sur la branche principale du depot GitHub
    let rojo: { path: string; json: string } | null = null
    if (project!.github_repo) {
      const token = getToken(db, a.user.id)
      if (!token) return detail(c, a, project!, { slotError: "Connecte ton compte GitHub (page Compte) : RoGit doit lire le fichier projet Rojo de l'emplacement pour exclure ce que Rojo gere." }, 409)
      const path = rojoProjectPath(slot)
      try {
        const json = await githubFor(token).getFile(project!.github_repo, path)
        if (json !== null) { JSON.parse(json); rojo = { path, json } }
      } catch (e) {
        const why = e instanceof GithubError ? e.message : e instanceof SyntaxError ? `${path} n'est pas du JSON valide` : 'GitHub ne repond pas'
        return detail(c, a, project!, { slotError: `Lecture du fichier projet Rojo impossible (${why}) : rien n'a ete change.` }, 502)
      }
    }
    const r = await activateRogit({ db, roblox, rogit, publishOpts: ctx.publishOpts }, a.user.id, project!, slot, rogitIgnore(rojo))
    if (!r.ok) return detail(c, a, project!, { slotError: r.error }, 409)
    return detail(c, a, project!, { notice: r.message })
  })

  // Construction de DEVELOP (code de la branche principale + 3D de RoGit main), pour un emplacement ou pour tous : une tache « place.build » sur un
  // Worker (compilation + rojo build), qui renvoie le code au Host pour l'assemblage et la publication (voir place-build.ts).
  app.post('/projects/:id{[0-9]+}/develop-build', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    if (!project!.github_repo) return detail(c, a, project!, { slotError: "Ce projet n'a pas de depot GitHub : pas de code a construire." }, 400)
    syncSlots(db, project!.id)
    const { slots, skipped } = buildableSlots(db, project!)
    const raw = f.s('slot').trim()
    const chosen = raw ? slots.filter((s) => s === raw) : slots
    if (!chosen.length) return detail(c, a, project!, { slotError: raw ? `L'emplacement ${raw} n'a pas de place DEVELOP associee (onglet Experiences, experience Dev).` : "Aucune place DEVELOP a construire : ajoute l'experience Dev du projet (onglet Experiences) et associe ses places aux emplacements." }, 409)
    const jobId = hub.enqueue(a.user.id, 'place.build', buildPayload(project!, chosen, 'Construction demandee depuis la page du projet'), { requires: ['git'] })
    const what = chosen.map((s) => s ?? 'DEVELOP').join(', ')
    return detail(c, a, project!, { notice: `Construction de DEVELOP lancee (${what}) : tache n°${jobId}, suivie sur la page des taches.${!raw && skipped.length ? ` Ignore(s), sans place DEVELOP associee : ${skipped.join(', ')}.` : ''}${hub.hasCapable(a.user.id, ['git']) ? '' : ' Aucun Worker avec git n\'est connecte : elle partira a sa connexion.'}` })
  })

  // Une creation echouee : rien n'a ete pousse, on oublie simplement l'emplacement.
  app.post('/projects/:id{[0-9]+}/slots/:sid{[0-9]+}/forget', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    if (!forgetSlot(db, g.project!.id, Number(c.req.param('sid')))) return detail(c, g.a, g.project!, { slotError: 'Seul un emplacement dont la creation a echoue peut etre oublie.' }, 404)
    return c.redirect(`/projects/${g.project!.id}?n=slotforgotten#slots`, 303)
  })

  // --- experiences ----------------------------------------------------------------------------------------------------------
  // La place se choisit dans la liste des places du compte du projet, ou par identifiants saisis a la main.
  const accountOf = (a: Auth, project: Project) => (project.roblox_account_id ? getAccount(db, a.user.id, project.roblox_account_id) : undefined)

  app.get('/projects/:id{[0-9]+}/experiences', async (c) => {
    const g = await guard(c, { project: true })
    if ('res' in g) return g.res
    return expPage(c, g.a, g.project!)
  })

  // Quelle place de l'univers de l'experience correspond a quel emplacement (slot vide : retire l'association de cette place).
  app.post('/projects/:id{[0-9]+}/experiences/:eid{[0-9]+}/places/:pid{[0-9]+}', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    const e = getExperience(db, project!.id, Number(c.req.param('eid')))
    if (!e) return expPage(c, a, project!, { experienceError: 'Experience introuvable.' }, 404)
    const placeId = Number(c.req.param('pid'))
    const known = placeId === e.place_id || (await universePlaces(String(e.universe_id))).some((p) => p.placeId === String(placeId))
    if (!known) return expPage(c, a, project!, { experienceError: "Cette place n'appartient pas a l'univers de l'experience." }, 400)
    const raw = f.s('slot')
    if (raw !== '' && !/^\d{1,12}$/.test(raw)) return expPage(c, a, project!, { experienceError: 'Emplacement inconnu.' }, 400)
    try { setPlaceSlot(db, project!.id, e.id, placeId, raw === '' ? null : Number(raw)) } catch (err) {
      if (err instanceof SlotError) return expPage(c, a, project!, { experienceError: err.message }, 404)
      throw err
    }
    return c.redirect(`/projects/${project!.id}/experiences?n=slotlinked`, 303)
  })

  app.post('/projects/:id{[0-9]+}/experiences', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    const kind = f.s('kind') as ExperienceKind
    const r = await resolvePlace(db, roblox, accountOf(a, project!), { known: f.s('known'), universeId: f.s('universeId'), placeId: f.s('placeId') }, 'Place', project!.roblox_group_id)
    if (!r.ok) return expPage(c, a, project!, { experienceError: r.error }, r.status)
    if (!r.place) return expPage(c, a, project!, { experienceError: 'Choisis une place dans la liste ou saisis ses identifiants.' }, 400)
    const added = addExperience(db, project!.id, { kind, universeId: r.place.universeId, placeId: r.place.placeId, label: f.s('label') })
    if (!added.ok) return expPage(c, a, project!, { experienceError: added.error }, 400)
    return c.redirect(`/projects/${project!.id}/experiences?n=added`, 303)
  })

  // Changer la place d'une experience existante (release, dev ou banc d'essai).
  app.post('/projects/:id{[0-9]+}/experiences/:eid{[0-9]+}/place', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, f, project } = g
    const eid = Number(c.req.param('eid'))
    if (!getExperience(db, project!.id, eid)) return expPage(c, a, project!, { experienceError: 'Experience introuvable.' }, 404)
    const r = await resolvePlace(db, roblox, accountOf(a, project!), { known: f.s('known'), universeId: f.s('universeId'), placeId: f.s('placeId') }, 'Place', project!.roblox_group_id)
    if (!r.ok) return expPage(c, a, project!, { experienceError: r.error }, r.status)
    if (!r.place) return expPage(c, a, project!, { experienceError: 'Choisis une place dans la liste ou saisis ses identifiants.' }, 400)
    const u = updateExperiencePlace(db, project!.id, eid, r.place.universeId, r.place.placeId)
    if (!u.ok) return expPage(c, a, project!, { experienceError: u.error }, 400)
    return c.redirect(`/projects/${project!.id}/experiences?n=placechanged`, 303)
  })

  // « Publish last saved » : la derniere version sauvegardee de la place devient la version publiee (voir place-publish.ts).
  const publishing = new Set<number>() // experiences en cours de publication : un double clic ne lance pas deux envois
  app.post('/projects/:id{[0-9]+}/experiences/:eid{[0-9]+}/publish', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, project } = g
    const e = getExperience(db, project!.id, Number(c.req.param('eid')))
    if (!e) return expPage(c, a, project!, { experienceError: 'Experience introuvable.' }, 404)
    const fail = (msg: string, status: Status = 502) => expPage(c, a, project!, { experienceError: `Publication de « ${e.label} » impossible : ${msg}` }, status)
    const account = accountOf(a, project!)
    if (!account) return fail('ce projet n\'a pas de compte Roblox rattache.', 400)
    let key: string
    try { key = usableKey(db, account) } catch (err) { return fail(err instanceof Error ? err.message : 'cle invalide.', 400) }
    if (publishing.has(e.id)) return fail('une publication de cette place est deja en cours.', 400)
    publishing.add(e.id)
    try {
      const r = await publishLastSaved(roblox, key, String(e.place_id))
      if (r.status === 'failed') return fail(r.error)
      if (r.status === 'publishing') return c.redirect(`/projects/${project!.id}/experiences?n=publishing`, 303)
      return c.redirect(`/projects/${project!.id}/experiences?n=published&p=${e.place_id}${r.version ? `&v=${r.version}` : ''}`, 303)
    } finally { publishing.delete(e.id) }
  })

  // Places de test : l'utilisateur libere une place en test (l'IA a fini, il a teste). Une place en travail appartient a l'IA : il ne peut pas la liberer.
  app.post('/projects/:id{[0-9]+}/experiences/:eid{[0-9]+}/lease/release', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    const { a, project } = g
    const eid = Number(c.req.param('eid'))
    // ce que l'utilisateur a pu changer a la main pendant son test est commite sur la branche RoGit du chat avant que la place ne soit rendue
    const bench = listBenches(db, project!.id).find((x) => x.experience.id === eid)
    const l = bench?.lease
    if (l) {
      try { await commitTestingPlace({ db, roblox, rogit }, a.user.id, project!, { ...l, experience: bench.experience }, l.chat_title) } catch (e) {
        return expPage(c, a, project!, { experienceError: `La place n'est pas liberee : commit RoGit de son etat impossible (${e instanceof Error ? e.message : 'erreur'}).` }, 502)
      }
    }
    if (!releaseTestingBench(db, project!.id, eid)) return expPage(c, a, project!, { experienceError: "Cette place n'est pas en test." }, 404)
    return c.redirect(`/projects/${project!.id}/experiences?n=leasereleased`, 303)
  })

  app.post('/projects/:id{[0-9]+}/experiences/:eid{[0-9]+}/delete', async (c) => {
    const g = await guard(c, { post: true, project: true })
    if ('res' in g) return g.res
    deleteExperience(db, g.project!.id, Number(c.req.param('eid')))
    return c.redirect(`/projects/${g.project!.id}/experiences?n=removed`, 303)
  })
}
