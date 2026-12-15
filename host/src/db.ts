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
  // 23 : contexte du projet (« vault ») : notes de mecaniques, d'art, de technique et de suivi, partagees par tous les chats du projet. key_files : JSON [{path, stale?}] ;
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
