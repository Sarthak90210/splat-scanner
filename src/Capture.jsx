import { useEffect, useRef, useState } from 'react'
import { deliver, post, stayAwake } from './api.js'
import { createCoverage } from './coverage/coverage.js'
import {
  cameraDirection, difference, EXTRA, judge, mean, median, MODES, passDone, SECTORS, sectorOf, sharedView, sharpnessOf, SMALL, tiltOk, toGray, turnBetween, turnFor,
} from './guide.js'
import { Bolt, Mesh } from './icons.jsx'
import { photo } from './Photos.jsx'
import { looseEnd, Plan, usePlan } from './Plan.jsx'

const LOOSE = 6 // photos in a row that did not connect before the phone says so
const SIZE = { width: { ideal: 1920 }, height: { ideal: 1440 } }
const BACK = { ...SIZE, facingMode: { ideal: 'environment' } }

const openCamera = (video) => navigator.mediaDevices.getUserMedia({ audio: false, video }).catch((err) => {
  throw err.name === 'NotAllowedError' ? new Error('Camera access is off. Reload this page and allow the camera.') : err
})

// Asks for the camera and motion sensors, then calls `open` to get the scan the photos belong to.
export async function startCapture(open) {
  // iPhone only shows the motion prompt straight after a tap, so this comes first.
  const motion = (await window.DeviceOrientationEvent?.requestPermission?.().catch(() => 'denied')) !== 'denied'
  const stream = await openCamera(BACK)
  try {
    // The ultra-wide camera, on phones that have one. In a room it sees far more at once.
    const wide = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'videoinput' && /ultra.?wide/i.test(d.label))?.deviceId
    return { first: stream, wide, motion, scan: await open() }
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop())
    throw err
  }
}

