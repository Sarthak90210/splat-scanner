// The capture rules, kept free of browser APIs so they can be tested.

export const SECTORS = 24

// Checked on the 299 steps of a real room scan. Below LOST, 20 of the 21 steps that broke the scan were caught,
// with 3 false alarms in 226 good ones. Photos of different places score up to 0.07.
const LOST = 0.16
const FOUND = 0.25
const KNOWN = 30
const LEAVING = 0.5 // take the next photo before less than this is shared

export const MODES = {
  object: {
    aim: 'Aim at the object, then tap to start',
    passes: [
      { title: 'Circle at its height', text: 'Walk a slow, full circle around it. Keep it in the middle of the screen.' },
      { title: 'Circle from above', text: 'Raise the phone, tilt it down at the object, and walk the same circle.', tilt: -12, fix: 'Raise the phone and tilt it down' },
      { title: 'Circle from below', text: 'Hold the phone low, tilt it up a little, and walk the circle once more.', tilt: 8, fix: 'Lower the phone and tilt it up' },
    ],
  },
  held: {
    aim: 'Hold it in view, then tap to start',
    passes: [
      { title: 'Turn it all the way around', text: 'Keep the phone still. Turn the object slowly and let it fill most of the screen.' },
      { title: 'Roll it over, edge first', text: 'Tip it slowly until the underside faces you, then turn it around again.' },
      { title: 'Move your fingers, then repeat', text: 'Hold it somewhere else, so the parts you covered show, and turn it once more.' },
    ],
  },
  room: {
    aim: 'Aim across the room, then tap to start',
    passes: [
      { title: 'Sidestep along the walls', text: 'Keep your back near the wall and film across the room. Step sideways. Do not turn on the spot.' },
      { title: 'Same walk, phone higher', text: 'Hold the phone up high, tilted down, and go around again.', tilt: -10, fix: 'Hold the phone higher and tilt it down' },
    ],
  },
}

// Comes after the laps, and first when adding to a scan that already has a map.
export const EXTRA = {
  title: 'Fill in what is missing', text: 'Start at a part you already covered, then move slowly to the part that is missing.', extra: true,
}

const RAD = Math.PI / 180

// Where the back camera points, from deviceorientation angles. Going through the full
// rotation avoids the jumps alpha has when the phone is held upright.
export function cameraDirection(alpha, beta, gamma) {
  const [a, b, g] = [alpha * RAD, beta * RAD, gamma * RAD]
  const x = -(Math.cos(a) * Math.sin(g) + Math.sin(a) * Math.sin(b) * Math.cos(g))
  const y = -(Math.sin(a) * Math.sin(g) - Math.cos(a) * Math.sin(b) * Math.cos(g))
  const z = -(Math.cos(b) * Math.cos(g))
  return { heading: (Math.atan2(x, y) / RAD + 360) % 360, pitch: Math.asin(Math.max(-1, Math.min(1, z))) / RAD }
}

// Degrees between two camera directions.
export function turnBetween(a, b) {
  const [p, q] = [a.pitch * RAD, b.pitch * RAD]
  const cos = Math.sin(p) * Math.sin(q) + Math.cos(p) * Math.cos(q) * Math.cos((a.heading - b.heading) * RAD)
  return Math.acos(Math.max(-1, Math.min(1, cos))) / RAD
}

export const sectorOf = (heading) => Math.floor(heading / (360 / SECTORS)) % SECTORS

// How far to swing around an object between photos, so that all laps together give the number asked for.
export const turnFor = (goal, laps) => (360 * laps) / goal

export const passDone = (filled) => filled.size >= SECTORS - 2

// Later passes must be tilted relative to the first one, not to the horizon,
// so the same rule works for something on the floor or on a shelf.
export function tiltOk(pass, pitch, basePitch) {
  if (!pass.tilt || basePitch == null) return true
  return pass.tilt < 0 ? pitch <= basePitch + pass.tilt : pitch >= basePitch + pass.tilt
}

