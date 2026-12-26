import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PNG } from 'pngjs'
import { readGray } from '../server/masks.js'

const python = path.join(import.meta.dirname, '../tools/python/python.exe')
const skip = !fs.existsSync(python) && 'needs tools/'
const [WIDTH, HEIGHT] = [480, 640]
const COUNT = 24
const inside = ([left, top, width, height], x, y) => x >= left && x < left + width && y >= top && y < top + height
const KEYBOARD = [40, 480, 400, 120]
const at = (i) => [40 + i * 12, 100 + (i % 5) * 40, 100, 60] // where the hand holds the thing

function paint(file, colour) {
  const png = new PNG({ width: WIDTH, height: HEIGHT })
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) { const v = colour(x, y); png.data.set([v, v, v, 255], (y * WIDTH + x) * 4) }
  fs.writeFileSync(file, PNG.sync.write(png))
}

// Photos of a keyboard, and of a striped thing that moves when `moves`. The cut-outs hold both.
function clean(t, moves) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'still-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const [images, cuts] = ['images', 'cuts'].map((name) => { fs.mkdirSync(path.join(dir, name)); return path.join(dir, name) })
  for (let i = 0; i < COUNT; i++) {
    const thing = at(moves ? i : 0)
    const name = `${String(i).padStart(4, '0')}.png`
    paint(path.join(images, name), (x, y) => (inside(thing, x, y) ? ((x - thing[0]) % 40 < 20 ? 230 : 20) : inside(KEYBOARD, x, y) ? ((x >> 4) + (y >> 4)) % 2 * 120 + 100 : 150))
    paint(path.join(cuts, name), (x, y) => (inside(thing, x, y) || inside(KEYBOARD, x, y) ? 255 : 0))
  }
  execFileSync(python, [path.join(import.meta.dirname, '../engine/still.py'), images, images, cuts])
  return fs.readdirSync(cuts).map((name, i) => {
    const { gray } = readGray(path.join(cuts, name))
    const share = (box) => { let n = 0; gray.forEach((v, k) => { if (v > 127 && inside(box, k % WIDTH, Math.floor(k / WIDTH))) n++ }); return n / (box[2] * box[3]) }
    return { thing: share(at(moves ? i : 0)), keyboard: share(KEYBOARD) }
  })
}

test('what lies around leaves the cut-out, and the thing in the hand stays', { skip }, (t) => {
  for (const { thing, keyboard } of clean(t, true)) assert.ok(thing > 0.99 && keyboard < 0.01, `${thing} of the thing, ${keyboard} of the keyboard`)
})

test('nothing is taken away when nothing moves', { skip }, (t) => {
  for (const { thing, keyboard } of clean(t, false)) assert.ok(thing === 1 && keyboard === 1)
})
