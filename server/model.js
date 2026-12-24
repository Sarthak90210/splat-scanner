import fs from 'node:fs'
import path from 'node:path'

// The ball around nearly all points of a model that shows one thing: [x, y, z, radius]. A few stray points do not make it larger.
export function ballOf(model) {
  const b = fs.readFileSync(path.join(model, 'points3D.bin'))
  const points = []
  let p = 8
  for (let n = Number(b.readBigUInt64LE(0)); n > 0; n--) {
    points.push([0, 8, 16].map((i) => b.readDoubleLE(p + 8 + i)))
    p += 51 + Number(b.readBigUInt64LE(p + 43)) * 8
  }
  const center = [0, 1, 2].map((i) => median(points.map((v) => v[i])))
  return [...center, median(points.map((v) => distance(v, center)), 0.95) * 1.4]
}

// COLMAP names a pair of photos by one number made from both ids: the smaller one times this, plus the larger one.
export const PAIR = 2147483647

// Reads and moves COLMAP models in their binary form. A pose is { q: [w, x, y, z], t: [x, y, z] } and turns world into camera.

// Every photo in a model: name -> { id, q, t, center, at }, where `at` is where its numbers start in the file.
export function readPoses(model) {
  const b = fs.readFileSync(path.join(model, 'images.bin'))
  const poses = new Map()
  let p = 8
  for (let n = Number(b.readBigUInt64LE(0)); n > 0; n--) {
    const id = b.readUInt32LE(p)
    const at = p + 4
    const v = Array.from({ length: 7 }, (_, i) => b.readDoubleLE(at + 8 * i))
    p = at + 60
    const end = b.indexOf(0, p)
    const name = b.toString('utf8', p, end)
    const points = Number(b.readBigUInt64LE(end + 1))
    p = end + 9 + points * 24
    const q = v.slice(0, 4)
    const t = v.slice(4)
    poses.set(name, { id, q, t, center: rotate(inverse(q), t).map((x) => -x), at })
  }
  return poses
}

// The similarity { s, q, t } with to = s * q(from) + t that fits most photos the two models share.
// Fitted to the camera centres, twice more without the ones that fit worst, because a few photos may have moved a lot.
export function similarity(from, to) {
  let pairs = [...from.keys()].filter((name) => to.has(name)).map((name) => [from.get(name).center, to.get(name).center])
  let fit = horn(pairs)
  for (let pass = 0; pass < 3 && fit; pass++) {
    const off = ([a, b]) => distance(apply(fit, a), b)
    const limit = median(pairs.map(off)) * 4
    const good = pairs.filter((pair) => off(pair) <= limit)
    if (good.length === pairs.length || good.length < 4) break
    pairs = good
    fit = horn(pairs)
  }
  return fit
}

// Horn's closed form: the rotation is the largest eigenvector of a 4x4 matrix made from the correlations.
function horn(pairs) {
  if (pairs.length < 3) return null
  const mean = (k) => [0, 1, 2].map((i) => pairs.reduce((sum, pair) => sum + pair[k][i], 0) / pairs.length)
  const [ma, mb] = [mean(0), mean(1)]
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
  let spread = 0
  let spreadTo = 0
  for (const [a, b] of pairs) {
    const x = a.map((v, i) => v - ma[i])
    const y = b.map((v, i) => v - mb[i])
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) m[r][c] += x[r] * y[c]
    spread += dot(x, x)
    spreadTo += dot(y, y)
  }
  if (!spread || !spreadTo) return null
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = m
  const n = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, yy - xx - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, zz - xx - yy],
  ]
  const q = largestEigenvector(n)
  const s = Math.sqrt(spreadTo / spread)
  const r = rotate(q, ma)
  return { s, q, t: mb.map((v, i) => v - s * r[i]) }
}

