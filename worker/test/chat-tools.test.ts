import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BALANCING_GUIDE } from '../src/balancing-context.ts'
import { chatTools, type ChatToolsState } from '../src/chat-tools.ts'

const LIVE = { signal: new AbortController().signal }
/** Un faux git : seule l'ouverture de la branche compte ici. */
const setup = (branchOpen: boolean) => {
  const git = { projectPaths: () => ({ worktree: 'W', repo: 'R' }), exec: async () => 'abc\n', handlers: { 'git.prepare': async () => ({ created: true, newBranch: true }) } }
  const s = { git, ctx: { ...LIVE, event() {} }, atelier: 'A', project: { slug: 'jeu', url: 'u', branch: 'ai/chat-1' }, branchOpen, startHead: null, referenceReady: false } as unknown as ChatToolsState
  const project = chatTools(s).find((t) => t.name === 'project')!
  return async (action: string) => ((await project.run({ action }, LIVE.signal)).content[0] as { text: string }).text
}

test('project : les conventions de balancing viennent avec l\'ouverture de la branche (une fois), et a la demande', async () => {
  const fresh = setup(false)
  assert.ok((await fresh('open_branch')).endsWith(BALANCING_GUIDE))
  assert.ok(!(await fresh('open_branch')).includes('CONVENTIONS'), 'pas de repetition')
  const open = setup(true)
  assert.ok(!(await open('open_branch')).includes('CONVENTIONS'))
  assert.equal(await open('balancing'), BALANCING_GUIDE, 'un chat dont la branche etait deja ouverte peut les lire')
})
