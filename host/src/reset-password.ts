// Mot de passe oublie : a lancer sur la machine du Host (acces a sa base), dans un terminal :  npm run reset-password -- <e-mail>
// Le nouveau mot de passe est saisi deux fois, sans affichage. L'A2F du compte ne change pas (toujours demandee a la connexion) ;
// toutes les sessions ouvertes du compte sont fermees.
import { findUserByEmail, passwordProblem } from './auth.ts'
import { hashPassword } from './crypto.ts'
import { openDb } from './db.ts'

/** Lit une ligne sans l'afficher (terminal interactif). */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin
    if (!input.isTTY) { reject(new Error('Lance ce script dans un terminal interactif.')); return }
    process.stdout.write(question)
    input.setRawMode(true)
    input.resume()
    input.setEncoding('utf8')
    let value = ''
    const done = (err?: Error) => {
      input.setRawMode(false)
      input.pause()
      input.removeListener('data', onData)
      process.stdout.write('\n')
      if (err) reject(err); else resolve(value)
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done()
        if (ch === '\u0003') return done(new Error('Annule.'))
        if (ch === '\u007f' || ch === '\b') { value = [...value].slice(0, -1).join(''); continue }
        if (ch >= ' ') value += ch
      }
    }
    input.on('data', onData)
  })
}

async function main() {
  const email = (process.argv[2] ?? '').trim()
  if (!email) throw new Error('Usage : npm run reset-password -- <e-mail du compte>')
  const db = openDb()
  const user = findUserByEmail(db, email)
  if (!user) throw new Error(`Aucun compte pour ${email}.`)
  const pw = await askHidden('Nouveau mot de passe : ')
  const problem = passwordProblem(pw)
  if (problem) throw new Error(problem)
  if ((await askHidden('Confirme-le : ')) !== pw) throw new Error('Les deux saisies different : rien n\'a change.')
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(pw), user.id)
  const closed = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id).changes
  console.log(`Mot de passe change pour ${user.email}. ${closed} session(s) fermee(s). L'A2F reste demandee a la connexion.`)
}

main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