// Decides whether to keep the current camera frame, and what to tell the user.
// `turned` is how far the camera has swung since the last photo. Around an object that is the new
// angle gained, so it spaces photos evenly at any walking speed. It is null when it doesn't apply.
// Something held fills only part of the picture, so turning it changes less of the frame.
// `minTurn` is how much of it makes a new photo. `gap` is the shortest time between photos, in ms.
// `shared` is how much of the last photo is still in view, or null when that can't be told.
// `known` is how many points in view are in any earlier photo. Enough of them, and the photo connects there instead.
export function judge({ mode, brightness, sharpness, usualSharpness, turnSpeed, change, turned, minTurn, gap, shared = null, known = 0, lost, sinceLast, queued, sizeOk }) {
  if (!sizeOk) return { take: false, hint: 'Turn the phone back the way you started' }
  if (queued >= 8) return { take: false, hint: 'Hold on, Wi-Fi is catching up' }
  // A photo that shares nothing with the last one can't be placed in the map, and neither can the ones after it.
  if (shared != null && shared < (lost ? FOUND : LOST) && known < KNOWN) return { take: false, lost: true, hint: 'Too far. Go back to a part you already scanned' }
  if (turnSpeed > 45) return { take: false, hint: 'Slow down' }
  if (brightness < 35) return { take: false, hint: 'Too dark. Turn on more lights' }
  if (sharpness < usualSharpness * 0.6) return { take: false, hint: 'Blurry. Hold steadier' }
  const leaving = shared != null && shared < LEAVING
  const moved = leaving || (turned == null ? change >= (mode === 'held' ? 2 : 5) : turned >= minTurn)
  if (!moved) return { take: false, hint: sinceLast > 2500 ? 'Keep moving' : null }
  return { take: sinceLast >= (leaving ? Math.min(150, gap) : gap), hint: null }
}

// Share of the textured patches of one small picture that turn up in another, all moved the same way.
// Null when there is too little texture to tell, as on a blank wall.
const [HALF, SPACING, SAME_WAY, ALIKE, MIN_CONTRAST] = [4, 8, 5, 0.8, 6]
export const SMALL = { width: 72, height: 96 }
export function sharedView(from, to) {
  const { width, height } = SMALL
  const count = (2 * HALF + 1) ** 2
  const around = (gray, x, y) => {
    let sum = 0
    let squares = 0
    for (let v = -HALF; v <= HALF; v++) {
      for (let u = -HALF; u <= HALF; u++) {
        const p = gray[(y + v) * width + x + u]
        sum += p
        squares += p * p
      }
    }
    return [sum / count, Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2))]
  }
  const spots = []
  for (let y = HALF; y < height - HALF; y += 2) {
    for (let x = HALF; x < width - HALF; x += 2) {
      const [average, contrast] = around(to, x, y)
      if (contrast >= MIN_CONTRAST / 2) spots.push({ x, y, average, contrast })
    }
  }
  let patches = 0
  const moves = []
  for (let y = HALF; y < height - HALF; y += SPACING) {
    for (let x = HALF; x < width - HALF; x += SPACING) {
      const [average, contrast] = around(from, x, y)
      if (contrast < MIN_CONTRAST) continue
      patches++
      let best = ALIKE
      let move = null
      for (const spot of spots) {
        let sum = 0
        for (let v = -HALF; v <= HALF; v++) {
          for (let u = -HALF; u <= HALF; u++) sum += from[(y + v) * width + x + u] * to[(spot.y + v) * width + spot.x + u]
        }
        const alike = (sum / count - average * spot.average) / (contrast * spot.contrast)
        if (alike > best) { best = alike; move = [spot.x - x, spot.y - y] }
      }
      if (move) moves.push(move)
    }
  }
  if (patches < 12) return null
  const agreeing = moves.map(([x, y]) => moves.filter(([a, b]) => Math.abs(a - x) <= SAME_WAY && Math.abs(b - y) <= SAME_WAY).length)
  return Math.max(0, ...agreeing) / patches
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

export function toGray(rgba) {
  const gray = new Float32Array(rgba.length / 4)
  for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]
  return gray
}

export const mean = (gray) => gray.reduce((s, v) => s + v, 0) / gray.length

export function difference(a, b) {
  if (!b) return Infinity
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
  return sum / a.length
}

// Variance of the Laplacian: high when edges are crisp, low when they are smeared.
export function sharpnessOf(gray, width) {
  const height = gray.length / width
  let sum = 0
  let squares = 0
  let n = 0
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      const v = gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width] - 4 * gray[i]
      sum += v
      squares += v * v
      n++
    }
  }
  return squares / n - (sum / n) ** 2
}
