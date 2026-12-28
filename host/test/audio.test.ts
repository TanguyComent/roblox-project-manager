import assert from 'node:assert/strict'
import { test } from 'node:test'
import { audioInfo } from '../src/audio.ts'
import { flac, mp3, ogg, wav } from './make-audio.ts'

test('format, duree et frequence lus dans le fichier', () => {
  assert.deepEqual(audioInfo(mp3(100)), { mime: 'audio/mpeg', ext: 'mp3', ms: 2612, hz: 44100 })
  assert.deepEqual(audioInfo(wav(1500, 48000)), { mime: 'audio/wav', ext: 'wav', ms: 1500, hz: 48000 })
  assert.deepEqual(audioInfo(flac(2000, 96000)), { mime: 'audio/flac', ext: 'flac', ms: 2000, hz: 96000 })
  assert.deepEqual(audioInfo(ogg(3000, 44100)), { mime: 'audio/ogg', ext: 'ogg', ms: 3000, hz: 44100 })
  // octets parasites entre l'en-tete ID3 et la premiere trame, puis au milieu
  assert.equal(audioInfo(Buffer.concat([mp3(0), Buffer.alloc(900), mp3(50).subarray(45), Buffer.from('TAG'), mp3(50).subarray(45)]))!.ms, 2612)
})

test('refus de ce qui n est pas un son lisible', () => {
  const cut = wav(1000, 44100)
  for (const [name, b] of Object.entries({
    vide: Buffer.alloc(0), zeros: Buffer.alloc(50_000), texte: Buffer.from('<html>pas un son</html>'.repeat(50)), 'une seule trame': mp3(1), 'trame coupee': Buffer.from([0xff, 0xfb, 0x90]),
    'WAV sans donnees': cut.subarray(0, 36), 'RIFF qui n est pas du son': Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(100)]), 'FLAC coupe': flac(1000, 44100).subarray(0, 20),
    'OGG sans fin': ogg(1000, 44100).subarray(0, 60), 'OGG d une video': Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('\x80theora'), Buffer.alloc(50), Buffer.from('OggS'), Buffer.alloc(30)]),
  })) assert.equal(audioInfo(b), null, name)
})
