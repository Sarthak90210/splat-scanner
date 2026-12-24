// npm run check -- <folder>   Run this before every release. The tests in test/ check the parts, this checks whole scans.
// The folder holds scenes with known cameras, such as the ones of Mip-NeRF 360 (https://jonbarron.info/mipnerf360/): <scene>/images_2 and <scene>/sparse/0.
// Works out the cameras of every scene from its photos alone, like the app does, and compares them with the known ones.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCameras } from '../server/cameras.js'
import { apply, inverse, median, multiply, readPoses, similarity } from '../server/model.js'

const LEAST = 0.95 // of the photos have to be placed
const WRONG = 2 // degrees off, or percent of the scene's size
const project = path.join(import.meta.dirname, '..')
const tools = path.join(project, 'tools')
const [folder, ...only] = process.argv.slice(2)
const signal = new AbortController().signal

let failed = false
for (const scene of only.length ? only : fs.readdirSync(folder)) {
  const known = path.join(folder, scene, 'sparse/0')
  if (!fs.existsSync(known)) continue
  const photos = path.join(folder, scene, 'images_2')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-'))
  const log = fs.createWriteStream(path.join(dir, 'log.txt'))
  const run = (exe, args) => new Promise((resolve, reject) => {
    const child = spawn(path.join(tools, exe), args, { windowsHide: true })
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    child.on('close', (code) => (code ? reject(new Error(`${exe} ${args[0]} failed. Details are in ${log.path}`)) : resolve()))
  })
  const began = Date.now()
  const cameras = createCameras({
    dir: path.join(dir, 'cameras'), photos, masks: null, held: false, tools, inHand: null, vocabTree: path.join(project, 'engine/words.bin'),
    colmap: (_, ...args) => run('colmap/bin/colmap.exe', args), spirula: (_, args) => run('spirula/spirula.exe', args),
  })
  const truth = readPoses(known)
  const names = fs.readdirSync(photos).filter((name) => truth.has(name)).sort()
  await cameras.add(names, signal, undefined, { id: 0, width: 4, height: 3 })
  const found = await cameras.solve(signal, undefined, { final: true })
  const poses = found ? readPoses(found.path) : new Map()
  const fit = found && similarity(poses, truth)
  const centers = [...truth.values()].map(({ center }) => center)
  const size = Math.hypot(...[0, 1, 2].map((i) => Math.max(...centers.map((c) => c[i])) - Math.min(...centers.map((c) => c[i]))))
  const errors = [...poses].map(([name, pose]) => {
    const real = truth.get(name)
    const [w] = multiply(multiply(pose.q, inverse(fit.q)), inverse(real.q))
    const place = apply(fit, pose.center).map((v, i) => v - real.center[i])
    return { turn: (Math.acos(Math.min(1, Math.abs(w))) * 360) / Math.PI, place: (Math.hypot(...place) / size) * 100 }
  })
  const wrong = errors.filter(({ turn, place }) => turn > WRONG || place > WRONG).length
  const good = poses.size >= names.length * LEAST && !wrong
  failed ||= !good
  console.log(`${good ? 'good' : 'BAD '} ${scene}: ${poses.size} of ${names.length} photos placed, ${wrong} in the wrong place, usually ${median(errors.map(({ turn }) => turn)).toFixed(2)} degrees and ${median(errors.map(({ place }) => place)).toFixed(2)}% off, ${Math.round((Date.now() - began) / 1000)} s`)
  await new Promise((resolve) => log.end(resolve))
  if (good) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  else console.log(`     its files are in ${dir}`)
}
process.exit(failed ? 1 : 0)
