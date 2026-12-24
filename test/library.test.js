import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { brief, lensOf, loadScans, openLibrary } from '../server/library.js'

test('scans come back after a restart, oldest first, and a build cut short can start again', () => {
  const library = fs.mkdtempSync(path.join(os.tmpdir(), 'scans-'))
  const save = (id, scan) => { fs.mkdirSync(path.join(library, id)); fs.writeFileSync(path.join(library, id, 'state.json'), JSON.stringify(scan)) }
  save('c', { stage: 'training', map: null, preview: { step: 3000 } })
  save('a', { stage: 'matching', map: { step: 10000 } })
  save('b', { stage: 'error', map: null })
  fs.mkdirSync(path.join(library, 'not a scan'))
  const scans = loadScans(library)
  assert.deepEqual([...scans].map(([id, s]) => [id, s.stage, s.preview]), [['a', 'done', null], ['b', 'error', null], ['c', 'capture', null]])
  fs.rmSync(library, { recursive: true })
})

test('a scan from before settings existed gets them, and keeps its photos', () => {
  const library = fs.mkdtempSync(path.join(os.tmpdir(), 'scans-'))
  fs.mkdirSync(path.join(library, 'a'))
  fs.writeFileSync(path.join(library, 'a', 'state.json'), JSON.stringify({ name: 'Old', mode: 'held', stage: 'done', frames: 30, w: 1440, h: 1920, map: {} }))
  const scan = loadScans(library).get('a')
  assert.equal(scan.settings.mode, 'held')
  assert.equal(scan.settings.steps, 12000)
  assert.equal(scan.lenses[lensOf(scan, 12)].w, 1440)
  assert.equal(brief(scan).frames, 30)
  fs.rmSync(library, { recursive: true })
})

test('photos of another lens are told apart, and deleted ones are not counted or used as the cover', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scans-'))
  let changes = 0
  const { create, add, update } = openLibrary(root, () => { changes++ })
  const scan = create('room')
  const jpeg = Buffer.from([0xff, 0xd8])
  for (let i = 0; i < 4; i++) add(scan, jpeg, { w: 1440, h: 1920, lens: 'main' })
  add(scan, jpeg, { w: 1440, h: 1920, lens: 'wide' })
  add(scan, jpeg, { w: 1440, h: 1920, lens: 'main' })
  assert.deepEqual([1, 4, 5, 6].map((n) => lensOf(scan, n)), [0, 0, 1, 0])
  update(scan, { gone: [3, 6] })
  assert.deepEqual([brief(scan).frames, brief(scan).cover, brief(scan).latest], [4, 4, 5])
  assert.ok(changes >= 7)
  assert.equal(openLibrary(root).scans.get(scan.id).lenses.length, 2)
  fs.rmSync(root, { recursive: true })
})
