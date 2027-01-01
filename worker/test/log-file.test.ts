import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { fileLog } from '../src/log-file.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'rpm-log-'))

test('journal : lignes datees, un seul ancien fichier garde, jamais d erreur', () => {
  const dir = tmp()
  const path = join(dir, 'worker.log')
  const log = fileLog(path, 100)
  log('12:00:00  premiere')
  assert.match(readFileSync(path, 'utf8'), /^\d{4}-\d{2}-\d{2} 12:00:00 {2}premiere\n$/)
  log('x'.repeat(200))
  log('apres')
  assert.match(readFileSync(join(dir, 'worker.1.log'), 'utf8'), /premiere/)
  assert.match(readFileSync(path, 'utf8'), /^\S+ apres\n$/)
  assert.doesNotThrow(() => fileLog(join(dir, 'absent', 'worker.log'))('rien'))
  assert.equal(existsSync(join(dir, 'absent')), false)
})

test('filet de securite : une promesse oubliee est notee et le processus continue ; une erreur fatale est notee et l arrete', () => {
  const path = join(tmp(), 'worker.log')
  const url = pathToFileURL(join(import.meta.dirname, '..', 'src', 'log-file.ts')).href
  const run = (body: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
    `import { fileLog, installSafetyNet } from ${JSON.stringify(url)}; installSafetyNet(fileLog(${JSON.stringify(path)})); ${body}`], { encoding: 'utf8' })

  const lost = run("Promise.reject(new Error('oubliee')); setTimeout(() => console.log('vivant'), 100)")
  assert.equal(lost.status, 0, lost.stderr)
  assert.match(lost.stdout, /vivant/)
  assert.match(readFileSync(path, 'utf8'), /ERREUR OUBLIEE .*Error: oubliee/)

  const fatal = run("setTimeout(() => { throw new Error('grave') }, 10); setTimeout(() => console.log('vivant'), 500)")
  assert.notEqual(fatal.status, 0)
  assert.doesNotMatch(fatal.stdout, /vivant/)
  assert.match(readFileSync(path, 'utf8'), /ERREUR FATALE .*Error: grave/)
})
