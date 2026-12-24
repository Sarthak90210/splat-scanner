import fs from 'node:fs'
import { countOf, lensOf, numberOf, recent, resting } from './library.js'
import { createPace } from './pace.js'
import { createBuilder } from './pipeline.js'

const HOLE = 8 // so many photos in a row that could not be placed leave a part of the map empty

// The stretches of a scan that are missing from its map, as [first, last].
export function inARow(missed) {
  const runs = []
  for (const n of [...missed].sort((a, b) => a - b)) if (runs.at(-1)?.[1] === n - 1) runs.at(-1)[1] = n; else runs.push([n, n])
  return runs.filter(([first, last]) => last - first + 1 >= HOLE)
}

// Whether only the thing on the table goes into the map.
const alone = (scan) => scan.settings.mode === 'object' && !scan.settings.around

// Decides what the graphics card works on: one build at a time, and otherwise the photos that are coming in.
export function createBuilds({ library, tools, onDone = () => {}, makeBuilder = createBuilder }) {
  const { scans, dir, update, note } = library
  const pace = createPace(library.paceFile)
  const queue = [] // scans waiting to be built
  let job = null // the build in progress
  let ahead = null // the scan being worked on, with its builder. Kept after a build, so added photos carry on from there
  let closing = null

  const leftOut = (scan) => new Set(scan.gone.map(library.nameOf))

  function open(scan) {
    const mine = { scan, control: new AbortController(), running: null, time: null }
    const photosLeft = () => Math.max(0, countOf(scan) - scan.ready)
    mine.photosLeft = photosLeft
    mine.builder = makeBuilder({
      dir: dir(scan), settings: scan.settings, lenses: scan.lenses, lensOf: (name) => lensOf(scan, numberOf(name)), tools,
      onReady(ready) { note(scan, { ready }); mine.time?.at(photosLeft()) },
      onPlaced: (placed) => note(scan, { placed }),
      onStage(stage) { note(scan, { stage }); mine.time.enter(stage) },
      onStep({ step, of, rate }) { if (of) mine.time?.at(of - step, rate) },
      onPreview: (preview) => note(scan, { preview }),
      // Where the photos were taken, for the plan on the phone. `tried` is the last photo that had its chance to connect.
      onPlan(spots, tried) {
        fs.writeFileSync(dir(scan, 'plan.json'), JSON.stringify({ spots, tried }))
        note(scan, { planned: Date.now() })
      },
    })
    return mine
  }
  const sameWay = (scan) => ahead?.scan === scan && ahead.builder.fits(scan.settings)

  // While photos come in, does everything it can ahead of time and lets the map grow.
  async function workAhead(scan) {
    if (job || ahead?.running || !scans.has(scan.id)) return
    if (!sameWay(scan)) {
      await drop()
      if (job || ahead || !scans.has(scan.id)) return
      ahead = open(scan)
    }
    const mine = ahead
    mine.running = (async () => {
      while (mine.builder.waiting()) await mine.builder.live(scan.settings, leftOut(scan), mine.control.signal)
    })().catch((err) => { if (!mine.control.signal.aborted) console.error(err) }).finally(() => { mine.running = null })
  }

  // Everyone who asks waits for the same clean-up, so nothing new starts in a folder that is being emptied.
  const drop = () => (closing ??= empty().finally(() => { closing = null }))
  async function empty() {
    const old = ahead
    ahead = null
    if (!old) return
    old.control.abort()
    await old.running
    await old.builder.close()
    if (scans.has(old.scan.id)) note(old.scan, { preview: null, ready: 0 })
    await fs.promises.rm(dir(old.scan, 'work'), { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }).catch(() => {})
  }

  async function runBuild(scan, { signal }) {
    try {
      update(scan, { stage: 'catchup', error: null, placed: null, share: 0 })
      if (!sameWay(scan)) {
        await drop()
        ahead = open(scan)
      }
      const mine = ahead
      mine.time = pace.start({ catchup: mine.photosLeft(), cameras: countOf(scan), alone: alone(scan) ? countOf(scan) : 0, training: scan.settings.steps * Math.max(1, countOf(scan) / 300), solid: alone(scan) || scan.settings.mode === 'held' ? countOf(scan) : 0 }, (began, ends) => {
        note(scan, { ends, share: Math.max(scan.share, (Date.now() - began) / (ends - began)) })
      })
      // Photos that are being worked through already are not thrown away. That goes on, and the build joins in after it.
      const stopped = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      stopped.catch(() => {})
      mine.builder.hurry(true)
      await Promise.race([mine.running, stopped])
      signal.throwIfAborted()
      const map = await mine.builder.finish(scan.settings, leftOut(scan), signal)
      mine.time.done()
      keep(scan, map)
      onDone(scan)
    } catch (err) {
      if (job.keep && scan.preview) keep(scan, { ...scan.preview, spz: dir(scan, 'work', scan.preview.file) })
      else if (signal.aborted) update(scan, { stage: resting(scan) })
      else { update(scan, { stage: 'error', error: err.message }); onDone(scan) }
    }
    if (ahead) { ahead.time = null; ahead.builder.hurry(false) }
    if (scan.stage === 'error') await drop()
    else note(scan, { preview: null, ends: null })
  }

  // Makes a result the scan's map. A finished build also has a PLY, a stopped one does not.
  function keep(scan, { spz, ply, glb, view, walk, placed, doubtful, missed }) {
    const total = missed ? placed + missed.length : Math.min(scan.ready, countOf(scan)) // photos it had to go by
    // A page may be loading the old one. Windows lets it go on reading a deleted file, but not a replaced one.
    const swap = (from, to) => { fs.rmSync(to, { force: true }); fs.renameSync(from, to) }
    swap(spz, dir(scan, 'map.spz'))
    if (ply) swap(ply, dir(scan, 'map.ply'))
    else fs.rmSync(dir(scan, 'map.ply'), { force: true })
    if (glb) swap(glb, dir(scan, 'model.glb'))
    else fs.rmSync(dir(scan, 'model.glb'), { force: true })
    for (const old of ['cropped map.spz', 'cropped map.ply']) fs.rmSync(dir(scan, old), { force: true })
    if (walk) fs.writeFileSync(dir(scan, 'walk.json'), JSON.stringify(walk))
    update(scan, { stage: 'done', preview: null, missed: missed ?? scan.missed, map: { view, placed, total, doubtful, holes: inARow(missed ?? scan.missed), ply: Boolean(ply), solid: Boolean(glb), walk: Boolean(walk), built: Date.now() } })
  }

  // One build at a time, so each gets the whole graphics card. The rest wait their turn.
  function start(scan) {
    if (job) { queue.push(scan); return number() }
    const control = new AbortController()
    job = { scan, control, keep: false }
    job.finished = runBuild(scan, control).finally(() => {
      job = null
      if (queue.length) { start(queue.shift()); return number() }
      // Catch up on a scan whose photos came in during the build.
      const waiting = [...scans.values()].filter((s) => s.stage === 'capture' && recent(s)).sort((a, b) => b.shot - a.shot)[0]
      if (waiting) workAhead(waiting)
    })
  }

  const number = () => queue.forEach((scan, i) => update(scan, { stage: 'queued', turn: i + 1, error: null }))

  // Takes a scan out of the queue, or stops its build. Its photos, and with `keepMap` its latest preview, are kept.
  async function stop(scan, keepMap = false) {
    if (queue.includes(scan)) {
      queue.splice(queue.indexOf(scan), 1)
      update(scan, { stage: resting(scan) })
      number()
    } else if (job?.scan === scan) {
      const { finished } = job
      job.keep = keepMap
      job.control.abort()
      await finished
    }
  }

  return {
    workAhead, start, stop,
    first(scan) { if (queue.includes(scan)) { queue.sort((a, b) => (b === scan) - (a === scan)); number() } },
    busy: (scan) => job?.scan === scan || queue.includes(scan),
    building: () => job?.scan ?? null,
    // Nothing works on the scan any more after this, also not ahead of time.
    async release(scan, keepMap) { await stop(scan, keepMap); if (ahead?.scan === scan) await drop() },
    async close() { queue.length = 0; job?.control.abort(); await job?.finished; await drop() },
  }
}
