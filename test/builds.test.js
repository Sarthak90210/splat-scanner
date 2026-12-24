import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createBuilds, inARow } from '../server/builds.js'
import { openLibrary } from '../server/library.js'

const jpeg = Buffer.from([0xff, 0xd8])

// Builders that only pretend: they take `slow` ms and write down what they were asked to do.
function setup(slow = 20) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builds-'))
  const library = openLibrary(root)
  const log = []
  const makeBuilder = ({ dir, settings, onReady, onStage, onStep, onPreview }) => {
    const name = [...library.scans.values()].find((s) => dir.endsWith(s.id)).name
    const work = path.join(dir, 'work')
    let seen = 0
    fs.mkdirSync(work, { recursive: true })
    log.push(`open ${name}`)
    const all = () => fs.readdirSync(path.join(dir, 'images')).length
    const result = (file) => { fs.writeFileSync(path.join(work, file), file); return { spz: path.join(work, file), view: {}, placed: seen, missed: [] } }
    return {
      fits: (s) => s.mode === settings.mode,
      waiting: () => seen < all(),
      hurry() {},
      async live(_, skip, signal) { await wait(slow, null, { signal }); seen = all(); log.push(`live ${name} ${seen}`); onReady(seen) },
      async finish(_, skip, signal) {
        seen = all()
        onReady(seen)
        onStage('cameras')
        onStage('training')
        onStep({ step: 100, of: 300, rate: 50 })
        result('preview.spz')
        onPreview({ file: 'preview.spz', view: {}, placed: seen - 1 })
        await wait(slow, null, { signal })
        if (name === 'broken') throw new Error('No luck.')
        log.push(`finish ${name} ${seen} skip ${skip.size}`)
        return result('map.spz')
      },
      async close() { log.push(`close ${name}`) },
    }
  }
  const builds = createBuilds({ library, tools: '', makeBuilder })
  const scan = (name, photos = 3) => {
    library.scans.delete(library.create('room').id) // names come from the clock, so make one by hand
    const made = { ...structuredClone(library.create('room')), id: name, name }
    library.scans.clear()
    for (const s of scans) library.scans.set(s.id, s)
    library.scans.set(name, made)
    scans.push(made)
    fs.mkdirSync(library.dir(made, 'images'), { recursive: true })
    for (let i = 0; i < photos; i++) library.add(made, jpeg, { w: 3, h: 4, lens: 'main' })
    return made
  }
  const scans = []
  return { library, builds, log, scan, done: async () => { await builds.close(); fs.rmSync(root, { recursive: true }) } }
}
const until = async (yes) => { for (let i = 0; !yes(); i++) { assert.ok(i < 300, 'took too long'); await wait(5) } }

test('builds wait in line, and the line can change', async () => {
  const { builds, log, scan, done } = setup()
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => scan(n))
  for (const s of [a, b, c, d]) builds.start(s)
  assert.deepEqual([b, c, d].map((s) => [s.stage, s.turn]), [['queued', 1], ['queued', 2], ['queued', 3]])
  builds.first(d)
  await builds.stop(b)
  assert.equal(b.stage, 'capture')
  assert.deepEqual([d.turn, c.turn], [1, 2])
  await until(() => c.stage === 'done')
  assert.deepEqual(log.filter((l) => l.startsWith('finish')), ['finish a 3 skip 0', 'finish d 3 skip 0', 'finish c 3 skip 0'])
  await done()
})

test('photos of a new scan wait during a build and are worked through right after it', async () => {
  const { library, builds, log, scan, done } = setup()
  const [a, b] = [scan('a'), scan('b')]
  builds.start(a)
  builds.workAhead(b)
  await wait(5)
  assert.ok(!log.includes('open b'))
  library.add(b, jpeg, { w: 3, h: 4, lens: 'main' })
  await until(() => b.ready === 4)
  assert.equal(a.stage, 'done')
  await done()
})

test('added photos carry on from the work of the last build, a new kind of scan starts over', async () => {
  const { library, builds, log, scan, done } = setup()
  const a = scan('a')
  builds.start(a)
  await until(() => a.stage === 'done')
  library.update(a, { stage: 'capture', gone: [2] })
  library.add(a, jpeg, { w: 3, h: 4, lens: 'main' })
  builds.workAhead(a)
  await until(() => a.ready === 4)
  builds.start(a)
  await until(() => a.stage === 'done')
  assert.deepEqual(log, ['open a', 'finish a 3 skip 0', 'live a 4', 'finish a 4 skip 1'])
  library.update(a, { settings: { ...a.settings, mode: 'held' } })
  builds.start(a)
  await until(() => a.stage === 'done')
  assert.deepEqual(log.slice(4), ['close a', 'open a', 'finish a 4 skip 1'])
  await done()
})

test('a stopped build keeps the old map, or the preview when asked', async () => {
  const { library, builds, scan, done } = setup(40)
  const a = scan('a')
  builds.start(a)
  await until(() => a.preview)
  assert.ok(Math.abs(a.ends - Date.now() - 4000) < 500) // 200 steps at 50 a second
  await builds.stop(a)
  assert.deepEqual([a.stage, a.map], ['capture', null])
  builds.start(a)
  await until(() => a.preview)
  await builds.stop(a, true)
  assert.deepEqual([a.stage, a.map.placed, a.map.ply], ['done', 2, false])
  assert.equal(fs.readFileSync(library.dir(a, 'map.spz'), 'utf8'), 'preview.spz')
  await done()
})

test('after a stop nothing works on the scan any more, also when its photos just came in', async () => {
  const { builds, log, scan, done } = setup(40)
  const a = scan('a')
  builds.workAhead(a)
  builds.start(a)
  await wait(10)
  await builds.release(a)
  assert.equal(a.stage, 'capture')
  const before = [...log]
  assert.equal(before.at(-1), 'close a')
  await wait(150)
  assert.deepEqual(log, before)
  builds.start(a)
  await until(() => a.stage === 'done')
  await done()
})

test('a failed build says why and does not hold up the line', async () => {
  const { builds, scan, done } = setup()
  const [a, b] = [scan('broken'), scan('b')]
  builds.start(a)
  builds.start(b)
  await until(() => b.stage === 'done')
  assert.deepEqual([a.stage, a.error], ['error', 'No luck.'])
  await done()
})

test('a new map replaces one that a page is still loading', async () => {
  const s = setup()
  const a = s.scan('a')
  s.builds.start(a)
  await until(() => a.stage === 'done')
  const reading = fs.openSync(s.library.dir(a, 'map.spz'))
  s.builds.start(a)
  await until(() => a.stage === 'done')
  fs.closeSync(reading)
  assert.equal(a.error, null)
  assert.deepEqual([a.map.placed, a.map.total], [3, 3])
  await s.done()
})

test('a long row of photos that found no place is a hole in the map, a few are not', () => {
  assert.deepEqual(inARow([9, 5, 6, 7, 8, 4, 3, 2, 20, 21, 40]), [[2, 9]])
  assert.deepEqual(inARow([1, 2, 3, 4, 5, 6, 7]), [])
})
