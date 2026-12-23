import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startServer } from '../server/index.js'

const jpeg = Buffer.from([0xff, 0xd8])

// The real server on an empty library. There are no tools, so nothing ever gets built.
async function setup(trash = async (file) => fs.rmSync(file, { recursive: true })) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-'))
  const library = path.join(root, 'scans')
  const server = await startServer({ library, tools: root, web: root, certDir: path.join(root, 'certificate'), openFolder() {}, trash, thumbnail: async () => jpeg, onDone() {} })
  const post = async (path, body) => { const res = await fetch(`${server.url}/api/${path}`, { method: 'POST', body }); return { status: res.status, ...(await res.json()) } }
  const get = async (path) => (await fetch(`${server.url}/api/${path}`)).json()
  const { id } = await post('scan?mode=room')
  await post(`settings?id=${id}`, JSON.stringify({ live: false }))
  const shoot = async (n) => { for (let i = 0; i < n; i++) assert.equal((await post(`frame?id=${id}&w=3&h=4`, jpeg)).status, 200) }
  const scan = async () => (await get('state')).scans.find((s) => s.id === id)
  return { server, post, get, id, shoot, scan, dir: path.join(library, id), done: async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20 }) } }
}

test('photos that fail to be deleted can be deleted later', async () => {
  let refuse = '0003.jpg'
  const s = await setup(async (file) => { if (file.endsWith(refuse)) throw new Error('in use'); fs.rmSync(file, { recursive: true }) })
  await s.shoot(6)
  assert.equal((await s.post(`photos/remove?id=${s.id}`, '[2,3,4]')).status, 500)
  assert.deepEqual((await s.get(`photos?id=${s.id}`)).gone, [2])
  refuse = 'nothing'
  // Two pages at once, and photos up to the last one.
  await Promise.all([s.post(`photos/remove?id=${s.id}`, '[3,4,5,6]'), s.post(`photos/remove?id=${s.id}`, '[4,5,6]')])
  assert.deepEqual((await s.get(`photos?id=${s.id}`)).gone, [2, 3, 4, 5, 6])
  assert.equal((await s.scan()).cover, 1)
  await s.done()
})

test('a scan that could not be deleted stays, and one that was deleted takes no more photos', async () => {
  let refuse = true
  const s = await setup(async (file) => { if (refuse) throw new Error('in use'); fs.rmSync(file, { recursive: true }) })
  await s.shoot(1)
  assert.match((await s.post(`delete?id=${s.id}`)).error, /in use/)
  assert.equal((await s.scan()).frames, 1)
  refuse = false
  assert.equal((await s.post(`delete?id=${s.id}`)).status, 200)
  assert.equal((await s.post(`frame?id=${s.id}&w=3&h=4`, jpeg)).status, 404)
  assert.equal(fs.existsSync(s.dir), false)
  await s.done()
})

test('photos are taken in at any time, and a broken address does no harm', async () => {
  const s = await setup()
  await s.shoot(20)
  s.post(`build?id=${s.id}`)
  await s.shoot(3)
  assert.equal((await s.scan()).frames, 23)
  await new Promise((resolve) => http.get({ port: new URL(s.server.url).port, path: '//' }, (res) => { assert.equal(res.statusCode, 400); res.resume().on('end', resolve) }))
  await s.done()
})
