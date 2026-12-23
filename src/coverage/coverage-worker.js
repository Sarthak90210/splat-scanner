// Finds corners, describes them and recognises the ones already photographed.
// Positions are in the small grey frame, about 240 by 320.

const EDGE = 15 // the descriptor reads this far around a point
const SPACING = 9
const MOST = 200
const WORDS = 8
const KEPT = 30000 // stored descriptors, 40 bytes each
const ALIKE = 68 // of 256 bits may differ
const SURE = 60 // for a landmark looked for where its view says it is
const FIRST = 85 // and against how it first looked, so it cannot creep onto something else

// Shi-Tomasi corners, strongest first, with room between them for the mesh.
export function corners(gray, w) {
  const h = gray.length / w
  const scores = []
  for (let y = EDGE; y < h - EDGE; y += 2) {
    for (let x = EDGE; x < w - EDGE; x += 2) {
      let xx = 0, xy = 0, yy = 0
      for (let v = -2; v <= 2; v++) {
        for (let i = (y + v) * w + x - 2, end = i + 5; i < end; i++) {
          const a = gray[i + 1] - gray[i - 1]
          const b = gray[i + w] - gray[i - w]
          xx += a * a
          xy += a * b
          yy += b * b
        }
      }
      const score = xx + yy - Math.sqrt((xx - yy) ** 2 + 4 * xy * xy)
      if (score > 3000) scores.push({ x, y, score })
    }
  }
  scores.sort((a, b) => b.score - a.score)
  const blocked = new Uint8Array(gray.length)
  const points = []
  for (const { x, y } of scores) {
    if (blocked[y * w + x]) continue
    points.push({ x, y })
    if (points.length === MOST) break
    for (let v = -SPACING; v <= SPACING; v++) {
      const i = (y + v) * w + x
      blocked.fill(1, i - SPACING, i + SPACING + 1)
    }
  }
  return points
}

// BRIEF: 256 comparisons between spots around the point, more of them close to it.
// Not rotated, as a phone stays about upright during a scan.
let seed = 317
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
const spot = () => Math.max(-12, Math.min(12, Math.round((random() + random() + random() - 1.5) * 11)))
const pairs = Int8Array.from({ length: WORDS * 128 }, spot)

// Each spot is the sum of 5 by 5 pixels, or noise would flip the comparisons.
export function smoothed(gray, w) {
  const h = gray.length / w
  const rows = new Uint16Array(gray.length)
  const out = new Uint16Array(gray.length)
  for (let y = 0; y < h; y++) {
    for (let i = y * w + 2; i < y * w + w - 2; i++) rows[i] = gray[i - 2] + gray[i - 1] + gray[i] + gray[i + 1] + gray[i + 2]
  }
  for (let i = 2 * w; i < gray.length - 2 * w; i++) out[i] = rows[i - 2 * w] + rows[i - w] + rows[i] + rows[i + w] + rows[i + 2 * w]
  return out
}

function one(smooth, w, i, offsets, bits, at) {
  let k = 0
  for (let j = 0; j < WORDS; j++) {
    let value = 0
    for (let b = 0; b < 32; b++) value = (value << 1) | (smooth[i + offsets[k++]] < smooth[i + offsets[k++]])
    bits[at + j] = value
  }
}

const offsetsFor = (w) => Int32Array.from({ length: pairs.length / 2 }, (_, i) => pairs[i * 2] * w + pairs[i * 2 + 1])

export function describe(gray, w, points, smooth = smoothed(gray, w)) {
  const offsets = offsetsFor(w)
  const bits = new Int32Array(points.length * WORDS)
  points.forEach(({ x, y }, n) => one(smooth, w, Math.round(y) * w + Math.round(x), offsets, bits, n * WORDS))
  return bits
}

