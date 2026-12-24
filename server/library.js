import fs from 'node:fs'
import path from 'node:path'
import { DETAIL, starting } from '../src/options.js'

const LIVE_FOR = 6000 // ms after a photo that a scan still counts as taking photos

// One folder per scan with its photos, its map and a state.json. `onChange` runs after every change.
export function openLibrary(root, onChange = () => {}) {
  const scans = loadScans(root)
  const defaults = { ...starting(), ...readJson(path.join(root, 'settings.json')) } // for new scans
  const dir = (scan, ...parts) => path.join(root, scan.id, ...parts)
  const nameOf = (n) => `${String(n).padStart(4, '0')}.jpg`
  const photo = (scan, n) => dir(scan, 'images', nameOf(n))
  let settle

  // `note` is for what need not survive a restart, such as progress.
  const note = (scan, changes) => { Object.assign(scan, changes); onChange() }
  const update = (scan, changes) => { Object.assign(scan, changes); writeJson(dir(scan, 'state.json'), scan); onChange() }

  function create(mode) {
    const now = new Date()
    const id = now.toISOString().slice(0, 19).replace(/[:T]/g, '-')
    if (scans.has(id)) return scans.get(id) // two taps within a second
    const day = now.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    const scan = fresh({ id, name: `Scan ${day}, ${time}`, settings: { ...defaults, mode } })
    fs.mkdirSync(dir(scan, 'images'), { recursive: true })
    scans.set(id, scan)
    update(scan, {})
    return scan
  }

  // Photos of one lens and size share one camera when the map is made, so each change of lens is written down.
  function add(scan, jpeg, { w, h, lens }) {
    let index = scan.lenses.findIndex((l) => l.name === lens && l.w === w && l.h === h)
    if (index < 0) index = scan.lenses.push({ name: lens, w, h }) - 1
    const n = scan.frames + 1
    if (scan.runs.at(-1)?.[1] !== index) scan.runs.push([n, index])
    try { fs.writeFileSync(photo(scan, n), jpeg) } catch (err) { fs.rmSync(photo(scan, n), { force: true }); throw err } // half a photo would stop every build
    update(scan, { frames: n, shot: Date.now() })
    clearTimeout(settle)
    settle = setTimeout(onChange, LIVE_FOR + 100).unref()
    return n
  }

  const remove = (scan) => { scans.delete(scan.id); onChange() }

  function setDefaults(changes) {
    Object.assign(defaults, changes)
    writeJson(path.join(root, 'settings.json'), defaults)
    onChange()
  }

  return {
    scans, defaults, paceFile: () => path.join(root, 'pace.json'), folder: () => root, moved(to) { root = to }, dir, nameOf, photo, note, update, create, add, remove, setDefaults,
  }
}

const fresh = (scan) => ({ stage: 'capture', frames: 0, gone: [], missed: [], cover: null, lenses: [], runs: [], shot: 0, placed: null, map: null, error: null, ...scan, preview: null, ready: 0, ends: null })

export const lensOf = (scan, n) => scan.runs.findLast(([from]) => from <= n)[1]
// Photos came in a short while ago, so more may follow.
export const recent = (scan) => Date.now() - scan.shot < 600000
export const countOf = (scan) => scan.frames - scan.gone.length
export const numberOf = (name) => Number.parseInt(name, 10)

// What the pages get to see. The lists can hold thousands of numbers, so they are fetched only when needed.
export function brief({ gone, missed, runs, lenses, shot, ends, ...scan }) {
  const left = new Set(gone)
  let latest = scan.frames
  while (left.has(latest)) latest--
  let cover = scan.cover ?? Math.ceil(scan.frames / 2)
  while (left.has(cover) && cover < latest) cover++
  cover = Math.min(cover, latest)
  const frames = scan.frames - gone.length
  return {
    ...scan, frames, ready: Math.min(scan.ready, frames), cover, latest, shape: lenses[0] ? lenses[0].w / lenses[0].h : 3 / 4,
    live: scan.stage === 'capture' && Date.now() - shot < LIVE_FOR,
    left: ends && Math.max(0, Math.round((ends - Date.now()) / 1000)),
  }
}

// Where a scan stands when nothing is happening to it.
export const resting = (scan) => (scan.map ? 'done' : 'capture')

// Oldest first. A build cut off by a crash can be started again from its photos.
export function loadScans(root) {
  fs.mkdirSync(root, { recursive: true })
  const scans = new Map()
  for (const id of fs.readdirSync(root).sort()) {
    const old = readJson(path.join(root, id, 'state.json'))
    if (!old) continue
    const { mode = 'room', detail = 'normal', w, h, ...scan } = old // from before version 1.3
    const { steps, splats } = DETAIL[detail]
    const lenses = w ? { lenses: [{ name: 'main', w, h }], runs: [[1, 0]] } : {}
    if (!['capture', 'done', 'error'].includes(scan.stage)) scan.stage = resting(scan)
    fs.rmSync(path.join(root, id, 'work'), { recursive: true, force: true })
    scans.set(id, fresh({ ...lenses, ...scan, id, settings: { ...starting(), mode, steps, splats, ...scan.settings } }))
  }
  return scans
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// Written beside the old file and then swapped in, so a crash halfway can't lose a scan.
function writeJson(file, value) {
  fs.writeFileSync(`${file}.new`, JSON.stringify(value, null, 1))
  fs.renameSync(`${file}.new`, file)
}
