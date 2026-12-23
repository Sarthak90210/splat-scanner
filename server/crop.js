import fs from 'node:fs'
import { gunzipSync, gzipSync, zstdDecompressSync } from 'node:zlib'

const FLOATS = /^property float (\w+)$/gm

// Writes a copy of a map with only the splats inside a ball: [x, y, z, radius]. Works for .ply and .spz.
export function crop(from, to, [x, y, z, radius]) {
  const inside = (a, b, c) => (a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2 <= radius ** 2
  fs.writeFileSync(to, from.endsWith('.ply') ? cropPly(fs.readFileSync(from), inside) : gzipSync(cropSpz(unpack(fs.readFileSync(from)), inside), { level: 1 }))
}

// One row of floats per splat, starting with x, y and z.
function cropPly(file, inside) {
  const start = file.indexOf('end_header\n') + 'end_header\n'.length
  const header = file.toString('latin1', 0, start)
  const row = header.match(FLOATS).length * 4
  const kept = []
  for (let at = start; at < file.length; at += row) if (inside(file.readFloatLE(at), file.readFloatLE(at + 4), file.readFloatLE(at + 8))) kept.push(at)
  return Buffer.concat([Buffer.from(header.replace(/^element vertex \d+$/m, `element vertex ${kept.length}`), 'latin1'), rows(file, 0, row, kept)])
}

// Maps from before version 1.3 are SPZ version 4: the same lists, but each packed on its own, with their sizes up front.
function unpack(file) {
  if (file.toString('latin1', 0, 4) !== 'NGSP') return gunzipSync(file)
  const header = Buffer.from(file.subarray(0, 16))
  const lists = header[15]
  header[4] = 3
  header[15] = 0
  const parts = [header]
  let at = 32 + lists * 16
  for (let i = 0; i < lists; i++) {
    const size = Number(file.readBigUInt64LE(32 + i * 16))
    parts.push(zstdDecompressSync(file.subarray(at, at + size)))
    at += size
  }
  return Buffer.concat(parts)
}

// SPZ version 3 has all positions first, then all opacities and so on: 9, 1, 3, 3 and 4 bytes each, and then the view-dependent colour.
function cropSpz(file, inside) {
  const count = file.readUInt32LE(8)
  const unit = 2 ** file[13]
  const place = (i, axis) => file.readIntLE(16 + i * 9 + axis * 3, 3) / unit
  const kept = []
  for (let i = 0; i < count; i++) if (inside(place(i, 0), place(i, 1), place(i, 2))) kept.push(i)
  const parts = [Buffer.from(file.subarray(0, 16))]
  parts[0].writeUInt32LE(kept.length, 8)
  let start = 16
  for (const size of [9, 1, 3, 3, 4, [0, 3, 8, 15][file[12]] * 3]) {
    if (size) parts.push(rows(file, start, size, kept.map((i) => i * size)))
    start += count * size
  }
  return Buffer.concat(parts)
}

function rows(file, start, size, offsets) {
  const out = Buffer.allocUnsafe(offsets.length * size)
  offsets.forEach((at, i) => file.copy(out, i * size, start + at, start + at + size))
  return out
}
