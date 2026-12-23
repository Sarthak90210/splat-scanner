import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { crop } from '../server/crop.js'

const inTemp = (job) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crop-')); try { job((name) => path.join(dir, name)) } finally { fs.rmSync(dir, { recursive: true }) } }
const BALL = [1, 0, 0, 2]

test('a cropped PLY keeps the splats inside the ball, unchanged', () => inTemp((at) => {
  const rows = [[1, 1, 0, 0.5], [9, 0, 0, 0.6], [NaN, 0, 0, 0.7], [2, 0, -1, 0.8]]
  const write = (list) => Buffer.concat([
    Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${list.length}\nproperty float x\nproperty float y\nproperty float z\nproperty float opacity\nend_header\n`),
    Buffer.from(Float32Array.from(list.flat()).buffer),
  ])
  fs.writeFileSync(at('a.ply'), write(rows))
  crop(at('a.ply'), at('b.ply'), BALL)
  assert.deepEqual(fs.readFileSync(at('b.ply')), write([rows[0], rows[3]]))
}))

test('a cropped SPZ keeps every property of the splats inside the ball', () => inTemp((at) => {
  const places = [[1, 1, 0], [9, 0, 0], [2, -1.5, 0]]
  const write = (list) => {
    const head = Buffer.alloc(16)
    head.writeUInt32LE(0x5053474e, 0); head.writeUInt32LE(3, 4); head.writeUInt32LE(list.length, 8); head[12] = 1; head[13] = 12
    const position = Buffer.alloc(list.length * 9)
    list.forEach((n, i) => places[n].forEach((v, k) => position.writeIntLE(v * 4096, i * 9 + k * 3, 3)))
    return Buffer.concat([head, position, ...[1, 3, 3, 4, 9].map((size, part) => Buffer.from(list.flatMap((n) => Array.from({ length: size }, (_, k) => 40 * part + 10 * n + k))))])
  }
  fs.writeFileSync(at('a.spz'), gzipSync(write([0, 1, 2])))
  crop(at('a.spz'), at('b.spz'), BALL)
  assert.deepEqual(gunzipSync(fs.readFileSync(at('b.spz'))), write([0, 2]))
}))
