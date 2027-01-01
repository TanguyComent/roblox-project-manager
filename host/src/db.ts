import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { config, ensureDataDir } from './config.ts'

export type Db = DatabaseSync

export const MIGRATIONS = [
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY,
     email TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     totp_secret TEXT,                 -- chiffre ; en attente tant que totp_enabled = 0
     totp_enabled INTEGER NOT NULL DEFAULT 0,
     totp_last_step INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE recovery_codes (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     code_hash TEXT NOT NULL,
     used_at INTEGER
   );
   CREATE INDEX recovery_user ON recovery_codes(user_id);
   CREATE TABLE sessions (
     id TEXT PRIMARY KEY,              -- sha256 du jeton du cookie
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     stage TEXT NOT NULL,              -- 'mfa' (mot de passe ok, code A2F attendu) | 'setup' (A2F a configurer) | 'full'
     csrf TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     user_agent TEXT
   );
   CREATE INDEX sessions_user ON sessions(user_id);`,
  // 2 : projets et experiences Roblox
  `CREATE TABLE projects (
     id INTEGER PRIMARY KEY,
     owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     slug TEXT NOT NULL,
     roblox_group_id INTEGER,
     roblox_group_name TEXT,
     github_repo TEXT,                 -- "proprietaire/depot"
     created_at INTEGER NOT NULL,
     UNIQUE (owner_id, slug)
   );
   CREATE TABLE experiences (
     id INTEGER PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('release', 'dev', 'bench')),
     label TEXT NOT NULL,
     universe_id INTEGER NOT NULL,
     place_id INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX experiences_project ON experiences(project_id);
   -- une seule release et un seul dev par projet ; autant de bancs d'essai que l'on veut
   CREATE UNIQUE INDEX experiences_single_kind ON experiences(project_id, kind) WHERE kind IN ('release', 'dev');`,
  // 3 : connexion GitHub par utilisateur (jeton chiffre) et son template par defaut
  `CREATE TABLE github_connections (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     login TEXT NOT NULL,
     token_enc TEXT NOT NULL,          -- chiffre (AES-256-GCM), jamais renvoye au navigateur
     template_repo TEXT,               -- "proprietaire/depot" utilise pour creer les projets
     default_owner TEXT,               -- compte ou organisation qui recevra les nouveaux depots (vide = login)
     created_at INTEGER NOT NULL
   );`,
  // 4 : branche du depot template a utiliser
  `ALTER TABLE github_connections ADD COLUMN template_branch TEXT;`,
  // 5 : comptes Roblox (OAuth 2.0 / Open Cloud) d'un utilisateur, etats OAuth en cours, compte Roblox d'un projet
  `CREATE TABLE roblox_accounts (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     roblox_user_id TEXT NOT NULL,
     username TEXT NOT NULL,
     display_name TEXT,
     refresh_token_enc TEXT NOT NULL,   -- chiffre ; a usage unique cote Roblox (rotation a chaque rafraichissement)
     access_token_enc TEXT,             -- chiffre ; valable 15 minutes
     access_expires_at INTEGER NOT NULL DEFAULT 0,
     scopes TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'needs_reauth')),
     created_at INTEGER NOT NULL,
     UNIQUE (user_id, roblox_user_id)
   );
   CREATE TABLE oauth_states (
     state_hash TEXT PRIMARY KEY,       -- sha256 de la valeur "state" envoyee a Roblox
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     session_id TEXT NOT NULL,          -- la connexion doit etre terminee dans la session qui l'a demandee
     code_verifier_enc TEXT NOT NULL,   -- PKCE
     expires_at INTEGER NOT NULL
   );
   ALTER TABLE projects ADD COLUMN roblox_account_id INTEGER REFERENCES roblox_accounts(id);`,
  // 6 : administrateur de l'instance (le premier compte) et reglages d'instance chiffres (identifiants de l'application OAuth Roblox...)
  `ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
   UPDATE users SET is_admin = 1 WHERE id = (SELECT MIN(id) FROM users);
   CREATE TABLE settings (
     key TEXT PRIMARY KEY,
     value_enc TEXT NOT NULL,           -- chiffre (AES-256-GCM)
     updated_at INTEGER NOT NULL
   );`,
  // 7 : on abandonne OAuth au profit de CLES D'API (une par compte Roblox). Les anciennes connexions OAuth n'ont pas de cle : elles sont retirees,
  //     ainsi que les reglages d'application OAuth, les etats OAuth et la notion d'administrateur qui ne servaient qu'a cela.
  `UPDATE projects SET roblox_account_id = NULL;
   DROP TABLE oauth_states;
   DROP TABLE settings;
   DROP TABLE roblox_accounts;
   ALTER TABLE users DROP COLUMN is_admin;
   CREATE TABLE roblox_accounts (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     label TEXT NOT NULL,
     api_key_enc TEXT NOT NULL,         -- chiffre (AES-256-GCM), jamais renvoye au navigateur
     key_hash TEXT NOT NULL,            -- sha256 de la cle : eviter les doublons sans la dechiffrer
     key_name TEXT,
     roblox_user_id TEXT NOT NULL,      -- compte Roblox auquel appartient la cle
     username TEXT,
     scopes_json TEXT NOT NULL DEFAULT '[]',
     expires_at INTEGER,
     status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'invalid')),
     status_detail TEXT,
     checked_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     UNIQUE (user_id, key_hash)
   );`,
  // 8 : Workers (machines qui executent les taches), pools de Workers, taches et leurs evenements. Tout appartient a UN utilisateur.
  `CREATE TABLE worker_pools (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     UNIQUE (user_id, name)
   );
   CREATE TABLE workers (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     pool_id INTEGER REFERENCES worker_pools(id) ON DELETE SET NULL,
     name TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,   -- sha256 du jeton ; le jeton lui-meme n'est montre qu'une fois
     last_seen_at INTEGER,
     info_json TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL,
     UNIQUE (user_id, name)
   );
   CREATE TABLE jobs (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     payload_json TEXT NOT NULL DEFAULT '{}',
     target_worker_id INTEGER REFERENCES workers(id) ON DELETE SET NULL,  -- un Worker precis,
     target_pool_id INTEGER REFERENCES worker_pools(id) ON DELETE SET NULL, -- ou un pool, ou (les deux nuls) n'importe lequel des Workers de l'utilisateur
     worker_id INTEGER REFERENCES workers(id) ON DELETE SET NULL,         -- celui qui l'execute / l'a executee
     status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
     result_json TEXT,
     error TEXT,
     created_at INTEGER NOT NULL,
     started_at INTEGER,
     finished_at INTEGER
   );
   CREATE INDEX jobs_user ON jobs(user_id, id DESC);
   CREATE INDEX jobs_status ON jobs(status);
   CREATE TABLE job_events (
     id INTEGER PRIMARY KEY,
     job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
     at INTEGER NOT NULL,
     level TEXT NOT NULL,
     text TEXT NOT NULL
   );
   CREATE INDEX job_events_job ON job_events(job_id, id);`,
  // 9 : ciblage des taches par outils (requires) et chats IA des projets
  `ALTER TABLE jobs ADD COLUMN requires TEXT;
   CREATE TABLE chats (
     id INTEGER PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     branch TEXT NOT NULL,             -- branche git dediee a ce chat
     session_id TEXT,                  -- conversation Claude Code a reprendre sur le Worker
     worker_id INTEGER REFERENCES workers(id) ON DELETE SET NULL,   -- Worker qui detient le dossier de travail et la session
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX chats_project ON chats(project_id, updated_at DESC);
   CREATE TABLE chat_messages (
     id INTEGER PRIMARY KEY,
     chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
     content TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'pending', 'failed', 'cancelled')),
     job_id INTEGER,
     details_json TEXT,                -- commits, diff, cout... (reponses de l'IA)
     created_at INTEGER NOT NULL
   );
   CREATE INDEX chat_messages_chat ON chat_messages(chat_id, id);`,
  // 10 : activite typee des taches (pensee, outils), modele / effort et etat « lu » des chats
  `ALTER TABLE job_events ADD COLUMN kind TEXT;
   ALTER TABLE chats ADD COLUMN model TEXT;
   ALTER TABLE chats ADD COLUMN effort TEXT;
   ALTER TABLE chats ADD COLUMN seen_message_id INTEGER NOT NULL DEFAULT 0;`,
  // 11 : apercus d'interface (paquets de l'emulateur d'UI deposes par les Workers) et chats « maquette »
  `ALTER TABLE chats ADD COLUMN mode TEXT NOT NULL DEFAULT 'project' CHECK (mode IN ('project', 'concept'));
   CREATE TABLE previews (
     id TEXT PRIMARY KEY,              -- 128 bits aleatoires : l'adresse de l'apercu en est la seule cle d'acces (voir preview-routes.ts)
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
     n INTEGER NOT NULL,               -- rang du bloc rpm-ui dans la reponse
     title TEXT NOT NULL,
     file TEXT NOT NULL,
     viewport TEXT NOT NULL,
     ok INTEGER NOT NULL,
     error TEXT,
     checked INTEGER NOT NULL DEFAULT 0,
     nodes INTEGER NOT NULL DEFAULT 0,
     errors_json TEXT NOT NULL DEFAULT '[]',
     missing_json TEXT NOT NULL DEFAULT '[]',
     bytes INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     UNIQUE (job_id, n)
   );
   CREATE INDEX previews_user ON previews(user_id);`,
  // 12 : depot de maquette UI choisi parmi les depots du compte GitHub connecte (remplace le depot fixe)
  `ALTER TABLE github_connections ADD COLUMN ui_template_repo TEXT;
   ALTER TABLE github_connections ADD COLUMN ui_template_branch TEXT;`,
  // 13 : un chat ne cree plus de branche a sa creation. Il travaille dans un « atelier » (dossier libre sur le Worker) et la branche du projet n'est ouverte
  //      que quand l'IA doit modifier le projet (branch_open). Les chats deja utilises sur leur branche l'ont ouverte ; leur conversation Claude est
  //      repartie de zero (son dossier de travail change : l'atelier). Les apercus savent d'ou vient leur story (project / sandbox = atelier).
  `ALTER TABLE chats ADD COLUMN branch_open INTEGER NOT NULL DEFAULT 0;
   UPDATE chats SET branch_open = 1 WHERE mode = 'project' AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat_id = chats.id);
   UPDATE chats SET session_id = NULL;
   ALTER TABLE previews ADD COLUMN root TEXT NOT NULL DEFAULT 'project';`,
  // 14 : fichiers joints aux messages d'un chat (images, PDF, autres). message_id NULL = televerse mais message pas encore envoye.
  `CREATE TABLE chat_attachments (
     id TEXT PRIMARY KEY,              -- 128 bits aleatoires : nom du fichier sur le disque (jamais le nom d'origine)
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     message_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
     name TEXT NOT NULL,               -- nom d'origine, nettoye
     kind TEXT NOT NULL CHECK (kind IN ('image', 'pdf', 'text', 'other')),
     mime TEXT NOT NULL,               -- deduit des octets
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX chat_attachments_chat ON chat_attachments(chat_id, id);
   CREATE INDEX chat_attachments_user ON chat_attachments(user_id);`,
  // 15 : bibliotheque d'images de l'utilisateur (le Host est la source de verite ; le vault Obsidian en est derive).
  `CREATE TABLE library_images (
     id TEXT PRIMARY KEY,               -- 128 bits aleatoires : nom du fichier sur le disque
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     file_name TEXT NOT NULL,           -- nom d'origine, nettoye
     title TEXT NOT NULL,               -- nom de la note dans le vault (unique par dossier une fois triee)
     folder TEXT NOT NULL DEFAULT '',   -- dossier du vault (« icons/shop »), vide tant que l'image n'est pas triee
     description TEXT NOT NULL DEFAULT '',
     tags TEXT NOT NULL DEFAULT '',     -- mots-cles separes par des virgules
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sorting', 'sorted')),
     mime TEXT NOT NULL,
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     sort_job_id INTEGER,               -- tache de tri en cours
     source TEXT NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'generated')),
     roblox_status TEXT NOT NULL DEFAULT 'unpublished' CHECK (roblox_status IN ('unpublished', 'publishing', 'published', 'failed')),
     roblox_asset_id TEXT,
     created_at INTEGER NOT NULL,
     sorted_at INTEGER
   );
   CREATE INDEX library_images_user ON library_images(user_id, status);`,
  // 16 : facettes de la bibliotheque (scope, style + traits, sujet, couleurs, dimensions, provenance) et styles definis une fois.
  `ALTER TABLE library_images ADD COLUMN scope TEXT NOT NULL DEFAULT '';
   ALTER TABLE library_images ADD COLUMN style TEXT NOT NULL DEFAULT '';
   ALTER TABLE library_images ADD COLUMN traits TEXT NOT NULL DEFAULT '';
   ALTER TABLE library_images ADD COLUMN subject TEXT NOT NULL DEFAULT '';
   ALTER TABLE library_images ADD COLUMN colors TEXT NOT NULL DEFAULT '';
   ALTER TABLE library_images ADD COLUMN width INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE library_images ADD COLUMN height INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE library_images ADD COLUMN origin TEXT NOT NULL DEFAULT '';
   UPDATE library_images SET scope = folder WHERE status = 'sorted';
   CREATE TABLE library_styles (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     definition TEXT NOT NULL DEFAULT '',
     PRIMARY KEY (user_id, name)
   );`,
  // 17 : publication des images sur Roblox (operation en cours, erreur, proprietaire, qui l'a declenchee) et reglage de publication automatique.
  `ALTER TABLE library_images ADD COLUMN roblox_op TEXT;
   ALTER TABLE library_images ADD COLUMN roblox_error TEXT;
   ALTER TABLE library_images ADD COLUMN roblox_owner TEXT;
   ALTER TABLE library_images ADD COLUMN roblox_account_id INTEGER;
   ALTER TABLE library_images ADD COLUMN published_by TEXT;
   ALTER TABLE library_images ADD COLUMN published_at INTEGER;
   CREATE TABLE library_settings (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     auto_publish INTEGER NOT NULL DEFAULT 1
   );`,
  // 18 : dossier d'origine d'une image importee depuis un pack ZIP (indice de classement pour l'agent).
  `ALTER TABLE library_images ADD COLUMN hint TEXT NOT NULL DEFAULT '';`,
  // 19 : contexte automatique des chats envoye seulement quand il change (empreinte du dernier contexte envoye, messages depuis) : voir worker/src/ai.ts.
  `ALTER TABLE chats ADD COLUMN context_hash TEXT;
   ALTER TABLE chats ADD COLUMN context_age INTEGER NOT NULL DEFAULT 0;`,
  // 20 : bibliotheque de modeles 3D de l'utilisateur (GLB sur disque, metadonnees ici). job_id / block_n : le chat qui l'a montre (bloc rpm-model de rang n).
  `CREATE TABLE models (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     tags TEXT NOT NULL DEFAULT '',
     triangles INTEGER NOT NULL DEFAULT 0,
     vertices INTEGER NOT NULL DEFAULT 0,
     objects INTEGER NOT NULL DEFAULT 0,
     materials INTEGER NOT NULL DEFAULT 0,
     dims TEXT NOT NULL DEFAULT '',
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     source TEXT NOT NULL CHECK (source IN ('ai', 'upload')),
     blender TEXT,
     job_id INTEGER,
     block_n INTEGER,
     has_thumb INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX models_user ON models(user_id, created_at DESC);
   CREATE INDEX models_job ON models(job_id, block_n);`,
  // 21 : un modele montre dans un chat n'entre dans la bibliotheque que valide par l'utilisateur (in_library) ; animations : [{name, duration}] lues dans le GLB.
  `ALTER TABLE models ADD COLUMN in_library INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE models ADD COLUMN animations TEXT NOT NULL DEFAULT '[]';`,
  // 22 : un modele = un maillage (FBX pour Roblox, squelette, script Blender) + des animations (un FBX chacune), chacun importe sur Roblox separement ; model_shows : quel modele
  // un bloc rpm-model d'une reponse montre (un modele peut etre montre par plusieurs reponses : mise a jour, nouvelle animation).
  `ALTER TABLE models ADD COLUMN rig TEXT NOT NULL DEFAULT '';
   ALTER TABLE models ADD COLUMN script TEXT NOT NULL DEFAULT '';
   ALTER TABLE models ADD COLUMN fbx_size INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE models ADD COLUMN roblox_status TEXT NOT NULL DEFAULT 'unpublished';
   ALTER TABLE models ADD COLUMN roblox_asset_id TEXT;
   ALTER TABLE models ADD COLUMN roblox_op TEXT;
   ALTER TABLE models ADD COLUMN roblox_error TEXT;
   ALTER TABLE models ADD COLUMN roblox_owner TEXT;
   ALTER TABLE models ADD COLUMN roblox_account_id INTEGER;
   ALTER TABLE models ADD COLUMN published_by TEXT;
   ALTER TABLE models ADD COLUMN published_at INTEGER;
   CREATE TABLE model_animations (
     id TEXT PRIMARY KEY,
     model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     duration REAL NOT NULL DEFAULT 0,
     fps INTEGER NOT NULL DEFAULT 24,
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     roblox_status TEXT NOT NULL DEFAULT 'unpublished',
     roblox_asset_id TEXT,
     roblox_op TEXT,
     roblox_error TEXT,
     roblox_owner TEXT,
     roblox_account_id INTEGER,
     published_by TEXT,
     published_at INTEGER,
     UNIQUE (model_id, name)
   );
   CREATE INDEX model_animations_user ON model_animations(user_id);
   CREATE TABLE model_shows (
     job_id INTEGER NOT NULL,
     block_n INTEGER NOT NULL,
     model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
     PRIMARY KEY (job_id, block_n)
   );
   INSERT INTO model_shows (job_id, block_n, model_id) SELECT job_id, block_n, id FROM models WHERE job_id IS NOT NULL AND block_n IS NOT NULL;`,
  // 23 : ancien contexte du projet (« vault »), remplace par les boards (41) : plus aucun code ne lit ces tables, gardees pour ne pas perdre les notes (mecaniques, art, technique, suivi). key_files : JSON [{path, stale?}] ;
  // locked : modifiee a la main (l'IA n'y ajoute que des lignes datees) ; system : note automatique (journal).
  `CREATE TABLE project_notes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('mechanic', 'art', 'tech', 'tracking')),
     title TEXT NOT NULL,
     aliases TEXT NOT NULL DEFAULT '',
     summary TEXT NOT NULL DEFAULT '',
     body TEXT NOT NULL DEFAULT '',
     key_files TEXT NOT NULL DEFAULT '[]',
     locked INTEGER NOT NULL DEFAULT 0,
     system INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     updated_by TEXT NOT NULL DEFAULT ''
   );
   CREATE UNIQUE INDEX project_notes_title ON project_notes(project_id, lower(title));
   CREATE INDEX project_notes_kind ON project_notes(project_id, kind);`,
  // 24 : images des notes (image triee de la bibliotheque, ou rendu d'un modele valide) ; supprimees avec leur element.
  `CREATE TABLE note_images (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     note_id INTEGER NOT NULL REFERENCES project_notes(id) ON DELETE CASCADE,
     source TEXT NOT NULL CHECK (source IN ('library', 'model')),
     ref_id TEXT NOT NULL,
     caption TEXT NOT NULL DEFAULT '',
     position INTEGER NOT NULL DEFAULT 0,
     added_by TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     UNIQUE (note_id, source, ref_id)
   );
   CREATE INDEX note_images_note ON note_images(note_id, position);
   CREATE TRIGGER note_images_library_gone AFTER DELETE ON library_images BEGIN DELETE FROM note_images WHERE source = 'library' AND ref_id = OLD.id; END;
   CREATE TRIGGER note_images_model_gone AFTER DELETE ON models BEGIN DELETE FROM note_images WHERE source = 'model' AND ref_id = OLD.id; END;`,
  // 25 : notes epinglees (l'utilisateur les choisit) : leur texte entier est toujours dans le contexte des chats du projet (budget borne).
  `ALTER TABLE project_notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;`,
  // 26 : images generees par une IA (Codex) dans un chat : montrees sous la reponse, ajoutees a la bibliotheque ou validees comme reference par l'utilisateur.
  `CREATE TABLE generated_images (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     job_id INTEGER,
     chat_id INTEGER REFERENCES chats(id) ON DELETE CASCADE,
     prompt TEXT NOT NULL DEFAULT '',
     mime TEXT NOT NULL,
     size INTEGER NOT NULL,
     width INTEGER NOT NULL DEFAULT 0,
     height INTEGER NOT NULL DEFAULT 0,
     sha256 TEXT NOT NULL,
     approved INTEGER NOT NULL DEFAULT 0,
     library_id TEXT,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX generated_images_job ON generated_images(job_id);
   CREATE INDEX generated_images_chat ON generated_images(chat_id, created_at);`,
  // 27 : dossiers de chats (un niveau) pour trier la liste ; supprimer un dossier remet ses chats a la racine.
  `CREATE TABLE chat_folders (
     id INTEGER PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX chat_folders_project ON chat_folders(project_id);
   ALTER TABLE chats ADD COLUMN folder_id INTEGER REFERENCES chat_folders(id) ON DELETE SET NULL;`,
  // 28 : places de test des chats (les experiences « Bench » du projet). Pas de ligne : la place est disponible (Available) ; sinon elle est
  // « working » (une IA y travaille, pendant un tour de son chat) ou « testing » (l'IA a fini, l'utilisateur teste ; seul ce chat peut la reprendre).
  // three_d : pilule « Modifications 3D » d'un chat (a la liberation, l'etat de la place est sauvegarde dans Template.rbxl sur sa branche).
  `CREATE TABLE place_leases (
     experience_id INTEGER PRIMARY KEY REFERENCES experiences(id) ON DELETE CASCADE,
     chat_id INTEGER NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE,
     state TEXT NOT NULL CHECK (state IN ('working', 'testing')),
     source TEXT NOT NULL,             -- 'develop' ou 'template' : ce qui a ete publie sur la place a la reservation
     leased_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   ALTER TABLE chats ADD COLUMN three_d INTEGER NOT NULL DEFAULT 0;`,
  // 29 : emplacements du jeu (lobby, game... : un dossier places/<nom> du depot, cree par le script du template) et, pour chaque experience, quelle
  // place de son univers correspond a quel emplacement. Un bail de place de test porte l'emplacement et la place reellement utilisee.
  `CREATE TABLE project_slots (
     id INTEGER PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     rojo_port INTEGER NOT NULL,       -- servePort du projet Rojo de l'emplacement (usage a la main ; les agents prennent un port libre)
     status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'removing', 'failed')),
     error TEXT,
     job_id INTEGER,                   -- tache git (creation / suppression du dossier dans le depot) en cours ou derniere
     created_at INTEGER NOT NULL,
     UNIQUE (project_id, name)
   );
   CREATE TABLE experience_places (
     experience_id INTEGER NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
     place_id INTEGER NOT NULL,
     slot_id INTEGER NOT NULL REFERENCES project_slots(id) ON DELETE CASCADE,
     PRIMARY KEY (experience_id, place_id),
     UNIQUE (experience_id, slot_id)
   );
   ALTER TABLE place_leases ADD COLUMN slot TEXT;
   ALTER TABLE place_leases ADD COLUMN target_place_id INTEGER;`,
  // 30 : reponses d'IA qui ont mis une place de test en « testing » : un encadre sous la reponse emmene l'utilisateur sur le jeu.
  `CREATE TABLE place_tests (
     job_id INTEGER PRIMARY KEY,
     chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     place_id INTEGER NOT NULL,
     label TEXT NOT NULL,
     slot TEXT,
     published INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  // 31 : fusion de la branche d'un chat dans la branche principale (bouton « Merger dans main ») : derniere PR fusionnee et sa methode.
  `ALTER TABLE chats ADD COLUMN merged_pr INTEGER;
   ALTER TABLE chats ADD COLUMN merged_url TEXT;
   ALTER TABLE chats ADD COLUMN merged_method TEXT;
   ALTER TABLE chats ADD COLUMN merged_at INTEGER;`,
  // 32 : changements 3D de DEVELOP proposes par un agent (script Luau repete sur sa place de test), valides ou refuses par l'utilisateur, puis
  // appliques par le Worker sous un verrou court (lock_until : un seul a la fois par projet, perime tout seul). Voir develop-patches.ts.
  `CREATE TABLE develop_patches (
     id INTEGER PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     job_id INTEGER NOT NULL,          -- reponse de l'IA qui l'a propose (l'encadre s'affiche dessous)
     slot TEXT,
     title TEXT NOT NULL,
     script TEXT NOT NULL,
     rehearsal TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL CHECK (status IN ('proposed', 'validated', 'applying', 'applied', 'failed', 'rejected', 'superseded')),
     error TEXT,
     lock_until INTEGER,
     place_id INTEGER,                 -- place DEVELOP modifiee
     version INTEGER,                  -- version de la place sauvegardee
     created_at INTEGER NOT NULL,
     decided_at INTEGER,
     applied_at INTEGER
   );
   CREATE INDEX develop_patches_chat ON develop_patches(chat_id, id);
   CREATE INDEX develop_patches_job ON develop_patches(job_id);
   CREATE INDEX develop_patches_project ON develop_patches(project_id, status);`,
  // 33 : Meshy (generation de modeles 3D a partir d'une image) : une cle d'API par compte (chiffree), les taches lancees par les IA des chats (maillage seul, puis texture),
  // et, sur un modele, la tache Meshy dont il vient et la validation de son maillage par l'utilisateur (exigee avant de payer une texture). Voir meshy.ts.
  `CREATE TABLE meshy_keys (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     key_enc TEXT NOT NULL,
     key_hint TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE meshy_tasks (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
     job_id INTEGER,
     kind TEXT NOT NULL CHECK (kind IN ('mesh', 'texture')),
     meshy_id TEXT NOT NULL,
     image_id TEXT,                    -- image validee dont part le maillage (tache « mesh »)
     model_id TEXT,                    -- modele valide qui recoit la texture (tache « texture »)
     status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
     progress INTEGER NOT NULL DEFAULT 0,
     error TEXT,
     credits INTEGER,
     created_at INTEGER NOT NULL,
     finished_at INTEGER
   );
   CREATE INDEX meshy_tasks_user ON meshy_tasks(user_id, created_at DESC);
   ALTER TABLE models ADD COLUMN meshy_task TEXT;
   ALTER TABLE models ADD COLUMN meshy_approved INTEGER NOT NULL DEFAULT 0;`,
  // 34 : piece jointe qui REFERENCE un element de la bibliotheque (image ou modele 3D) : une copie, avec l'identifiant de l'original (l'IA peut s'en servir : library_get,
  // meshy_generate, ou mettre a jour le modele de la bibliotheque).
  `ALTER TABLE chat_attachments ADD COLUMN ref_kind TEXT CHECK (ref_kind IN ('library', 'model'));
   ALTER TABLE chat_attachments ADD COLUMN ref_id TEXT;`,
  // 35 : variantes de texture d'un modele 3D (meme maillage, autre image de couleur), chacune importable sur Roblox (asset Image) ; voir model-textures.ts.
  `CREATE TABLE model_textures (
     id TEXT PRIMARY KEY,
     model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL COLLATE NOCASE,
     mime TEXT NOT NULL,
     width INTEGER NOT NULL,
     height INTEGER NOT NULL,
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     roblox_status TEXT NOT NULL DEFAULT 'unpublished',
     roblox_asset_id TEXT,
     roblox_op TEXT,
     roblox_error TEXT,
     roblox_owner TEXT,
     roblox_account_id INTEGER,
     published_by TEXT,
     published_at INTEGER,
     UNIQUE (model_id, name)
   );
   CREATE INDEX model_textures_user ON model_textures(user_id);`,
  // 36 : troisieme etape Meshy : la REDUCTION (remesh) du modele texture valide vers un nombre de triangles. SQLite ne modifie pas un CHECK : la table est recopiee.
  `CREATE TABLE meshy_tasks_new (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
     job_id INTEGER,
     kind TEXT NOT NULL CHECK (kind IN ('mesh', 'texture', 'remesh')),
     meshy_id TEXT NOT NULL,
     image_id TEXT,
     model_id TEXT,
     status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
     progress INTEGER NOT NULL DEFAULT 0,
     error TEXT,
     credits INTEGER,
     created_at INTEGER NOT NULL,
     finished_at INTEGER
   );
   INSERT INTO meshy_tasks_new SELECT id, user_id, chat_id, job_id, kind, meshy_id, image_id, model_id, status, progress, error, credits, created_at, finished_at FROM meshy_tasks;
   DROP TABLE meshy_tasks;
   ALTER TABLE meshy_tasks_new RENAME TO meshy_tasks;
   CREATE INDEX meshy_tasks_user ON meshy_tasks(user_id, created_at DESC);`,
  // 37 : plus de journal automatique (une ligne par tour : de l'historique qui coutait des tokens pour rien) ; l'avancement est une liste fait / en cours / a faire.
  `DELETE FROM project_notes WHERE system = 1 AND lower(title) = 'journal';`,
  // 38 : titre provisoire (tire du premier message) que l'IA remplace par un vrai nom, avec la branche, tant que l'utilisateur ne l'a pas renomme.
  `ALTER TABLE chats ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0;`,
  // 39 : source .blend d'un modele (rig d'animation : contraintes et controleurs) ; modification PROPOSEE par une IA d'un modele de la bibliotheque (proposal_of : le modele
  // vise, proposal_base : son empreinte au moment de la proposition), appliquee seulement quand l'utilisateur la valide.
  `ALTER TABLE models ADD COLUMN blend_size INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE models ADD COLUMN proposal_of TEXT;
   ALTER TABLE models ADD COLUMN proposal_base TEXT;
   CREATE INDEX models_proposal ON models(proposal_of);`,
  // 40 : mode de l'agent d'un chat (executant : il fait tout lui-meme ; orchestrateur : il delegue les grosses etapes a des sous-agents ; passage a sens
  //      unique executant -> orchestrateur), taille du contexte de la conversation Claude mesuree au dernier tour, et compte rendu de relais : au-dela d'un
  //      seuil, la conversation est resumee et la suivante repart d'un contexte neuf avec ce resume.
  `ALTER TABLE chats ADD COLUMN agent_mode TEXT NOT NULL DEFAULT 'executant' CHECK (agent_mode IN ('executant', 'orchestrateur'));
   ALTER TABLE chats ADD COLUMN context_tokens INTEGER;
   ALTER TABLE chats ADD COLUMN relay_note TEXT;
   ALTER TABLE chats ADD COLUMN relay_count INTEGER NOT NULL DEFAULT 0;`,
  // 41 : contexte d'un projet : tableaux blancs (voir boards.ts). Un sous-tableau est un element (child_id) du tableau qui le contient ; column_id : element range dans
  //      une colonne (pos : son rang) ; from_id / to_id : extremites d'une fleche ; deleted_at : supprime, encore recuperable. AUTOINCREMENT : identifiants jamais reutilises.
  `CREATE TABLE boards (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     root INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX boards_project ON boards(project_id);
   CREATE UNIQUE INDEX boards_root ON boards(project_id) WHERE root = 1;
   CREATE TABLE board_items (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('note', 'board', 'column', 'image', 'link', 'arrow')),
     x INTEGER NOT NULL, y INTEGER NOT NULL, w INTEGER NOT NULL, z INTEGER NOT NULL DEFAULT 0,
     column_id INTEGER REFERENCES board_items(id) ON DELETE SET NULL,
     pos INTEGER NOT NULL DEFAULT 0,
     text TEXT NOT NULL DEFAULT '',     -- note : Markdown ; colonne et lien : titre ; image : legende ; fleche : libelle (titre d'un sous-tableau : boards.title)
     color TEXT NOT NULL DEFAULT '',
     url TEXT NOT NULL DEFAULT '',
     source TEXT,                       -- image : 'upload' (board_files), 'library' ou 'model'
     ref TEXT,
     child_id INTEGER UNIQUE REFERENCES boards(id) ON DELETE CASCADE,
     from_id INTEGER REFERENCES board_items(id) ON DELETE CASCADE,
     to_id INTEGER REFERENCES board_items(id) ON DELETE CASCADE,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     deleted_at INTEGER
   );
   CREATE INDEX board_items_board ON board_items(board_id);
   CREATE INDEX board_items_column ON board_items(column_id);
   CREATE INDEX board_items_from ON board_items(from_id);
   CREATE INDEX board_items_to ON board_items(to_id);
   CREATE TABLE board_files (
     id TEXT PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     mime TEXT NOT NULL,
     size INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  // 42 : icone d'un sous-board, choisie par l'utilisateur (un emoji ; vide : l'icone par defaut).
  `ALTER TABLE boards ADD COLUMN icon TEXT NOT NULL DEFAULT '';`,
  // 43 : reference vers un board range ailleurs (kind 'ref', target_id) et dessins (kind 'drawing', traits dans board_drawings). La liste des sortes est un CHECK : la table est recopiee. Ses cles etrangeres vers elle-meme visent
  //      la NOUVELLE table (RENAME les suit) : supprimer l'ancienne n'efface donc rien par cascade.
  `CREATE TABLE board_items_new (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('note', 'board', 'ref', 'column', 'image', 'drawing', 'link', 'arrow')),
     x INTEGER NOT NULL, y INTEGER NOT NULL, w INTEGER NOT NULL, z INTEGER NOT NULL DEFAULT 0,
     column_id INTEGER REFERENCES board_items_new(id) ON DELETE SET NULL,
     pos INTEGER NOT NULL DEFAULT 0,
     text TEXT NOT NULL DEFAULT '',
     color TEXT NOT NULL DEFAULT '',
     url TEXT NOT NULL DEFAULT '',
     source TEXT,
     ref TEXT,
     child_id INTEGER UNIQUE REFERENCES boards(id) ON DELETE CASCADE,
     target_id INTEGER REFERENCES boards(id) ON DELETE CASCADE,
     from_id INTEGER REFERENCES board_items_new(id) ON DELETE CASCADE,
     to_id INTEGER REFERENCES board_items_new(id) ON DELETE CASCADE,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     deleted_at INTEGER
   );
   PRAGMA defer_foreign_keys = ON;
   INSERT INTO board_items_new (id, board_id, kind, x, y, w, z, column_id, pos, text, color, url, source, ref, child_id, from_id, to_id, created_at, updated_at, deleted_at) SELECT id, board_id, kind, x, y, w, z, column_id, pos, text, color, url, source, ref, child_id, from_id, to_id, created_at, updated_at, deleted_at FROM board_items;
   UPDATE sqlite_sequence SET seq = (SELECT seq FROM sqlite_sequence WHERE name = 'board_items') WHERE name = 'board_items_new';
   DROP TABLE board_items;
   ALTER TABLE board_items_new RENAME TO board_items;
   CREATE INDEX board_items_board ON board_items(board_id);
   CREATE INDEX board_items_column ON board_items(column_id);
   CREATE INDEX board_items_from ON board_items(from_id);
   CREATE INDEX board_items_to ON board_items(to_id);
   CREATE INDEX board_items_target ON board_items(target_id);
   CREATE TABLE board_drawings (
     item_id INTEGER PRIMARY KEY REFERENCES board_items(id) ON DELETE CASCADE,
     rev INTEGER NOT NULL,
     ratio REAL NOT NULL,
     data TEXT NOT NULL
   );`,
  // 44 : points d'inflexion d'une fleche (JSON [[u, v], ...] dans le repere de la fleche : u le long de l'axe entre les centres de ses deux elements, v perpendiculaire, en
  //      fraction de la distance entre ces centres ; la courbe suit donc les elements quand ils bougent). Vide : fleche droite.
  `ALTER TABLE board_items ADD COLUMN points TEXT NOT NULL DEFAULT '';`,
  // 45 : branche de depart d'un chat (null : la branche principale). « balancing » : le chat regle les conflits du tableur (voir balancing-sync.ts).
  `ALTER TABLE chats ADD COLUMN base_branch TEXT;`,
  // 46 : logiciel 3D (Blender ou Sculta) : celui qui a construit un modele (langage de son script ; la colonne `blender` garde la version de ce logiciel), et celui que les
  //      agents utilisent par defaut (reglage du compte, voir model-settings.ts).
  `ALTER TABLE models ADD COLUMN software TEXT NOT NULL DEFAULT 'blender';
   CREATE TABLE model_settings (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     default_software TEXT NOT NULL DEFAULT 'blender' CHECK (default_software IN ('blender', 'sculta'))
   );`,
  // 47 : IA d'un chat (Claude Code ou Codex), et celle a qui appartient la conversation session_id : une conversation ne se reprend pas dans l'autre CLI.
  `ALTER TABLE chats ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude' CHECK (provider IN ('claude', 'codex'));
   ALTER TABLE chats ADD COLUMN session_provider TEXT NOT NULL DEFAULT 'claude' CHECK (session_provider IN ('claude', 'codex'));`,
  // 48 : reglage « Default model » du compte : IA, modele et effort d'un nouveau chat (null : la valeur par defaut de cette IA). Voir aiDefaultOf dans chats.ts.
  `CREATE TABLE ai_settings (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
     model TEXT,
     effort TEXT
   );`,
  // 49 : comptes IA (voir ai-accounts.ts) : comptes enregistres, compte actif de chaque IA (aucune ligne : celui de la machine du Worker), derniers pourcentages
  //      d'utilisation connus (scope « a:<compte> » ou « w:<Worker> »), et compte a qui appartient la conversation d'un chat (une session Codex ne se reprend pas ailleurs).
  `CREATE TABLE ai_accounts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
     kind TEXT NOT NULL CHECK (kind IN ('oauth_token', 'api_key', 'chatgpt')),
     label TEXT NOT NULL,
     acc_key TEXT NOT NULL UNIQUE,
     secret_enc TEXT,
     secret_hint TEXT,
     email TEXT,
     plan TEXT,
     expires_at INTEGER,
     cost_usd REAL NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     UNIQUE (user_id, provider, label)
   );
   CREATE TABLE ai_active (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
     account_id INTEGER NOT NULL REFERENCES ai_accounts(id) ON DELETE CASCADE,
     PRIMARY KEY (user_id, provider)
   );
   CREATE TABLE ai_usage (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
     scope TEXT NOT NULL,
     usage_json TEXT NOT NULL,
     PRIMARY KEY (user_id, provider, scope)
   );
   ALTER TABLE chats ADD COLUMN session_account INTEGER;`,
  // 50 : compte IA propre a un chat, par IA. Aucune ligne : le chat suit le compte par defaut (ai_active) ; account_id null : le compte du PC.
  `CREATE TABLE chat_ai_accounts (
     chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
     account_id INTEGER REFERENCES ai_accounts(id) ON DELETE CASCADE,
     PRIMARY KEY (chat_id, provider)
   );
   CREATE INDEX chat_ai_accounts_account ON chat_ai_accounts(account_id);`,
  // 51 : ElevenLabs : une cle d'API par compte (chiffree), et les sons : ceux crees par les IA des chats, et la bibliotheque de l'utilisateur (`in_library` : fichiers deposes, sons du chat gardes ou publies). Voir sounds.ts et sound-library.ts.
  `CREATE TABLE elevenlabs_keys (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     key_enc TEXT NOT NULL,
     key_hint TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE sounds (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
     chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
     job_id INTEGER,
     source TEXT NOT NULL CHECK (source IN ('generated', 'upload')),
     in_library INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'sorted' CHECK (status IN ('pending', 'sorting', 'sorted')),
     sort_job_id INTEGER,
     kind TEXT NOT NULL CHECK (kind IN ('effect', 'music')),
     title TEXT NOT NULL,
     prompt TEXT NOT NULL DEFAULT '',
     description TEXT NOT NULL DEFAULT '',
     category TEXT NOT NULL DEFAULT '',
     subject TEXT NOT NULL DEFAULT '',
     tags TEXT NOT NULL DEFAULT '',
     file_name TEXT NOT NULL DEFAULT '',
     origin TEXT NOT NULL DEFAULT '',
     hint TEXT NOT NULL DEFAULT '',
     mime TEXT NOT NULL DEFAULT 'audio/mpeg',
     duration_ms INTEGER NOT NULL,
     sample_rate INTEGER NOT NULL DEFAULT 44100,
     looped INTEGER NOT NULL DEFAULT 0,
     size INTEGER NOT NULL,
     sha256 TEXT NOT NULL DEFAULT '',
     credits INTEGER,
     created_at INTEGER NOT NULL,
     roblox_status TEXT NOT NULL DEFAULT 'unpublished',
     roblox_asset_id TEXT,
     roblox_op TEXT,
     roblox_error TEXT,
     roblox_owner TEXT,
     roblox_account_id INTEGER,
     published_by TEXT,
     published_at INTEGER
   );
   CREATE INDEX sounds_job ON sounds(job_id);
   CREATE INDEX sounds_chat ON sounds(chat_id);
   CREATE INDEX sounds_project ON sounds(project_id, created_at DESC);
   CREATE INDEX sounds_user ON sounds(user_id, in_library, created_at DESC);`,

  // 52 : modeles annonces par les CLI d'IA de chaque Worker ({ claude: [...], codex: [...] }), pour les menus « Modele » et « Effort ». Voir aiCatalog dans chats.ts.
  `ALTER TABLE workers ADD COLUMN models_json TEXT NOT NULL DEFAULT '{}';`,

  // 53 : place de test gardee par son chat parce que le commit RoGit de sa liberation a echoue : sa 3D n'existe que sur la place. « Merger dans main »
  // ne relit pas la place (RoGit fait foi) : il ne doit donc ni fusionner la 3D sans elle, ni rendre la place.
  `ALTER TABLE place_leases ADD COLUMN uncommitted INTEGER NOT NULL DEFAULT 0;`,

  // 54 : versions d'un modele 3D (voir model-versions.ts). `version` : numero de la version actuelle ; une ancienne version est une ligne a part, figee (version_of = le
  // modele), avec ses fichiers et son etat sur Roblox. note : ce qui a change. fbx_sha et motion (empreinte du mouvement) : reconnaitre un fichier inchange.
  // model_aliases : identifiant disparu (modification validee ou refusee, doublon regroupe) -> le modele qui le remplace.
  `ALTER TABLE models ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE models ADD COLUMN version_of TEXT REFERENCES models(id) ON DELETE CASCADE;
   ALTER TABLE models ADD COLUMN note TEXT NOT NULL DEFAULT '';
   ALTER TABLE models ADD COLUMN updated_at INTEGER;
   ALTER TABLE models ADD COLUMN fbx_sha TEXT NOT NULL DEFAULT '';
   ALTER TABLE model_animations ADD COLUMN motion TEXT NOT NULL DEFAULT '';
   CREATE INDEX models_versions ON models(version_of, version);
   CREATE TABLE model_aliases (
     id TEXT PRIMARY KEY,
     model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE
   );
   CREATE INDEX model_aliases_model ON model_aliases(model_id);`,

  // 55 : atelier de visuels (voir art.ts). art_batches : une demande (type, genre, quantite) et son avancement ; art_refs : icones / thumbnails des meilleurs jeux du genre ;
  // art_images : un brief, puis son image (brief_json : ses axes de variete, son texte, ses elements du jeu) ; art_assets : elements du jeu choisis par l'utilisateur
  // (capture deposee, image de la bibliotheque ou modele 3D). Fichiers dans DATA_DIR/art/<id>. roblox_games : genre des jeux deja demandes a Roblox.
  `CREATE TABLE art_batches (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('icon', 'thumbnail')),
     genre TEXT NOT NULL,
     count INTEGER NOT NULL,
     note TEXT NOT NULL DEFAULT '',
     links TEXT NOT NULL DEFAULT '[]',
     seed_json TEXT,
     status TEXT NOT NULL CHECK (status IN ('collecting', 'planning', 'rendering', 'reviewing', 'done', 'failed', 'cancelled')),
     job_id INTEGER,
     reviewed INTEGER NOT NULL DEFAULT 0,
     restarts INTEGER NOT NULL DEFAULT 0,
     analysis_json TEXT NOT NULL DEFAULT '{}',
     message TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX art_batches_project ON art_batches(project_id, id DESC);
   CREATE INDEX art_batches_job ON art_batches(job_id);
   CREATE TABLE art_refs (
     id TEXT PRIMARY KEY,
     batch_id INTEGER NOT NULL REFERENCES art_batches(id) ON DELETE CASCADE,
     n INTEGER NOT NULL,
     universe_id INTEGER NOT NULL,
     place_id INTEGER,
     name TEXT NOT NULL,
     players INTEGER NOT NULL DEFAULT 0,
     rating REAL,
     why TEXT NOT NULL DEFAULT '',
     mime TEXT NOT NULL
   );
   CREATE INDEX art_refs_batch ON art_refs(batch_id, n);
   CREATE TABLE art_images (
     id TEXT PRIMARY KEY,
     batch_id INTEGER NOT NULL REFERENCES art_batches(id) ON DELETE CASCADE,
     n INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
     brief_json TEXT NOT NULL,
     error TEXT NOT NULL DEFAULT '',
     favorite INTEGER NOT NULL DEFAULT 0,
     rejected TEXT NOT NULL DEFAULT '',
     mime TEXT NOT NULL DEFAULT '',
     width INTEGER NOT NULL DEFAULT 0,
     height INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     done_at INTEGER,
     UNIQUE (batch_id, n)
   );
   CREATE TABLE art_assets (
     id TEXT PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     source TEXT NOT NULL CHECK (source IN ('upload', 'library', 'model')),
     ref TEXT NOT NULL,
     name TEXT NOT NULL,
     mime TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     UNIQUE (project_id, source, ref)
   );
   CREATE TABLE roblox_games (
     universe_id INTEGER PRIMARY KEY,
     genre_l1 TEXT NOT NULL DEFAULT '',
     genre_l2 TEXT NOT NULL DEFAULT '',
     fetched_at INTEGER NOT NULL
   );`,

  // 56 : conversation annoncee par le Worker pendant une tache de chat (ChatSession, voir worker-protocol.ts) : une reponse coupee (arret, limite, panne)
  // n'a pas de resultat, c'est ce qui permet au message suivant de reprendre la bonne conversation.
  `ALTER TABLE jobs ADD COLUMN session_json TEXT;`,
]

export function openDb(file?: string): Db {
  let path = file
  if (!path) { ensureDataDir(); path = join(config.dataDir, 'host.db') }
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN')
    try { db.exec(MIGRATIONS[i]); db.exec(`PRAGMA user_version = ${i + 1}`); db.exec('COMMIT') }
    catch (e) { db.exec('ROLLBACK'); throw e }
  }
  return db
}
