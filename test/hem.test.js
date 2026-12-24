import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const STEP = 0.1
const [AROUND, HIGH] = [60, 40]
const HOLE = (i, j) => i > 10 && i < 14 && j > 20 && j < 24

// A closed tube that stands on nothing: the lower edge is open and has spikes, and there is a small hole in its side.
function tube(file, Numbers) {
  const points = []
  const faces = []
  for (let j = 0; j <= HIGH; j++) {
    for (let i = 0; i < AROUND; i++) {
      const turn = (i / AROUND) * 2 * Math.PI
      points.push(1.5 * Math.cos(turn), j ? j * STEP : (i % 2) * -0.15, 1.5 * Math.sin(turn))
      const [a, b, c, d] = [j * AROUND + i, j * AROUND + ((i + 1) % AROUND), (j + 1) * AROUND + i, (j + 1) * AROUND + ((i + 1) % AROUND)]
      if (j < HIGH && !HOLE(i, j)) faces.push(a, b, c, b, d, c)
    }
  }
  const top = points.length / 3
  points.push(0, HIGH * STEP, 0)
  for (let i = 0; i < AROUND; i++) faces.push(HIGH * AROUND + i, HIGH * AROUND + ((i + 1) % AROUND), top)
  const body = Buffer.concat([Buffer.from(Numbers.from(faces).buffer), Buffer.from(Float32Array.from(points).buffer)])
  const doc = {
    asset: { version: '2.0' }, buffers: [{ byteLength: body.length }], meshes: [{ primitives: [{ attributes: { POSITION: 1 }, indices: 0 }] }],
    bufferViews: [{ buffer: 0, byteLength: faces.length * Numbers.BYTES_PER_ELEMENT }, { buffer: 0, byteOffset: faces.length * Numbers.BYTES_PER_ELEMENT, byteLength: points.length * 4 }],
    accessors: [{ bufferView: 0, componentType: Numbers === Uint16Array ? 5123 : 5125, count: faces.length, type: 'SCALAR' }, { bufferView: 1, componentType: 5126, count: points.length / 3, type: 'VEC3' }],
  }
  const text = Buffer.from(JSON.stringify(doc))
  const json = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, ' ')])
  const chunk = (kind, data) => { const head = Buffer.alloc(8); head.writeUInt32LE(data.length); head.write(kind, 4, 'latin1'); return Buffer.concat([head, data]) }
  const head = Buffer.alloc(12)
  head.write('glTF')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(28 + json.length + body.length, 8)
  fs.writeFileSync(file, Buffer.concat([head, chunk('JSON', json), chunk('BIN\0', body)]))
}

function read(file) {
  const raw = fs.readFileSync(file)
  assert.equal(raw.readUInt32LE(8), raw.length)
  const doc = JSON.parse(raw.subarray(20, 20 + raw.readUInt32LE(12)))
  const start = 28 + raw.readUInt32LE(12)
  const faces = Array.from({ length: doc.accessors[0].count }, (_, i) => (doc.accessors[0].componentType === 5123 ? raw.readUInt16LE(start + 2 * i) : raw.readUInt32LE(start + 4 * i)))
  const point = (i) => [0, 1, 2].map((k) => raw.readFloatLE(start + doc.bufferViews[1].byteOffset + 12 * i + 4 * k))
  return { faces, point }
}

for (const Numbers of [Uint16Array, Uint32Array]) test(`the spiky lower edge of a 3D model is cut off, small holes stay (${Numbers.name})`, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hem-'))
  const file = path.join(dir, 'model.glb')
  tube(file, Numbers)
  const before = read(file).faces.length
  execFileSync(path.resolve('tools/python/python.exe'), ['engine/hem.py', file, String(STEP)])
  const { faces, point } = read(file)
  const heights = [...new Set(faces)].map((i) => point(i)[1])
  assert.ok(Math.min(...heights) > 0.2 && Math.min(...heights) < 0.6, `the lower edge is at ${Math.min(...heights)}`)
  assert.ok(Math.max(...heights) > HIGH * STEP - 0.001, 'the top stays')
  const rows = (before - faces.length) / 6 / AROUND
  assert.ok(rows > 2 && rows < 6, `${rows} rows are gone, so nothing around the small hole`)
  fs.rmSync(dir, { recursive: true })
})
