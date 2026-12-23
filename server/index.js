import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { getCertificate } from '@vitejs/plugin-basic-ssl'
import { checked, SETTINGS } from '../src/options.js'
import { createBuilds } from './builds.js'
import { crop } from './crop.js'
import { brief, countOf, openLibrary, recent } from './library.js'
import { isLaptop, lanAddress, listen, phoneKey, readBody, sendFile } from './web.js'

const PHONE_PORT = 5190
const MIN_FRAMES = 20
const MAX_PHOTO = 12e6
const ANSWER_WITHIN = 20000

// `library` is the folder with one folder per scan. `openFolder`, `trash` and `thumbnail` come from Electron.
export async function startServer({ library: root, tools, web, certDir, openFolder, trash, thumbnail, onChange = () => {}, onDone }) {
  const key = phoneKey(certDir)
  let version = Date.now()
  const waiting = new Set()
  const library = openLibrary(root, () => {
    version++
    for (const answer of waiting) answer()
    waiting.clear()
    onChange()
  })
  const { scans, dir, photo, update } = library
  const builds = createBuilds({ library, tools, onDone })

  // Pages ask for the next state and get it the moment something changes. These are plain requests, because
  // iPhone Safari tends to refuse WebSockets on a self-signed certificate.
  const change = () => new Promise((resolve) => {
    waiting.add(resolve)
    setTimeout(() => { waiting.delete(resolve); resolve() }, ANSWER_WITHIN)
  })

  async function saveFrame(req, scan, query) {
    const jpeg = await readBody(req, MAX_PHOTO)
    if (!jpeg || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return [400, { error: 'Not a JPEG.' }]
    if (!scans.has(scan.id)) return [404, { error: 'That scan is gone.' }]
    // During a build they are kept, and it still takes in what arrives early enough.
    if (!builds.busy(scan) && scan.stage !== 'capture') update(scan, { stage: 'capture', error: null })
    library.add(scan, jpeg, { w: Number(query.get('w')), h: Number(query.get('h')), lens: query.get('lens') ?? 'main' })
    builds.workAhead(scan)
    return [200, { frames: countOf(scan) }]
  }

  async function removePhotos(scan, numbers) {
    const there = numbers.filter((n) => Number.isInteger(n) && n > 0 && n <= scan.frames && !scan.gone.includes(n))
    for (const n of there) {
      if (fs.existsSync(photo(scan, n))) await trash(photo(scan, n))
      fs.rmSync(dir(scan, 'thumbs', library.nameOf(n)), { force: true })
      // Written down one by one, in case Windows refuses the next, or another page deletes the same ones.
      if (!scan.gone.includes(n)) update(scan, { gone: [...scan.gone, n].sort((a, b) => a - b), cover: scan.cover === n ? null : scan.cover })
    }
  }

  async function thumb(scan, n) {
    const file = dir(scan, 'thumbs', library.nameOf(n))
    if (!fs.existsSync(file) && fs.existsSync(photo(scan, n))) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, await thumbnail(photo(scan, n)))
    }
    return file
  }

  async function api(req, res, url) {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const json = async () => JSON.parse(await readBody(req, 1e6))
    const query = url.searchParams
    const scan = scans.get(query.get('id'))
    const route = `${req.method} ${url.pathname.slice(4)}`

    switch (route) {
      case 'GET /state': {
        if (Number(query.get('seen')) === version) await change()
        const state = { version, scans: [...scans.values()].reverse().map(brief), defaults: library.defaults, minFrames: MIN_FRAMES }
        if (isLaptop(req)) state.phoneUrl = `https://${await lanAddress()}:${phone.address().port}/phone?key=${key}`
        return reply(200, state)
      }
      case 'POST /scan':
        if (!Object.hasOwn(SETTINGS.mode.options, query.get('mode'))) return reply(400, { error: 'Unknown kind of scan.' })
        return reply(200, brief(library.create(query.get('mode'))))
      case 'POST /defaults': {
        const changes = checked(await json())
        if (!changes) return reply(400, { error: 'That setting is not possible.' })
        library.setDefaults(changes)
        return reply(200, library.defaults)
      }
    }
    if (!scan) return reply(404, { error: 'That scan is gone.' })
    const n = Number(query.get('n'))

    switch (route) {
      case 'POST /frame':
        return reply(...(await saveFrame(req, scan, query)))
      case 'POST /resume':
        await builds.stop(scan) // a finished map stays on show until the first new photo
        if (scan.stage === 'capture' && countOf(scan)) builds.workAhead(scan)
        return reply(200, brief(scan))
      case 'POST /build':
        if (builds.busy(scan)) return reply(409, { error: 'This map is already being built.' })
        if (countOf(scan) < MIN_FRAMES) return reply(422, { error: `Take at least ${MIN_FRAMES} photos first.` })
        builds.start(scan)
        return reply(200, brief(scan))
      case 'POST /first':
        builds.first(scan)
        return reply(200, brief(scan))
      case 'POST /stop':
        await builds.stop(scan, query.has('keep'))
        return reply(200, brief(scan))
      case 'POST /settings': {
        const changes = checked(await json())
        if (!changes) return reply(400, { error: 'That setting is not possible.' })
        if (builds.building() === scan && Object.keys(changes).some((id) => SETTINGS[id].group === 'Building' || id === 'mode')) return reply(409, { error: 'Stop the build to change this.' })
        update(scan, { settings: { ...scan.settings, ...changes } })
        return reply(200, brief(scan))
      }
      case 'POST /rename':
        update(scan, { name: query.get('name').trim() || scan.name })
        return reply(200, brief(scan))
      case 'GET /photos':
        return reply(200, { frames: scan.frames, gone: scan.gone, missed: scan.missed })
      case 'GET /plan':
        return sendFile(res, dir(scan, 'plan.json'))
      case 'GET /walk':
        return sendFile(res, dir(scan, 'walk.json'))
      case 'POST /photos/remove':
        if (builds.busy(scan)) return reply(409, { error: 'Stop the build to delete photos.' })
        await removePhotos(scan, await json())
        return reply(200, brief(scan))
      case 'POST /cover':
        update(scan, { cover: n })
        return reply(200, brief(scan))
      case 'POST /scale': {
        const scale = Number(query.get('metres')) // per unit of the map. A new map has its own units, so this goes with the old one
        if (!scan.map || !(scale > 0 && scale < Infinity)) return reply(400, { error: 'That length is not possible.' })
        update(scan, { map: { ...scan.map, scale } })
        return reply(200, brief(scan))
      }
      case 'POST /crop': {
        const ball = await json() // [x, y, z, radius] of what stays, or null for everything
        if (!scan.map || (ball && !(ball.length === 4 && ball.every(Number.isFinite) && ball[3] > 0))) return reply(400, { error: 'That part of the map cannot be kept.' })
        if (ball) for (const file of scan.map.ply ? ['map.spz', 'map.ply'] : ['map.spz']) crop(dir(scan, file), dir(scan, `cropped ${file}`), ball)
        update(scan, { map: { ...scan.map, crop: ball } })
        return reply(200, brief(scan))
      }
      case 'GET /photo.jpg':
        return sendFile(res, photo(scan, n), 'max-age=86400')
      case 'GET /thumb.jpg':
        return sendFile(res, await thumb(scan, n), 'max-age=86400')
      case 'GET /preview.spz':
        return sendFile(res, scan.preview ? dir(scan, 'work', scan.preview.file) : '')
      case 'GET /map.spz':
      case 'GET /map.ply':
        return sendFile(res, dir(scan, `${scan.map?.crop && !query.has('whole') ? 'cropped ' : ''}${url.pathname.slice(5)}`))
      case 'POST /open':
        if (!isLaptop(req)) return reply(404, { error: 'Only the laptop can open folders.' })
        await openFolder(dir(scan))
        return reply(200, brief(scan))
      case 'POST /delete':
        scans.delete(scan.id) // first, so no photo that is still on its way starts work in the folder again
        try { await builds.release(scan); await trash(dir(scan)) } catch (err) { scans.set(scan.id, scan); throw err }
        library.remove(scan)
        return reply(200, {})
      default:
        return reply(404, { error: 'Not found.' })
    }
  }

  function handle(req, res) {
    const url = URL.parse(req.url, 'http://x')
    if (!url) { res.writeHead(400); return res.end() }
    // Nothing is readable on the Wi-Fi without the key from the QR code.
    const hasCookie = (req.headers.cookie ?? '').split('; ').includes(`scan=${key}`)
    if (url.searchParams.get('key') === key) res.setHeader('set-cookie', `scan=${key}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Strict`)
    else if (!isLaptop(req) && !hasCookie) {
      res.writeHead(403, { 'content-type': 'text/html' })
      return res.end('<meta name=viewport content="width=device-width"><p style="font:18px system-ui;padding:24px">Scan the QR code on the laptop to open this page.')
    }
    if (url.pathname.startsWith('/api/')) {
      return api(req, res, url).catch((err) => {
        console.error(err)
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `The laptop app hit an error: ${err.message}` }))
      })
    }
    const asset = url.pathname.startsWith('/assets/') ? path.basename(url.pathname) : null
    sendFile(res, asset ? path.join(web, 'assets', asset) : path.join(web, 'index.html'))
  }

  const pem = await getCertificate(certDir, 'Splat Scanner', [], 365)
  const phone = https.createServer({ key: pem, cert: pem }, handle)
  const laptop = http.createServer(handle)
  await listen(phone, PHONE_PORT, '0.0.0.0').catch(() => listen(phone, 0, '0.0.0.0'))
  await listen(laptop, 0, '127.0.0.1')

  return {
    url: `http://localhost:${laptop.address().port}`,
    building: builds.building,
    scanning: () => [...scans.values()].some(recent),
    async stop() {
      await builds.close()
      for (const server of [phone, laptop]) { server.close(); server.closeAllConnections() }
    },
  }
}
