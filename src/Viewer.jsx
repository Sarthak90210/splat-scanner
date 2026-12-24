import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { onPhone } from './api.js'
import Crop from './Crop.jsx'
import Firm from './Firm.jsx'
import { Film, Home, Picture, Ruler, Part, Solid, Turn, Walk, Whole } from './icons.jsx'
import Measure from './Measure.jsx'
import { smoothWalk } from './walk.js'

// Splats drawn at once. A map with fewer is always drawn whole: simplifying it takes seconds, looks bad and is hardly faster.
const MOST = onPhone ? 1.5e6 : 4e6 // Safari closes a page that takes more memory

const KEYS = { KeyW: [0, 0, -1], KeyS: [0, 0, 1], KeyA: [-1, 0, 0], KeyD: [1, 0, 0], KeyE: [0, 1, 0], KeyQ: [0, -1, 0] }

// Safari records MP4, and Chrome does where it can. Undefined when the browser can't record at all.
const VIDEO = globalThis.MediaRecorder && HTMLCanvasElement.prototype.captureStream && ['video/mp4;codecs=avc1.640033', 'video/mp4', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t))

// While photos come in, the start shifts a hair with every preview. Only a real change is worth moving the camera for.
function moved(a, b) {
  const size = Math.hypot(...a.position.map((v, i) => v - a.target[i]))
  return Math.hypot(...a.position.map((v, i) => v - b.position[i])) > size / 10 || a.up.reduce((sum, v, i) => sum + v * b.up[i], 0) < 0.97
}

// Stands in front of what was kept, on the side where the map starts, far enough to fit it on this screen.
function facing({ position, up }, [x, y, z, radius]) {
  const away = position.map((v, i) => v - [x, y, z][i])
  const back = (radius * 2.2) / Math.min(1, innerWidth / innerHeight) / (Math.hypot(...away) || 1)
  return { position: away.map((v, i) => [x, y, z][i] + v * back), target: [x, y, z], up }
}

export default function Viewer({ src, view, name, walk, glb, scale, onScale, crop, whole, onCrop }) {
  const [tool, setTool] = useState(null) // 'measure' or 'crop'
  const all = tool === 'crop' && Boolean(crop) // the whole map is needed to choose again
  return <Stage {...{ name, walk, glb, scale, onScale, crop, onCrop, tool, setTool }} src={all ? whole : src} view={crop && !all ? facing(view, crop) : view} />
}

