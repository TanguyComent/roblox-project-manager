import { crc32, deflateRawSync } from 'node:zlib'

export interface Item { name: string; data: Buffer; method?: 0 | 8; flags?: number; lie?: { size?: number; crc?: number } }

/** Construit une archive ZIP (entrees stockees ou deflate). Les champs `lie` permettent de fabriquer des archives mensongeres. */
export function makeZip(items: Item[]): Buffer {
  const parts: Buffer[] = []
  const cd: Buffer[] = []
  let offset = 0
  for (const it of items) {
    const name = Buffer.from(it.name, 'utf8')
    const method = it.method ?? 8
    const comp = method === 8 ? deflateRawSync(it.data) : it.data
    const crc = it.lie?.crc ?? crc32(it.data)
    const usize = it.lie?.size ?? it.data.length
    const flags = (it.flags ?? 0) | 0x800
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(usize, 22); local.writeUInt16LE(name.length, 26)
    parts.push(local, name, comp)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(flags, 8); c.writeUInt16LE(method, 10)
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(usize, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42)
    cd.push(c, name)
    offset += 30 + name.length + comp.length
  }
  const cdBuf = Buffer.concat(cd)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(items.length, 8); eocd.writeUInt16LE(items.length, 10); eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, cdBuf, eocd])
}
