// How a scan is doing, for the pages and for the taskbar.

const STAGES = {
  queued: 'Waiting for its turn',
  catchup: 'Working through the photos',
  cameras: 'Working out where each photo was taken',
  alone: 'Cutting out the object',
  training: 'Building the map',
  solid: 'Making the solid 3D model',
}
export const isBuilding = (scan) => scan.stage in STAGES

// How finished a scan looks. Photos count for a little, so it already takes shape while you walk around.
export function progressOf(scan) {
  const scanned = 0.3 * Math.min(1, scan.frames / scan.settings.goal)
  if (isBuilding(scan)) return scan.stage === 'queued' ? scanned : scanned + (1 - scanned) * (scan.share ?? 0)
  return scan.map ? 1 : scanned
}

export const count = (n, thing = 'photo') => `${n.toLocaleString('en')} ${thing}${n === 1 ? '' : 's'}`

export function timeLeft(scan) {
  if (scan.left == null) return ''
  const minutes = Math.round(scan.left / 60)
  if (minutes < 1) return scan.left > 5 ? 'Less than a minute left' : 'Almost done'
  return minutes < 90 ? `About ${count(minutes, 'minute')} left` : `About ${count(Math.round(minutes / 60), 'hour')} left`
}

// One line on how a scan is doing.
export function describe(scan) {
  if (scan.stage === 'queued') return scan.turn > 1 ? `Number ${scan.turn} in line to be built` : 'Next to be built'
  if (isBuilding(scan)) return timeLeft(scan) || STAGES[scan.stage]
  if (scan.stage === 'error') return 'The build failed'
  if (scan.live) return `Photos are coming in, ${scan.frames.toLocaleString('en')} so far`
  if (!scan.frames) return 'No photos yet'
  if (scan.stage === 'capture') return scan.map ? `${count(scan.frames)}, new ones not in the map yet` : `${count(scan.frames)}, not built yet`
  return count(scan.frames)
}

export const doing = (scan) => STAGES[scan.stage]
