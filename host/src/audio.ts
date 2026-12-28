// Lecture des fichiers audio, sans decodage : format reconnu par le CONTENU (jamais par l'extension), duree et frequence. Les quatre formats sont ceux que Roblox accepte.

export interface AudioInfo { mime: 'audio/mpeg' | 'audio/wav' | 'audio/ogg' | 'audio/flac'; ext: 'mp3' | 'wav' | 'ogg' | 'flac'; ms: number; hz: number }

export const AUDIO_EXT = /\.(mp3|wav|ogg|flac)$/i
export const extOfMime = (mime: string) => ({ 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' })[mime] ?? 'mp3'

// --- MP3 ------------------------------------------------------------------------------------------------------------------------------------------

const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const HZ = [44100, 48000, 32000]
/** Octets parcourus a la recherche de la trame suivante (remplissage apres l'en-tete ID3, fichier recolle). */
const RESYNC = 8192

/** Trame MPEG Layer III a cette position : taille en octets, duree, frequence ; null si ce n'en est pas une. */
function frameAt(b: Buffer, i: number): { size: number; ms: number; hz: number } | null {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null
  const version = (b[i + 1] >> 3) & 3 // 3 : MPEG 1, 2 : MPEG 2, 0 : MPEG 2.5
  const layer = (b[i + 1] >> 1) & 3 // 1 : Layer III
  const kbps = (version === 3 ? KBPS_V1 : KBPS_V2)[b[i + 2] >> 4]
  const base = HZ[(b[i + 2] >> 2) & 3]
  if (version === 1 || layer !== 1 || !kbps || !base) return null
  const hz = version === 3 ? base : version === 2 ? base / 2 : base / 4
  const samples = version === 3 ? 1152 : 576
  return { size: Math.floor((samples / 8) * kbps * 1000 / hz) + ((b[i + 2] >> 1) & 1), ms: (samples * 1000) / hz, hz }
}

function mp3(b: Buffer): AudioInfo | null {
  let i = 0
  if (b.subarray(0, 3).toString('latin1') === 'ID3' && b.length > 10) i = 10 + ((b[6] & 127) << 21 | (b[7] & 127) << 14 | (b[8] & 127) << 7 | (b[9] & 127))
  let n = 0
  let ms = 0
  let hz = 0
  for (;;) {
    const f = frameAt(b, i)
    if (f) { n++; ms += f.ms; hz ||= f.hz; i += f.size; continue }
    // pas de trame ici : la suivante doit etre proche, et suivie d'une autre (deux octets au hasard ressemblent vite a un debut de trame)
    let next = -1
    for (let k = i + 1; k < Math.min(i + RESYNC, b.length - 4); k++) { const g = frameAt(b, k); if (g && frameAt(b, k + g.size)) { next = k; break } }
    if (next < 0) break
    i = next
  }
  return n >= 2 ? { mime: 'audio/mpeg', ext: 'mp3', ms: Math.round(ms), hz } : null
}

// --- WAV, FLAC, OGG -------------------------------------------------------------------------------------------------------------------------------

function wav(b: Buffer): AudioInfo | null {
  let hz = 0
  let rate = 0
  for (let i = 12; i + 8 <= b.length;) {
    const id = b.toString('latin1', i, i + 4)
    const size = b.readUInt32LE(i + 4)
    if (id === 'fmt ' && i + 24 <= b.length) { hz = b.readUInt32LE(i + 12); rate = b.readUInt32LE(i + 16) }
    if (id === 'data') return hz && rate ? { mime: 'audio/wav', ext: 'wav', ms: Math.round((Math.min(size, b.length - i - 8) * 1000) / rate), hz } : null
    i += 8 + size + (size & 1)
  }
  return null
}

function flac(b: Buffer): AudioInfo | null {
  if (b.length < 42 || (b[4] & 127) !== 0) return null // le premier bloc est toujours STREAMINFO
  const hz = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4)
  const samples = (b[21] & 15) * 2 ** 32 + b.readUInt32BE(22)
  return hz ? { mime: 'audio/flac', ext: 'flac', ms: Math.round((samples * 1000) / hz), hz } : null
}

function ogg(b: Buffer): AudioInfo | null {
  if (b.length < 28) return null
  const p = 27 + b[26] // premier paquet, apres la table des segments
  let hz = 0
  let skip = 0
  if (b.toString('latin1', p, p + 7) === '\x01vorbis' && b.length >= p + 16) hz = b.readUInt32LE(p + 12)
  else if (b.toString('latin1', p, p + 8) === 'OpusHead' && b.length >= p + 12) { hz = 48000; skip = b.readUInt16LE(p + 10) }
  const last = b.lastIndexOf('OggS')
  if (!hz || last <= 0 || last + 14 > b.length) return null // une seule page : un en-tete sans son
  const samples = Number(b.readBigInt64LE(last + 6)) - skip
  return samples > 0 ? { mime: 'audio/ogg', ext: 'ogg', ms: Math.round((samples * 1000) / hz), hz } : null
}

/** Format, duree et frequence d'un fichier audio ; null si ce n'est ni un MP3, ni un WAV, ni un OGG (Vorbis, Opus), ni un FLAC lisible. */
export function audioInfo(b: Buffer): AudioInfo | null {
  const head = b.toString('latin1', 0, 4)
  const info = head === 'RIFF' ? (b.toString('latin1', 8, 12) === 'WAVE' ? wav(b) : null) : head === 'fLaC' ? flac(b) : head === 'OggS' ? ogg(b) : mp3(b)
  return info && info.ms > 0 ? info : null
}
