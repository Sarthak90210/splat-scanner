import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PAIR } from './model.js'

// Writes what COLMAP matched as the two files Spirula's mapper reads. Both layouts are in Spirula's source:
// src/sfm/core/Features.h (VKFT 6) and src/sfm/core/Matches.h (VKMT 5).
export function exportForSpirula(database, out, wanted, only) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 30000 })
  const features = path.join(out, 'features')
  fs.mkdirSync(features, { recursive: true })
  const cameras = db.prepare('SELECT * FROM cameras WHERE camera_id IN (SELECT camera_id FROM images) ORDER BY camera_id').all()
  const size = new Map(cameras.map((c) => [c.camera_id, c]))
  const images = db.prepare('SELECT image_id, name, camera_id FROM images ORDER BY name').all().filter((r) => !wanted || wanted.has(r.name))
  const at = new Map(images.map((r, i) => [r.image_id, i]))
  const chunks = []
  const u32 = (...v) => chunks.push(Buffer.from(Uint32Array.from(v).buffer))
  const f64 = (...v) => chunks.push(Buffer.from(Float64Array.from(v).buffer))
  chunks.push(Buffer.from('VKMT'))
  u32(5, images.length)

  const keypoints = db.prepare('SELECT rows, cols, data FROM keypoints WHERE image_id = ?')
  for (const image of images) {
    const { rows, cols, data } = keypoints.get(image.image_id) ?? { rows: 0, cols: 6 }
    const stem = Buffer.from(path.parse(image.name).name)
    u32(stem.length)
    chunks.push(stem)
    u32(rows)
    const file = path.join(features, `${stem}.bin`)
    if (fs.existsSync(file)) continue
    const { width, height } = size.get(image.camera_id)
    const head = Buffer.alloc(28)
    head.write('VKFT')
    ;[6, width, height, rows, 0, 0].forEach((v, i) => head.writeUInt32LE(v, 4 + 4 * i))
    const points = new Float32Array(rows * 4)
    if (rows) {
      const from = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
      for (let i = 0; i < rows; i++) {
        const [x, y, a, b, c, d] = from.subarray(i * cols, i * cols + 6)
        // COLMAP keeps a 2x2 shape. Spirula wants its size and direction.
        points.set(cols === 6 ? [x, y, Math.hypot(a, c), Math.atan2(c, a)] : [x, y, a, b], i * 4)
      }
    }
    const tail = Buffer.alloc(23) // no colours, no lens from the photo's header, the same size as the photo, no scores
    tail.writeUInt32LE(width, 13)
    tail.writeUInt32LE(height, 17)
    tail[22] = 1
    fs.writeFileSync(file, Buffer.concat([head, Buffer.from(points.buffer), tail]))
  }

  const count = chunks.push(Buffer.alloc(4)) - 1
  let pairs = 0
  const one = db.prepare('SELECT pair_id, rows, data, config FROM two_view_geometries WHERE pair_id = ?')
  const all = db.prepare('SELECT pair_id, rows, data, config FROM two_view_geometries WHERE rows >= 15')
  for (const g of only ? only.map((id) => one.get(id)) : all.iterate()) {
    const a = at.get(Math.floor(g.pair_id / PAIR))
    const b = at.get(g.pair_id % PAIR)
    if (a === undefined || b === undefined) continue
    const matches = new Uint32Array(g.data.buffer.slice(g.data.byteOffset, g.data.byteOffset + g.data.byteLength))
    if (a > b) for (let i = 0; i < matches.length; i += 2) [matches[i], matches[i + 1]] = [matches[i + 1], matches[i]]
    u32(Math.min(a, b), Math.max(a, b), g.config >= 4 ? 3 : 2, g.rows)
    chunks.push(Buffer.from(matches.buffer))
    pairs++
  }
  chunks[count].writeUInt32LE(pairs)

  u32(cameras.length)
  for (const c of cameras) {
    const params = new Float64Array(c.params.buffer.slice(c.params.byteOffset, c.params.byteOffset + c.params.byteLength))
    u32(c.camera_id, c.width, c.height, c.model)
    chunks.push(Buffer.from([c.prior_focal_length ? 1 : 0]))
    f64(1)
    u32(params.length)
    f64(...params)
  }
  u32(images.length, ...images.map((r) => r.camera_id))
  chunks.push(Buffer.alloc(cameras.length + 1))
  fs.writeFileSync(path.join(out, 'matches.bin'), Buffer.concat(chunks))
  db.close()
  return { images: images.length, pairs }
}

