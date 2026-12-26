import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PAIR, ballOf, similarity } from './model.js'
import { away } from './thread.js'

// Which photos a new one is compared with: all that are `near` in walking order, and so many `similar` ones from elsewhere
// in the scan. A second round adds its partners' partners, and the walk as `far` as this if it has few partners.
const ROOM = { near: 12, similar: 16, roundTwo: 20, far: 32 }
// Something that turns in the hand soon shows another side, and its photos take longer to compare.
const HELD = { near: 6, similar: 6, roundTwo: 4, far: 12 }
// Once photos of something in the hand have a place, each is compared with this many more that see it from less than 25 degrees away.
const SIDES = 6
const SAME_SIDE = Math.cos((25 * Math.PI) / 180)
const FEW = 9
// Photos taken next to each other look the same, so look-alikes are picked this far apart, to find more different places.
const APART = 5
// A first model needs this many photos that hang together.
const FIRST = 15
const MIN_INLIERS = 15
// Twice as many made the cameras no better, and comparing photos takes 1.5 times as long.
const FEATURES = 2048
// All cameras are adjusted together again when the model has grown by this much.
const ADJUST_AFTER = 1.2

// Light adjustments, one new photo at a time. All cameras are adjusted together later, on the graphics card.
const EXTEND = ['--Mapper.multiple_models', '0', '--Mapper.random_seed', '0', '--Mapper.fix_existing_frames', '1',
  '--Mapper.ba_local_max_num_iterations', '5', '--Mapper.ba_local_max_refinements', '1', '--Mapper.ba_local_num_images', '4',
  '--Mapper.ba_global_max_num_iterations', '1', '--Mapper.ba_global_max_refinements', '1', '--Mapper.ba_global_ignore_redundant_points3D', '1',
  '--Mapper.ba_global_frames_ratio', '100', '--Mapper.ba_global_points_ratio', '100', '--Mapper.ba_global_frames_freq', '100000', '--Mapper.ba_global_points_freq', '100000000']
// Something in the hand covers few pixels, so a few pixels off is a lot.
const EXTEND_HELD = ['--Mapper.abs_pose_max_error', '4', '--Mapper.filter_max_reproj_error', '2', '--Mapper.tri_complete_max_reproj_error', '2', '--Mapper.tri_merge_max_reproj_error', '2']

