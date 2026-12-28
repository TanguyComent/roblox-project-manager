import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ChatToolsState } from '../src/chat-tools.ts'
import { gitProblem, gitTool } from '../src/git-tool.ts'
import { createGit } from '../src/git.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-gt-'))
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()

async function setup() {
  const seed = tmp()
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, 'a.txt'), 'un\n')
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'init')
  const bare = join(tmp(), 'remote.git')
  git(seed, 'clone', '-q', '--bare', '.', bare)
  const ws = tmp()
  const g = createGit({ workspace: () => ws, allowUrl: () => true })
  const ctx = { signal: new AbortController().signal, event: () => {} }
  await g.handlers['git.prepare']({ ...ctx, jobId: 1, payload: { project: 'jeu', url: bare, branch: 'ai/x' } })
  const state: ChatToolsState = { git: g, ctx, atelier: tmp(), project: { slug: 'jeu', url: bare, branch: 'ai/x' }, branchOpen: true, startHead: null, referenceReady: true }
  const tool = gitTool(state)
  const call = async (...args: string[]) => { const r = await tool.run({ args }, ctx.signal); return { error: !!r.isError, text: (r.content[0] as { text: string }).text } }
  return { dir: g.projectPaths('jeu', 'ai/x').worktree, state, call, push: () => g.handlers['git.push']({ ...ctx, jobId: 1, payload: { project: 'jeu', branch: 'ai/x' } }) }
}

test('git : liste blanche des sous-commandes et des options', () => {
  const ok = (...a: string[]) => assert.equal(gitProblem(a).problem, null, a.join(' '))
  const no = (...a: string[]) => assert.ok(gitProblem(a).problem, a.join(' '))
  ok('add', '-A'); ok('add', '--', '-bizarre.txt'); ok('commit', '-am', 'x'); ok('commit', '--message=a b', 'src'); ok('commit', '-m', '--exec=x'); ok('commit', '--amend', '--no-edit')
  ok('restore', '--staged', '--source=HEAD~1', 'a.txt'); ok('reset', '--soft', 'HEAD~1'); ok('revert', '--no-edit', 'HEAD'); ok('merge', '--abort'); ok('rm', '-rf', 'vieux')
  for (const c of ['push', 'remote', 'config', 'checkout', 'switch', 'branch', 'clone', 'rebase', 'bisect', 'submodule', 'worktree', 'fetch', 'stash', 'constructor', 'log']) no(c)
  no('-C', '/', 'add', '-A'); no('-c', 'alias.add=!calc', 'add'); no('--git-dir=/x', 'add')
  no('add', '--pathspec-from-file=/x'); no('add', '-f', '.env'); no('commit', '-F', '/x'); no('commit', '--fil=/x', '-m', 'x'); no('commit'); no('commit', '-m'); no('commit', '--amend')
  no('revert', '-S', 'HEAD'); no('merge', 'origin/main'); no('merge'); no('reset', '--hard=x')
  assert.ok(gitProblem('add -A').problem); assert.ok(gitProblem([]).problem); assert.ok(gitProblem(['add', 1]).problem); assert.ok(gitProblem(['add', 'a\0b']).problem); assert.ok(gitProblem(['commit', '-m', 'x'.repeat(20_000)]).problem)
})

test('git : plusieurs commits avec leurs messages, erreurs lisibles, branche fermee', async () => {
  const t = await setup()
  writeFileSync(join(t.dir, 'a.txt'), 'deux\n'); writeFileSync(join(t.dir, 'b.txt'), 'b\n')
  const add = await t.call('add', 'a.txt')
  assert.match(add.text, /Pas encore commite \(2\)[\s\S]*b\.txt/)
  assert.match((await t.call('commit', '-m', 'Texte : « deux » à la place')).text, /HEAD : \w+ Texte : « deux » à la place[\s\S]*\?\? b\.txt/)
  await t.call('add', '-A')
  assert.match((await t.call('commit', '-m', 'Ajoute b')).text, /Tout est commite/)
  assert.deepEqual(git(t.dir, 'log', '--format=%s').split('\n'), ['Ajoute b', 'Texte : « deux » à la place', 'init'])
  await assert.rejects(t.call('commit', '-m', 'vide'), /git commit a echoue : .*nothing to commit/s)
  assert.match((await t.call('push')).text, /le Worker pousse/)
  t.state.branchOpen = false
  assert.match((await t.call('add', '-A')).text, /open_branch/)
})

test('git : un commit deja sur GitHub ne se reecrit pas', async () => {
  const t = await setup()
  assert.match((await t.call('commit', '--amend', '-m', 'x')).text, /deja sur GitHub/, 'le commit de la branche principale')
  const commit = async (n: string) => { writeFileSync(join(t.dir, n), n); await t.call('add', '-A'); await t.call('commit', '-m', n) }
  await commit('un'); await t.push(); await commit('deux')
  assert.equal((await t.call('commit', '--amend', '-m', 'deux bis')).error, false)
  assert.match((await t.call('reset', '--hard', 'HEAD~2')).text, /deja sur GitHub/)
  assert.match((await t.call('reset', '--hard', 'absent')).text, /commit inconnu/)
  assert.equal((await t.call('reset', '--soft', 'HEAD~1')).error, false)
  assert.equal(git(t.dir, 'log', '-1', '--format=%s'), 'un')
  await t.call('commit', '-m', 'deux')
  assert.equal((await t.call('revert', '--no-edit', 'HEAD~1')).error, false, 'aucun editeur attendu')
  await t.push()
})

test('git : ni hook du depot, ni depot imbrique : l outil ne fait pas sortir du bac a sable', async () => {
  const t = await setup()
  const hooks = join(t.dir, '.husky')
  mkdirSync(hooks)
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho x > hook-lance\n'); chmodSync(join(hooks, 'pre-commit'), 0o755)
  git(t.dir, 'config', 'core.hooksPath', '.husky')
  await t.call('add', '-A')
  await t.call('commit', '-m', 'avec hook')
  assert.equal(existsSync(join(t.dir, 'hook-lance')), false)
  git(t.dir, 'commit', '-q', '--allow-empty', '-m', 'temoin')
  assert.equal(existsSync(join(t.dir, 'hook-lance')), true, 'temoin : sans la protection, le hook est bien lance')

  const sub = join(t.dir, 'sub')
  mkdirSync(sub)
  git(sub, 'init', '-q'); writeFileSync(join(sub, 'f'), 'f'); git(sub, '-c', 'core.hooksPath=/dev/null', 'add', '.'); git(sub, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'f')
  writeFileSync(join(t.dir, 'c.txt'), 'c')
  await assert.rejects(t.call('add', '-A'), /depot git imbrique ecarte de l'index : sub/)
  assert.doesNotMatch(git(t.dir, 'ls-files', '-s'), /^160000/m)
  assert.match(git(t.dir, 'diff', '--cached', '--name-only'), /c\.txt/)
})
