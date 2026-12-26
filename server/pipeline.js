import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { createCameras } from './cameras.js'
import { crop } from './crop.js'
import { numberOf } from './library.js'
import { ballOf } from './model.js'
import { createTrainer } from './trainer.js'
import { facing, floorPlan, readCameras, startingView, walkOf } from './view.js'

const engine = path.join(import.meta.dirname, '../engine')
const BATCH = 60 // photos worked through at a time, so the map starts early even when a thousand are waiting
const FIRST = 24 // photos before the cameras are worked out for the first time
const NEWS = 10 // new photos before they are worked out again
const NEARLY = 120 // photos left at the end that are quicker done without a map growing beside them
const BEHIND = 20 // photos waiting before training makes room for them on the graphics card
const IDLE = 600000 // ms without news before training lets go of the graphics memory
// On a test object, a million splats scored the same as 300,000 and trained far slower. Rooms have more to cover.
const OBJECT_SHARE = 0.3
const MASK_WORKERS = 4
// The solid model is worked out on a grid this fine across the object. A finer one shows every bump of the splats.
const FINENESS = 190
// What the quick look can find. The rest needs the careful one on every photo.
const QUICK = ['person', 'animal', 'screen', 'vehicle']
// An iPhone's cameras, as measured from scans of rooms: focal length over the photo's long side, and no lens distortion.
const IPHONE_FOCAL = { main: 0.711, wide: 0.4 }

