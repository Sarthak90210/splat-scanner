// The live coverage overlay. This half runs once per video frame: it follows the known points,
// counts the kept photos and draws. Finding and recognising points happens in the worker.
import { painter } from './coverage-draw.js'

export const MAX_POINTS = 200

function half(gray, w) {
  const small = new Uint8Array((w / 2) * (gray.length / w >> 1))
  let k = 0
  for (let y = 0; k < small.length; y += 2 * w) {
    for (let i = y; i < y + w; i += 2) small[k++] = (gray[i] + gray[i + 1] + gray[i + w] + gray[i + w + 1]) >> 2
  }
  return small
}

// Each frame is used twice, so its smaller copies are kept.
const pyramids = new WeakMap()
function pyramid(gray, w) {
  let levels = pyramids.get(gray)
  if (!levels) {
    const second = half(gray, w)
    pyramids.set(gray, levels = [gray, second, half(second, w / 2)])
  }
  return levels
}

// Follow a 9 by 9 patch with Lucas-Kanade. Its mean is subtracted as the exposure changes.
const patch = new Float32Array(81 * 3)
function follow(a, b, w, x, y, dx, dy, alike) {
  const h = a.length / w
  if (x < 5 || y < 5 || x >= w - 6 || y >= h - 6) return
  const ox = x - (x | 0), oy = y - (y | 0)
  let sx = 0, sy = 0, xx = 0, xy = 0, yy = 0, sum = 0, aa = 0
  let k = 0
  for (let v = -4; v <= 4; v++) {
    let i = ((y | 0) + v) * w + (x | 0) - 4
    for (let u = -4; u <= 4; u++, i++) {
      const p = (a[i] * (1 - ox) + a[i + 1] * ox) * (1 - oy) + (a[i + w] * (1 - ox) + a[i + w + 1] * ox) * oy
      const j = i + (ox >= 0.5 ? 1 : 0) + (oy >= 0.5 ? w : 0)
      const gx = (a[j + 1] - a[j - 1]) / 2
      const gy = (a[j + w] - a[j - w]) / 2
      patch[k++] = p
      patch[k++] = gx
      patch[k++] = gy
      sum += p
      aa += p * p
      sx += gx
      sy += gy
      xx += gx * gx
      xy += gx * gy
      yy += gy * gy
    }
  }
  xx -= sx * sx / 81
  xy -= sx * sy / 81
  yy -= sy * sy / 81
  const det = xx * yy - xy * xy
  if (det < 120 * (xx + yy) + 1) return

  for (let step = 0; step < 8; step++) {
    const tx = x + dx, ty = y + dy
    if (!(tx >= 4 && ty >= 4 && tx < w - 5 && ty < h - 5)) return
    const fx = tx - (tx | 0), fy = ty - (ty | 0)
    const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy
    let ex = 0, ey = 0, total = 0, bb = 0, ab = 0
    k = 0
    for (let v = -4; v <= 4; v++) {
      let i = ((ty | 0) + v) * w + (tx | 0) - 4
      for (let u = -4; u <= 4; u++, i++) {
        const q = b[i] * w00 + b[i + 1] * w10 + b[i + w] * w01 + b[i + w + 1] * w11
        const p = patch[k++]
        ex += (p - q) * patch[k++]
        ey += (p - q) * patch[k++]
        total += q
        bb += q * q
        ab += p * q
      }
    }
    ex -= (sum - total) * sx / 81
    ey -= (sum - total) * sy / 81
    const u = (yy * ex - xy * ey) / det
    const v = (xx * ey - xy * ex) / det
    if (step === 7 || u * u + v * v < 0.0025) {
      const corr = (ab - sum * total / 81) / Math.sqrt((aa - sum * sum / 81) * (bb - total * total / 81))
      return corr > alike ? { dx, dy } : undefined
    }
    dx += u
    dy += v
  }
}

