import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

// Trains the map in one process that stays alive, so it can start while photos still arrive.
// `update` tells it the cameras known so far, as often as there is news. `finish` says that was the last photo.
// Splats and optimiser carry over between updates, and new models may come in a new frame: the worker lines them up itself.
// Previews and the map are written to `out`. Each comes with `model`: the folder whose frame it is in.
// Previews are complete when they are announced, and the last two stay on disk. Steps come with `rate` a second and, at the end, seconds `left`.
// `start` goes on from a finished map instead of from nothing: { ply, model }, where model is the COLMAP folder whose frame the map is in.
// It rests by itself when no new cameras came for a while.
export function createTrainer({ python, worker, out, splats, size, held = false, start: from, log, onPreview = () => {}, onStep = () => {} }) {
  fs.mkdirSync(out, { recursive: true })
  let child, ended, done, fail, failure, waiting = false, dead = false
  const finished = new Promise((resolve, reject) => { done = resolve; fail = reject })
  finished.catch(() => {}) // may fail before anyone asks for it

  function start() {
    const options = { out, splats, size, held, start: from }
    child = spawn(python, [worker, JSON.stringify(options)], { cwd: path.dirname(worker), windowsHide: true })
    child.stderr.pipe(log, { end: false })
    child.stdin.on('error', () => {}) // it stopped; 'close' below says why
    child.on('error', (err) => { failure = err })
    ended = new Promise((resolve) => child.on('close', (code) => {
      dead = true
      fail(failure ?? new Error(`Training stopped with code ${code}. Details are in ${log.path}`))
      resolve()
    }))
    createInterface({ input: child.stdout }).on('line', (line) => {
      const event = JSON.parse(line)
      if (event.event === 'step') onStep(event)
      if (event.event === 'preview') onPreview({ ...event, file: path.join(out, `${event.file}.spz`) })
      if (event.event === 'done') done({ ...event, ply: path.join(out, 'map.ply'), spz: path.join(out, 'map.spz') })
      if (event.event === 'problem') log.write(`trainer: ${event.text}\n`)
    })
  }

  const tell = (message) => {
    if (!child) {
      start()
      if (waiting) tell({ do: 'hold', on: true })
    }
    child.stdin.write(JSON.stringify(message) + '\n')
  }

  return {
    alive: () => !dead,
    // model: COLMAP model folder (binary, lens distortion and all). photos: the originals. masks: "<photo>.png" as masks.js writes them; a photo without one is used whole.
    // Photos that are no longer in the model are no longer used.
    // The files must stay in place until the next update or the end.
    update: ({ model, photos, masks = null }) => tell({ do: 'update', model, photos, masks }),
    // While on, live training leaves the card to others. It still takes in updates, and a finish ends it.
    hold(on) {
      if (on === waiting) return
      waiting = on
      if (child) tell({ do: 'hold', on })
    },
    // setting: the app's "Training steps" as it is. The worker leaves out what live training already did.
    finish(setting, signal) {
      signal?.addEventListener('abort', () => child?.kill(), { once: true })
      tell({ do: 'finish', setting })
      return finished
    },
    // Waits for the process to be gone, so its files are free again.
    async close() {
      child?.kill()
      await ended
    },
  }
}
