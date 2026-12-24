import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PNG } from 'pngjs'

const tools = path.join(import.meta.dirname, '../tools')
const python = path.join(tools, 'python/python.exe')
const held = (...args) => execFileSync(python, [path.join(import.meta.dirname, '../engine/held.py'), ...args])
const skip = !fs.existsSync(python) && 'needs tools/'

function paint(file, colour) {
  const png = new PNG({ width: 600, height: 800 })
  for (let y = 0; y < 800; y++) for (let x = 0; x < 600; x++) png.data.set(colour(x, y), (y * 600 + x) * 4)
  fs.writeFileSync(file, PNG.sync.write(png))
}
const box = (left, top, width, height) => (x, y) => (x >= left && x < left + width && y >= top && y < top + height ? [255, 255, 255, 255] : [0, 0, 0, 255])

test('points found in the enlarged object go back to their place in the photo', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const at = (...parts) => path.join(dir, ...parts)
  for (const part of ['images', 'masks', 'work/found']) fs.mkdirSync(at(part), { recursive: true })
  // An object 200 wide and 100 high, around 300, 450. The second photo shows none.
  for (const name of ['0001.png', '0002.png']) paint(at('images', name), (x, y) => [x % 256, y % 256, 90, 255])
  paint(at('masks/0001.png.png'), box(200, 400, 200, 100))
  paint(at('masks/0002.png.png'), () => [0, 0, 0, 255])
  fs.writeFileSync(at('list.txt'), '0001.png\n0002.png\n')

  held('enlarge', at('images'), at('masks'), at('list.txt'), at('work'))
  assert.deepEqual(fs.readdirSync(at('work/photos')), ['0001.png'])

  // What Spirula would write for two points: the middle, and 100 pixels to the right of it.
  const head = Buffer.from(Uint32Array.of(0x54464b56, 6, 768, 768, 2, 128, 1).buffer)
  fs.writeFileSync(at('work/found/0001.bin'), Buffer.concat([head, Buffer.from(Float32Array.of(384, 384, 0, 0, 484, 384, 0, 0, ...Array(256).fill(1)).buffer)]))
  held('points', at('list.txt'), at('work'))
  const rows = fs.readFileSync(at('work/import/0001.png.txt'), 'utf8').trim().split('\n')
  assert.equal(rows[0], '2 128')
  const [middle, right] = rows.slice(1).map((row) => row.split(' ').map(Number))
  const zoom = 768 / (199 * 1.1 + 16)
  assert.ok(Math.hypot(middle[0] - 300, middle[1] - 450) < 0.6, `the middle is at ${middle.slice(0, 2)}`)
  assert.ok(Math.abs(right[0] - middle[0] - 100 / zoom) < 0.02)
  assert.equal(right.length, 4 + 128)
  assert.equal(fs.readFileSync(at('work/import/0002.png.txt'), 'utf8').trim(), '0 128')
})

test('the same object is recognised where it moved to', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const at = (...parts) => path.join(dir, ...parts)
  for (const part of ['images', 'masks', 'work']) fs.mkdirSync(at(part))
  // Specks of 6 by 6 pixels in random places, on something dark.
  let seed = 1
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const specks = new Set(Array.from({ length: 200 }, () => `${Math.floor(random() * 40)},${Math.floor(random() * 40)}`))
  const [across, down] = [70, -40]
  for (const [name, dx, dy] of [['0001.png', 0, 0], ['0002.png', across, down]]) {
    paint(at('images', name), (x, y) => (specks.has(`${Math.floor((x - dx - 150) / 6)},${Math.floor((y - dy - 300) / 6)}`) ? [230, 230, 230, 255] : [40, 40, 45, 255]))
    paint(at('masks', `${name}.png`), box(150 + dx, 300 + dy, 240, 240))
  }
  fs.writeFileSync(at('list.txt'), '0001.png\n0002.png\n')
  fs.writeFileSync(at('pairs.txt'), '0001.png 0002.png\n')

  held('enlarge', at('images'), at('masks'), at('list.txt'), at('work'))
  execFileSync(path.join(tools, 'spirula/spirula.exe'), ['sfm', 'extract', at('work/photos'), '-o', at('work/found'), '--masks', at('work/masks'),
    '--features', 'loma-b128', '--loma-max-features', '1024', '--loma-detector-model', path.join(tools, 'held/loma_detector.onnx'), '--loma-descriptor-model', path.join(tools, 'held/loma_descriptor_dedode_b.onnx')])
  held('points', at('list.txt'), at('work'))
  held('match', at('pairs.txt'), at('work'), path.join(tools, 'held/loma_matcher_B128.onnx'), at('matches.txt'))

  const places = (name) => fs.readFileSync(at('work/import', `${name}.txt`), 'utf8').trim().split('\n').slice(1).map((row) => row.split(' ').slice(0, 2).map(Number))
  const [first, second] = [places('0001.png'), places('0002.png')]
  const [pair, ...same] = fs.readFileSync(at('matches.txt'), 'utf8').trim().split('\n')
  assert.equal(pair, '0001.png 0002.png')
  const right = same.map((row) => row.split(' ').map(Number)).filter(([a, b]) => Math.hypot(second[b][0] - first[a][0] - across, second[b][1] - first[a][1] - down) < 1.5)
  assert.ok(right.length > 100 && right.length > same.length * 0.9, `${right.length} of ${same.length} are right`)

  held('alike', at('list.txt'), at('work'), at('alike.json'))
  assert.deepEqual(JSON.parse(fs.readFileSync(at('alike.json')))['0001.png'], ['0001.png', '0002.png'])
})

test('the trainer keeps a held object without its edge, and takes the rest for empty', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const [photo, mask] = [path.join(dir, 'photo.png'), path.join(dir, 'mask.png')]
  paint(photo, () => [200, 120, 90, 255])
  // Kept in a square of 200, ignored in a strip of 50 around it, empty outside.
  paint(mask, (x, y) => { const far = Math.max(Math.abs(x - 300), Math.abs(y - 400)); const v = far < 100 ? 255 : far < 150 ? 0 : 190; return [v, v, v, 255] })
  const look = `
import sys; from pathlib import Path
sys.path[:0] = [sys.argv[1], sys.argv[1] + '/perf/src']; import scene
lens = scene.Lens.__new__(scene.Lens); lens.size, lens.maps = (600, 800), None
out = lens.load(sys.argv[2], Path(sys.argv[3]), 26, .02)
print([out[400, x].tolist() for x in (300, 390, 398, 430, 500)])`
  const [middle, inside, edge, strip, outside] = JSON.parse(execFileSync(python, ['-c', look, path.join(import.meta.dirname, '../engine'), photo, mask]))
  assert.deepEqual(middle, [200, 120, 90, 255])
  assert.deepEqual(inside, middle)
  assert.deepEqual(edge, [0, 0, 0, 26], 'skin shines in at the edge')
  assert.deepEqual(strip, [0, 0, 0, 26])
  assert.deepEqual(outside, [0, 0, 0, 190])
})