// Jacobi rotations, for a small symmetric matrix.
function largestEigenvector(m) {
  const n = m.length
  const v = m.map((_, r) => m.map((_, c) => (r === c ? 1 : 0)))
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += Math.abs(m[p][q])
    if (off < 1e-14 * Math.abs(m.reduce((sum, row, i) => sum + Math.abs(row[i]), 0))) break
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (!m[p][q]) continue
        const theta = (m[q][q] - m[p][p]) / (2 * m[p][q])
        const t = (theta < 0 ? -1 : 1) / (Math.abs(theta) + Math.hypot(theta, 1))
        const c = 1 / Math.hypot(t, 1)
        const s = t * c
        for (let k = 0; k < n; k++) [m[k][p], m[k][q]] = [c * m[k][p] - s * m[k][q], s * m[k][p] + c * m[k][q]]
        for (let k = 0; k < n; k++) [m[p][k], m[q][k]] = [c * m[p][k] - s * m[q][k], s * m[p][k] + c * m[q][k]]
        for (let k = 0; k < n; k++) [v[k][p], v[k][q]] = [c * v[k][p] - s * v[k][q], s * v[k][p] + c * v[k][q]]
      }
    }
  }
  const best = m.reduce((top, row, i) => (row[i] > m[top][top] ? i : top), 0)
  return v.map((row) => row[best])
}

// Moves a whole model through a similarity, in place. COLMAP reads poses from frames.bin and keeps a copy in images.bin.
export function moveModel(model, { s, q, t }) {
  const move = (b, at) => {
    const v = Array.from({ length: 7 }, (_, i) => b.readDoubleLE(at + 8 * i))
    const turned = multiply(v.slice(0, 4), inverse(q))
    const shift = rotate(turned, t)
    ;[...turned, ...v.slice(4).map((x, i) => s * x - shift[i])].forEach((x, i) => b.writeDoubleLE(x, at + 8 * i))
  }
  const images = path.join(model, 'images.bin')
  const b = fs.readFileSync(images)
  for (const { at } of readPoses(model).values()) move(b, at)
  fs.writeFileSync(images, b)

  const frames = path.join(model, 'frames.bin')
  if (fs.existsSync(frames)) moveFrames(frames, move)

  const points = path.join(model, 'points3D.bin')
  const c = fs.readFileSync(points)
  let p = 8
  for (let n = Number(c.readBigUInt64LE(0)); n > 0; n--) {
    const at = [0, 8, 16].map((i) => c.readDoubleLE(p + 8 + i))
    apply({ s, q, t }, at).forEach((x, i) => c.writeDoubleLE(x, p + 8 + 8 * i))
    p += 51 + Number(c.readBigUInt64LE(p + 43)) * 8
  }
  fs.writeFileSync(points, c)
}

function moveFrames(file, move) {
  const f = fs.readFileSync(file)
  let p = 8
  for (let n = Number(f.readBigUInt64LE(0)); n > 0; n--) {
    move(f, p + 8)
    p += 68 + f.readUInt32LE(p + 64) * 16
  }
  fs.writeFileSync(file, f)
}

export const apply = ({ s, q, t }, v) => rotate(q, v).map((x, i) => s * x + t[i])
export const inverse = ([w, x, y, z]) => [w, -x, -y, -z]
export const multiply = ([a, b, c, d], [w, x, y, z]) => [
  a * w - b * x - c * y - d * z, a * x + b * w + c * z - d * y, a * y - b * z + c * w + d * x, a * z + b * y - c * x + d * w,
]
export const rotate = (q, v) => multiply(multiply(q, [0, ...v]), inverse(q)).slice(1)
export const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
export const median = (list, part = 0.5) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * part))]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

// Spirula counts photos from 0 in name order. COLMAP needs the ids from its database. `idOf` holds the id for each name.
export function renumber(model, idOf) {
  const images = path.join(model, 'images.bin')
  const b = fs.readFileSync(images)
  const ids = new Map()
  for (const [name, { id, at }] of readPoses(model)) {
    ids.set(id, idOf.get(name))
    b.writeUInt32LE(idOf.get(name), at - 4)
  }
  fs.writeFileSync(images, b)
  const points = path.join(model, 'points3D.bin')
  const c = fs.readFileSync(points)
  let p = 8
  for (let n = Number(c.readBigUInt64LE(0)); n > 0; n--) {
    const seen = Number(c.readBigUInt64LE(p + 43))
    for (let i = 0; i < seen; i++) c.writeUInt32LE(ids.get(c.readUInt32LE(p + 51 + 8 * i)), p + 51 + 8 * i)
    p += 51 + seen * 8
  }
  fs.writeFileSync(points, c)
}
