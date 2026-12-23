// Draws the mesh. A triangle with no photo is a thin outline, fill creeps in from its edges with
// each photo, and at three it is filled and tinted. Nothing pops: triangles fade and fill grows.

const LONGEST = 42 // no triangles across blank wall: nothing is known about it
const WHITE = [255, 255, 255]
const DONE = [112, 196, 255] // one soft blue for finished places
const HOLE = [1, 0.7, 0.45, 0] // size of the unfilled middle after 0, 1, 2 and 3 photos

const mix = (a, b, t) => a + (b - a) * t
const rgba = (from, to, t, alpha) => `rgba(${from.map((c, i) => Math.round(mix(c, to[i], t))).join(',')},${alpha.toFixed(3)})`

// A triangle is only as covered as its corners, give or take one stray new point.
export function levelOf(a, b, c) {
  const [low, middle] = [a, b, c].sort((x, y) => x - y)
  return Math.min(3, middle, low + 1)
}

// Needle-thin triangles along the rim are noise.
function sliver(a, b, c) {
  const area = Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y))
  const side = (p, q) => (p.x - q.x) ** 2 + (p.y - q.y) ** 2
  return area < 0.2 * Math.max(side(a, b), side(b, c), side(c, a))
}

export function painter() {
  const shown = new Map() // point id -> photos as drawn, easing towards the true count
  const faces = new Map() // three ids -> triangle and how visible it is
  let before

  return (ctx, points, triangles, sx, sy, now) => {
    const passed = Math.min(100, now - (before ?? now))
    before = now
    const ids = new Set()
    for (const p of points) {
      ids.add(p.id)
      const old = shown.get(p.id)
      const goal = Math.min(3, p.count)
      // A landmark that is recognised comes back filled, not from empty.
      shown.set(p.id, old == null ? goal : old + (goal - old) * (1 - Math.exp(-passed / 160)))
    }
    for (const id of shown.keys()) if (!ids.has(id)) shown.delete(id)

    for (const face of faces.values()) face.live = false
    const short = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 < LONGEST ** 2
    for (const [a, b, c] of triangles) {
      if (!short(a, b) || !short(b, c) || !short(c, a) || sliver(a, b, c)) continue
      const key = [a.id, b.id, c.id].sort((x, y) => x - y).join()
      const face = faces.get(key) ?? { alpha: 0 }
      Object.assign(face, { p: [a, b, c], live: true, level: levelOf(shown.get(a.id), shown.get(b.id), shown.get(c.id)) })
      faces.set(key, face)
    }

    // Alike triangles share one path, which keeps the number of canvas calls small.
    const fills = new Map()
    const edges = new Map()
    for (const [key, face] of faces) {
      face.alpha = face.live ? Math.min(1, face.alpha + passed / 220) : face.alpha - passed / 160
      if (face.alpha <= 0) {
        if (!face.live) faces.delete(key)
        continue
      }
      const alpha = Math.ceil(face.alpha * 6) / 6
      const level = Math.round(face.level * 8) / 8
      const [a, b, c] = face.p
      if (level > 0) {
        const bucket = level * 10 + alpha
        if (!fills.has(bucket)) fills.set(bucket, { level, alpha, path: new Path2D() })
        const { path } = fills.get(bucket)
        const x = (a.x + b.x + c.x) / 3, y = (a.y + b.y + c.y) / 3
        const i = Math.min(2, Math.floor(level))
        const hole = mix(HOLE[i], HOLE[i + 1], level - i)
        const add = (r) => {
          path.moveTo((x + (a.x - x) * r) * sx, (y + (a.y - y) * r) * sy)
          path.lineTo((x + (b.x - x) * r) * sx, (y + (b.y - y) * r) * sy)
          path.lineTo((x + (c.x - x) * r) * sx, (y + (c.y - y) * r) * sy)
          path.closePath()
        }
        add(1)
        if (hole > 0.01) add(hole)
      }
      for (const [p, q] of [[a, b], [b, c], [c, a]]) {
        const id = p.id < q.id ? `${p.id},${q.id}` : `${q.id},${p.id}`
        const edge = edges.get(id)
        // An edge next to unfinished ground stays as bright as that ground needs.
        if (!edge) edges.set(id, { p, q, alpha, done: level })
        else {
          edge.alpha = Math.max(edge.alpha, alpha)
          edge.done = Math.min(edge.done, level)
        }
      }
    }

    const unit = ctx.canvas.width / 390 // about one point on the phone's screen
    ctx.save()
    ctx.lineJoin = ctx.lineCap = 'round'
    for (const { level, alpha, path } of fills.values()) {
      const done = Math.max(0, level - 2)
      ctx.fillStyle = rgba(WHITE, DONE, done, mix(0.25, 0.36, done) * alpha)
      ctx.fill(path, 'evenodd')
    }
    const lines = new Map()
    for (const { p, q, alpha, done } of edges.values()) {
      const t = Math.max(0, Math.round((done - 2) * 4) / 4)
      const bucket = t * 10 + alpha
      if (!lines.has(bucket)) lines.set(bucket, { t, alpha, path: new Path2D() })
      const { path } = lines.get(bucket)
      path.moveTo(p.x * sx, p.y * sy)
      path.lineTo(q.x * sx, q.y * sy)
    }
    // A soft dark line under the light one keeps it readable on a white wall.
    for (const { t, alpha, path } of lines.values()) {
      if (t > 0.5) continue
      ctx.lineWidth = 2.1 * unit
      ctx.strokeStyle = `rgba(0,0,0,${(0.16 * alpha).toFixed(3)})`
      ctx.stroke(path)
    }
    for (const { t, alpha, path } of lines.values()) {
      ctx.lineWidth = mix(0.75, 0.6, t) * unit
      ctx.strokeStyle = rgba(WHITE, DONE, t, mix(0.7, 0.4, t) * alpha)
      ctx.stroke(path)
    }
    ctx.restore()
  }
}
