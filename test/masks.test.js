import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { EMPTY, heldMask, IGNORE, KEEP, readGray, writeGray } from '../server/masks.js'

const [W, H] = [320, 240]
const paint = (fill, ...boxes) => {
  const gray = new Uint8Array(W * H).fill(fill)
  for (const [x0, y0, x1, y1] of boxes) for (let y = y0; y < y1; y++) gray.fill(255 - fill, y * W + x0, y * W + x1)
  return gray
}

test('a held object is kept, the hand ignored, and the room called empty', () => {
  const object = paint(0, [80, 80, 240, 180], [8, 8, 24, 24]) // and a stray cable
  const person = paint(255, [60, 60, 320, 240]) // someone behind it, and their hand. They are taken for one with the object
  const mask = heldMask(object, person, W, H)
  const at = (x, y) => mask[y * W + x]
  assert.equal(at(160, 120), KEEP)
  assert.equal(at(160, 210), IGNORE, 'fingers that may hide a part')
  assert.equal(at(70, 120), IGNORE, 'right beside the object')
  assert.equal(at(315, 235), EMPTY, 'the rest of the person')
  assert.equal(at(20, 220), EMPTY, 'the room')
  assert.equal(at(16, 16), EMPTY, 'the cable')
})

test('a gap inside the object is ignored, not called empty', () => {
  const mask = heldMask(paint(0, [60, 60, 120, 180], [170, 60, 240, 180]), paint(255), W, H)
  assert.equal(mask[120 * W + 145], IGNORE)
})

test('a photo with nothing in it is all empty', () => {
  assert.ok(heldMask(paint(0), paint(255), W, H).every((v) => v === EMPTY))
})

test('masks survive being saved and read back', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mask-')), 'm.png')
  const gray = paint(EMPTY, [10, 10, 50, 50])
  writeGray(file, gray, W, H)
  assert.deepEqual(readGray(file), { gray, width: W, height: H })
  fs.rmSync(path.dirname(file), { recursive: true })
})