function pop(x) {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

const distance = (a, i, b, j) => pop(a[i] ^ b[j]) + pop(a[i + 1] ^ b[j + 1]) + pop(a[i + 2] ^ b[j + 2]) + pop(a[i + 3] ^ b[j + 3]) +
  pop(a[i + 4] ^ b[j + 4]) + pop(a[i + 5] ^ b[j + 5]) + pop(a[i + 6] ^ b[j + 6]) + pop(a[i + 7] ^ b[j + 7])

// For each point the most alike in a saved view, if it clearly beats the second.
function candidates(points, bits, view) {
  const other = view.bits
  const found = []
  for (let i = 0; i < bits.length; i += WORDS) {
    let best = 90, second = 90, at = -1
    for (let j = 0; j < other.length; j += WORDS) {
      // Half the bits are enough to drop most of them.
      let d = pop(bits[i] ^ other[j]) + pop(bits[i + 1] ^ other[j + 1]) + pop(bits[i + 2] ^ other[j + 2]) + pop(bits[i + 3] ^ other[j + 3])
      if (d >= second) continue
      d += pop(bits[i + 4] ^ other[j + 4]) + pop(bits[i + 5] ^ other[j + 5]) + pop(bits[i + 6] ^ other[j + 6]) + pop(bits[i + 7] ^ other[j + 7])
      if (d < best) {
        second = best
        best = d
        at = j / WORDS
      } else if (d < second) second = d
    }
    if (at < 0 || best > ALIKE || best > second * 0.85) continue
    const to = points[i / WORDS]
    found.push({ x: view.xy[at * 2], y: view.xy[at * 2 + 1], u: to.x, v: to.y })
  }
  return found
}

const apply = (m, x, y) => [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]]
const fits = (m, p) => (m[0] * p.x + m[1] * p.y + m[2] - p.u) ** 2 + (m[3] * p.x + m[4] * p.y + m[5] - p.v) ** 2 < 36

// Least-squares affine map from the saved positions to the seen ones.
function affine(list) {
  let x = 0, y = 0, u = 0, v = 0
  for (const p of list) {
    x += p.x
    y += p.y
    u += p.u
    v += p.v
  }
  const n = list.length
  x /= n
  y /= n
  u /= n
  v /= n
  let xx = 0, xy = 0, yy = 0, xu = 0, yu = 0, xv = 0, yv = 0
  for (const p of list) {
    const a = p.x - x, b = p.y - y
    xx += a * a
    xy += a * b
    yy += b * b
    xu += a * (p.u - u)
    yu += b * (p.u - u)
    xv += a * (p.v - v)
    yv += b * (p.v - v)
  }
  const det = xx * yy - xy * xy
  if (det < 1) return
  const a = (xu * yy - yu * xy) / det, b = (yu * xx - xu * xy) / det
  const c = (xv * yy - yv * xy) / det, d = (yv * xx - xv * xy) / det
  return [a, b, u - a * x - b * y, c, d, v - c * x - d * y]
}

