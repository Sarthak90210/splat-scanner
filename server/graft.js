import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PAIR } from './model.js'

const NONE = 0xffffffff
const TURNED = 6 // COLMAP's name for a pair where the camera only turned
// The share of matches that became one 3D point is 0.7 to 0.95 for photos in the right place, and below 0.5 in the wrong one.
const RIGHT = 0.6
const read = (model, file) => fs.readFileSync(path.join(model, file))

// Where each photo's record is in images.bin: name -> { id, from, to, refs, count }. Every feature takes 24 bytes, and the
// last 8 say which 3D point it belongs to, if any.
function photosIn(b) {
  const photos = new Map()
  let p = 8
  for (let n = Number(b.readBigUInt64LE(0)); n > 0; n--) {
    const from = p
    const end = b.indexOf(0, p + 64)
    const count = b.readUInt32LE(end + 1)
    p = end + 9 + count * 24
    photos.set(b.toString('utf8', from + 64, end), { id: b.readUInt32LE(from), from, to: p, refs: end + 25, count })
  }
  return photos
}

// Calls `visit(id, from, to, track, length)` for each record in points3D.bin.
function eachPoint(b, visit) {
  let p = 8
  for (let n = Number(b.readBigUInt64LE(0)); n > 0; n--) {
    const length = b.readUInt32LE(p + 43)
    const to = p + 51 + length * 8
    visit(b.readUInt32LE(p), p, to, p + 51, length)
    p = to
  }
}

// The lenses in cameras.bin: id -> record. All of them are the same kind, so all records are equally long.
function lensesIn(model) {
  const b = read(model, 'cameras.bin')
  const count = Number(b.readBigUInt64LE(0))
  const size = (b.length - 8) / count
  return new Map(Array.from({ length: count }, (_, i) => b.subarray(8 + i * size, 8 + (i + 1) * size)).map((lens) => [lens.readUInt32LE(0), lens]))
}

const head = (count) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(count)); return b }

// A point's record with another id and track. `track` is a list of [photo id, feature number].
function point(b, from, id, track) {
  const out = Buffer.alloc(51 + track.length * 8)
  b.copy(out, 0, from, from + 43)
  out.writeUInt32LE(id, 0)
  out.writeUInt32LE(track.length, 43)
  track.forEach(([photo, feature], i) => { out.writeUInt32LE(photo, 51 + 8 * i); out.writeUInt32LE(feature, 55 + 8 * i) })
  return out
}

const trackOf = (b, track, length) => Array.from({ length }, (_, i) => [b.readUInt32LE(track + 8 * i), b.readUInt32LE(track + 8 * i + 4)])
const setRef = (b, photo, feature, id) => { b.writeUInt32LE(id, photo.refs + 24 * feature); b.writeUInt32LE(id === NONE ? NONE : 0, photo.refs + 24 * feature + 4) }

// Writes a smaller model with only the photos in `names`. Returns the ids of the points it kept.
export function crop(model, names, out) {
  const b = read(model, 'images.bin')
  const photos = [...photosIn(b)].filter(([name]) => names.has(name)).map(([, photo]) => photo)
  const inside = new Set(photos.map((photo) => photo.id))
  const c = read(model, 'points3D.bin')
  const kept = new Set()
  const points = []
  eachPoint(c, (id, from, to, track, length) => {
    let seen = 0
    for (let i = 0; i < length; i++) if (inside.has(c.readUInt32LE(track + 8 * i))) seen++
    if (seen < 2) return
    kept.add(id)
    points.push(seen === length ? c.subarray(from, to) : point(c, from, id, trackOf(c, track, length).filter(([photo]) => inside.has(photo))))
  })
  for (const photo of photos) {
    for (let i = 0; i < photo.count; i++) {
      const id = b.readUInt32LE(photo.refs + 24 * i)
      if (id !== NONE && !kept.has(id)) setRef(b, photo, i, NONE)
    }
  }
  fs.mkdirSync(out, { recursive: true })
  fs.copyFileSync(path.join(model, 'cameras.bin'), path.join(out, 'cameras.bin'))
  write(out, 'images.bin', photos.length, photos.map((photo) => b.subarray(photo.from, photo.to)))
  write(out, 'points3D.bin', points.length, points)
  return kept
}

