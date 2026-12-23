import assert from 'node:assert/strict'
import test from 'node:test'
import { cameraOf, floorPlan, startingView } from '../server/view.js'

const near = (a, b) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-6, `${a} is not ${b}`))

// Cameras on a circle of radius 5 around the origin, facing it, in COLMAP's y-down convention.
const ring = (count, facing) => Array.from({ length: count }, (_, i) => {
  const half = (i / count) * Math.PI
  return cameraOf(`${String(i).padStart(4, '0')}.jpg`, [Math.cos(half), 0, Math.sin(half), 0], [0, 0, facing * 5])
})

test('photos around an object look at the object', () => {
  const view = startingView(ring(12, 1))
  near(view.target, [0, 0, 0])
  near(view.position, [0, 0, -5])
  near(view.up, [0, -1, 0])
})

test('photos facing outwards still get a target in front of the camera', () => {
  const view = startingView(ring(12, -1))
  near(view.position, [0, 0, 5])
  assert.ok(view.target[2] > 5)
})

test('up is vertical even when the photos look down from one side only', () => {
  const tilt = Math.PI / 8 // half of 45 degrees
  const cams = Array.from({ length: 8 }, (_, i) => {
    const half = (i / 8) * (Math.PI / 4) // a quarter turn in all
    const q = [Math.cos(tilt) * Math.cos(half), Math.sin(tilt) * Math.cos(half), Math.cos(tilt) * Math.sin(half), Math.sin(tilt) * Math.sin(half)]
    return cameraOf(`${i}.jpg`, q, [0, 0, 5])
  })
  near(startingView(cams).up, [0, -1, 0])
})

test('a walk around an object is a circle on the plan, clockwise when it was walked clockwise', () => {
  const cams = ring(12, 1)
  const plan = floorPlan(cams, startingView(cams).up)
  assert.deepEqual(plan[0], [0, 0, 1]) // the first photo is at the bottom, looking up at the object
  for (const [, x, y] of plan) assert.ok(Math.abs(Math.hypot(x, y) - 1) < 0.01)
  const { center, right } = cams[0]
  const toTheRight = (c) => c.center.reduce((sum, v, i) => sum + (v - center[i]) * right[i], 0) > 0
  assert.equal(plan[3][1] > 0, toTheRight(cams[3]))
})
