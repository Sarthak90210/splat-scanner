import { readPoses } from './model.js'

// Where each photo of a COLMAP model was taken, in the order they were taken.
export const readCameras = (model) => [...readPoses(model)].map(([name, { q, t }]) => cameraOf(name, q, t)).sort((a, b) => (a.name < b.name ? -1 : 1))

// An opening camera for the viewer: stand where the first photo was taken, look at the point
// all the photos face, and keep "up" upright.
export function startingView(cams) {
  const first = cams[0]

  // Least-squares meeting point of the viewing rays: sum(I - d d^T) x = sum(I - d d^T) c
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
  const b = [0, 0, 0]
  for (const { center, forward } of cams) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const m = (r === c ? 1 : 0) - forward[r] * forward[c]
        A[r][c] += m
        b[r] += m * center[c]
      }
    }
  }
  let target = solve3(A, b)
  // Rays that never meet in front of the first camera, as in an outward-facing scan.
  if (!target || dot(sub(target, first.center), first.forward) <= 0) {
    const spread = Math.max(...cams.map((c) => Math.hypot(...sub(c.center, first.center)))) || 1
    target = first.center.map((v, i) => v + first.forward[i] * spread)
  }

  return { position: first.center, target, up: worldUp(cams) }
}

// The same start, but close to the one thing the map shows.
export function facing({ position, up }, center, radius) {
  const away = sub(position, center)
  const back = (radius * 2.6) / (Math.hypot(...away) || 1)
  return { position: center.map((v, i) => v + away[i] * back), target: center, up }
}

// Where each photo was taken and which way it looked, for riding along later.
export const walkOf = (cams) => cams.map(({ center, forward }) => [...center, ...forward].map((v) => Math.round(v * 1e4) / 1e4))

// The walk seen from above, as [photo number, x, y] from -1 to 1. The first photo looks towards the top,
// so the plan keeps its direction while the map grows.
export function floorPlan(cams, up) {
  const flat = (v) => { const h = dot(v, up); return v.map((x, i) => x - h * up[i]) }
  const unit = (v) => v.map((x) => x / (Math.hypot(...v) || 1))
  const ahead = unit(flat(cams[0].forward))
  const side = [1, 2, 0].map((a, i) => ahead[a] * up[(i + 2) % 3] - ahead[(i + 2) % 3] * up[a])
  const spots = cams.map(({ center }) => [dot(center, side), -dot(center, ahead)])
  const range = [0, 1].map((i) => [Math.min(...spots.map((s) => s[i])), Math.max(...spots.map((s) => s[i]))])
  const half = Math.max(...range.map(([a, b]) => b - a)) / 2 || 1
  return cams.map(({ name }, i) => [Number.parseInt(name, 10), ...spots[i].map((v, k) => Math.round(((v - (range[k][0] + range[k][1]) / 2) / half) * 1000) / 1000)])
}

// A phone held upright keeps its left-right axis level however far it looks down, so up is the
// direction most square to all those axes. Photos taken with the phone rolled count for less.
function worldUp(cams) {
  const unit = (v) => v.map((x) => x / (Math.hypot(...v) || 1))
  let up = unit(cams.reduce((acc, c) => acc.map((v, i) => v + c.up[i]), [0, 0, 0]))
  for (let pass = 0; pass < 1000; pass++) {
    const along = [0, 0, 0]
    let total = 0
    for (const { right } of cams) {
      const roll = dot(up, right)
      const weight = 1 / (roll * roll + 0.01)
      right.forEach((v, i) => { along[i] += weight * roll * v })
      total += weight
    }
    up = unit(up.map((v, i) => v - along[i] / total))
  }
  return up
}

export function cameraOf(name, [w, x, y, z], [tx, ty, tz]) {
  // Rows of the world-to-camera rotation are the camera's right, down and forward axes.
  const right = [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)]
  const down = [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)]
  const forward = [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]
  const center = [0, 1, 2].map((i) => -(right[i] * tx + down[i] * ty + forward[i] * tz))
  return { name, center, right, forward, up: down.map((v) => -v) }
}

function solve3(A, b) {
  const det = (m) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
  const d = det(A)
  if (Math.abs(d) < 1e-6) return null
  return [0, 1, 2].map((col) => det(A.map((row, r) => row.map((v, c) => (c === col ? b[r] : v)))) / d)
}

const sub = (a, b) => a.map((v, i) => v - b[i])
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