// Puts a piece that was cropped from `model` and then extended back into it. Old photos stay where they were.
// `given` is what `crop` returned. Other points in the piece are new, whatever number they have.
export function graft(model, piece, given, out) {
  const b = read(model, 'images.bin')
  const photos = photosIn(b)
  const byId = new Map([...photos.values()].map((photo) => [photo.id, photo]))
  const c = read(model, 'points3D.bin')
  let next = 0
  eachPoint(c, (id) => { next = Math.max(next, id + 1) })

  const pc = read(piece, 'points3D.bin')
  const renamed = new Map()
  const tracks = new Map() // the points of the piece that the model already had
  const points = []
  eachPoint(pc, (id, from, to, track, length) => {
    renamed.set(id, given.has(id) ? id : next++)
    if (given.has(id)) tracks.set(id, trackOf(pc, track, length))
    else points.push(point(pc, from, renamed.get(id), trackOf(pc, track, length)))
  })

  // Features in the piece's photos follow the piece. One that belonged to a point outside the piece may be taken from it.
  const pb = read(piece, 'images.bin')
  const redone = new Set()
  const added = []
  const taken = new Map() // point -> the photos it lost
  for (const [name, now] of photosIn(pb)) {
    const photo = photos.get(name)
    if (photo) redone.add(photo.id)
    for (let i = 0; i < now.count; i++) {
      const id = pb.readUInt32LE(now.refs + 24 * i)
      if (!photo) {
        if (id !== NONE) setRef(pb, now, i, renamed.get(id))
        continue
      }
      const before = b.readUInt32LE(photo.refs + 24 * i)
      const elsewhere = before !== NONE && !given.has(before)
      if (id === NONE && elsewhere) continue
      if (elsewhere) taken.set(before, (taken.get(before) ?? new Set()).add(photo.id))
      setRef(b, photo, i, id === NONE ? NONE : renamed.get(id))
    }
    if (!photo) added.push(pb.subarray(now.from, now.to))
  }

  eachPoint(c, (id, from, to, track, length) => {
    if (!given.has(id) && !taken.has(id)) { points.push(c.subarray(from, to)); return }
    const lost = given.has(id) ? redone : taken.get(id)
    const rest = [...trackOf(c, track, length).filter(([photo]) => !lost.has(photo)), ...(tracks.get(id) ?? [])]
    if (rest.length > 1) points.push(point(c, from, id, rest))
    else for (const [photo, feature] of rest) setRef(b, byId.get(photo), feature, NONE)
  })

  fs.mkdirSync(out, { recursive: true })
  // The piece only has the lenses its own photos were taken with.
  const lenses = new Map([...lensesIn(model), ...lensesIn(piece)])
  write(out, 'cameras.bin', lenses.size, [...lenses.values()])
  write(out, 'images.bin', photos.size + added.length, [b.subarray(8), ...added])
  write(out, 'points3D.bin', points.length, points)
}

