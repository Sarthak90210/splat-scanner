// The walk the photos were taken on, as a smooth ride for the camera. `path` has [x, y, z, forward x, y, z] for each photo.
export function smoothWalk(path) {
  const reach = Math.min(12, Math.floor(path.length / 6))
  const soft = path.map((_, i) => {
    const sum = [0, 0, 0, 0, 0, 0]
    let total = 0
    // Near the ends it looks less far, so the ride starts and stops where the photos did.
    const r = Math.min(reach, i, path.length - 1 - i)
    for (let k = -r; k <= r; k++) {
      const weight = 1 + Math.cos((Math.PI * k) / (r + 1))
      path[i + k].forEach((v, a) => { sum[a] += weight * v })
      total += weight
    }
    const mean = sum.map((v) => v / total)
    const length = Math.hypot(...mean.slice(3)) || 1
    return [...mean.slice(0, 3), ...mean.slice(3).map((v) => v / length)]
  })
  // Turning takes time too, so a look around on the spot is not over in a blink.
  const size = Math.max(...[0, 1, 2].map((a) => Math.max(...soft.map((p) => p[a])) - Math.min(...soft.map((p) => p[a])))) || 1
  const marks = [0]
  for (let i = 1; i < soft.length; i++) {
    const step = Math.hypot(...[0, 1, 2].map((a) => soft[i][a] - soft[i - 1][a])) / size
    const turn = Math.hypot(...[3, 4, 5].map((a) => soft[i][a] - soft[i - 1][a]))
    marks.push(marks[i - 1] + step + turn * 0.3)
  }
  const whole = marks.at(-1) || 1

  return {
    seconds: Math.min(60, Math.max(10, whole * 6)),
    // Where the camera is, for t from 0 to 1.
    at(t) {
      const along = t * whole
      let i = marks.findIndex((m) => m >= along)
      if (i < 1) i = t > 0 ? marks.length - 1 : 1
      const part = Math.min(1, Math.max(0, (along - marks[i - 1]) / (marks[i] - marks[i - 1] || 1)))
      return soft[i - 1].map((v, a) => v + (soft[i][a] - v) * part)
    },
  }
}