// A matched pair of pictures must agree on one motion: most likely shift, turn and zoom.
// Chance matches do not, and this is what keeps another place from counting as covered.
export function consensus(found) {
  if (found.length < 8) return
  let best = [], tries = 120, state = found.length
  const pick = () => found[(state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % found.length]
  while (tries--) {
    const a = pick(), b = pick()
    const x = b.x - a.x, y = b.y - a.y, u = b.u - a.u, v = b.v - a.v
    const length = x * x + y * y
    if (length < 400) continue
    const c = (x * u + y * v) / length, s = (x * v - y * u) / length
    const zoom = c * c + s * s
    if (zoom < 0.35 || zoom > 2.8 || c < Math.abs(s) * 1.3) continue
    const m = [c, -s, a.u - c * a.x + s * a.y, s, c, a.v - s * a.x - c * a.y]
    const inside = found.filter((p) => fits(m, p))
    if (inside.length > best.length) best = inside
  }
  let model
  for (let round = 0; round < 2 && best.length >= 6; round++) {
    model = affine(best)
    if (!model) return
    best = found.filter((p) => fits(model, p))
  }
  if (!model || best.length < 8 || best.length < found.length * 0.25) return
  const [a, b, , c, d] = model
  const area = a * d - b * c
  if (area < 0.35 || area > 2.8 || a < 0.5 || d < 0.5 || Math.abs(b) > 0.6 || Math.abs(c) > 0.6) return
  // Matches bunched in one spot could be a repeated pattern.
  const span = (key) => Math.max(...best.map((p) => p[key])) - Math.min(...best.map((p) => p[key]))
  if (Math.max(span('u'), span('v')) < 50) return
  return { model, inliers: best.length }
}

export function createMap() {
  let next = 0
  let stored = 0
  const views = []
  const landmarks = new Map() // id -> { count, ax, ay, views, first }

  function photo(gray, w, points) {
    const h = gray.length / w
    for (const { id, count, ax, ay } of points) {
      const old = landmarks.get(id)
      if (old) Object.assign(old, { count, ax, ay })
    }
    const inside = points.filter((p) => p.x >= EDGE && p.x < w - EDGE - 1 && p.y >= EDGE && p.y < h - EDGE - 1)
    if (inside.length < 8) return
    // A view much like a saved one adds nothing to recognise it by.
    const here = new Map(inside.map((p) => [p.id, p]))
    const alike = views.some((view) => {
      let same = 0
      view.ids.forEach((id, i) => {
        const p = here.get(id)
        if (p && Math.abs(p.x - view.xy[i * 2]) < 24 && Math.abs(p.y - view.xy[i * 2 + 1]) < 24) same++
      })
      return same > inside.length * 0.85
    })
    if (alike) return
    const bits = describe(gray, w, inside)
    inside.forEach(({ id, count, ax, ay }, i) => {
      if (!landmarks.has(id)) landmarks.set(id, { count, ax, ay, views: 0, first: bits.slice(i * WORDS, (i + 1) * WORDS) })
      landmarks.get(id).views++
    })
    views.push({ ids: inside.map((p) => p.id), xy: Float32Array.from(inside.flatMap((p) => [p.x, p.y])), bits })
    stored += inside.length
    // When full, the view whose landmarks are most often held by other views goes, so that
    // places seen long ago are not the first to be forgotten.
    while (stored > KEPT) {
      let drop = 0, most = -1
      for (let i = 0; i < views.length - 8; i++) {
        const spare = views[i].ids.filter((id) => landmarks.get(id).views > 1).length / views[i].ids.length
        if (spare > most) {
          most = spare
          drop = i
        }
      }
      const [old] = views.splice(drop, 1)
      stored -= old.ids.length
      for (const id of old.ids) if (!--landmarks.get(id).views) landmarks.delete(id)
    }
  }

  // The landmarks of a recognised view, looked for where its motion says they are now.
  // This finds them even where no corner was detected this time.
  function bring(view, model, smooth, w, offsets, taken, out) {
    const h = smooth.length / w
    const trial = new Int32Array(WORDS)
    view.ids.forEach((id, n) => {
      if (taken.has(id) || out.length >= MOST) return
      const [u, v] = apply(model, view.xy[n * 2], view.xy[n * 2 + 1])
      const cx = Math.round(u), cy = Math.round(v)
      if (!(cx >= EDGE && cy >= EDGE && cx < w - EDGE && cy < h - EDGE)) return
      let best = ALIKE + 1, bx = 0, by = 0
      const look = (x, y) => {
        if (x < EDGE || y < EDGE || x >= w - EDGE || y >= h - EDGE) return
        one(smooth, w, y * w + x, offsets, trial, 0)
        const d = distance(trial, 0, view.bits, n * WORDS)
        if (d < best) {
          best = d
          bx = x
          by = y
        }
      }
      for (let y = -2; y <= 2; y += 2) for (let x = -2; x <= 2; x += 2) look(cx + x, cy + y)
      if (best > SURE) return
      const x0 = bx, y0 = by
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) if (x || y) look(x0 + x, y0 + y)
      const { count, ax, ay, first } = landmarks.get(id)
      one(smooth, w, by * w + bx, offsets, trial, 0)
      if (distance(trial, 0, first, 0) > FIRST) return
      if (out.some((p) => (p.x - bx) ** 2 + (p.y - by) ** 2 < 36)) return
      taken.add(id)
      out.push({ id, x: bx, y: by, count, ax, ay })
    })
  }

  function detect(gray, w) {
    const smooth = smoothed(gray, w)
    const points = corners(gray, w)
    const bits = describe(gray, w, points, smooth)
    const seen = []
    for (const view of views) {
      const agreed = consensus(candidates(points, bits, view))
      if (agreed) seen.push({ view, ...agreed })
    }
    seen.sort((a, b) => b.inliers - a.inliers)
    const out = []
    const taken = new Set()
    const offsets = offsetsFor(w)
    for (const { view, model } of seen.slice(0, 5)) bring(view, model, smooth, w, offsets, taken, out)
    for (const p of points) {
      if (out.length >= MOST) break
      if (!out.some((q) => (p.x - q.x) ** 2 + (p.y - q.y) ** 2 < SPACING ** 2)) out.push({ id: ++next, x: p.x, y: p.y, count: 0 })
    }
    return out
  }

  return { photo, detect, size: () => ({ landmarks: landmarks.size, stored, views: views.length }) }
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  const map = createMap()
  self.onmessage = ({ data: { gray, w, points } }) => {
    if (points) map.photo(gray, w, points)
    else self.postMessage(map.detect(gray, w))
  }
}
