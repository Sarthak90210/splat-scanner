import assert from 'node:assert/strict'
import test from 'node:test'
import { corners, createMap } from '../src/coverage/coverage-worker.js'
import { countPhoto, merge, track, triangulate } from '../src/coverage/coverage.js'
import { levelOf } from '../src/coverage/coverage-draw.js'

const W = 240
const H = 320

// A made-up textured wall, coarse and fine detail like a real one. The same seed always
// gives the same wall, and (dx, dy) moves the camera along it.
function wall(seed, dx = 0, dy = 0) {
  const shade = (x, y, size) => {
    const mixed = Math.imul((Math.floor(x / size) * 1000 + Math.floor(y / size)) ^ Math.imul(seed + size, 2654435761), 2246822519) >>> 0
    return Math.imul(mixed ^ (mixed >>> 13), 3266489917) >>> 24
  }
  return Uint8Array.from({ length: W * H }, (_, i) => {
    const x = (i % W) + dx, y = Math.floor(i / W) + dy
    return (shade(x, y, 7) + shade(x, y, 29)) / 2
  })
}

// Look at a picture, keep the photo, as the app does.
function shoot(map, gray) {
  const points = map.detect(gray, W)
  countPhoto(points)
  map.photo(gray, W, points)
  return points
}

test('follows points as the picture moves', () => {
  const points = corners(wall(1), W).map((p, id) => ({ ...p, id }))
  const moved = track(wall(1), wall(1, 5, 3), W, points)
  assert.ok(moved.length > points.length * 0.7)
  const off = moved.filter((p) => Math.hypot(p.x - (points[p.id].x - 5), p.y - (points[p.id].y - 3)) > 1)
  assert.ok(off.length < moved.length * 0.05)
})

test('a place seen again gets its count back', () => {
  const map = createMap()
  for (const dx of [0, 30, 60]) shoot(map, wall(1, dx))
  shoot(map, wall(2)) // look elsewhere
  const back = map.detect(wall(1, 45, 8), W)
  assert.ok(back.filter((p) => p.count >= 2).length > back.length / 2)
})

test('another place is never taken for a photographed one', () => {
  const map = createMap()
  for (const dx of [0, 30, 60]) shoot(map, wall(1, dx))
  for (let seed = 2; seed < 12; seed++) assert.equal(map.detect(wall(seed), W).filter((p) => p.count).length, 0)
})

test('a second photo from the same spot adds no depth', () => {
  const points = Array.from({ length: 20 }, (_, id) => ({ id, x: 20 + id * 9, y: 40 + id * 7, count: 0 }))
  countPhoto(points)
  countPhoto(points)
  assert.ok(points.every((p) => p.count === 1))
  for (const p of points) p.x += 12
  countPhoto(points)
  assert.ok(points.every((p) => p.count === 2))
})

test('a recognised landmark takes over the point followed in its place', () => {
  const points = [{ id: 7, x: 50, y: 50, count: 0 }]
  merge(points, [{ id: 2, x: 52, y: 51, count: 3 }, { id: 9, x: 90, y: 90, count: 0 }])
  assert.deepEqual(points.map((p) => [p.id, p.count]), [[2, 3], [9, 0]])
})

test('a square makes two triangles and one stray new corner does not punch a hole', () => {
  assert.equal(triangulate([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }, { x: 11, y: 11 }]).length, 2)
  assert.equal(levelOf(0, 3, 3), 1)
  assert.equal(levelOf(0, 0, 3), 0)
})
