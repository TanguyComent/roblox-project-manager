// Petits fichiers audio valides pour les tests (en-tetes exacts, silence ou presque).
/** MP3 44,1 kHz 128 kbit/s de n trames (26,12 ms chacune), precede d'un en-tete ID3 comme les vrais fichiers. `tag` : rend le contenu unique. */
export const mp3 = (n = 40, tag = 0) => {
  const frame = Buffer.alloc(417, tag)
  Buffer.from([0xff, 0xfb, 0x90, 0x00]).copy(frame)
  const id3 = Buffer.alloc(10 + 35); id3.write('ID3\x04', 0, 'latin1'); id3[9] = 35
  return Buffer.concat([id3, ...Array.from({ length: n }, () => frame)])
}
/** WAV 16 bits mono, avec un bloc LIST avant les donnees. */
export const wav = (ms: number, hz: number, fill = 0) => {
  const data = Buffer.alloc(Math.round((hz * ms) / 1000) * 2, fill)
  const h = Buffer.alloc(56)
  h.write('RIFF', 0); h.writeUInt32LE(48 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(hz, 24); h.writeUInt32LE(hz * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('LIST', 36); h.writeUInt32LE(3, 40); h.write('data', 48); h.writeUInt32LE(data.length, 52)
  return Buffer.concat([h, data])
}
export const flac = (ms: number, hz: number) => {
  const b = Buffer.alloc(60)
  b.write('fLaC', 0); b[7] = 34
  b[18] = hz >> 12; b[19] = (hz >> 4) & 255; b[20] = (hz & 15) << 4
  b.writeUInt32BE(Math.round((hz * ms) / 1000), 22)
  return b
}
export const ogg = (ms: number, hz: number) => {
  const page = (granule: number, body: Buffer) => { const h = Buffer.alloc(28); h.write('OggS', 0); h.writeBigInt64LE(BigInt(granule), 6); h[26] = 1; h[27] = body.length; return Buffer.concat([h, body]) }
  const id = Buffer.alloc(30); id.write('\x01vorbis', 0, 'latin1'); id[11] = 2; id.writeUInt32LE(hz, 12)
  return Buffer.concat([page(0, id), page(Math.round((hz * ms) / 1000), Buffer.alloc(20))])
}
