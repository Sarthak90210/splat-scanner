import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { astray, crop, graft, judge } from './graft.js'
import { moveModel, readPoses, renumber } from './model.js'
import { exportForSpirula } from './spirula-map.js'

// Big models take up to seconds to read and write, and the app's window would freeze meanwhile. So that happens in a thread of its own.
const jobs = { astray, copyPairs, crop, exportForSpirula, graft, judge, moveModel, readPoses, renumber }

export const away = (job, ...args) => new Promise((resolve, reject) => {
  new Worker(new URL(import.meta.url), { workerData: { job, args } }).once('message', resolve).once('error', reject)
})

if (!isMainThread && jobs[workerData?.job]) parentPort.postMessage(jobs[workerData.job](...workerData.args))

// Gives the mapper's own database the photos it does not have yet, and these pairs instead of the ones it had.
function copyPairs(from, to, ids, pairs) {
  const db = new DatabaseSync(to, { timeout: 30000 })
  db.exec(`ATTACH '${from.replaceAll("'", "''")}' AS full; PRAGMA synchronous = OFF; BEGIN; DELETE FROM main.two_view_geometries`)
  const have = new Set(db.prepare('SELECT image_id id FROM main.images').all().map((r) => r.id))
  const images = ids.filter((id) => !have.has(id))
  const copy = (table, where, values) => { const run = db.prepare(`INSERT OR IGNORE INTO main.${table} SELECT * FROM full.${table} WHERE ${where}`); for (const v of values) run.run(v) }
  for (const table of ['cameras', 'rigs', 'rig_sensors']) copy(table, '?', [1])
  copy('frames', 'frame_id = (SELECT frame_id FROM full.frame_data WHERE data_id = ?)', images)
  for (const [table, column] of [['frame_data', 'data_id'], ['images', 'image_id'], ['keypoints', 'image_id']]) copy(table, `${column} = ?`, images)
  copy('two_view_geometries', 'pair_id = ?', pairs)
  db.exec('COMMIT')
  db.close()
}
