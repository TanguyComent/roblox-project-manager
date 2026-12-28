// Outil `git` des chats Codex. Le bac a sable de Codex met .git en lecture seule : ses commandes ne peuvent ni indexer ni commiter. Il demande donc au Worker,
// qui lance git a sa place dans le dossier de la branche de travail, HORS du bac a sable.
//
// Cet outil ne doit pas devenir une porte de sortie du bac a sable. git sait lancer des programmes (hooks, alias, --exec, editeur) et ecrire ailleurs (--output,
// -C, clone) : sous-commandes et options sont donc sur liste blanche, le dossier est impose, et les hooks sont coupes (un hook versionne dans le depot, comme ceux
// de husky, est un fichier que l'IA peut modifier). Lire l'historique (status, diff, log) ne passe pas par ici : le shell de Codex sait deja le faire.
import type { ChatToolsState } from './chat-tools.ts'
import { GitError, type Git } from './git.ts'
import { JobCancelled, type JobContext } from './jobs.ts'
import { text, type ToolDef, type ToolResult } from './tools.ts'

/** Options admises : `flags` sans valeur, `values` avec une valeur (lettre seule : option courte). */
interface Spec { flags: string[]; values?: string[]; paths?: boolean }
const SEQUENCER = ['no-edit', 'n', 'no-commit', 'abort', 'continue', 'skip']
const COMMANDS: Record<string, Spec> = {
  add: { flags: ['A', 'all', 'u', 'update', 'N', 'intent-to-add'], paths: true },
  commit: { flags: ['a', 'all', 'q', 'quiet', 'amend', 'no-edit', 'allow-empty'], values: ['m', 'message'], paths: true },
  rm: { flags: ['r', 'f', 'force', 'q', 'quiet', 'cached'], paths: true },
  mv: { flags: ['f', 'force', 'k'], paths: true },
  restore: { flags: ['S', 'staged', 'W', 'worktree', 'ours', 'theirs'], values: ['s', 'source'], paths: true },
  reset: { flags: ['soft', 'mixed', 'hard', 'q', 'quiet'], paths: true },
  revert: { flags: SEQUENCER, values: ['m', 'mainline'] },
  'cherry-pick': { flags: [...SEQUENCER, 'x'], values: ['m', 'mainline'] },
  merge: { flags: ['abort', 'continue'] },
}
const HINT: Record<string, string> = {
  push: 'le Worker pousse la branche a la fin du tour',
  status: 'lance-le dans ton shell', diff: 'lance-le dans ton shell', log: 'lance-le dans ton shell', show: 'lance-le dans ton shell',
  fetch: "pour recuperer la branche principale : project, action « sync_main »", pull: "pour recuperer la branche principale : project, action « sync_main »",
  checkout: 'tu restes sur la branche de ce chat ; pour retablir un fichier : restore', switch: 'tu restes sur la branche de ce chat',
}
const MAX_ARGS_CHARS = 16_000 // la ligne de commande de Windows est limitee a 32 000 caracteres

/** Ce qui ne va pas dans une commande (null : admise), et ses arguments hors options. */
export function gitProblem(args: unknown): { problem: string | null; operands: string[]; options: Set<string> } {
  const operands: string[] = []
  const options = new Set<string>()
  const no = (problem: string) => ({ problem, operands, options })
  if (!Array.isArray(args) || !args.length || !args.every((a): a is string => typeof a === 'string')) return no('`args` doit etre une liste de textes, par exemple ["commit", "-m", "Message"].')
  if (args.some((a) => a.includes('\0')) || args.reduce((n, a) => n + a.length, 0) > MAX_ARGS_CHARS) return no('commande trop longue ou illisible.')
  const [name, ...rest] = args
  if (!Object.hasOwn(COMMANDS, name)) {
    return no(name.startsWith('-') ? 'commence par la sous-commande, sans « git » ni option avant elle : le dossier est deja celui de ta branche.'
      : `« git ${name.slice(0, 40)} » n'est pas permis${Object.hasOwn(HINT, name) ? ` : ${HINT[name]}` : ''}. Permis : ${Object.keys(COMMANDS).join(', ')}.`)
  }
  const spec = COMMANDS[name]
  const values = spec.values ?? []
  const bad = (opt: string) => no(`option « ${opt.slice(0, 40)} » non permise pour git ${name}. Permises : ${[...spec.flags, ...values].map((f) => (f.length > 1 ? `--${f}` : `-${f}`)).join(' ')}.`)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--') { operands.push(...rest.slice(i + 1)); break }
    if (a.startsWith('--')) {
      // nom exact seulement : git accepte les abreviations (« --exe »), la liste blanche non
      const eq = a.indexOf('=')
      const opt = a.slice(2, eq < 0 ? undefined : eq)
      if (opt.length < 2) return bad(a)
      if (values.includes(opt)) { if (eq < 0 && ++i >= rest.length) return no(`il manque la valeur de ${a}.`) }
      else if (!spec.flags.includes(opt) || eq >= 0) return bad(a)
      options.add(opt)
    } else if (a.startsWith('-') && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const c = a[k]
        if (values.includes(c)) { options.add(c); if (k === a.length - 1 && ++i >= rest.length) return no(`il manque la valeur de -${c}.`); break }
        if (!spec.flags.includes(c)) return bad(`-${c}`)
        options.add(c)
      }
    } else operands.push(a)
  }
  if (name === 'merge' && (operands.length || !options.size)) return no('« git merge » ne sert ici qu\'a finir (--continue) ou annuler (--abort) une fusion. Pour fusionner la branche principale : project, action « sync_main ».')
  if (name === 'commit' && !['m', 'message', 'no-edit'].some((x) => options.has(x))) return no('donne le message avec -m (ou --no-edit pour finir une fusion).')
  return { problem: null, operands, options }
}

