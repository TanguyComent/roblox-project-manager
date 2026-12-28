import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { MIGRATIONS } from '../src/db.ts'

// Migration 13 : les chats ne creent plus de branche a leur creation. On part d'une base de la version 12 (avec des donnees) et on la met a niveau.
test('migration 13 : les chats deja utilises gardent leur branche, les conversations Claude sont reinitialisees', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  assert.ok(MIGRATIONS.length >= 13, 'la migration existe')
  for (let i = 0; i < 12; i++) db.exec(MIGRATIONS[i])

  const now = Date.now()
  db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (1, 'a@b.c', 'x', ?)").run(now)
  db.prepare("INSERT INTO projects (id, owner_id, name, slug, created_at) VALUES (1, 1, 'P', 'p', ?)").run(now)
  const chat = (id: number, mode: string, session: string | null) =>
    db.prepare("INSERT INTO chats (id, project_id, title, branch, session_id, mode, created_at, updated_at) VALUES (?, 1, 't', 'ai/chat-x', ?, ?, ?, ?)").run(id, session, mode, now, now)
  const message = (chatId: number) => db.prepare("INSERT INTO chat_messages (chat_id, role, content, status, created_at) VALUES (?, 'user', 'x', 'done', ?)").run(chatId, now)
  chat(1, 'project', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'); message(1) // projet, deja utilise : branche ouverte
  chat(2, 'project', null)                                              // projet, jamais utilise : rien d'ouvert
  chat(3, 'concept', 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'); message(3) // ancienne maquette : atelier, pas de branche
  db.prepare("INSERT INTO workers (id, user_id, name, token_hash, created_at) VALUES (1, 1, 'w', 'h', ?)").run(now)
  db.prepare("INSERT INTO jobs (id, user_id, kind, payload_json, status, created_at) VALUES (1, 1, 'ai.chat', '{}', 'succeeded', ?)").run(now)
  db.prepare("INSERT INTO previews (id, user_id, job_id, n, title, file, viewport, ok, created_at) VALUES (?, 1, 1, 0, 't', 'f.story.tsx', 'UI Labs', 1, ?)").run('a'.repeat(32), now)

  db.exec(MIGRATIONS[12])

  const rows = db.prepare('SELECT id, branch_open, session_id FROM chats ORDER BY id').all() as { id: number; branch_open: number; session_id: string | null }[]
  assert.deepEqual(rows.map((r) => [r.id, r.branch_open]), [[1, 1], [2, 0], [3, 0]])
  assert.deepEqual(rows.map((r) => r.session_id), [null, null, null], 'le dossier de travail de Claude change : les anciennes conversations ne sont plus reprenables')
  assert.equal((db.prepare('SELECT root FROM previews').get() as { root: string }).root, 'project', 'les apercus existants viennent du projet')
})

// Migration 43 : la table des elements des boards est recopiee (nouvelle sorte « ref »). Rien ne doit se perdre : colonnes, fleches, sous-boards, elements supprimes.
test('migration 43 : les elements des boards sont recopies a l identique', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  for (let i = 0; i < 42; i++) db.exec(MIGRATIONS[i])
  db.exec(`INSERT INTO users (id, email, password_hash, created_at) VALUES (1, 'a@b.c', 'x', 1);
    INSERT INTO projects (id, owner_id, name, slug, created_at) VALUES (1, 1, 'P', 'p', 1);
    INSERT INTO boards (id, project_id, title, root, created_at) VALUES (1, 1, 'R', 1, 1), (2, 1, 'S', 0, 1);
    INSERT INTO board_items (id, board_id, kind, x, y, w, column_id, text, child_id, from_id, to_id, created_at, updated_at, deleted_at) VALUES
      (2, 1, 'arrow', 0, 0, 0, NULL, 'f', NULL, NULL, NULL, 1, 1, NULL), (3, 1, 'board', 1, 2, 200, NULL, '', 2, NULL, NULL, 1, 1, NULL),
      (4, 1, 'column', 5, 6, 300, NULL, 'c', NULL, NULL, NULL, 1, 1, NULL), (1, 1, 'note', 0, 0, 280, 4, 'n', NULL, NULL, NULL, 1, 1, 9);
    UPDATE board_items SET from_id = 3, to_id = 4 WHERE id = 2;
    INSERT INTO board_items (id, board_id, kind, x, y, w, created_at, updated_at) VALUES (9, 1, 'note', 0, 0, 1, 1, 1); DELETE FROM board_items WHERE id = 9;`)
  const all = () => db.prepare('SELECT id, board_id, kind, x, y, w, column_id, text, child_id, from_id, to_id, deleted_at FROM board_items ORDER BY id').all().map((r) => ({ ...r }))
  const before = all()
  db.exec('BEGIN'); db.exec(MIGRATIONS[42]); db.exec('COMMIT')
  assert.equal(before.length, 4)
  assert.deepEqual(all(), before)
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
  assert.equal(db.prepare("INSERT INTO board_items (board_id, kind, x, y, w, target_id, created_at, updated_at) VALUES (1, 'ref', 0, 0, 1, 2, 1, 1)").run().lastInsertRowid, 10, 'identifiants jamais reutilises')
  db.exec('DELETE FROM board_items WHERE id = 4')
  assert.deepEqual(db.prepare('SELECT id FROM board_items ORDER BY id').all().map((r) => r.id), [1, 3, 10], 'les cles etrangeres visent bien la table renommee')
})