export default function Capture({ first, wide, motion, adding, scan, latest = scan, minFrames, offline, onDone }) {
  const { settings } = latest // can change from the laptop at any moment
  const { mode } = scan.settings
  const laps = MODES[mode].passes
  const passes = [...laps, EXTRA]
  const firstPass = adding ? laps.length : 0
  const video = useRef(null)
  const live = useRef({ queue: [], filled: new Set(), pass: firstPass, uploading: false, encoding: false, total: scan.frames, inPass: 0, further: false }).current
  live.settings = settings
  // Pauses once the photos aimed for are in. The user can go on.
  const isFull = () => !live.further && !adding && live.total >= live.settings.goal
  const [stream, setStream] = useState(first)
  const [lens, setLens] = useState('main')
  const [ui, setUi] = useState({ frames: scan.frames, filled: 0, pass: firstPass, sector: null, hint: null, sending: 0, flash: 0, lost: false })
  const [started, setStarted] = useState(false)
  const [flash, setFlash] = useState(null) // null when this camera has no light the page can use
  const [finishing, setFinishing] = useState(false)
  const [error, setError] = useState(null)
  const show = (changes) => setUi((old) => ({ ...old, ...changes }))

  useEffect(() => {
    video.current.srcObject = stream
    video.current.play()
    // When the phone was locked, its camera can come back frozen. Then it is opened again.
    let check
    const back = () => {
      clearTimeout(check)
      if (!document.hidden) check = setTimeout(() => {
        const [track] = stream.getVideoTracks()
        if (track.readyState !== 'ended' && !track.muted) return video.current.play()
        track.stop()
        openCamera(cameraFor(lens)).then(setStream, (err) => setError(err.message))
      }, 1000)
    }
    document.addEventListener('visibilitychange', back)
    return () => { clearTimeout(check); document.removeEventListener('visibilitychange', back); stream.getTracks().forEach((t) => t.stop()) }
  }, [stream])

  useEffect(stayAwake, [])

  useEffect(() => {
    if (!motion) return
    const onTurn = (e) => { if (e.alpha != null) live.direction = cameraDirection(e.alpha, e.beta, e.gamma) }
    const onMove = (e) => {
      const r = e.rotationRate
      if (r?.alpha != null) live.turnSpeed = Math.hypot(r.alpha, r.beta, r.gamma)
    }
    addEventListener('deviceorientation', onTurn)
    addEventListener('devicemotion', onMove)
    return () => { removeEventListener('deviceorientation', onTurn); removeEventListener('devicemotion', onMove) }
  }, [motion, live])

  useEffect(() => {
    if (!started || finishing) return
    const small = pixelReader(SMALL.width, SMALL.height)
    const crop = pixelReader(256, 256)
    const recent = []
    let lastDir = null
    let lostFor = 0
    let lastTime = performance.now()

    const tick = () => {
      const v = video.current
      if (!v?.videoWidth || live.encoding || document.hidden) return
      const [w, h] = [v.videoWidth, v.videoHeight]
      const gray = small(v, 0, 0, w, h)
      // Blur only shows at full resolution, so sharpness uses an unscaled centre crop.
      const sharpness = sharpnessOf(crop(v, (w - 256) / 2, (h - 256) / 2, 256, 256), 256)
      recent.push(sharpness)
      if (recent.length > 125) recent.shift() // ten seconds, so a shaky moment can't become the norm
      const pass = passes[live.pass]
      const dir = mode === 'held' ? null : live.direction // the phone stays still, so its direction says nothing
      const tilted = !dir || tiltOk(pass, dir.pitch, live.basePitch)
      const verdict = judge({
        mode, brightness: mean(gray), sharpness, usualSharpness: median(recent), turnSpeed: live.turnSpeed ?? 0,
        change: difference(gray, live.lastGray), sinceLast: performance.now() - lastTime, gap: 1000 / live.settings.pace, minTurn: turnFor(live.settings.goal, laps.length),
        turned: mode === 'object' && dir && !pass.extra ? (lastDir ? turnBetween(dir, lastDir) : Infinity) : null,
        // In the hand, the room behind stays still and says nothing. Between laps, the phone has to leave the last view.
        shared: live.lastGray && mode !== 'held' && tilted ? sharedView(live.lastGray, gray) : null, known: live.cover?.known(), lost: lostFor > 0,
        queued: live.queue.length, sizeOk: !live.w || (live.w === w && live.h === h),
      })
      lostFor = verdict.lost ? lostFor + 1 : 0
      const lost = lostFor > 3 // a quarter of a second, so one bad frame doesn't count
      show({ lost, hint: verdict.lost && !lost ? null : verdict.hint ?? (tilted ? null : pass.fix), sector: dir ? sectorOf(dir.heading) : null })
      if (!verdict.take || !tilted || isFull()) return

      live.cover?.photo()
      live.lastGray = gray
      lastDir = dir
      lastTime = performance.now()
      live.w = w
      live.h = h
      live.encoding = true
      live.canvas ??= document.createElement('canvas')
      const { canvas } = live
      canvas.width = w
      canvas.height = h
      canvas.getContext('2d').drawImage(v, 0, 0)
      canvas.toBlob((blob) => {
        live.queue.push({ blob, w, h, lens })
        URL.revokeObjectURL(live.lastPhoto)
        live.lastPhoto = URL.createObjectURL(blob)
        live.encoding = false
        live.total++
        live.inPass++
        if (dir && !pass.extra) {
          live.filled.add(sectorOf(dir.heading))
          if (live.pass === 0) live.pitches = [...(live.pitches ?? []), dir.pitch]
        }
        // With no direction to go by, the ring counts the photos of this lap instead.
        if (mode === 'held' && !pass.extra) live.filled.add(Math.min(SECTORS, Math.ceil(((live.inPass * laps.length) / live.settings.goal) * SECTORS)) - 1)
        show({ filled: live.filled.size, sending: live.queue.length, flash: live.total })
        upload()
      }, 'image/jpeg', 0.92)
    }
    const timer = setInterval(tick, 80)
    return () => clearInterval(timer)
  }, [started, finishing, stream])

  // Each call replaces every earlier setting, so it always sends the full set.
  const setCamera = ({ torch = flash, lockColour = started }) => {
    const track = stream.getVideoTracks()[0]
    const can = track.getCapabilities?.() ?? {}
    const extra = {}
    if (can.torch) extra.torch = Boolean(torch)
    // Otherwise the phone shifts its white balance as you walk, and the map averages the colours.
    if (lockColour && can.whiteBalanceMode?.includes('manual')) extra.whiteBalanceMode = 'manual'
    return track.applyConstraints({ ...SIZE, advanced: [extra] })
  }

  const cameraFor = (lens) => (lens === 'wide' ? { ...SIZE, deviceId: { exact: wide } } : BACK)
  const switchLens = async () => {
    const next = lens === 'main' ? 'wide' : 'main'
    stream.getTracks().forEach((t) => t.stop()) // iPhone opens only one camera at a time
    try {
      const opened = await openCamera(cameraFor(next))
      Object.assign(live, { lastGray: null, w: null, h: null }) // the same view looks different through it
      setFlash(null)
      setLens(next)
      setStream(opened)
    } catch (err) { setError(err.message) }
  }


  useEffect(() => { if (started) setCamera({}).catch(() => {}) }, [stream]) // a camera that was just opened needs it again

  const toggleFlash = () => setCamera({ torch: !flash }).then(() => setFlash(!flash), () => setFlash(null))

  const start = async () => {
    await setCamera({ lockColour: true }).catch(() => {})
    setStarted(true)
  }

  async function upload() {
    if (live.uploading) return
    live.uploading = true
    while (live.queue.length) {
      try {
        const { blob, w, h, lens } = live.queue[0]
        const { frames } = await deliver(`frame?id=${scan.id}&w=${w}&h=${h}&lens=${lens}`, blob, (err) => setError(err.message))
        live.queue.shift()
        show({ frames, sending: live.queue.length })
        setError(null)
      } catch (err) { setError(err.message); live.queue.length = 0 }
    }
    live.uploading = false
  }

  const nextPass = () => {
    if (live.pass === 0 && live.pitches) live.basePitch = median(live.pitches)
    live.pass++
    live.filled = new Set()
    live.inPass = 0
    live.lastGray = null // the next lap starts from a new view
    show({ pass: live.pass, filled: 0 })
  }

  const takeMore = () => {
    live.further = true
    if (lastLap && lapDone) nextPass()
    else show({ hint: null })
  }

  const finish = async (build) => {
    setFinishing(true)
    while (live.encoding || live.queue.length) await new Promise((r) => setTimeout(r, 200))
    try {
      if (build) await post(`build?id=${scan.id}`).catch((err) => { if (err.status !== 409) throw err }) // the laptop may have started it already
      onDone()
    } catch (err) {
      setError(err.message)
      setFinishing(false)
    }
  }

  const plan = usePlan(latest)
  const pass = passes[ui.pass]
  const lapDone = passDone(live.filled)
  const lastLap = ui.pass === laps.length - 1
  const enough = ui.frames >= minFrames
  const full = isFull()
  // The laptop knows for certain which photos connect, a little later than the phone can guess it.
  const gap = plan && !ui.lost && looseEnd(plan).loose >= LOOSE && looseEnd(plan)
  const message = gap ? `The last ${gap.loose} photos did not connect. Go back to this view` : full ? `All ${live.total} photos are in. Keep going if a part is missing` : lapDone ? 'Lap complete' : offline ? 'Lost the laptop. Check the Wi-Fi' : ui.hint

  return (
    <main className="capture">
      <video ref={video} playsInline muted autoPlay onPlaying={() => {
        if (flash == null && stream.getVideoTracks()[0].getCapabilities?.().torch) setFlash(false)
      }} />
      {settings.overlay && <Coverage video={video} live={live} />}
      {ui.lost && !full && <img className="ghost" src={live.lastPhoto} alt="The last photo, to line up with" />}
      {gap && <img className="ghost" src={photo(scan, gap.last)} alt="The last photo that connected, to line up with" />}
      <div key={ui.flash} className={ui.flash ? 'flash' : ''} />
      <header>
        <nav>
          <button onClick={() => finish(false)} disabled={finishing}>Done for now</button>
          {wide && <button className="round" onClick={switchLens} aria-label={lens === 'wide' ? 'Use the normal lens' : 'Use the ultra-wide lens'}>{lens === 'wide' ? '0.5×' : '1×'}</button>}
          {flash != null && <button className="round" aria-pressed={flash} onClick={toggleFlash} aria-label="Flash"><Bolt off={!flash} /></button>}
          <button className="round" aria-pressed={settings.overlay} onClick={() => post(`settings?id=${scan.id}`, { overlay: !settings.overlay }).then(() => setError(null), (err) => setError(err.message))} aria-label="Show what is covered"><Mesh off={!settings.overlay} /></button>
        </nav>
        <h1>{pass.title}{!pass.extra && <small>Lap {ui.pass + 1} of {laps.length}</small>}</h1>
        {!started && <p>{pass.text}</p>}
        {!started && settings.overlay && <p>The mesh fills in as photos cover a place. Blue parts have enough.</p>}
        {plan?.spots.length > 2 && <Plan plan={plan} />}
      </header>
      {flash && !started && <p className="hint">Flash suits matte things. On shiny ones it leaves moving glare. Keep it on for the whole scan.</p>}
      {error
        ? <p className="hint warn" role="alert">{error}</p>
        : message && <p className={`hint ${!gap && (lapDone || full) ? 'good' : 'warn'}`} aria-live="polite">{message}</p>}
      {!started ? (
        <footer>
          <button className="primary" onClick={start}>{MODES[mode].aim}</button>
        </footer>
      ) : <footer>
        <Ring filled={live.filled} sector={ui.sector} label={ui.frames} />
        <div className="actions">
          {full
            ? <button onClick={takeMore} disabled={finishing}>Keep going</button>
            : ui.lost ? <button onClick={() => { live.lastGray = null }} disabled={finishing}>Carry on from here</button>
            : !pass.extra && (
              <button className={lapDone && !lastLap ? 'primary' : ''} onClick={nextPass} disabled={finishing}>
                {lastLap ? 'Take extra photos' : lapDone ? 'Next lap' : 'Skip to next lap'}
              </button>
            )}
          <button className={lastLap || pass.extra || full ? 'primary' : ''} onClick={() => finish(true)} disabled={!enough || finishing}>
            {finishing ? `Sending ${ui.sending} photos` : enough ? 'Build the map' : `${minFrames - ui.frames} more photos needed`}
          </button>
        </div>
      </footer>}
    </main>
  )
}