function Stage({ src, view: newest, name, walk, glb, scale, onScale, crop, onCrop, tool, setTool }) {
  const host = useRef(null)
  const three = useRef(null)
  const [stage, setStage] = useState(null) // the same as three.current, for the tools on top
  const [error, setError] = useState(null)
  const [turning, setTurning] = useState(false)
  const [firm, setFirm] = useState(false) // shows the solid model instead of the splats
  const [ride, setRide] = useState(null) // 'watch' or 'film' while the camera follows the walk
  const kept = useRef(newest)
  if (moved(kept.current, newest)) kept.current = newest
  const view = kept.current

  // One canvas per scan. Previews swap the splat inside it, so the camera stays where you left it.
  useEffect(() => {
    const renderer = new THREE.WebGLRenderer({ antialias: false })
    const scene = new THREE.Scene()
    const start = { position: new THREE.Vector3(...view.position), target: new THREE.Vector3(...view.target) }
    const distance = start.position.distanceTo(start.target)
    const camera = new THREE.PerspectiveCamera(60, 1, distance / 100, distance * 1000)
    camera.up.set(...view.up)
    let due = true // something new to draw
    const wake = () => { due = true }
    // lodRaycast 0: taps find what is drawn, not a coarse copy. onDirty: more detail or a better order is ready, which can take a while on a busy laptop.
    const spark = new SparkRenderer({ renderer, lodRaycast: 0, lodSplatCount: MOST, onDirty: wake })
    scene.add(spark)
    host.current.append(renderer.domElement)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.zoomToCursor = true

    let glide = null // where the camera is on its way to
    const goTo = (position, target) => { glide = { from: [camera.position.clone(), controls.target.clone()], to: [position, target], since: performance.now() }; wake() }
    const reset = () => goTo(start.position, start.target)
    camera.position.copy(start.position)
    controls.target.copy(start.target)
    controls.addEventListener('change', wake) // it leaves out the last bit of gliding, too small to see
    controls.addEventListener('start', () => { glide = null; three.current.stop?.() })

    const held = new Set()
    const typing = (e) => e.target.tagName === 'INPUT' || e.ctrlKey || document.querySelector('dialog[open]')
    const down = (e) => { if (KEYS[e.code] && !typing(e)) { held.add(e.code); wake() } }
    const up = (e) => held.delete(e.code)
    const letGo = () => held.clear()
    addEventListener('keydown', down)
    addEventListener('keyup', up)
    addEventListener('blur', letGo)

    // Tap twice on something to turn around it from then on. Without this, a room only turns around its middle.
    const finder = new THREE.Raycaster()
    const pick = (e) => {
      const box = renderer.domElement.getBoundingClientRect()
      finder.setFromCamera(new THREE.Vector2(((e.clientX - box.left) / box.width) * 2 - 1, 1 - ((e.clientY - box.top) / box.height) * 2), camera)
      return three.current.mesh && finder.intersectObject(three.current.mesh)[0]?.point
    }
    const lookAt = (e) => {
      const point = !three.current.tapping && pick(e) // a tool wants the taps for itself
      if (point) turnAround(point)
    }
    const turnAround = (point) => goTo(camera.position.clone().sub(point).multiplyScalar(0.7).add(point), point)
    renderer.domElement.addEventListener('dblclick', lookAt)

    const resize = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5))
      renderer.setSize(width, height)
      camera.aspect = width / height
      camera.updateProjectionMatrix()
      wake()
    })
    resize.observe(host.current)

    let last = 0
    renderer.setAnimationLoop((now) => {
      const passed = Math.min(0.1, (now - last) / 1000)
      last = now
      if (glide) {
        const t = Math.min(1, (now - glide.since) / 500)
        const eased = 1 - (1 - t) ** 3
        camera.position.lerpVectors(glide.from[0], glide.to[0], eased)
        controls.target.lerpVectors(glide.from[1], glide.to[1], eased)
        if (t === 1) glide = null
      }
      const { riding } = three.current
      if (riding) {
        const t = Math.min(1, (now - (riding.since ??= now)) / 1000 / riding.path.seconds)
        const [x, y, z, ...ahead] = riding.path.at(t)
        camera.position.set(x, y, z)
        controls.target.set(...ahead).multiplyScalar(distance / 2).add(camera.position)
        wake()
        if (t === 1) three.current.stop()
      }
      if (held.size) {
        const move = new THREE.Vector3()
        for (const key of held) move.add(new THREE.Vector3(...KEYS[key]))
        move.applyQuaternion(camera.quaternion).multiplyScalar(distance * 0.6 * passed)
        camera.position.add(move)
        controls.target.add(move)
      }
      controls.dampingFactor = 1 - 0.9 ** (passed * 60) // the glide takes as long on a slow screen as on a fast one
      controls.update()
      if (due) {
        due = false
        renderer.render(scene, camera)
        three.current.overlay?.(camera)
      }
    })
    three.current = { scene, wake, reset, controls, pick, turnAround, distance, mesh: null, canvas: renderer.domElement, picture: () => { renderer.render(scene, camera); return new Promise((resolve) => renderer.domElement.toBlob(resolve, 'image/png')) } }
    setStage(three.current)
    return () => {
      setStage(null)
      renderer.setAnimationLoop(null)
      resize.disconnect()
      controls.dispose()
      removeEventListener('keydown', down)
      removeEventListener('keyup', up)
      removeEventListener('blur', letGo)
      three.current.mesh?.dispose()
      spark.dispose()
      renderer.dispose()
      renderer.forceContextLoss() // Safari allows only a few canvases like this
      renderer.domElement.remove()
    }
  }, [view])

  useEffect(() => {
    let live = true
    const mesh = new SplatMesh({ url: src, fileType: src.includes('.spz') ? 'spz' : 'ply', lod: true, lodAbove: MOST })
    mesh.initialized.then(() => {
      if (!live) return mesh.dispose()
      const { scene, wake, mesh: old } = three.current
      wake()
      scene.add(mesh)
      if (old) { scene.remove(old); old.dispose() }
      three.current.mesh = mesh
      setError(null)
    }, () => { if (live) setError('This map could not be loaded.') })
    return () => { live = false }
  }, [src, view])

  useEffect(() => { three.current.controls.autoRotate = turning; three.current.wake() }, [turning, view])

  // Follows the walk the photos were taken on, and with 'film' records it.
  async function follow(kind) {
    if (ride) return three.current.stop()
    const path = smoothWalk(await (await fetch(walk)).json())
    setTurning(false)
    setRide(kind)
    let film
    if (kind === 'film') {
      const parts = []
      film = new MediaRecorder(three.current.canvas.captureStream(30), { mimeType: VIDEO, videoBitsPerSecond: 16e6 })
      film.ondataavailable = (e) => parts.push(e.data)
      film.onstop = () => save(new Blob(parts, { type: VIDEO }), VIDEO.startsWith('video/mp4') ? 'mp4' : 'webm')
      film.start()
    }
    three.current.riding = { path }
    // Touching the map ends the ride. What was filmed up to then is saved.
    three.current.stop = () => {
      Object.assign(three.current, { riding: null, stop: null })
      film?.stop()
      setRide(null)
    }
  }

  const save = (blob, type) => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `${name.replace(/[\\/:*?"<>|]/g, '.')}.${type}`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  }
  const whole = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())

  return (
    <div className="viewer">
      <div className="canvas" ref={host} />
      {error && <p className="warn">{error}</p>}
      {stage && firm && glb && <Firm stage={stage} src={glb} onError={setError} />}
      {stage && tool === 'measure' && onScale && <Measure {...{ stage, scale, onScale }} />}
      {stage && tool === 'crop' && onCrop && <Crop {...{ stage, crop }} onCrop={(ball) => onCrop(ball).then(() => setTool(null))} />}
      <div className="lens">
        <button onClick={() => three.current.reset()} title="Back to the start" aria-label="Back to the start"><Home /></button>
        <button onClick={() => setTurning(!turning)} aria-pressed={turning} title="Turn slowly" aria-label="Turn slowly"><Turn /></button>
        {walk && <button onClick={() => follow('watch')} aria-pressed={ride === 'watch'} disabled={ride === 'film'} title="Follow the walk" aria-label="Follow the walk"><Walk /></button>}
        {walk && VIDEO && <button onClick={() => follow('film')} aria-pressed={ride === 'film'} disabled={ride === 'watch'} title="Save the walk as a video" aria-label="Save the walk as a video"><Film /></button>}
        {glb && <button onClick={() => setFirm(!firm)} aria-pressed={firm} title="Show the solid 3D model" aria-label="Show the solid 3D model"><Solid /></button>}
        {onScale && <button onClick={() => setTool(tool === 'measure' ? null : 'measure')} aria-pressed={tool === 'measure'} title="Measure" aria-label="Measure"><Ruler /></button>}
        {onCrop && <button onClick={() => setTool(tool === 'crop' ? null : 'crop')} aria-pressed={tool === 'crop'} title="Keep one part" aria-label="Keep one part"><Part /></button>}
        <button onClick={async () => save(await three.current.picture(), 'png')} title="Save a picture" aria-label="Save a picture"><Picture /></button>
        {!onPhone && <button onClick={whole} title="Full screen" aria-label="Full screen"><Whole /></button>}
      </div>
    </div>
  )
}
