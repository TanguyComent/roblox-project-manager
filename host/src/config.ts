import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const env = process.env

export const config = {
  port: Number(env.PORT ?? 3000),
  host: env.HOST ?? '127.0.0.1',
  publicUrl: (env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 3000}`).replace(/\/$/, ''),
  dataDir: resolve(env.DATA_DIR ?? './data'),
  secretKey: env.HOST_SECRET_KEY,
  allowSignup: env.ALLOW_SIGNUP === 'true',
  trustProxy: env.TRUST_PROXY === 'true', // true seulement derriere un reverse proxy qui pose X-Forwarded-For
  appName: env.APP_NAME ?? 'Roblox Project Manager',
  // Depot de maquette par defaut (proprietaire/depot) pour les utilisateurs qui n'en ont pas choisi dans Compte > GitHub. Aucun par defaut.
  uiTemplateRepo: env.UI_TEMPLATE_REPO || null,
  // Fichiers joints aux messages (voir attachments.ts) : par fichier, par message, et total par utilisateur.
  attach: {
    maxFile: Number(env.ATTACH_MAX_FILE_MB ?? 20) * 1048576,
    maxPerMessage: Number(env.ATTACH_MAX_PER_MESSAGE ?? 10),
    maxMessage: Number(env.ATTACH_MAX_MESSAGE_MB ?? 50) * 1048576,
    userQuota: Number(env.ATTACH_USER_QUOTA_MB ?? 1024) * 1048576,
  },
  // Bibliotheque d'images (voir library.ts).
  library: {
    maxFile: Number(env.LIBRARY_MAX_FILE_MB ?? 10) * 1048576,
    maxImages: Number(env.LIBRARY_MAX_IMAGES ?? 2000),
    userQuota: Number(env.LIBRARY_QUOTA_MB ?? 500) * 1048576,
    /** Archive ZIP de pack d'images : taille de l'archive et nombre de fichiers qu'elle peut contenir. */
    maxZip: Number(env.LIBRARY_MAX_ZIP_MB ?? 300) * 1048576,
    maxZipEntries: Number(env.LIBRARY_MAX_ZIP_ENTRIES ?? 20000),
  },
  // Bibliotheque de sons (voir sound-library.ts). Roblox refuse un fichier audio de plus de 20 Mo.
  sounds: {
    maxFile: Number(env.SOUNDS_MAX_FILE_MB ?? 20) * 1048576,
    maxSounds: Number(env.SOUNDS_MAX_COUNT ?? 5000),
    userQuota: Number(env.SOUNDS_QUOTA_MB ?? 3072) * 1048576,
    maxZip: Number(env.SOUNDS_MAX_ZIP_MB ?? 1024) * 1048576,
  },
  // Bibliotheque de modeles 3D (voir models.ts).
  models: {
    maxFile: Number(env.MODELS_MAX_FILE_MB ?? 150) * 1048576, // un maillage Meshy non reduit (etapes maillage et texture) peut peser des dizaines de Mo
    /** Un fichier FBX envoye a Roblox (maillage ou animation) : Roblox refuse plus de 20 Mo. */
    maxFbx: Number(env.MODELS_MAX_FBX_MB ?? 20) * 1048576,
    maxModels: Number(env.MODELS_MAX_COUNT ?? 500),
    userQuota: Number(env.MODELS_QUOTA_MB ?? 4096) * 1048576, // versions comprises
    /** Anciennes versions gardees par modele : au-dela, les plus anciennes sont supprimees. */
    maxVersions: Number(env.MODELS_MAX_VERSIONS ?? 15),
  },
  // RoGit (versionnage de la 3D des places, voir rogit.ts) : l'executable et le dossier de ses depots (un par emplacement de chaque projet).
  rogit: {
    bin: env.ROGIT_BIN || null,
    workdir: resolve(env.ROGIT_WORKDIR ?? join(env.DATA_DIR ?? './data', 'rogit')),
  },
  // Lune (scripts Luau hors de Studio) : assemble le code construit par Rojo et la 3D de RoGit pour construire DEVELOP (voir place-build.ts).
  lune: { bin: env.LUNE_BIN || 'lune' },
  get secureCookies() { return this.publicUrl.startsWith('https://') },
}

export function ensureDataDir() {
  mkdirSync(config.dataDir, { recursive: true })
}
