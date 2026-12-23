import assert from 'node:assert/strict'
import test from 'node:test'
import { smoothWalk } from '../src/walk.js'

const line = Array.from({ length: 60 }, (_, i) => [i, i % 2, 0, 0, 0, 1])

test('the ride starts and ends where the photos did', () => {
  const walk = smoothWalk(line)
  assert.deepEqual(walk.at(0), line[0])
  assert.deepEqual(walk.at(1), line.at(-1))
})

test('shaky hands are smoothed out, at an even speed', () => {
  const walk = smoothWalk(line)
  const [a, b, c] = [0.4, 0.5, 0.6].map(walk.at)
  for (const p of [a, b, c]) assert.ok(Math.abs(p[1] - 0.5) < 0.05)
  assert.ok(Math.abs((c[0] - b[0]) / (b[0] - a[0]) - 1) < 0.05)
})

test('photos from one spot still take time to look around', () => {
  const turn = Array.from({ length: 40 }, (_, i) => [0, 0, 0, Math.sin(i / 8), 0, Math.cos(i / 8)])
  const { at, seconds } = smoothWalk(turn)
  assert.ok(seconds >= 10)
  assert.ok(Math.hypot(...at(0.5).slice(3)) > 0.95)
})