// Works out where photos were taken while they are still coming in. One `add` and one `solve` may run at the same time:
// COLMAP writes features and matches to photos.db, and the mapper reads map.db, a small copy that only `solve` touches.
export function createCameras({ dir, photos, masks, width, height, held, tools, colmap, spirula, inHand, straighten, vocabTree }) {
  const reach = held ? HELD : ROOM
  const at = (...parts) => path.join(dir, ...parts)
  const lenses = new Map() // lens number -> COLMAP camera id
  const lensOf = new Map() // photo -> COLMAP camera id
  const ids = new Map() // photo -> COLMAP image id
  const ready = new Set() // photos that were compared with all their partners
  const links = new Map() // photo -> Map(photo -> inliers), for pairs that fit together
  const tried = new Set() // pairs that were compared
  const refused = new Set() // pairs that match, but show two places that only look the same
  let order = [] // photos in walking order
  let place = new Map() // photo -> position in `order`
  const sure = new Map() // COLMAP camera id -> focal length, for lenses whose focal length was given
  let later = [] // pairs that wait for the next batch
  let model = null // { path, poses } of the newest model
  let indexed = false
  let solves = 0
  let adjusted = 0 // photos in the model when all cameras were last adjusted together
  let restarted = 0 // photos the model was last worked out from in one go, or 0 when others were added to it since
  // Seconds each photo takes, corrected after every run. Extending also costs a moment however few there are.
  const pace = { start: 0.1, extend: 0.15 }
  const OVERHEAD = 1.5
  const missed = new Map() // photo -> how many placed partners it had when it last could not be placed

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  fs.mkdirSync(dir, { recursive: true })

  const list = (name, lines) => { fs.writeFileSync(at(name), lines.join('\n') + '\n'); return at(name) }
  const withDb = (name, job) => {
    const db = new DatabaseSync(at(name), { timeout: 30000 })
    try { return job(db) } finally { db.close() }
  }
  const key = (a, b) => (a < b ? `${a} ${b}` : `${b} ${a}`)
  const pairId = (a, b) => Math.min(ids.get(a), ids.get(b)) * PAIR + Math.max(ids.get(a), ids.get(b))
  const partners = (name) => links.get(name) ?? new Map()
  const around = (name, steps) => order.slice(Math.max(0, place.get(name) - steps), place.get(name) + steps + 1).filter((other) => other !== name)

  // Finds features in new photos and compares them with the photos that probably show the same things.
  // One call's photos all come from the same lens. `focal`, over the photo's long side, is only a first guess in a room and may
  // be left out. Something that turns in the hand says too little about the lens, so there it stays as given.
  async function add(names, signal, onStage = () => {}, lens = { id: 0, width, height }) {
    onStage('features')
    const size = Math.max(lens.width, lens.height)
    // COLMAP skips a photo whose mask is missing, so photos with and without one go in separately.
    const masked = masks ? names.filter((name) => fs.existsSync(path.join(masks, `${name}.png`))) : []
    const plain = names.filter((name) => !masked.includes(name))
    for (const [group, mask] of [[plain, []], [masked, ['--ImageReader.mask_path', masks]]]) {
      if (!group.length) continue
      const camera = lenses.get(lens.id) ?? cameraOf(names)
      const wanted = list('new.txt', group)
      if (held) await findHeld(wanted, signal)
      await colmap(signal, held ? 'feature_importer' : 'feature_extractor', '--database_path', at('photos.db'), '--image_path', photos, '--image_list_path', wanted, '--ImageReader.camera_model', 'OPENCV',
        ...(held ? ['--import_path', at('held', 'import')] : [...mask, '--SiftExtraction.max_num_features', String(FEATURES)]),
        ...(camera ? ['--ImageReader.existing_camera_id', String(camera)] : ['--ImageReader.single_camera', '1',
          ...(lens.focal ? ['--ImageReader.camera_params', [lens.focal * size, lens.focal * size, lens.width / 2, lens.height / 2, 0, 0, 0, 0].join()] : [])]))
      lenses.set(lens.id, cameraOf(names))
      if (lens.focal) sure.set(lenses.get(lens.id), lens.focal * size)
    }

    withDb('photos.db', (db) => {
      const get = db.prepare('SELECT image_id id FROM images JOIN keypoints USING (image_id) WHERE name = ? AND rows > 0')
      names = names.filter((name) => { const row = get.get(name); if (row) { ids.set(name, row.id); lensOf.set(name, lenses.get(lens.id)) } return row })
    })
    order = [...ids.keys()].sort()
    place = new Map(order.map((name, i) => [name, i]))
    if (!names.length) return

    onStage('matching')
    const near = names.flatMap((name) => around(name, reach.near).map((other) => key(name, other)))
    // In a big batch the graphics card compares neighbours while the processor looks for look-alikes.
    const [alike] = await both(lookAlikes(names, signal), names.length > 100 ? match(near, signal) : null)
    await match([...later, ...near, ...names.flatMap((name) => (alike.get(name) ?? []).map((other) => key(name, other)))], signal)
    const lonely = names.filter((name) => partners(name).size < FEW)
    later = names.flatMap((name) => [...partnersOfPartners(name), ...(lonely.includes(name) ? around(name, reach.far) : [])].map((other) => key(name, other)))
    // Starting the matcher takes longer than comparing a small batch, so these pairs join the next one unless a photo needs them now.
    if (names.length > 100 || lonely.length) { await match(later, signal); later = [] }
    for (const name of names) ready.add(name)
  }

  // Something in the hand fills little of a photo and is often smooth, so it is enlarged first, and a newer way of finding points is used.
  async function findHeld(wanted, signal) {
    for (const part of ['photos', 'masks']) fs.rmSync(at('held', part), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    await inHand(signal, 'enlarge', photos, masks, wanted, at('held'))
    if (fs.readdirSync(at('held', 'photos')).length) {
      await spirula(signal, ['sfm', 'extract', at('held', 'photos'), '-o', at('held', 'new'), '--masks', at('held', 'masks'),
        '--features', 'loma-b128', '--loma-max-features', '1024', '--loma-detector-model', path.join(tools, 'held/loma_detector.onnx'), '--loma-descriptor-model', path.join(tools, 'held/loma_descriptor_dedode_b.onnx')])
      // It empties its folder every time, so what it found is kept in another one.
      fs.mkdirSync(at('held', 'found'), { recursive: true })
      for (const file of fs.readdirSync(at('held', 'new')).filter((name) => name.endsWith('.bin'))) fs.renameSync(at('held', 'new', file), at('held', 'found', file))
    }
    await inHand(signal, 'points', wanted, at('held'))
  }

  // An `add` that was cut off may already have made a camera for its lens. A second one would split the lens in two.
  function cameraOf(names) {
    if (!fs.existsSync(at('photos.db'))) return undefined
    return withDb('photos.db', (db) => {
      const get = db.prepare('SELECT camera_id id FROM images WHERE name = ?')
      for (const name of names) { const row = get.get(name); if (row) return row.id }
    })
  }

  // A photo that shares many matches with a partner's partner probably sees the same things.
  function partnersOfPartners(name) {
    const score = new Map()
    for (const [middle, a] of partners(name)) {
      for (const [other, b] of partners(middle)) {
        if (other !== name && !tried.has(key(name, other))) score.set(other, (score.get(other) ?? 0) + Math.min(a, b))
      }
    }
    return [...score].sort((a, b) => b[1] - a[1]).slice(0, reach.roundTwo).map(([other]) => other)
  }

  // Finds the photos from elsewhere in the scan that look most like each new one.
  async function lookAlikes(names, signal) {
    const alike = new Map(names.map((name) => [name, []]))
    const consider = (name, other) => {
      const apart = (from, by) => Math.abs(place.get(other) - place.get(from)) >= by
      if (apart(name, reach.near + 1) && alike.get(name).length < reach.similar && alike.get(name).every((picked) => apart(picked, APART))) alike.get(name).push(other)
    }
    if (held) {
      await inHand(signal, 'alike', list('new.txt', names), at('held'), at('alike.json'))
      for (const [name, others] of Object.entries(JSON.parse(fs.readFileSync(at('alike.json'))))) for (const other of others) if (place.has(other)) consider(name, other)
      return alike
    }
    // COLMAP's vocabulary tree knows. The index is kept, so only new photos are added to it.
    const log = at('alike')
    fs.rmSync(log, { recursive: true, force: true })
    fs.mkdirSync(log)
    await colmap(signal, 'vocab_tree_retriever', '--database_path', at('photos.db'), '--vocab_tree_path', indexed ? at('index.bin') : vocabTree,
      '--output_index_path', at('index-new.bin'), '--query_image_list_path', list('new.txt', names), '--num_images', '150',
      '--num_neighbors', '1', '--num_checks', '32', '--max_num_features', '512', '--log_target', 'file', '--log_path', log)
    fs.renameSync(at('index-new.bin'), at('index.bin'))
    indexed = true
    let name
    for (const line of fs.readFileSync(path.join(log, fs.readdirSync(log)[0]), 'utf8').split('\n')) {
      const asked = line.match(/Querying for image (.+) \[\d+\/\d+\]/)
      if (asked) name = asked[1]
      const other = line.match(/image_name=(.+), score=/)?.[1]
      if (other) consider(name, other)
    }
    return alike
  }

  async function match(wanted, signal) {
    const pairs = [...new Set(wanted)].filter((pair) => !tried.has(pair))
    if (!pairs.length) return
    // Checking a pair is most of the work, and a tenth of the usual attempts finds 99% of the same matches.
    const chosen = list('pairs.txt', pairs)
    if (held) await inHand(signal, 'match', chosen, at('held'), path.join(tools, 'held/loma_matcher_B128.onnx'), at('matches.txt'))
    await colmap(signal, 'matches_importer', '--database_path', at('photos.db'), ...(held
      // Reflections stay where they are while the object turns, so points that do not move say nothing about it.
      ? ['--match_list_path', at('matches.txt'), '--match_type', 'raw', '--TwoViewGeometry.filter_stationary_matches', '1', '--TwoViewGeometry.stationary_matches_max_error', '3', '--TwoViewGeometry.max_error', '2']
      : ['--match_list_path', chosen, '--match_type', 'pairs', '--TwoViewGeometry.max_num_trials', '1000']))
    withDb('photos.db', (db) => {
      const get = db.prepare('SELECT rows FROM two_view_geometries WHERE pair_id = ?')
      for (const pair of pairs) {
        tried.add(pair)
        const [a, b] = pair.split(' ')
        const rows = get.get(pairId(a, b))?.rows ?? 0
        if (rows < MIN_INLIERS) continue
        for (const [x, y] of [[a, b], [b, a]]) links.set(x, partners(x).set(y, rows))
      }
    })
  }

  // Two places that look the same can match by accident. A pair from far apart in the walk only counts
  // when photos next to both of them match too.
  function believable(a, b) {
    if (Math.abs(place.get(a) - place.get(b)) <= reach.near) return true
    const beside = [b, ...around(b, 3)]
    return [a, ...around(a, 3)].some((x) => beside.some((y) => (x !== a || y !== b) && partners(x).has(y)))
  }

  const believed = (a, use) => [...partners(a)].filter(([b]) => use.has(b) && !refused.has(key(a, b)) && believable(a, b))

  // Brings the model up to date with every photo added so far, in the same world frame as before.
  // Only photos whose place can be trusted are in the result. The others wait for more matches.
  // `final` is for the last photo of a scan: everything is worked out again from all matches, which is the most accurate.
  async function solve(signal, onStage = () => {}, { leaveOut = new Set(), final = false } = {}) {
    onStage('cameras')
    const wanted = new Set(order.filter((name) => ready.has(name) && links.has(name) && !leaveOut.has(name)))
    const out = at(`model-${++solves}`)
    fs.rmSync(out, { recursive: true, force: true })
    fs.mkdirSync(out)
    if (model) await drop(wanted, path.join(out, 'kept'))
    if (model && final) model = await trusted(model, path.join(out, 'firm'), wanted, new Set(model.poses.keys()), true)
    const missing = () => [...wanted].filter((name) => !model?.poses.has(name))
    // Photos that could not be placed before are only tried again once more of their partners are placed.
    const hopeful = missing().filter((name) => !missed.has(name) || placedPartners(name, wanted).length > missed.get(name))

    // With many photos waiting, working everything out again on the graphics card is quicker than adding them one by one.
    let again = final ? restarted !== wanted.size : hopeful.length && (!model || pace.start * wanted.size < OVERHEAD + pace.extend * hopeful.length)
    if (!again && hopeful.length) {
      const began = Date.now()
      const known = new Set(model.poses.keys())
      const before = restarted
      const next = await extend(wanted, hopeful, out, signal)
      if (next) {
        pace.extend = (pace.extend + Math.max(0.02, (Date.now() - began) / 1000 - OVERHEAD) / hopeful.length) / 2
        model = await trusted(next, path.join(out, 'sound'), wanted, known, final)
        restarted = 0
        if (model.poses.size > adjusted * ADJUST_AFTER) await adjust(path.join(out, 'adjusted'), signal)
      }
      again = model.doubtful || (missing().length > wanted.size * 0.1 && wanted.size > before * 1.5)
    }

    let fresh = false
    let first = null
    if (again) {
      const began = Date.now()
      first = await start(wanted, path.join(out, 'fresh'), signal)
      pace.start = (pace.start + (Date.now() - began) / 1000 / wanted.size) / 2
      const part = first && await trusted(first, path.join(out, 'fresh-sound'), wanted, new Set(model?.poses.keys()), final)
      if (part && part.poses.size >= Math.max(FIRST, model && !model.doubtful ? model.poses.size * 0.95 : 0)) {
        model = { ...await settle(part), doubtful: part.doubtful }
        adjusted = model.poses.size
        fresh = true
      }
      restarted = wanted.size
    }
    if (!model) return null
    if (final && held) {
      const sides = sameSide(model.poses, ballOf(model.path), { place, partners, compared: (a, b) => tried.has(key(a, b)) }).map(([a, b]) => key(a, b))
      await match(sides, signal)
      model = await trusted(await straight(path.join(out, 'straight'), signal), path.join(out, 'checked'), wanted, new Set(model.poses.keys()), final)
      again = true
      adjusted = 0
    }
    // What a last fresh start left out gets one more chance, one photo at a time. That also helps when the fresh start itself went wrong.
    if (final && again && missing().length) {
      fs.mkdirSync(path.join(out, 'end'))
      const next = await extend(wanted, missing(), path.join(out, 'end'), signal)
      if (next) model = await trusted(next, path.join(out, 'end-sound'), wanted, new Set(model.poses.keys()), final)
    }
    if (final && !held) await bringBack(wanted, path.join(out, 'back'), signal)
    if (final && !held && missing().length) await secondLook(first, wanted, path.join(out, 'second'), signal)
    for (const name of missing()) missed.set(name, placedPartners(name, wanted).length)
    if (final && model.poses.size !== adjusted) await adjust(path.join(out, 'last'), signal)
    if (final && held && model.doubtful) { // the photos that did not fit are gone by now
      const { loose } = await away('judge', model.path, at('photos.db'), pairsIn(new Set(model.poses.keys()), wanted), new Set(), true, 'lands')
      model = { ...model, doubtful: loose.size < model.poses.size * 0.9 }
    }
    for (const part of fs.readdirSync(out)) if (!model.path.startsWith(path.join(out, part))) fs.rmSync(path.join(out, part), { recursive: true, force: true })
    // The model before this one may still be in use.
    for (let old = solves - 2; old > 0 && fs.existsSync(at(`model-${old}`)); old--) if (!model.path.startsWith(at(`model-${old}`) + path.sep)) fs.rmSync(at(`model-${old}`), { recursive: true, force: true })
    return { path: model.path, count: model.poses.size, total: ids.size - [...leaveOut].filter((name) => ids.has(name)).length, placed: [...model.poses.keys()], fresh, doubtful: !!model.doubtful }
  }

  // The photos of the front fit each other, and so do those of the back, so no solver sees when the two are tilted against each other.
  // This turns all photos until their matches meet, and then works out the points again from where the photos are now.
  async function straight(out, signal) {
    const [turned, whole] = ['turned', 'whole'].map((name) => path.join(out, name))
    fs.mkdirSync(whole, { recursive: true })
    await straighten(signal, model.path, at('photos.db'), turned)
    await colmap(signal, 'point_triangulator', '--database_path', at('photos.db'), '--image_path', photos, '--input_path', turned, '--output_path', whole,
      '--Mapper.tri_complete_max_reproj_error', '4', '--Mapper.tri_merge_max_reproj_error', '4')
    return { path: whole, poses: await away('readPoses', whole) }
  }

  const pairsIn = (names, wanted) => [...names].flatMap((a) => believed(a, wanted).filter(([b]) => a < b && names.has(b)).map(([b]) => pairId(a, b)))
  const placedPartners = (name, wanted) => believed(name, wanted).filter(([other]) => model?.poses.has(other))

  // Two parts of a room can be joined in the wrong place by a few weak matches, and everything added later would build on that.
  // So a model is tested against its matches, and only the part that hangs together stays. For the last model
  // of a scan the test is strict. Before that it is easier, as a mistake there does not last.
  async function trusted(next, to, wanted, known, final) {
    const { sound, loose } = await away('judge', next.path, at('photos.db'), pairsIn(new Set(next.poses.keys()), wanted), known, final, held ? 'lands' : null)
    // With this many misplaced photos something went wrong early on, and more may be wrong than the test can see.
    const doubtful = loose.size < next.poses.size * 0.9
    if (sound.size === next.poses.size) return { ...next, doubtful }
    await away('crop', next.path, sound, to)
    return { path: to, poses: await away('readPoses', to), doubtful }
  }

  // Places blocks of photos again that a place that looks the same had pulled away, this time without the matches that did it.
  async function bringBack(wanted, out, signal) {
    const pairs = [...wanted].flatMap((a) => believed(a, wanted).filter(([b]) => a < b).map(([b, rows]) => ({ id: pairId(a, b), a: place.get(a), b: place.get(b), rows })))
    const blocks = await away('astray', model.path, at('photos.db'), order, pairs, reach.near)
    if (!blocks.length) return
    const wrong = new Set(blocks.flatMap(({ photos }) => photos))
    for (const { photos: block, pulled } of blocks) {
      const there = new Set(pulled.flatMap((name) => [name, ...around(name, reach.near)]))
      // Photos beside the block that found no place were pulled both ways.
      const torn = [block[0], block.at(-1)].flatMap((name) => around(name, reach.near)).filter((name) => wanted.has(name) && !model.poses.has(name))
      for (const a of [...block, ...torn]) for (const b of partners(a).keys()) if (there.has(b) && Math.abs(place.get(a) - place.get(b)) > reach.near) refused.add(key(a, b))
    }
    fs.mkdirSync(out)
    const before = model
    const rest = new Set([...model.poses.keys()].filter((name) => !wrong.has(name)))
    await away('crop', model.path, rest, path.join(out, 'rest'))
    model = { ...model, path: path.join(out, 'rest'), poses: await away('readPoses', path.join(out, 'rest')) }
    const next = await extend(wanted, [...wanted].filter((name) => !rest.has(name)), out, signal)
    if (next) model = await trusted(next, path.join(out, 'sound'), wanted, rest, true)
    // Without the block there is a hole. That is better than showing it in the wrong place, but not when most is lost.
    if (model.poses.size < before.poses.size * 0.8) model = before
    else adjusted = 0
  }

  // The strict test also refuses photos that turned on the spot or looked along a plain wall, as few of their matches became
  // 3D points. For photos that still have no place at the end, a milder test decides: first on the place they had in the `first`
  // model, then on the one they get next to the photos that came back that way.
  async function secondLook(first, wanted, out, signal) {
    fs.mkdirSync(out)
    const missing = (names) => [...names].filter((name) => wanted.has(name) && !model.poses.has(name))
    const accept = async (whole, names, to) => {
      const { sound } = await away('judge', whole, at('photos.db'), pairsIn(new Set([...model.poses.keys(), ...names]), wanted), new Set(model.poses.keys()), true, 'flat')
      const good = names.filter((name) => sound.has(name))
      if (!good.length) return
      await away('crop', whole, new Set([...model.poses.keys(), ...good]), to)
      model = { ...model, path: to, poses: await away('readPoses', to) }
    }
    const lost = first ? missing(first.poses.keys()) : []
    const back = lost.length && similarity(first.poses, model.poses)
    if (back) {
      const [piece, whole] = ['piece', 'whole'].map((name) => path.join(out, `first-${name}`))
      await away('crop', first.path, new Set(lost), piece)
      await away('moveModel', piece, back)
      await away('graft', model.path, piece, new Set(), whole)
      await accept(whole, lost, path.join(out, 'found'))
    }
    const next = missing(wanted).length && await extend(wanted, missing(wanted), out, signal)
    if (next) await accept(next.path, missing(next.poses.keys()), path.join(out, 'placed'))
  }

  // Photos that were taken out of the scan leave the model too.
  async function drop(wanted, to) {
    if ([...model.poses.keys()].every((name) => wanted.has(name))) return
    await away('crop', model.path, wanted, to)
    model = { path: to, poses: await away('readPoses', to) }
  }

  // Places new photos into the model, on the processor. Only the part of the model around them is cut out and put back,
  // so this takes as long for the last photo of a scan as for the first. Photos that are already placed stay where they are.
  // Returns the larger model, or nothing when none of these photos have a partner in it.
  async function extend(wanted, hopeful, out, signal) {
    const placed = (name) => placedPartners(name, wanted)
    const near = new Set(hopeful.flatMap((name) => placed(name).map(([other]) => other)))
    if (!near.size) return null
    for (const name of [...near]) for (const [other] of placed(name).sort((x, y) => y[1] - x[1]).slice(0, 3)) near.add(other)
    const use = new Set([...near, ...hopeful])
    const given = await away('crop', model.path, near, path.join(out, 'piece'))
    await prepareMap(use, hopeful, signal)
    // A lens that many photos were placed with is known well by now.
    const count = new Map()
    for (const name of model.poses.keys()) count.set(lensOf.get(name), (count.get(lensOf.get(name)) ?? 0) + 1)
    const known = [...new Set([...(held ? sure.keys() : []), ...[...count].filter(([, n]) => n >= FEW).map(([camera]) => camera)])]
    const piece = path.join(out, 'extended')
    fs.mkdirSync(piece)
    await colmap(signal, 'mapper', '--database_path', at('map.db'), '--image_path', photos, '--input_path', path.join(out, 'piece'), '--output_path', piece,
      '--Mapper.image_list_path', list('wanted.txt', [...use]), ...(known.length ? ['--Mapper.constant_camera_list_path', list('lenses.txt', known)] : []), ...EXTEND, ...(held ? EXTEND_HELD : [])).catch((err) => { if (signal.aborted) throw err })
    if (!fs.existsSync(path.join(piece, 'images.bin'))) return null
    const whole = path.join(out, 'whole')
    await away('graft', model.path, piece, given, whole)
    return { path: whole, poses: await away('readPoses', whole) }
  }

  // The mapper's own database. It only needs the pairs that touch a waiting photo, plus one for every photo
  // that is already placed, because COLMAP forgets photos without any. That keeps this quick however long the scan is.
  async function prepareMap(wanted, waiting, signal) {
    if (!fs.existsSync(at('map.db'))) {
      await colmap(signal, 'database_creator', '--database_path', at('map-new.db'))
      fs.renameSync(at('map-new.db'), at('map.db'))
    }
    const pairs = new Set()
    const linked = new Set()
    const use = (a, b) => { pairs.add(pairId(a, b)); linked.add(a).add(b) }
    for (const a of waiting) for (const [b] of believed(a, wanted)) use(a, b)
    for (const a of wanted) {
      if (linked.has(a)) continue
      const best = [...partners(a)].filter(([b]) => wanted.has(b)).sort((x, y) => y[1] - x[1])[0]
      if (best) use(a, best[0])
    }
    await away('copyPairs', at('photos.db'), at('map.db'), [...ids.values()], pairs)
  }

  // Works out all cameras from nothing. Spirula does it on the graphics card, several times faster than COLMAP.
  async function start(wanted, out, signal) {
    fs.mkdirSync(out)
    const pairs = [...wanted].flatMap((a) => believed(a, wanted).filter(([b]) => a < b).map(([b]) => pairId(a, b)))
    await away('exportForSpirula', at('photos.db'), at('spirula'), wanted, pairs)
    await spirula(signal, ['sfm', 'map', at('spirula', 'matches.bin'), at('spirula', 'features'), '-o', out, '--images', photos,
      // Small groups of photos first, which are then joined. One long chain of photos can go wrong half way without noticing.
      '--mapper', 'bottom-up', '--bup-atom-size', held ? '48' : '96', ...(held ? ['--max-error', '2'] : []),
      ...(held && sure.size === 1 && lenses.size === 1 ? ['--focal', String([...sure.values()][0]), '--exact-intrinsics', '--no-refine-extra-params', '--no-final-extra-params'] : []), '--no-orient', '--no-final-principal-point', '--no-compact-unused-features']).catch((err) => { if (signal.aborted) throw err })
    const found = largest(out)
    if (!found) return null
    await away('renumber', found, ids)
    const coloured = path.join(out, 'coloured')
    fs.mkdirSync(coloured)
    await colmap(signal, 'color_extractor', '--image_path', photos, '--input_path', found, '--output_path', coloured)
    return { path: coloured, poses: await away('readPoses', coloured) }
  }

  // Adjusts all cameras and points together, on the graphics card.
  async function adjust(out, signal) {
    fs.mkdirSync(out)
    // This cannot hold one lens and adjust another, so the others stay as the mapper left them.
    if (held) await colmap(signal, 'bundle_adjuster', '--input_path', model.path, '--output_path', out, ...(sure.size ? ['--BundleAdjustment.refine_focal_length', '0', '--BundleAdjustment.refine_extra_params', '0'] : []))
    else await spirula(signal, ['sfm', 'ba', model.path, out])
    model = { ...await settle({ path: out, poses: await away('readPoses', out) }), doubtful: model.doubtful }
    adjusted = model.poses.size
  }

  // Solvers shift, turn and scale the whole world a little. This puts it back, so what was built on the last model still fits.
  async function settle(next) {
    const back = model && similarity(next.poses, model.poses)
    if (!back) return next
    await away('moveModel', next.path, back)
    return { path: next.path, poses: await away('readPoses', next.path) }
  }

  return { add, solve }
}

// The thin sides of something in the hand join its front to its back. Photos of them are seldom picked as look-alikes, least of all
// when it was held the other way up. With too few of them compared, front and back tilt apart and the thing is there twice.
// Once photos have a place, it is known which ones show the same side. The ones with the fewest partners in common come first.
export function sameSide(poses, [x, y, z], { place, partners, compared }) {
  const looks = [...poses].map(([name, { center }]) => {
    const from = [center[0] - x, center[1] - y, center[2] - z]
    return { name, from: from.map((v) => v / Math.hypot(...from)) }
  })
  return looks.flatMap(({ name, from }) => {
    const others = looks.map((other) => ({ name: other.name, near: from.reduce((sum, v, i) => sum + v * other.from[i], 0) }))
      .filter((other) => other.near > SAME_SIDE && Math.abs(place.get(name) - place.get(other.name)) > HELD.near && !compared(name, other.name))
    for (const other of others) other.common = [...partners(name).keys()].filter((middle) => partners(middle).has(other.name)).length
    const picked = []
    for (const other of others.sort((a, b) => a.common - b.common || b.near - a.near)) {
      if (picked.length < SIDES && picked.every((one) => Math.abs(place.get(one) - place.get(other.name)) >= APART)) picked.push(other.name)
    }
    return picked.map((other) => [name, other])
  })
}

// Photos that do not hang together end up in several models. Spirula puts the one with the most points first,
// not the one with the most photos. When it could not place anything it writes a model without photos.
export function largest(out) {
  const size = (model) => {
    const file = fs.openSync(path.join(model, 'images.bin'))
    const b = Buffer.alloc(8)
    fs.readSync(file, b)
    fs.closeSync(file)
    return Number(b.readBigUInt64LE(0))
  }
  return fs.readdirSync(out).map((name) => path.join(out, name)).filter((model) => fs.existsSync(path.join(model, 'images.bin')) && size(model)).sort((a, b) => size(b) - size(a))[0]
}

// Waits for both even when one fails, so no program is left running.
async function both(...jobs) {
  await Promise.allSettled(jobs)
  return Promise.all(jobs)
}
