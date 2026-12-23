import { deliver, stayAwake } from './api.js'
import { focalLength } from './exif.js'
import { sharpnessOf, toGray } from './guide.js'

const LONGEST = 1920
const PER_SECOND = 3 // photos taken from a video
export const HEIC = /\.hei[cf]$/i // photos only Apple devices open
const TRIES = 3 // frames looked at for each of them, to skip blurred ones

// Adds photos and videos from this device to a scan, oldest first. Files it can't open are skipped and named at the end.
export async function importFiles(scan, files, onProgress) {
  const sorted = [...files].sort((a, b) => a.lastModified - b.lastModified || a.name.localeCompare(b.name, 'en', { numeric: true }))
  const canvas = document.createElement('canvas')
  let done = 0
  const refused = (err) => { throw err }
  const send = async (source, width, height, lens) => {
    const scale = Math.min(1, LONGEST / Math.max(width, height))
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height)
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92))
    await deliver(`frame?id=${scan.id}&w=${canvas.width}&h=${canvas.height}&lens=${encodeURIComponent(lens)}`, jpeg, refused)
    onProgress(++done)
  }
  const failed = []
  const sleep = stayAwake()
  try {
    await deliver(`resume?id=${scan.id}`, undefined, refused)
    for (const file of sorted) {
      if (file.type.startsWith('video/')) {
        const video = await openVideo(file)
        if (video) await framesOf(video, () => send(video, video.videoWidth, video.videoHeight, `video ${video.videoWidth}`))
        else failed.push(file.name)
      } else {
        const bitmap = await createImageBitmap(file).catch(() => null)
        if (bitmap) await send(bitmap, bitmap.width, bitmap.height, `import ${await focalLength(file)}`)
        else failed.push(file.name)
        bitmap?.close()
      }
    }
  } finally { sleep() }
  if (failed.length) throw new Error(`${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ` and ${failed.length - 3} more` : ''} could not be opened.${failed.some((name) => HEIC.test(name)) ? ' Add HEIC photos on the iPhone, which can open them.' : ''}`)
}

// Null when this device can't play it.
function openVideo(file) {
  const video = document.createElement('video')
  Object.assign(video, { muted: true, playsInline: true, preload: 'auto', src: URL.createObjectURL(file) })
  return new Promise((resolve) => {
    video.addEventListener('loadeddata', () => { video.pause(); resolve(video) }, { once: true })
    video.addEventListener('error', () => resolve(null), { once: true })
    video.play().catch(() => {}) // Safari may load nothing until it plays
  })
}

async function framesOf(video, take) {
  const crop = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const seek = (time) => new Promise((resolve) => { video.addEventListener('seeked', resolve, { once: true }); video.currentTime = time })
  for (let slot = 0; slot < video.duration * PER_SECOND; slot++) {
    let best = { sharpness: -1 }
    for (let i = 0; i < TRIES; i++) {
      const time = Math.min(video.duration - 0.05, (slot + i / TRIES) / PER_SECOND)
      await seek(time)
      crop.drawImage(video, (video.videoWidth - 256) / 2, (video.videoHeight - 256) / 2, 256, 256, 0, 0, 256, 256)
      const sharpness = sharpnessOf(toGray(crop.getImageData(0, 0, 256, 256).data), 256)
      if (sharpness > best.sharpness) best = { sharpness, time }
    }
    if (video.currentTime !== best.time) await seek(best.time)
    await take()
  }
  URL.revokeObjectURL(video.src)
}
