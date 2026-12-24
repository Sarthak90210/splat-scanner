import fs from 'node:fs'

// Seconds per photo or per step in each stage of a build, before this laptop has done one.
const START = { catchup: 0.15, cameras: 0.12, alone: 0.4, training: 0.017, solid: 0.7 }

// Says how long a build will still take. Learns from every build that ran to its end. `file` is a function, because the scans can move.
export function createPace(file) {
  const pace = { ...START }
  try { Object.assign(pace, JSON.parse(fs.readFileSync(file(), 'utf8'))) } catch { /* the first build */ }

  // `work` is how many photos or steps each stage has ahead of it. `tell` gets the moment the build should end.
  function start(work, tell) {
    const began = Date.now()
    const took = {}
    let stage = 'catchup'
    let since = began
    const after = (stage) => Object.keys(START).slice(Object.keys(START).indexOf(stage) + 1).reduce((sum, next) => sum + pace[next] * work[next], 0)
    // `left` is what this stage still has to do. `rate` is how many of those it does a second, once that is known.
    const at = (left, rate) => tell(began, Date.now() + 1000 * (left * (rate ? 1 / rate : pace[stage]) + after(stage)))
    at(work.catchup)
    return {
      at,
      enter(next) {
        took[stage] = (Date.now() - since) / 1000
        since = Date.now()
        stage = next
        at(work[stage])
      },
      done() {
        took[stage] = (Date.now() - since) / 1000
        // The newest build counts as much as all before it together. A handful of photos says little, so those are left out.
        for (const [name, seconds] of Object.entries(took)) if (work[name] >= 20) pace[name] = (pace[name] + seconds / work[name]) / 2
        fs.writeFileSync(file(), JSON.stringify(pace))
      },
    }
  }

  return { start }
}
