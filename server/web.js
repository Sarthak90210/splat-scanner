import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream'

const TYPES = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' }

// Kept between runs, so a page left open on the phone still works after the app restarts.
export function phoneKey(folder) {
  const file = path.join(folder, 'phone-key')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(file, crypto.randomBytes(12).toString('hex'))
  }
  return fs.readFileSync(file, 'utf8')
}

export function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.off('error', reject); resolve() })
  })
}

export function sendFile(res, file, cache = 'no-store') {
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end() }
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-length': fs.statSync(file).size, 'cache-control': cache,
  })
  pipeline(fs.createReadStream(file), res, () => {}) // lets go of the file when the page stops halfway
}

export function isLaptop(req) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '')
  return (
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    ['localhost', '127.0.0.1'].includes(host) &&
    req.headers['sec-fetch-site'] !== 'cross-site'
  )
}

// Null when it is larger than `most` bytes.
export function readBody(req, most) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= most) chunks.push(chunk)
    })
    req.on('end', () => resolve(size > most ? null : Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// Connecting a UDP socket sends nothing. It asks the OS which address it would use.
export function lanAddress() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    socket.on('error', () => { socket.close(); resolve('localhost') })
    socket.connect(53, '8.8.8.8', () => {
      const { address } = socket.address()
      socket.close()
      resolve(address)
    })
  })
}
