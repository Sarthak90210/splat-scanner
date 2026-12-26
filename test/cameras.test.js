import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { largest, sameSide } from '../server/cameras.js'
import { astray, judge } from '../server/graft.js'
import { PAIR, distance, moveModel, readPoses } from '../server/model.js'

const NEAR = 12
const F = 1000
const names = Array.from({ length: 80 }, (_, i) => `${100 + i}.jpg`)
const wall = Array.from({ length: 2000 }, (_, i) => [(i * 0.618) % 20 - 4, (i * 0.414) % 4 - 2, 4 + ((i * 0.732) % 3)])
// Twice along the same wall. The camera is held lower the second time.
const real = names.map((_, i) => [(i % 40) * 0.3, i < 40 ? 0 : 1, 0])

// A model with the photos at these places, and the matches between them as a database. `lookalike` are pairs that match
// although they show two places: the matches say the first photo stands at `there`. Every feature has a 3D point of its own.
function scene(dir, places, lookalike = []) {
  const count = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
  const lens = Buffer.alloc(56)
  lens.writeUInt32LE(1, 0)
  lens.writeUInt32LE(1, 4)
  ;[F, F, 0, 0].forEach((v, i) => lens.writeDoubleLE(v, 24 + 8 * i))
  fs.writeFileSync(path.join(dir, 'cameras.bin'), Buffer.concat([count(1), lens]))
  const seen = names.map(() => [])
  const points = []
  const add = (i, [cx, cy, cz], [x, y, z]) => {
    const feature = seen[i].push([(F * (x - cx)) / (z - cz), (F * (y - cy)) / (z - cz), points.length]) - 1
    const point = Buffer.alloc(59)
    point.writeUInt32LE(points.length)
    ;[x, y, z].forEach((v, k) => point.writeDoubleLE(v + places[i][k] - real[i][k], 8 + 8 * k)) // it moves along with a misplaced photo
    ;[1, 0, i + 1, feature].forEach((v, k) => point.writeUInt32LE(v, 43 + 4 * k))
    points.push(point)
    return feature
  }
  const db = new DatabaseSync(path.join(dir, 'photos.db'))
  db.exec('BEGIN; CREATE TABLE keypoints (image_id INTEGER, rows INTEGER, cols INTEGER, data BLOB); CREATE TABLE two_view_geometries (pair_id INTEGER, rows INTEGER, cols INTEGER, data BLOB, config INTEGER)')
  const pairs = []
  const pair = (a, b, from) => {
    const both = wall.filter(([x]) => Math.abs(x - from[0]) < 2 && Math.abs(x - real[b][0]) < 2)
    const id = (a + 1) * PAIR + b + 1
    if (a > b || both.length < 15) return
    db.prepare('INSERT INTO two_view_geometries VALUES (?, ?, 2, ?, 2)').run(id, both.length, new Uint8Array(new Uint32Array(both.flatMap((point) => [add(a, from, point), add(b, real[b], point)])).buffer))
    pairs.push({ id, a, b, rows: both.length })
  }
  for (let a = 0; a < 80; a++) for (let b = a + 1; b < 80; b++) if (b - a <= NEAR || Math.abs(real[a][0] - real[b][0]) < 1) pair(a, b, real[a])
  for (const [a, b, there] of lookalike) pair(a, b, there)
  for (const [i, list] of seen.entries()) db.prepare('INSERT INTO keypoints VALUES (?, ?, 2, ?)').run(i + 1, list.length, new Uint8Array(new Float32Array(list.flatMap(([x, y]) => [x, y])).buffer))
  db.exec('COMMIT')
  fs.writeFileSync(path.join(dir, 'images.bin'), Buffer.concat([count(names.length), ...names.flatMap((name, i) => {
    const b = Buffer.alloc(64)
    b.writeUInt32LE(i + 1, 0)
    b.writeDoubleLE(1, 4)
    places[i].forEach((v, k) => b.writeDoubleLE(-v, 36 + 8 * k))
    b.writeUInt32LE(1, 60)
    const features = Buffer.alloc(24 * seen[i].length)
    seen[i].forEach(([, , point], k) => features.writeUInt32LE(point, 24 * k + 16))
    return [b, Buffer.from(`${name}\0`), count(seen[i].length), features]
  })]))
  fs.writeFileSync(path.join(dir, 'points3D.bin'), Buffer.concat([count(points.length), ...points]))
  db.close()
  return pairs
}

function inScene(places, lookalike, look) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cameras-'))
  try { return look(dir, path.join(dir, 'photos.db'), scene(dir, places, lookalike)) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
const find = (places, lookalike) => inScene(places, lookalike, (dir, db, pairs) => astray(dir, db, names, pairs, NEAR))
const keeps = (places, also) => inScene(places, [], (dir, db, pairs) => [...judge(dir, db, pairs.map(({ id }) => id), new Set(), true, also).sound].sort())

test('photos that were placed right are left alone', () => assert.deepEqual(find(real), []))

test('a block of photos that another place pulled away is found, with the photos that hold it there', () => {
  // Photos 10 to 19 of the first time along ended up 7 metres further and higher up, where the wall looks the same.
  const moved = real.map(([x, y, z], i) => (i >= 10 && i < 20 ? [x + 7, y - 1.5, z - 1] : [x, y, z]))
  const lookalike = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19].flatMap((a) => [73, 74, 75, 76, 77].map((b) => [a, b, moved[a]]))
  const found = find(moved, lookalike)
  // The ends of a block can come apart from its middle.
  assert.deepEqual(found.flatMap(({ photos }) => photos), names.slice(10, 20))
  assert.deepEqual([...new Set(found.flatMap(({ pulled }) => pulled))].sort(), names.slice(73, 78))
})