// Where each point of picture a is in picture b. `guess` gives a starting motion, for long gaps.
export function track(a, b, w, points, guess) {
  if (!points.length) return []
  const [a1, a2, a4] = pyramid(a, w), [b1, b2, b4] = pyramid(b, w)
  const moves = []
  for (const p of points) {
    const from = guess?.(p) ?? { dx: 0, dy: 0 }
    const coarse = follow(a4, b4, w / 4, (p.x - 1.5) / 4, (p.y - 1.5) / 4, from.dx / 4, from.dy / 4, 0.6)
    const mid = follow(a2, b2, w / 2, (p.x - 0.5) / 2, (p.y - 0.5) / 2,
      coarse ? coarse.dx * 2 : from.dx / 2, coarse ? coarse.dy * 2 : from.dy / 2, 0.6)
    const fine = follow(a1, b1, w, p.x, p.y, mid ? mid.dx * 2 : from.dx, mid ? mid.dy * 2 : from.dy, 0.85)
    if (fine) moves.push({ p, dx: fine.dx, dy: fine.dy })
  }
  // A real point moves like its neighbours. A lost one goes its own way.
  const kept = []
  for (const m of moves) {
    let support = 0
    for (const n of moves) {
      const far = (m.p.x - n.p.x) ** 2 + (m.p.y - n.p.y) ** 2
      if (n === m || far > 70 * 70) continue
      if ((m.dx - n.dx) ** 2 + (m.dy - n.dy) ** 2 < 3 + far * 0.004 && ++support >= 2) break
    }
    if (support >= 2) kept.push({ ...m.p, x: m.p.x + m.dx, y: m.p.y + m.dy })
  }
  return kept
}

// Bowyer-Watson. Remove triangles whose circumcircle holds the new point,
// then join the point to the edges that appeared only once.
export function triangulate(points) {
  const n = points.length
  const all = points.concat([{ x: -4096, y: -4096 }, { x: 4096, y: -4096 }, { x: 0, y: 4096 }])
  const triangles = []
  function add(i, j, k) {
    const a = all[i], b = all[j], c = all[k]
    const u = b.x - a.x, v = b.y - a.y, s = c.x - a.x, t = c.y - a.y
    const d = 2 * (u * t - v * s)
    if (Math.abs(d) < 1e-6) return
    const x = (t * (u * u + v * v) - v * (s * s + t * t)) / d
    const y = (u * (s * s + t * t) - s * (u * u + v * v)) / d
    triangles.push({ i, j, k, x: a.x + x, y: a.y + y, r: x * x + y * y })
  }
  add(n, n + 1, n + 2)
  const edges = new Map()
  function edge(i, j) {
    const key = i < j ? i * (n + 3) + j : j * (n + 3) + i
    if (!edges.delete(key)) edges.set(key, [i, j])
  }
  for (let k = 0; k < n; k++) {
    const p = all[k]
    edges.clear()
    for (let i = triangles.length - 1; i >= 0; i--) {
      const a = triangles[i]
      if ((p.x - a.x) ** 2 + (p.y - a.y) ** 2 > a.r) continue
      edge(a.i, a.j)
      edge(a.j, a.k)
      edge(a.k, a.i)
      triangles[i] = triangles[triangles.length - 1]
      triangles.pop()
    }
    for (const [i, j] of edges.values()) add(i, j, k)
  }
  return triangles.filter(({ i, j, k }) => i < n && j < n && k < n).map(({ i, j, k }) => [all[i], all[j], all[k]])
}

const near = (a, b, r) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 < r * r

