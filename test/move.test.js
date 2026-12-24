import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { copyAll, folderIn, places, planMove } from '../server/move.js'
import { startServer } from '../server/index.js'

const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3])
// Every file and folder, except what is only there while a scan is being worked on.
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((name) => !name.split(path.sep).includes('work')).sort().map((name) => [name, fs.statSync(path.join(dir, name)).isFile() ? fs.readFileSync(path.join(dir, name), 'hex') : 'folder']))

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'move-'))
  const from = path.join(root, 'old', 'Splat Scans')
  const s = { root, from, chosen: path.join(root, 'new'), remembered: null }
  fs.mkdirSync(s.chosen)
  s.server = await startServer({
    library: from, tools: root, web: root, certDir: path.join(root, 'certificate'), chooseFolder: async () => s.chosen, remember: (folder) => { s.remembered = folder },
    openFolder() {}, trash: async (file) => fs.rmSync(file, { recursive: true }), thumbnail: async () => jpeg, onDone() {},
  })
  s.post = async (path, body) => { const res = await fetch(`${s.server.url}/api/${path}`, { method: 'POST', body }); return { status: res.status, ...(await res.json()) } }
  s.get = async (path) => (await fetch(`${s.server.url}/api/${path}`)).json()
  s.moved = async () => { for (;;) { const { move } = await s.get('state'); if (move?.share == null) return move; await wait(10) } }
  s.id = (await s.post('scan?mode=room')).id
  await s.post(`settings?id=${s.id}`, JSON.stringify({ live: false }))
  for (let i = 0; i < 3; i++) await s.post(`frame?id=${s.id}&w=3&h=4`, jpeg)
  s.done = async () => { await s.server.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20 }) }
  return s
}

test('all scans move, and the app goes on in the new folder', { timeout: 15000 }, async (t) => {
  const s = await setup()
  t.after(s.done)
  await s.post('defaults', JSON.stringify({ steps: 5000 }))
  fs.mkdirSync(path.join(s.from, 'no photos yet', 'images'), { recursive: true })
  const before = tree(s.from)
  const to = path.join(s.chosen, 'Splat Scans')
  assert.equal((await s.post('move')).status, 200)
  assert.equal(await s.moved(), null)
  assert.deepEqual(tree(to), before)
  assert.equal(s.remembered, to)
  assert.equal(fs.existsSync(s.from), false)
  assert.equal((await s.get('home')).folder, to)
  await wait(20)
  assert.equal((await s.post(`frame?id=${s.id}&w=3&h=4`, jpeg)).frames, 4)
  assert.equal(fs.readdirSync(path.join(to, s.id, 'images')).length, 4)
  await s.post('defaults', JSON.stringify({ steps: 6000 }))
  assert.equal(JSON.parse(fs.readFileSync(path.join(to, 'settings.json'))).steps, 6000)
})

test('photos that arrive during a move are refused for now, and none is lost', { timeout: 15000 }, async (t) => {
  const s = await setup()
  t.after(s.done)
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(s.from, `extra ${i}`), 'x')
  await s.post('move')
  let refused = 0
  for (let i = 0; i < 5; i++) for (;;) { const { status } = await s.post(`frame?id=${s.id}&w=3&h=4`, jpeg); if (status === 200) break; assert.equal(status, 503); refused++ }
  assert.ok(refused > 0)
  assert.equal(await s.moved(), null)
  assert.equal(fs.readdirSync(path.join(s.chosen, 'Splat Scans', s.id, 'images')).length, 8)
})

test('a folder that cannot take the scans is refused, and they stay', { timeout: 15000 }, async (t) => {
  const s = await setup()
  t.after(s.done)
  const before = tree(s.from)
  const refused = async (chosen, why) => { s.chosen = chosen; const { status, error } = await s.post('move'); assert.equal(status, 409); assert.match(error, why) }
  await refused(path.join(s.root, 'old'), /already there/)
  await refused(path.join(s.from, s.id), /inside/)
  fs.mkdirSync(path.join(s.root, 'full', 'Splat Scans', 'other'), { recursive: true })
  await refused(path.join(s.root, 'full'), /already files/)
  assert.equal((await s.post(`move?to=${encodeURIComponent(path.join(s.root, 'anywhere'))}`)).status, 400) // only the offered drives
  s.chosen = undefined // closed the dialog
  assert.equal((await s.post('move')).status, 200)
  assert.deepEqual(tree(s.from), before)
  assert.equal(s.remembered, null)
})

test('a move that breaks off halfway removes what had arrived and keeps the old folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'move-'))
  const from = path.join(root, 'a')
  const to = path.join(root, 'b')
  fs.mkdirSync(from)
  for (const name of ['1', '2', '3']) fs.writeFileSync(path.join(from, name), name)
  const stop = new AbortController()
  await assert.rejects(copyAll(await planMove(from, to), (share) => { if (share > 0.5) stop.abort() }, stop.signal))
  assert.equal(fs.existsSync(to), false)
  await assert.rejects(copyAll({ ...(await planMove(from, to)), files: [{ name: '1', size: 99 }] }, () => {}, new AbortController().signal), /whole/)
  assert.equal(fs.existsSync(to), false)
  assert.deepEqual(Object.keys(tree(from)), ['1', '2', '3'])
  fs.rmSync(root, { recursive: true })
})

test('drives are offered with the usual folder on their own drive', async () => {
  const usual = path.join(os.homedir(), 'Documents', 'Splat Scans')
  const found = await places(usual)
  assert.ok(found.some(({ folder, free }) => folder === usual && free > 0))
  assert.equal(new Set(found.map(({ folder }) => path.parse(folder).root)).size, found.length)
  assert.equal(folderIn(usual), usual)
})

test('a scan that is being worked on can move too', { timeout: 15000 }, async (t) => {
  const s = await setup()
  t.after(s.done)
  // Without the tools the work stops at once, so this stands in for a log that is written until the end.
  const log = path.join(s.from, s.id, 'log.txt')
  fs.writeFileSync(log, 'a')
  const { statSync } = fs
  let grown = false
  t.mock.method(fs, 'statSync', (file, ...rest) => { const found = statSync(file, ...rest); if (file === log && !grown) { grown = true; fs.appendFileSync(log, 'b') } return found })
  assert.equal((await s.post('move')).status, 200)
  assert.equal(await s.moved(), null)
  assert.equal(fs.readFileSync(path.join(s.chosen, 'Splat Scans', s.id, 'log.txt'), 'utf8'), 'ab')
})
