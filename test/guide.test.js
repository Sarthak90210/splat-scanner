import assert from 'node:assert/strict'
import test from 'node:test'
import { cameraDirection, judge, MODES, passDone, SECTORS, sectorOf, sharedView, sharpnessOf, SMALL, tiltOk, turnBetween, turnFor } from '../src/guide.js'

const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`)

test('an upright phone looks at the horizon, a flat one at the floor', () => {
  near(cameraDirection(0, 90, 0).pitch, 0)
  near(cameraDirection(0, 0, 0).pitch, -90)
  near(cameraDirection(0, 60, 0).pitch, -30)
  near(cameraDirection(0, 110, 0).pitch, 20)
})

test('turning a full circle upright covers every sector, slightly tilted or not', () => {
  for (const beta of [70, 89, 91, 110]) {
    const seen = new Set()
    for (let alpha = 0; alpha < 360; alpha += 5) seen.add(sectorOf(cameraDirection(alpha, beta, 0).heading))
    assert.equal(seen.size, SECTORS)
    assert.ok(passDone(seen))
  }
})

test('tilt is judged against the first lap', () => {
  const [level, above, below] = MODES.object.passes
  assert.ok(tiltOk(level, -50, null))
  assert.ok(tiltOk(above, -45, -30))
  assert.ok(!tiltOk(above, -35, -30))
  assert.ok(tiltOk(below, -20, -30))
  assert.ok(!tiltOk(below, -28, -30))
})

const good = { brightness: 120, sharpness: 100, sharpest: 100, turnSpeed: 10, change: 20, sinceLast: 400, gap: 250, minTurn: 3.6, queued: 0 }

test('keeps a sharp, bright, new frame', () => assert.deepEqual(judge(good), { take: true, hint: null }))

test('around an object, photos are spaced by angle and not by picture change', () => {
  assert.equal(judge({ ...good, turned: 2, change: 50 }).take, false)
  assert.equal(judge({ ...good, turned: 7, change: 1 }).take, true)
  near(turnBetween({ heading: 358, pitch: 0 }, { heading: 4, pitch: 0 }), 6)
  near(turnBetween({ heading: 10, pitch: -20 }, { heading: 10, pitch: -50 }), 30)
})

test('photos around an object are spaced so that all laps give the number asked for', () => {
  assert.equal(turnFor(300, 3), 3.6)
  assert.equal(turnFor(600, 3), 1.8)
  assert.equal(judge({ ...good, turned: 3.5 }).take, false)
  assert.equal(judge({ ...good, turned: 3.6 }).take, true)
})

test('photos come no faster than the pace that was set', () => {
  assert.equal(judge({ ...good, sinceLast: 200 }).take, false)
  assert.equal(judge({ ...good, sinceLast: 200, gap: 125 }).take, true)
})

test('a small held object needs less of the picture to change', () => {
  assert.equal(judge({ ...good, change: 3 }).take, false)
  assert.equal(judge({ ...good, change: 3, mode: 'held' }).take, true)
})

test('leaving a view fast takes the next photo early', () => {
  assert.equal(judge({ ...good, shared: 0.8, sinceLast: 200 }).take, false)
  assert.equal(judge({ ...good, shared: 0.4, sinceLast: 200 }).take, true)
  assert.equal(judge({ ...good, shared: 0.4, sinceLast: 200, turned: 1 }).take, true)
})

test('nothing the user does stops the photos: a bad frame only waits a moment for a sharper one', () => {
  for (const bad of [{ sharpness: 5 }, { turnSpeed: 200 }, { brightness: 5 }, { shared: 0 }, { shared: 0, turnSpeed: 200, sharpness: 5, brightness: 5 }]) {
    assert.equal(judge({ ...good, ...bad, sinceLast: 560 }).take, true, JSON.stringify(bad))
  }
  assert.equal(judge({ ...good, sharpness: 50, sinceLast: 300 }).take, false)
  assert.equal(judge({ ...good, sharpness: 70, sinceLast: 300 }).take, true)
})

test('moving without turning still gives two photos a second, and a phone that lies still gives none', () => {
  assert.equal(judge({ ...good, turned: 0.5, change: 3, sinceLast: 400 }).take, false)
  assert.equal(judge({ ...good, turned: 0.5, change: 3, sinceLast: 500 }).take, true)
  assert.equal(judge({ ...good, turned: 0, change: 0.5, sinceLast: 60000 }).take, false)
})

test('shared view: high after a small move, low for another place, unknown on a blank wall', () => {
  // Smooth random blobs, so each spot looks different.
  const place = (seed) => {
    const waves = Array.from({ length: 24 }, (_, i) => [1, 2, 3].map((k) => Math.sin(seed * 97 + i * 31 * k) * 0.5))
    return (dx) => Float32Array.from({ length: SMALL.width * SMALL.height }, (_, i) => {
      const [x, y] = [(i % SMALL.width) + dx, Math.floor(i / SMALL.width)]
      return 128 + 12 * waves.reduce((sum, [a, b, c]) => sum + Math.sin(a * x + b * y + c * 12), 0)
    })
  }
  const desk = place(1)
  assert.ok(sharedView(desk(0), desk(12)) > 0.5)
  assert.ok(sharedView(desk(0), place(2)(0)) < 0.16)
  assert.equal(sharedView(new Float32Array(SMALL.width * SMALL.height).fill(200), desk(0)), null)
})

test('says how the photos could be better', () => {
  assert.match(judge({ ...good, turnSpeed: 90 }).hint, /slower/)
  assert.match(judge({ ...good, brightness: 10 }).hint, /Dark/)
  assert.match(judge({ ...good, change: 1, sinceLast: 5000 }).hint, /Move/)
  assert.deepEqual(judge({ ...good, queued: 100 }), { take: false, hint: 'Hold on, Wi-Fi is catching up' })
})

test('a blurred edge scores lower than a crisp one', () => {
  const row = (f) => Float32Array.from({ length: 32 * 32 }, (_, i) => f(i % 32))
  const crisp = sharpnessOf(row((x) => (x < 16 ? 0 : 255)), 32)
  const soft = sharpnessOf(row((x) => Math.max(0, Math.min(255, (x - 8) * 16))), 32)
  assert.ok(crisp > soft * 5)
})