// Fold the worker's answer into the followed points. A recognised landmark brings its count back.
export function merge(points, found) {
  const byId = new Map(points.map((p) => [p.id, p]))
  for (const p of found) {
    const old = byId.get(p.id) ?? points.find((q) => near(p, q, 8))
    if (old) {
      // The same landmark found again puts right any drift.
      // Only real drift, as the answer is whole pixels and would make a steady mesh shiver.
      if (old.id === p.id && !near(old, p, 2.5)) Object.assign(old, { x: p.x, y: p.y })
      if (p.count > old.count) Object.assign(old, { id: p.id, count: p.count, ax: p.ax, ay: p.ay })
      byId.set(old.id, old)
    } else if (points.length < MAX_POINTS) {
      points.push(p)
      byId.set(p.id, p)
    }
  }
  return points
}

// Following can push two points together. The one with more photos stays.
export function thin(points) {
  const kept = []
  for (const p of [...points].sort((a, b) => b.count - a.count)) {
    if (!kept.some((q) => near(p, q, 6))) kept.push(p)
  }
  return kept
}

// A kept photo counts for the points in view, unless the picture sits where it sat at their
// last photo: a second photo from the same spot adds no depth.
export function countPhoto(points) {
  const moved = points.filter((p) => p.ax != null).map((p) => Math.hypot(p.x - p.ax, p.y - p.ay)).sort((a, b) => a - b)
  const still = moved.length >= 8 && moved[moved.length >> 1] < 4
  for (const p of points) {
    if (still && p.ax != null) continue
    p.count++
    p.ax = p.x
    p.ay = p.y
  }
}

// A starting motion for new points: that of the nearest point followed since the picture was sent.
export function carried(then, now) {
  const by = new Map(now.map((p) => [p.id, p]))
  const moves = then.filter((p) => by.has(p.id)).map((p) => ({ x: p.x, y: p.y, dx: by.get(p.id).x - p.x, dy: by.get(p.id).y - p.y }))
  if (!moves.length) return null
  const far = (a, p) => (a.x - p.x) ** 2 + (a.y - p.y) ** 2
  return (p) => moves.reduce((a, b) => (far(a, p) < far(b, p) ? a : b))
}

export function createCoverage() {
  const worker = new Worker(new URL('./coverage-worker.js', import.meta.url), { type: 'module' })
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const paint = painter()
  let points = [], gray, sent, atSend, asked = -Infinity
  let w, h

  worker.onmessage = ({ data }) => {
    if (!sent) return
    if (sent !== gray) {
      // The answer is a few frames old. The followed points tell how far the picture has moved since.
      data = track(sent, gray, w, data, carried(atSend, points))
    }
    merge(points, data)
    sent = null
  }

  function frame(video) {
    if (!video.videoWidth || video.readyState < 2) return
    const scale = 80 / Math.max(video.videoWidth, video.videoHeight)
    const width = 4 * Math.round(video.videoWidth * scale)
    const height = 4 * Math.round(video.videoHeight * scale)
    if (width !== w || height !== h) {
      canvas.width = w = width
      canvas.height = h = height
      points = []
      gray = sent = null
    }
    ctx.drawImage(video, 0, 0, w, h)
    const rgba = ctx.getImageData(0, 0, w, h).data
    const next = new Uint8Array(w * h)
    for (let i = 0, j = 0; i < next.length; i++, j += 4) next[i] = (rgba[j] + 2 * rgba[j + 1] + rgba[j + 2]) >> 2
    if (gray) points = thin(track(gray, next, w, points))
    gray = next
    const now = performance.now()
    if (!sent && now - asked >= 120) {
      asked = now
      sent = gray
      atSend = points.map(({ id, x, y }) => ({ id, x, y }))
      worker.postMessage({ gray, w })
    }
  }

  function photo() {
    if (!points.length) return
    countPhoto(points)
    worker.postMessage({ gray, w, points })
  }

  // How many of the points in view are in photos already.
  const known = () => points.filter((p) => p.count > 0).length

  function draw(target, width, height) {
    target.clearRect(0, 0, width, height)
    if (w) paint(target, points, triangulate(points), width / w, height / h, performance.now())
  }

  return { frame, photo, draw, known, close: () => worker.terminate() }
}