// Turns <dir>/images into a map. Works in <dir>/work, so a map that already exists is safe until the new one is done.
// `live` works through the photos that came in and lets the map grow along. `finish` does the same and then completes it.
export function createBuilder({ dir, settings: { mode, hide }, lenses, lensOf, tools, onReady, onPlaced, onPlan, onStage, onStep, onPreview }) {
  const photos = path.join(dir, 'images')
  const at = (...parts) => path.join(dir, 'work', ...parts)
  const folder = (...parts) => { fs.mkdirSync(at(...parts), { recursive: true }); return at(...parts) }
  const empty = (...parts) => { fs.rmSync(at(...parts), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); return folder(...parts) }
  const held = mode === 'held'
  const moving = held ? [...new Set(['person', ...hide])] : hide // the hand always has to go

  empty()
  const log = fs.createWriteStream(path.join(dir, 'log.txt'))
  const colmap = (signal, ...args) => run(path.join(tools, 'colmap/bin/colmap.exe'), args, log, signal)
  const spirula = (signal, args) => run(path.join(tools, 'spirula/spirula.exe'), args, log, signal)
  const python = path.join(tools, 'python/python.exe')
  // It uses the graphics card for a moment, again and again. One crash of the driver should not end a build of an hour.
  const inHand = (signal, ...args) => {
    const go = () => run(python, [path.join(engine, 'held.py'), ...args], log, signal)
    return go().catch((err) => { signal.throwIfAborted(); log.write(`Once more: ${err.message}\n`); return go() })
  }
  const straighten = (signal, ...args) => run(python, [path.join(engine, 'straighten.py'), ...args], log, signal)
  const masks = { labels: folder('labels'), colmap: held ? folder('colmap-masks') : at('labels') }
  const cameras = createCameras({ dir: at('cameras'), photos, masks: masks.colmap, held, tools, colmap, spirula, inHand, straighten, vocabTree: path.join(engine, 'words.bin') })

  const ready = new Set() // photos whose place can be worked out
  let model = null // the newest cameras, with what the pages need to know about them
  let solved = 0 // how many photos there were when they were worked out
  let growing = null
  let last = false // no more photos are expected, so only the solve that has them all still counts
  let early = new AbortController() // stops the solves before that one
  let trainer = null
  let nap
  let spotter = null
  let only = null // the thing on the table, when nothing else is kept: { masks, ball }
  let inMap = new Set() // the photos whose places the training was last given

  const OBJECT = ['--model', path.join(tools, 'held/sam2.1_hiera_small_f16.ggml'), '--detector', 'gdino-tiny', '--keep-prompted', '--text']
  const cutOut = (signal, out, ...args) => spirula(signal, ['sam', 'track', '--mask-mode', 'image', '--max-size', '0', '--frames', at('batch'), '--out', empty(out), ...args])

  const waiting = () => fs.readdirSync(photos).filter((name) => !ready.has(name)).sort()

  // Finds what has to stay out of the map. Only photos that show such a thing get a mask.
  async function mask(names, signal) {
    let batch = names
    if (!held && moving.every((thing) => QUICK.includes(thing))) {
      spotter ??= createSpotter(python, log)
      const seen = await spotter.look(names.map((name) => path.join(photos, name))).catch((err) => { spotter = null; throw err }) // the next try gets a new one
      signal.throwIfAborted()
      const shows = seen.map((things) => things.some((thing) => moving.includes(thing)))
      batch = names.filter((_, i) => shows[i - 1] || shows[i] || shows[i + 1]) // someone at the edge of a photo is easy to miss
    }
    batch = batch.filter((name) => fs.existsSync(path.join(photos, name))) // one may have been deleted just now
    if (!batch.length) return
    empty('batch')
    for (const name of batch) fs.linkSync(path.join(photos, name), at('batch', name))
    await cutOut(signal, 'people', '--model', 'spirula-masks-small', '--text', moving.join('; '), '--dilate-ratio', held ? '0.01' : '0.03')
    if (held) {
      await cutOut(signal, 'object', ...OBJECT, 'hand-held object', '--detector-threshold', '0.35') // `small object` missed a watch in half of the photos. A lower threshold takes the ceiling fan too
      await run(python, [path.join(engine, 'still.py'), photos, at('batch'), at('object')], log, signal)
    }
    await inWorkers('combine', { photos: at('batch'), people: at('people'), object: held ? at('object') : null, ...masks }, signal)
  }

  // Cuts the thing on the table out of every photo that has a place in the map.
  async function alone(names, signal) {
    empty('batch')
    for (const name of names) fs.linkSync(path.join(photos, name), at('batch', name))
    await cutOut(signal, 'object', ...OBJECT, 'small object')
    await run(python, [path.join(engine, 'alone.py'), model.path, at('object'), empty('alone')], log, signal)
    const { center, radius } = JSON.parse(fs.readFileSync(at('alone', 'thing.json')))
    model.view = facing(model.view, center, radius)
    return { masks: at('alone'), ball: [...center, radius * 1.05] }
  }

  // Turns the splats of one thing into a surface with its colours on it, for programs that want an ordinary 3D model.
  // Splats only have to look right, and lie anywhere on smooth or shiny parts. So they are trained on for a while with
  // a guess, from each photo, of which way every surface faces. Shine still leaves holes. Those up to 15% of the thing's size are closed,
  // and `hem.py` tidies the wider ones, which are sides that no photo shows.
  async function solid(ply, ball, signal) {
    const data = empty('solid')
    fs.symlinkSync(photos, path.join(data, 'images'), 'junction')
    fs.mkdirSync(path.join(data, 'sparse'))
    fs.symlinkSync(model.path, path.join(data, 'sparse/0'), 'junction')
    fs.symlinkSync(only?.masks ?? masks.labels, path.join(data, 'masks'), 'junction')
    await spirula(signal, ['geometry', data, '--normal-format', 'jpg'])
    await spirula(signal, ['train', 'meshing', '--data', data, '--init-ply', ply, '--mask-mode', 'segment_and_ignore', '--normal-supervision-weight', '0.2', '--num-iterations', '3000', '--max-resolution', '1280', '--cap-max', '300000',
      '--output-dir-prefix', data, '--output-dir-name', 'run', '--disable-viewer', '1']) // its viewer would listen on the network, and Windows asks an administrator about that
    const out = path.join(data, 'model.glb')
    const step = String((2 * ball[3]) / FINENESS)
    await spirula(signal, ['mesh', path.join(data, 'run'), '--data', data, '--method', 'tsdf', '--tsdf-voxel', step, '--max-cameras', '160', '--fill-hole-ratio', '0.15', '--format', 'glb+jpg', '--color', 'texture', '--texture-size', '4096', '--output', out])
    await run(python, [path.join(engine, 'hem.py'), out, step], log, signal)
    await run(python, [path.join(engine, 'paint.py'), out, ply, model.path], log, signal).catch((err) => { signal.throwIfAborted(); log.write(`The solid model stays as it was: ${err.message}\n`) })
    return out
  }

  // The next photos that nobody has taken on yet, all from one lens.
  function nextBatch(taken = []) {
    const left = waiting().filter((name) => !taken.includes(name))
    return left.filter((name) => lensOf(name) === lensOf(left[0])).slice(0, BATCH)
  }
  const masked = (batch, signal) => (moving.length && batch.length ? mask(batch, signal) : Promise.resolve())

  async function live(settings, skip, signal) {
    let batch = nextBatch()
    let ahead = masked(batch, signal)
    while (batch.length) {
      trainer?.hold(early.signal.aborted || waiting().length - batch.length > BEHIND)
      await ahead
      // Masks for the next photos are made while these are matched. For something in the hand both need the graphics card, and get in each other's way.
      const next = held ? [] : nextBatch(batch)
      ahead = masked(next, signal)
      ahead.catch(() => {}) // heard when its turn comes
      const lens = lensOf(batch[0])
      const { w: width, h: height } = lenses[lens]
      await cameras.add(batch, signal, undefined, { id: lens, width, height, ...(held && { focal: IPHONE_FOCAL[lenses[lens].name] }) })
      for (const name of batch) ready.add(name)
      onReady(fs.readdirSync(photos).filter((name) => ready.has(name)).length) // deleted ones no longer count
      batch = next.length ? next : nextBatch()
      if (!next.length) ahead = masked(batch, signal)
      // Trouble here is not the end: the last round at the finish has all photos to go by, and says so if it can't.
      wrapUp()
      if (settings.live && !early.signal.aborted) growing ??= grow(settings, skip, AbortSignal.any([signal, early.signal])).catch((err) => log.write(`${err.stack}\n`)).finally(() => { growing = null })
    }
    if (!last) trainer?.hold(false)
    await growing
  }

  // Works out the cameras beside the photos that still come in, and hands them to the training, which never stops for it.
  async function grow(settings, skip, signal) {
    while (ready.size >= FIRST && ready.size - solved >= (waiting().length ? NEWS : 1)) await place(settings, skip, signal)
  }

  async function place(settings, skip, signal, final = false) {
    const tried = [...ready].filter((name) => !skip.has(name))
    const count = ready.size
    const found = await cameras.solve(signal, undefined, { leaveOut: skip, final })
    signal.throwIfAborted()
    solved = count
    if (!found) return
    // Another part of the scan took over, in a frame of its own. What was trained on the old part has no place there.
    if (found.placed.filter((name) => inMap.has(name)).length < 3) await rest()
    inMap = new Set(found.placed)
    const cams = readCameras(found.path)
    const view = startingView(cams)
    model = { path: found.path, view, walk: walkOf(cams), placed: cams.length, doubtful: found.doubtful, missed: tried.filter((name) => !found.placed.includes(name)).map(numberOf) }
    onPlaced(model.placed)
    onPlan(floorPlan(cams, view.up), Math.max(...tried.map(numberOf)))
    only = null
    if (final && held) await rest() // the last solve can turn its front against its back, and what was trained before would stay as a shadow
    if (final && mode === 'object' && !settings.around) {
      await rest() // it was trained on everything in the photos
      onStage('alone')
      only = await alone(found.placed, signal).catch((err) => { signal.throwIfAborted(); log.write(`The whole scene stays: ${err.message}\n`); return null })
    }
    train(settings)
  }

  // Gives the training the newest cameras, and starts it when it isn't running.
  function train({ splats, size }) {
    clearTimeout(nap)
    nap = setTimeout(rest, IDLE).unref()
    if (trainer && (!trainer.alive() || trainer.splats !== splats || trainer.size !== size)) rest()
    trainer ??= {
      splats, size,
      ...createTrainer({
        python, worker: path.join(engine, 'worker.py'), out: at('map'), splats: Math.round(splats * (mode === 'room' ? 1 : OBJECT_SHARE)), size, held: held || Boolean(only), log, onStep,
        onPreview: ({ file, photos: placed }) => onPreview({ file: path.relative(at(), file).replaceAll('\\', '/'), view: model.view, placed }),
      }),
    }
    trainer.update({ model: model.path, photos, masks: only?.masks ?? (moving.length ? masks.labels : null) })
  }

  function rest() {
    clearTimeout(nap)
    const old = trainer
    trainer = null
    return old?.close()
  }

  // While a build waits for the last photos, the whole card goes to them and to the last solve, which has them all.
  function hurry(on) {
    last = on
    if (on) return wrapUp()
    if (early.signal.aborted) early = new AbortController()
    trainer?.hold(false)
  }
  function wrapUp() {
    if (!last || early.signal.aborted || waiting().length > NEARLY) return
    early.abort()
    trainer?.hold(true)
  }

  async function finish(settings, skip, signal) {
    await live(settings, skip, signal)
    onStage('cameras')
    await place(settings, skip, signal, true)
    if (!model) throw new Error('The photos do not overlap enough to work out where they were taken. Add more, moving in smaller steps.')
    onStage('training')
    if (!trainer?.alive()) train(settings)
    clearTimeout(nap)
    try {
      const { ply, spz } = await trainer.finish(settings.steps, signal)
      const { path: _, ...known } = model
      if (mode === 'room' || (mode === 'object' && !only)) return { ply, spz, ...known }
      onStage('solid')
      await rest() // the card is needed for the surface
      const ball = only?.ball ?? ballOf(model.path)
      const near = Object.fromEntries([ply, spz].map((file) => [path.extname(file), at(`near${path.extname(file)}`)]))
      crop(ply, near['.ply'], ball)
      crop(spz, near['.spz'], ball)
      await run(python, [path.join(engine, 'clean.py'), near['.ply'], near['.spz'], model.path, only?.masks ?? masks.labels], log, signal).catch((err) => { signal.throwIfAborted(); log.write(`The smoke stays: ${err.message}\n`) })
      const glb = await solid(near['.ply'], ball, signal).catch((err) => { signal.throwIfAborted(); log.write(`No solid model: ${err.message}\n`); return null })
      return { ply: near['.ply'], spz: near['.spz'], glb, ...known }
    } finally {
      await rest()
    }
  }

  return {
    live, hurry, finish, waiting: () => waiting().length > 0,
    async close() { await rest(); await spotter?.close(); log.end() },
    // Whether the work so far still holds with other settings.
    fits: (settings) => (settings.mode === 'held') === held && settings.hide.join() === hide.join(),
  }
}

