import type { Server } from 'node:http'
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { config } from './config.ts'
import { openDb } from './db.ts'
import { sweepArt } from './art.ts'
import { sweepBoards } from './boards.ts'
import { purgeStaged } from './attachments.ts'
import { sweepDrafts } from './models.ts'
import { sweepGenerated } from './generated.ts'
import { purgeExpiredSessions } from './auth.ts'
import { WorkerHub } from './worker-hub.ts'

const db = openDb()
purgeExpiredSessions(db)
setInterval(() => purgeExpiredSessions(db), 3600_000).unref()
purgeStaged(db) // fichiers joints televerses mais jamais envoyes (plus de 24 h)
setInterval(() => purgeStaged(db), 3600_000).unref()
sweepDrafts(db) // modeles 3D hors bibliotheque (jamais ajoutes ni valides) depuis plus de 48 h
setInterval(() => sweepDrafts(db), 3600_000).unref()
sweepGenerated(db) // images generees par IA depuis plus de 30 jours (la bibliotheque garde sa copie de celles qui y ont ete ajoutees)
setInterval(() => sweepGenerated(db), 6 * 3600_000).unref()

sweepBoards(db) // tableaux du contexte : elements supprimes depuis plus de 30 jours, images inutilisees
setInterval(() => sweepBoards(db), 6 * 3600_000).unref()
sweepArt(db) // atelier de visuels : images des projets supprimes

const hub = new WorkerHub(db)
const server = serve({ fetch: createApp(db, { hub }).fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`[host] http://${info.address}:${info.port}  (public : ${config.publicUrl})`)
})
hub.attach(server as Server) // serveur HTTP/1 (pas de TLS ici : il est assure par le reverse proxy)
