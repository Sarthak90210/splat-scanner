import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readGray, writeGray } from '../server/masks.js'

const python = path.resolve('tools/python/python.exe')
const [W, H, F, D] = [400, 300, 400, 6]
const PHOTOS = 24
const LAMP = [1.6, 0, 0.4] // another thing on the table

// Photos from a circle around the origin, a round thing there, and the lamp. Points sit on both.
function scan(dir) {
  const whole = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
  const ball = (center, size, n) => Array.from({ length: n }, (_, i) => {
    const [y, turn] = [1 - (2 * i + 1) / n, i * 2.4]
    return [Math.sqrt(1 - y * y) * Math.cos(turn), y, Math.sqrt(1 - y * y) * Math.sin(turn)].map((v, k) => center[k] + v * size)
  })
  const lens = Buffer.alloc(56)
  ;[1, 1].forEach((v, i) => lens.writeUInt32LE(v, 4 * i))
  ;[W, H].forEach((v, i) => lens.writeBigUInt64LE(BigInt(v), 8 + 8 * i))
  ;[F, F, W / 2, H / 2].forEach((v, i) => lens.writeDoubleLE(v, 24 + 8 * i))
  fs.writeFileSync(path.join(dir, 'cameras.bin'), Buffer.concat([whole(1), lens]))
  const angles = Array.from({ length: PHOTOS }, (_, i) => (i / PHOTOS) * 2 * Math.PI)
  fs.writeFileSync(path.join(dir, 'images.bin'), Buffer.concat([whole(PHOTOS), ...angles.map((a, i) => {
    const pose = Buffer.alloc(64)
    pose.writeUInt32LE(i + 1)
    ;[Math.cos(a / 2), 0, Math.sin(a / 2), 0, 0, 0, D].forEach((v, k) => pose.writeDoubleLE(v, 4 + 8 * k))
    pose.writeUInt32LE(1, 60)
    return Buffer.concat([pose, Buffer.from(`${name(i)}\0`), whole(0)])
  })]))
  const points = [...ball([0, 0, 0], 0.7, 300), ...ball(LAMP, 0.3, 200)].map((at, i) => {
    const b = Buffer.alloc(51 + 8 * PHOTOS)
    b.writeUInt32LE(i)
    at.forEach((v, k) => b.writeDoubleLE(v, 8 + 8 * k))
    b.writeUInt32LE(PHOTOS, 43)
    angles.forEach((_, k) => b.writeUInt32LE(k + 1, 51 + 8 * k))
    return b
  })
  fs.writeFileSync(path.join(dir, 'points3D.bin'), Buffer.concat([whole(points.length), ...points]))
  return (i, [x, y, z]) => {
    const [c, s] = [Math.cos(angles[i]), Math.sin(angles[i])]
    const depth = -s * x + c * z + D
    return [W / 2 + (F * (c * x + s * z)) / depth, H / 2 + (F * y) / depth, F / depth]
  }
}
const name = (i) => `${100 + i}.jpg`

test('only the thing the photos go around is kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alone-'))
  const spot = scan(dir)
  const lampAlone = [3, 11]
  for (let i = 0; i < PHOTOS; i++) {
    const cut = new Uint8Array(W * H)
    const discs = [[LAMP, 0.32], ...(lampAlone.includes(i) ? [] : [[[0, 0, 0], 0.72]])]
    for (const [center, size] of discs.slice(i % 6 === 0 || lampAlone.includes(i) ? 0 : 1)) {
      const [x, y, zoom] = spot(i, center)
      for (let p = 0; p < cut.length; p++) if (Math.hypot((p % W) - x, Math.floor(p / W) - y) < size * zoom) cut[p] = 255
    }
    writeGray(path.join(dir, `frame_${String(i).padStart(5, '0')}.png`), cut, W, H)
  }
  execFileSync(python, ['engine/alone.py', dir, dir, path.join(dir, 'out')])
  const at = (i, x, y) => readGray(path.join(dir, 'out', `${name(i)}.png`)).gray[Math.round(y) * W + Math.round(x)]
  for (const i of [0, 1, 12]) assert.equal(at(i, W / 2, H / 2), 255, 'the thing itself')
  assert.equal(at(3, W / 2, H / 2), 0, 'where the thing should be, in a photo that missed it')
  for (const i of [0, 3, 12]) assert.equal(at(i, ...spot(i, LAMP)), 190, 'the lamp is not part of it')
  assert.equal(at(1, 5, 5), 190, 'nothing around it')
  const { center, radius } = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'thing.json')))
  assert.ok(Math.hypot(...center) < 0.1 && radius > 0.65 && radius < 1.4, `${center} ${radius}`)
  fs.rmSync(dir, { recursive: true })
})