// The quick look at photos, in a process that stays, because starting it takes longer than looking.
function createSpotter(python, log) {
  const child = spawn(python, [path.join(engine, 'spot.py')], { windowsHide: true })
  const answers = []
  let failure
  child.stderr.pipe(log, { end: false })
  child.stdin.on('error', () => {})
  child.on('error', (err) => { failure = err })
  createInterface({ input: child.stdout }).on('line', (line) => answers.shift().resolve(JSON.parse(line)))
  const ended = new Promise((resolve) => child.on('close', (code) => {
    failure ??= new Error(`Looking for people failed with code ${code}. Details are in ${log.path}`)
    for (const { reject } of answers) reject(failure)
    resolve()
  }))
  return {
    look: (files) => new Promise((resolve, reject) => {
      if (failure) return reject(failure)
      answers.push({ resolve, reject })
      child.stdin.write(`${JSON.stringify(files)}\n`)
    }),
    close() { child.kill(); return ended },
  }
}

function run(exe, args, log, signal) {
  const began = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd: path.dirname(exe), signal, windowsHide: true })
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    let failure
    child.on('error', (err) => { failure = err; if (child.pid === undefined) reject(err) })
    // Waits for the program to be gone even when it was stopped, so its files are free again.
    child.on('close', (code) => {
      log.write(`[took] ${path.basename(exe, '.exe')} ${args.slice(0, 2).filter((a) => /^[a-z_]+$/.test(a)).join(' ')} ${((Date.now() - began) / 1000).toFixed(1)} s\n`)
      if (code === 0) resolve()
      else reject(failure ?? new Error(`${path.basename(exe)} ${path.basename(args[0])} failed with code ${code}. Details are in ${log.path}`))
    })
  })
}

function inWorkers(task, input, signal) {
  return Promise.all(Array.from({ length: MASK_WORKERS }, (_, part) => inWorker(task, { ...input, part, parts: MASK_WORKERS }, signal)))
}

function inWorker(task, input, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./mask-worker.js', import.meta.url), { workerData: { task, input } })
    const stop = () => worker.terminate()
    signal.addEventListener('abort', stop, { once: true })
    worker.on('error', reject)
    worker.on('exit', () => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else resolve()
    })
  })
}