// Hooks coupes, et un « editeur » qui accepte le message propose (personne n'est la pour le fermer).
export const SAFE = ['core.hooksPath=/dev/null', 'core.editor=true']

type Ctx = Pick<JobContext, 'signal' | 'event'>

/** git lance pour Codex dans le dossier de la branche : sans hooks, avec une identite si la machine n'en a pas, et sans depot imbrique dans l'index. */
export async function agentGit(git: Git, project: string, branch: string, args: string[], ctx: Ctx): Promise<string> {
  const run = (a: string[], config: string[] = []) => git.exec(project, branch, a, ctx, config)
  const quiet = (a: string[]) => run(a).catch((e: unknown) => { if (e instanceof JobCancelled) throw e; return '' })
  const identity = (await quiet(['config', 'user.email'])).trim() ? [] : ['user.name=RPM Worker', 'user.email=worker@rpm.local']
  const out = await run(args, [...SAFE, ...identity])
  if (args[0] === 'add') {
    // Un depot cree dans la branche (git init) deviendrait un sous-module, dont git lit la configuration, filtres compris, au prochain status : on l'ecarte.
    const links = (s: string) => s.split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1))
    const known = new Set(links(await quiet(['ls-tree', '-r', '-z', '--full-tree', 'HEAD'])))
    const added = links(await run(['ls-files', '-s', '-z'])).filter((p) => !known.has(p))
    if (added.length) {
      await run(['rm', '--cached', '-q', '-f', '--', ...added])
      throw new GitError(`depot git imbrique ecarte de l'index : ${added.slice(0, 5).join(', ')}. Supprime son dossier .git pour versionner ses fichiers.`)
    }
  }
  return out
}

export function gitTool(s: ChatToolsState): ToolDef {
  // Une commande a la fois : des sous-agents se disputeraient le verrou de l'index.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p }
  return {
    name: 'git',
    description: 'Lance git dans le dossier de la branche de travail (deja ouverte par project open_branch), hors du bac a sable : c\'est ainsi que tu COMMITES. '
      + '`args` : la sous-commande puis ses arguments, un element chacun, sans « git » : ["add", "-A"], puis ["commit", "-m", "Porte : ouverture au toucher"]. Chemins relatifs a la racine de la branche. '
      + `Permis : ${Object.keys(COMMANDS).join(', ')}. Pas de push (automatique a la fin du tour), pas de changement de branche. status, diff et log se lisent dans ton shell.`,
    inputSchema: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' }, minItems: 1 } }, required: ['args'] },
    run: (input, signal) => serial(async (): Promise<ToolResult> => {
      const { problem, operands, options } = gitProblem(input.args)
      if (problem) return text(`Refuse : ${problem}`, true)
      if (!s.project) return text("Ce projet n'a pas de depot GitHub : il n'y a rien a commiter.", true)
      if (!s.branchOpen) return text("La branche de travail n'est pas ouverte : appelle d'abord project avec l'action « open_branch ».", true)
      const args = input.args as string[]
      const { slug, branch } = s.project
      const ctx = { event: s.ctx.event, signal }
      const read = async (a: string[]) => (await s.git.exec(slug, branch, a, ctx)).trim()
      // Ce qui est deja sur GitHub ne se reecrit pas : le Worker ne force jamais un push, la branche ne pourrait plus etre poussee.
      const rewritten = async (range: string[]) => await read(['rev-list', '--count', ...range]) !== await read(['rev-list', '--count', ...range, '--not', '--remotes'])
      const target = args[0] === 'reset' && ['soft', 'mixed', 'hard'].some((x) => options.has(x)) ? operands[0] : undefined
      const commit = target ? await read(['rev-parse', '--verify', '--quiet', '--end-of-options', `${target}^{commit}`]).catch(() => null) : null
      if (target && !commit) return text(`Refuse : commit inconnu « ${target.slice(0, 60)} ».`, true)
      if ((options.has('amend') && await rewritten(['-n', '1', 'HEAD'])) || (commit && await rewritten([`${commit}..HEAD`]))) {
        return text('Refuse : ce commit est deja sur GitHub, il ne peut plus etre reecrit. Fais un nouveau commit, ou « revert » pour l\'annuler.', true)
      }
      const out = (await agentGit(s.git, slug, branch, args, ctx)).trim()
      const status = await read(['status', '--short', '--ignore-submodules=dirty'])
      const lines = status.split('\n').filter(Boolean)
      return text([
        out.slice(0, 4000) || 'Fait.',
        `HEAD : ${await read(['log', '-1', '--format=%h %s'])}`,
        lines.length ? `Pas encore commite (${lines.length}) :\n${lines.slice(0, 30).join('\n')}${lines.length > 30 ? '\n…' : ''}` : 'Tout est commite.',
      ].join('\n'))
    }),
  }
}