// Tests a model against the matches it was made from: where photos were placed right, nearly all matches between them became
// one 3D point each. `pairs` are the pair ids to look at, `known` the photos whose place was trusted before.
// Returns the photos whose own matches support their place (`loose`), and the ones of them that also hang together (`sound`).
export function judge(model, database, pairs, known, firm = true) {
  const b = read(model, 'images.bin')
  const byId = new Map([...photosIn(b)].map(([name, photo]) => [photo.id, { ...photo, name, links: [], rows: 0, same: 0 }]))
  const db = new DatabaseSync(database, { readOnly: true, timeout: 30000 })
  const get = db.prepare('SELECT rows, data, config FROM two_view_geometries WHERE pair_id = ?')
  const links = []
  for (const id of pairs) {
    const one = byId.get(Math.floor(id / PAIR))
    const two = byId.get(id % PAIR)
    if (!one || !two) continue
    const { rows, data, config } = get.get(id)
    const matches = new DataView(data.buffer, data.byteOffset)
    let same = 0
    for (let i = 0; i < rows; i++) {
      const point = b.readUInt32LE(one.refs + 24 * matches.getUint32(8 * i, true))
      if (point !== NONE && point === b.readUInt32LE(two.refs + 24 * matches.getUint32(8 * i + 4, true))) same++
    }
    const agrees = rows >= 30 && same >= rows * RIGHT
    // Two photos taken from one spot say nothing about distances, so they cannot hold two parts together.
    const link = { one, two, rows, same, agrees, holds: agrees && config !== TURNED }
    links.push(link)
    for (const photo of [one, two]) { photo.links.push(link); photo.rows += rows; photo.same += same }
  }
  db.close()

  // A misplaced photo spoils the score of its neighbours, so the worst one goes first and no longer counts for the others.
  // One that loses most of its matches that way was misplaced along with them.
  const loose = new Set(byId.values())
  for (const photo of loose) photo.all = photo.rows
  const score = (photo) => (photo.rows > photo.all / 3 ? photo.same / photo.rows : 0)
  for (;;) {
    let worst
    for (const photo of loose) if (score(photo) < (worst ? score(worst) : RIGHT)) worst = photo
    if (!worst) break
    loose.delete(worst)
    for (const { one, two, rows, same } of worst.links) { const other = one === worst ? two : one; other.rows -= rows; other.same -= same }
  }

  const groups = grouped(loose, links)
  const trusted = (group) => group.photos.filter((photo) => known.has(photo.name)).length
  groups.sort((x, y) => trusted(y) - trusted(x) || y.photos.length - x.photos.length)
  const sound = new Set(groups[0]?.photos)
  // Other groups join it when most matches across agree and three pairs hold. One to three photos may also have only turned
  // from their partners' spot, if five pairs agree. A larger group like that may have the wrong size, though all is well inside it.
  // While photos still come in one pair will do (`firm` is off). A walk into the next room hangs on little at first.
  let rest = groups.slice(1)
  for (let before = -1; before !== sound.size;) {
    before = sound.size
    rest = rest.filter(({ photos }) => {
      const across = photos.flatMap((photo) => photo.links.filter(({ one, two }) => sound.has(one === photo ? two : one)))
      const sum = (what) => across.reduce((total, link) => total + link[what], 0)
      const count = (what) => across.filter((link) => link[what]).length
      if ((count('holds') < (firm ? 3 : 1) && (photos.length > 3 || count('agrees') < (firm ? 5 : 1))) || sum('same') < sum('rows') * RIGHT) return true
      for (const photo of photos) sound.add(photo)
      return false
    })
  }
  const names = (photos) => new Set([...photos].map((photo) => photo.name))
  return { sound: names(sound), loose: names(loose) }
}

// Sorts photos into groups that hang together. A pair only ties two photos when two more photos are tied to both of them,
// so a few chance matches cannot join two parts of a scan.
function grouped(photos, links) {
  const partners = new Map([...photos].map((photo) => [photo, new Set()]))
  const ties = links.filter(({ one, two, holds }) => holds && partners.has(one) && partners.has(two))
  for (const { one, two } of ties) { partners.get(one).add(two); partners.get(two).add(one) }
  const groupOf = new Map([...photos].map((photo) => [photo, { photos: [photo] }]))
  for (const { one, two } of ties) {
    const [small, big] = [groupOf.get(one), groupOf.get(two)].sort((x, y) => x.photos.length - y.photos.length)
    if (small === big || [...partners.get(one)].filter((photo) => partners.get(two).has(photo)).length < 2) continue
    for (const photo of small.photos) { big.photos.push(photo); groupOf.set(photo, big) }
  }
  return [...new Set(groupOf.values())]
}

const write = (folder, file, count, records) => fs.writeFileSync(path.join(folder, file), Buffer.concat([head(count), ...records]))

// For tests: every feature and every track must agree with each other, and every photo needs its lens. Returns what is wrong.
export function faults(model) {
  const b = read(model, 'images.bin')
  const byId = new Map([...photosIn(b).values()].map((photo) => [photo.id, photo]))
  const c = read(model, 'points3D.bin')
  let refs = 0
  let seen = 0
  const wrong = []
  const ids = new Set()
  const lenses = lensesIn(model)
  for (const photo of byId.values()) if (!lenses.has(b.readUInt32LE(photo.from + 60))) wrong.push(`photo ${photo.id} has no lens`)
  for (const photo of byId.values()) for (let i = 0; i < photo.count; i++) if (b.readUInt32LE(photo.refs + 24 * i) !== NONE) refs++
  eachPoint(c, (id, from, to, track, length) => {
    if (ids.has(id)) wrong.push(`point ${id} twice`)
    ids.add(id)
    if (length < 2) wrong.push(`point ${id} seen once`)
    for (const [photo, feature] of trackOf(c, track, length)) {
      seen++
      if (b.readUInt32LE(byId.get(photo).refs + 24 * feature) !== id) wrong.push(`photo ${photo} feature ${feature} is not point ${id}`)
    }
  })
  if (refs !== seen) wrong.push(`${refs} features have a point, but tracks hold ${seen}`)
  return { photos: byId.size, points: ids.size, observations: seen, wrong: wrong.length, first: wrong.slice(0, 3) }
}
