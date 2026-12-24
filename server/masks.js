// Works out which pixels each photo adds to the map. A mask holds one byte per pixel.
import fs from 'node:fs'
import path from 'node:path'
import { PNG } from 'pngjs'

export const KEEP = 255
export const EMPTY = 190 // known to be empty space, so nothing may be built there
export const IGNORE = 0

const HAND = 0.4 // how far from the object fingers may still hide a part of it, as a share of its size
const CELL = 8 // shapes are worked out on a coarse grid, which is quick and plenty accurate

// For something held in the hand. The cut-out can also catch other small things, so only its
// large pieces count. Close around them the cut-out can be wrong, so that area is ignored
// and only what is clearly outside is called empty. The person layer often covers the object
// too, so it only says where a hand may hide a part of it: on skin near the object.
export function heldMask(object, person, width, height) {
  const cols = Math.ceil(width / CELL)
  const rows = Math.ceil(height / CELL)
  const grid = new Uint8Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const y = Math.min(height - 1, r * CELL + CELL / 2)
      const x = Math.min(width - 1, c * CELL + CELL / 2)
      if (object[y * width + x] > 127) grid[r * cols + c] = 1
    }
  }
  const pieces = connected(grid, cols, rows)
  const largest = Math.max(0, ...pieces.map((p) => p.length))
  const cells = pieces.filter((p) => p.length >= largest * 0.2).flat().map((i) => [i % cols, Math.floor(i / cols)])

  const kept = new Uint8Array(cols * rows)
  for (const [c, r] of cells) around(c, r, 1, (x, y) => { if (x >= 0 && y >= 0 && x < cols && y < rows) kept[y * cols + x] = 1 })
  const near = hullSpans(cells, 2)
  const reach = hullSpans(cells, 2 + Math.round(Math.sqrt(cells.length) * HAND))

  const mask = new Uint8Array(width * height).fill(EMPTY)
  for (let y = 0; y < height; y++) {
    const r = Math.floor(y / CELL)
    const [from, to] = near.get(r) ?? [1, 0]
    const [first, end] = reach.get(r) ?? [1, 0]
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const c = Math.floor(x / CELL)
      if (object[i] > 127 && kept[r * cols + c]) mask[i] = KEEP
      else if (c >= from && c <= to) mask[i] = IGNORE
      else if (person[i] <= 127 && c >= first && c <= end) mask[i] = IGNORE
    }
  }
  return mask
}

function around(c, r, reach, visit) {
  for (let y = r - reach; y <= r + reach; y++) for (let x = c - reach; x <= c + reach; x++) visit(x, y)
}

function connected(grid, cols, rows) {
  const left = Uint8Array.from(grid)
  const pieces = []
  for (let start = 0; start < left.length; start++) {
    if (!left[start]) continue
    left[start] = 0
    const piece = [start]
    for (let n = 0; n < piece.length; n++) {
      around(piece[n] % cols, Math.floor(piece[n] / cols), 1, (x, y) => {
        const i = y * cols + x
        if (x >= 0 && y >= 0 && x < cols && y < rows && left[i]) { left[i] = 0; piece.push(i) }
      })
    }
    pieces.push(piece)
  }
  return pieces
}

// The rubber-band outline around the cells, grown by `reach`, as the first and last column of each row.
function hullSpans(cells, reach) {
  const points = cells.flatMap(([c, r]) => [[c - reach, r - reach], [c + reach, r - reach], [c - reach, r + reach], [c + reach, r + reach]])
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (list) => {
    const chain = []
    for (const p of list) {
      while (chain.length > 1) {
        const [a, b] = chain.slice(-2)
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break
        chain.pop()
      }
      chain.push(p)
    }
    return chain
  }
  const outline = [...half(points), ...half([...points].reverse())]
  const spans = new Map()
  outline.forEach((a, i) => {
    const b = outline[(i + 1) % outline.length]
    for (let r = Math.min(a[1], b[1]); r <= Math.max(a[1], b[1]); r++) {
      const at = a[1] === b[1] ? [a[0], b[0]] : [a[0] + ((b[0] - a[0]) * (r - a[1])) / (b[1] - a[1])]
      const [from, to] = spans.get(r) ?? [Infinity, -Infinity]
      spans.set(r, [Math.min(from, ...at), Math.max(to, ...at)])
    }
  })
  return spans
}

export function readGray(file) {
  const { data, width, height } = PNG.sync.read(fs.readFileSync(file))
  const gray = new Uint8Array(width * height)
  for (let i = 0; i < gray.length; i++) gray[i] = data[i * 4]
  return { gray, width, height }
}

export function writeGray(file, gray, width, height) {
  const png = new PNG({ width, height })
  png.data = Buffer.from(gray.buffer, gray.byteOffset, gray.length)
  fs.writeFileSync(file, PNG.sync.write(png, { colorType: 0, inputColorType: 0, inputHasAlpha: false, deflateLevel: 1 }))
}

// Several workers share the photos. Worker `part` of `parts` takes every parts-th one.
function eachPhoto(dir, { part = 0, parts = 1 }, visit) {
  fs.readdirSync(dir).sort().forEach((photo, i) => { if (i % parts === part) visit(photo, i) })
}

// Spirula numbers its masks in the sorted order of the photos. COLMAP wants "<photo>.png" with 0 for skip.
export function combine({ photos, people, object, labels, colmap, ...share }) {
  eachPhoto(photos, share, (photo, i) => {
    const frame = `frame_${String(i).padStart(5, '0')}.png`
    const person = readGray(path.join(people, frame))
    const mask = object
      ? heldMask(readGray(path.join(object, frame)).gray, person.gray, person.width, person.height)
      : person.gray.map((v) => (v > 127 ? KEEP : IGNORE))
    writeGray(path.join(labels, `${photo}.png`), mask, person.width, person.height)
    if (object) writeGray(path.join(colmap, `${photo}.png`), mask.map((v) => (v === KEEP ? 255 : 0)), person.width, person.height)
  })
}