// A mesh that sits on the things in the picture and shows how well the photos cover each part.
function Coverage({ video, live }) {
  const canvas = useRef(null)
  useEffect(() => {
    const cover = live.cover = createCoverage()
    const ctx = canvas.current.getContext('2d')
    let next
    const draw = () => {
      next = requestAnimationFrame(draw)
      const v = video.current
      if (!v?.videoWidth || document.hidden || v.currentTime === live.drawn) return
      live.drawn = v.currentTime
      const [w, h] = [Math.round(v.videoWidth / 2), Math.round(v.videoHeight / 2)]
      if (canvas.current.width !== w || canvas.current.height !== h) Object.assign(canvas.current, { width: w, height: h })
      cover.frame(v)
      cover.draw(ctx, w, h)
    }
    draw()
    return () => { cancelAnimationFrame(next); cover.close(); live.cover = null }
  }, [])
  return <canvas ref={canvas} className="coverage" aria-hidden="true" />
}

function Ring({ filled, sector, label }) {
  const step = 360 / SECTORS
  const point = (deg, r) => [50 + r * Math.sin((deg * Math.PI) / 180), 50 - r * Math.cos((deg * Math.PI) / 180)]
  return (
    <svg className="ring" viewBox="0 0 100 100" role="img" aria-label={`${label} photos, ${filled.size} of ${SECTORS} directions covered`}>
      {Array.from({ length: SECTORS }, (_, i) => {
        const [x1, y1] = point(i * step + 2, 42)
        const [x2, y2] = point((i + 1) * step - 2, 42)
        return <path key={i} d={`M${x1} ${y1}A42 42 0 0 1 ${x2} ${y2}`} className={`${filled.has(i) ? 'on' : ''} ${sector === i ? 'here' : ''}`} />
      })}
      <text x="50" y="52">{label}</text>
      <text x="50" y="68" className="unit">photos</text>
    </svg>
  )
}

function pixelReader(width, height) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  return (source, x, y, w, h) => {
    ctx.drawImage(source, x, y, w, h, 0, 0, width, height)
    return toGray(ctx.getImageData(0, 0, width, height).data)
  }
}