test('photos of something in the hand stay when its spots became several points each, unless they are misplaced', () => {
  assert.deepEqual(keeps(real, 'lands'), names)
  assert.deepEqual(keeps(real, null), []) // what a room is held to
  const moved = real.map(([x, y, z], i) => (i >= 10 && i < 20 ? [x + 0.5, y, z] : [x, y, z]))
  assert.deepEqual(keeps(moved, 'lands'), names.filter((_, i) => i < 10 || i >= 20))
})

test('photos of the same side of something in the hand are compared, also when it was held the other way up', () => {
  // Two laps around it: the first with its front up, the second with its back up. Both pass its thin side.
  const lap = Array.from({ length: 72 }, (_, i) => (i / 72) * 2 * Math.PI)
  const poses = new Map([...lap, ...lap].map((a, i) => [names[i] ?? `${100 + i}.jpg`, { center: [5 + 3 * Math.cos(a), 3 * Math.sin(a), i < 72 ? 0.2 : -0.2] }]))
  const order = [...poses.keys()]
  const place = new Map(order.map((name, i) => [name, i]))
  // So far only neighbours were compared, and the first two photos of the laps.
  const partners = (name) => new Map(order.filter((other) => other !== name && Math.abs(place.get(name) - place.get(other)) <= 6).map((other) => [other, 100]))
  const compared = (a, b) => partners(a).has(b) || (place.get(a) === 0 && place.get(b) === 72)
  const pairs = sameSide(poses, [5, 0, 0], { place, partners, compared })
  assert.ok(pairs.length > 144)
  for (const [a, b] of pairs) {
    const turn = Math.abs(place.get(a) - place.get(b)) % 72
    assert.ok(Math.min(turn, 72 - turn) * 5 <= 25, 'they see the same side')
    assert.ok(!compared(a, b), 'they were not compared before')
  }
  for (const name of order.slice(0, 72)) assert.ok(pairs.some(([a, b]) => a === name && place.get(b) >= 72), 'every photo of the first lap meets the second')
})

test('a model whose two halves tilted apart is pulled straight, and a straight one stays as it is', () => {
  // The photos and points of the second lap, turned by 12 degrees and moved. Every point of `scene` belongs to one photo.
  const tilt = (dir) => {
    const files = Object.fromEntries(['images.bin', 'points3D.bin'].map((name) => [name, fs.readFileSync(path.join(dir, name))]))
    const poses = readPoses(dir)
    const angle = (6 * Math.PI) / 180
    moveModel(dir, { s: 1, q: [Math.cos(angle), 0, 0, Math.sin(angle)], t: [0.2, -0.3, 0.1] })
    const turned = Object.fromEntries(Object.keys(files).map((name) => [name, fs.readFileSync(path.join(dir, name))]))
    names.slice(40).forEach((name) => turned['images.bin'].copy(files['images.bin'], poses.get(name).at, poses.get(name).at, poses.get(name).at + 56))
    for (let at = 8; at < files['points3D.bin'].length; at += 59) if (files['points3D.bin'].readUInt32LE(at + 51) > 40) turned['points3D.bin'].copy(files['points3D.bin'], at, at, at + 59)
    for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data)
  }
  const apart = (dir) => { // how far the laps are from being one step apart everywhere, which is what they are
    const poses = readPoses(dir)
    return Math.max(...names.slice(0, 40).flatMap((a, i) => names.slice(40).map((b, j) => Math.abs(distance(poses.get(a).center, poses.get(b).center) - distance(real[i], real[40 + j])))))
  }
  for (const bend of [tilt, () => {}]) {
    inScene(real, [], (dir, db) => {
      bend(dir)
      const before = apart(dir)
      assert.equal(before > 0.2, bend === tilt)
      execFileSync(path.join(import.meta.dirname, '../tools/python/python.exe'), [path.join(import.meta.dirname, '../engine/straighten.py'), dir, db, path.join(dir, 'out')])
      assert.ok(apart(path.join(dir, 'out')) < 0.02, `${before} became ${apart(path.join(dir, 'out'))}`)
    })
  }
})

test('a model without photos is no model', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'largest-'))
  const model = (name, photos) => {
    fs.mkdirSync(path.join(out, name))
    const count = Buffer.alloc(8)
    count.writeBigUInt64LE(BigInt(photos))
    fs.writeFileSync(path.join(out, name, 'images.bin'), count)
  }
  model('0', 0)
  assert.equal(largest(out), undefined)
  model('1', 5)
  model('2', 9)
  assert.equal(largest(out), path.join(out, '2'))
  fs.rmSync(out, { recursive: true })
})
