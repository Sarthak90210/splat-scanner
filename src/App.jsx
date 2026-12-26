import QRCode from 'qrcode'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { onPhone, post, useScans } from './api.js'
import Capture, { startCapture } from './Capture.jsx'
import { HEIC, importFiles } from './import.js'
import { SETTINGS } from './options.js'
import { count, describe, doing, isBuilding, progressOf, timeLeft } from './progress.js'
import Photos, { photo, thumb } from './Photos.jsx'
import { Home, Look, Settings, Sheet } from './Settings.jsx'
import Splat from './Splat.jsx'

const Viewer = lazy(() => import('./Viewer.jsx')) // large, and only needed once a map is open

// The open scan lives in the address, so the back gesture works. A QR code can point at one too.
function useOpenScan() {
  const read = () => decodeURIComponent(location.hash.slice(1))
  const [id, setId] = useState(read)
  useEffect(() => {
    const asked = new URLSearchParams(location.search).get('scan')
    if (location.search) history.replaceState(null, '', `${location.pathname}${asked ? `#${asked}` : location.hash}`)
    setId(read())
    const change = () => setId(read())
    addEventListener('hashchange', change)
    return () => removeEventListener('hashchange', change)
  }, [])
  return [id, (next) => { location.hash = next }]
}

export default function App() {
  const { state, offline } = useScans()
  const [openId, open] = useOpenScan()
  const [capture, setCapture] = useState(null)
  const [error, setError] = useState(null)
  const live = state?.scans.find((s) => s.live)?.id

  // When the phone starts taking photos, the gallery on the laptop turns to that scan.
  useEffect(() => { if (!onPhone && live && !openId) open(live) }, [live])
  useEffect(() => { setError(null) }, [openId])

  if (!state) return <p className="alone">{offline ? 'Cannot reach the laptop. Check that Splat Scanner is open and both are on the same Wi-Fi, then scan the code again.' : ''}</p>

  const fail = (err) => setError(err.message)
  const shoot = (adding, scan) => startCapture(scan).then((started) => { setError(null); setCapture({ ...started, adding }) }, fail)
  const start = (mode) => (onPhone
    ? shoot(false, () => post(`scan?mode=${mode}`))
    : post(`scan?mode=${mode}`).then((made) => open(made.id), fail))
  if (capture) return <Capture {...capture} latest={state.scans.find((s) => s.id === capture.scan.id)} minFrames={state.minFrames} offline={offline} onDone={() => { open(capture.scan.id); setCapture(null) }} />

  const scan = state.scans.find((s) => s.id === openId)
  return (
    <>
      {scan
        // Before its first map, going back to a scan means carrying on with its laps.
        ? <Scan key={scan.id} scan={scan} minFrames={state.minFrames} onClose={() => open('')} onError={fail} onShoot={() => shoot(Boolean(scan.map) || scan.stage !== 'capture', () => post(`resume?id=${scan.id}`))} />
        : <Gallery scans={state.scans} defaults={state.defaults} move={state.move} onOpen={open} onStart={start} onError={fail} />}
      {!onPhone && <Label url={state.phoneUrl} scan={scan} first={!state.scans.length || (scan && !scan.frames)} />}
      {(error || offline) && <p className="notice" role="alert">{error ?? 'Lost contact with the laptop app. Trying again.'}</p>}
      {!error && !offline && state.move?.share != null && <p className="notice" role="status">Your scans are being moved, {Math.round(state.move.share * 100)}% done. You can use the app again when that is finished.</p>}
    </>
  )
}

function Gallery({ scans, defaults, move, onOpen, onStart, onError }) {
  const [sheet, setSheet] = useState(null)
  return (
    <main className="gallery">
      <header>
        <h1>{scans.length ? 'Scans' : 'Walk around something, and keep it'}</h1>
        <nav>
          <button onClick={() => setSheet('settings')}>Settings</button>
          <button className="main" onClick={() => setSheet('new')}>New scan</button>
        </nav>
      </header>
      <ul>
        {scans.map((scan) => (
          <li key={scan.id}>
            <button style={{ '--shape': scan.shape }} onClick={() => onOpen(scan.id)}>
              {scan.frames > 0 ? <Splat src={thumb(scan, scan.live ? scan.latest : scan.cover)} shape={scan.shape} progress={progressOf(scan)} alt="" /> : <span className="splat" />}
              <strong>{scan.name}</strong>
              <span>{describe(scan)}</span>
            </button>
          </li>
        ))}
      </ul>
      {sheet === 'new' && (
        <Sheet title="What are you scanning?" onClose={() => setSheet(null)}>
          <div className="kinds">
            {Object.entries(SETTINGS.mode.options).map(([mode, { label, hint }]) => (
              <button key={mode} onClick={() => { setSheet(null); onStart(mode) }}><strong>{label}</strong><span>{hint}</span></button>
            ))}
          </div>
        </Sheet>
      )}
      {sheet === 'settings' && (
        <Sheet title="Settings for new scans" onClose={() => setSheet(null)}>
          <Settings values={defaults} onChange={(changes) => post('defaults', changes).catch(onError)} />
          <Look />
          <Home move={move} />
        </Sheet>
      )}
    </main>
  )
}

// Like the label beside a picture in a gallery. Its code opens whatever is on screen, on the phone.
function Label({ url, scan, first }) {
  const [svg, setSvg] = useState('')
  const [large, setLarge] = useState(first)
  const link = scan ? `${url}&scan=${scan.id}` : url
  useEffect(() => { QRCode.toString(link, { type: 'svg', margin: 0 }).then(setSvg) }, [link])
  useEffect(() => { setLarge(first) }, [first])
  return (
    <aside className={large ? 'label large' : 'label'}>
      <button className="code" aria-label={large ? 'Make the code smaller' : 'Make the code larger'} aria-expanded={Boolean(large)} onClick={() => setLarge(!large)} dangerouslySetInnerHTML={{ __html: svg }} />
      <div>
        <strong>{!scan ? 'Open Splat Scanner on your iPhone' : scan.frames ? 'Open this scan on your iPhone' : 'Take the photos with your iPhone'}</strong>
        {large
          ? <p>Use the same Wi-Fi as this laptop and point the camera at the code. The first time, Safari warns about the certificate, because this laptop made its own. Tap Show Details, then visit this website.</p>
          : <p>Point its camera at this code.</p>}
      </div>
    </aside>
  )
}

function Scan({ scan, minFrames, onClose, onShoot, onError }) {
  const [tab, setTab] = useState('map')
  const [panel, setPanel] = useState(false)
  const [adding, setAdding] = useState(null) // how many photos from this device are in
  const files = useRef(null)
  const act = (path, body) => post(`${path}${path.includes('?') ? '&' : '?'}id=${scan.id}`, body).catch(onError)
  const building = isBuilding(scan)
  const shown = scan.preview ?? scan.map
  const map = scan.map && `/api/map.spz?id=${scan.id}&v=${scan.map.built}`
  const src = scan.preview ? `/api/preview.spz?id=${scan.id}&v=${scan.preview.file}` : scan.map?.crop ? `${map}-${scan.map.crop.join()}` : map
  const rename = (e) => { if (e.target.value.trim() !== scan.name) act(`rename?name=${encodeURIComponent(e.target.value)}`) }
  const bring = (list) => {
    if (!list.length) return
    setAdding(0)
    importFiles(scan, list, setAdding).catch(onError).finally(() => setAdding(null))
  }
  const drop = (e) => { e.preventDefault(); if (!building) bring([...e.dataTransfer.files].filter((f) => /^(image|video)\//.test(f.type) || HEIC.test(f.name))) }

  return (
    <main className="scan" onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      {tab === 'photos'
        ? <Photos scan={scan} locked={building} onError={onError} />
        : shown
          ? <Suspense><Viewer src={src} view={shown.view} name={scan.name} {...(!scan.preview && {
            walk: scan.map.walk && `/api/walk?id=${scan.id}&v=${scan.map.built}`, scale: scan.map.scale, onScale: (metres) => act(`scale?metres=${metres}`),
            glb: scan.map.solid && `/api/model.glb?id=${scan.id}&v=${scan.map.built}`, crop: scan.map.crop, whole: `${map}&whole`, onCrop: (ball) => act('crop', ball),
          })} /></Suspense>
          : scan.frames > 0
            ? <div className="forming"><Splat src={thumb(scan, scan.live ? scan.latest : scan.cover)} shape={scan.shape} progress={progressOf(scan)} alt="" /></div>
            : <div className="forming"><p>{onPhone ? 'No photos yet. Take them now, or add photos and videos you already have.' : 'No photos yet. Take them with your iPhone, or drop photos and videos here.'}</p></div>}
      {scan.live && shown && tab === 'map' && <img className="latest" src={photo(scan, scan.latest)} alt="Latest photo from the phone" />}

      <header>
        <button onClick={onClose}>All scans</button>
        <input key={scan.name} defaultValue={scan.name} aria-label="Name" onBlur={rename} onKeyDown={(e) => e.key === 'Enter' && e.target.blur()} />
        <div className="tabs">
          <button aria-pressed={tab === 'map'} onClick={() => setTab('map')}>Map</button>
          <button aria-pressed={tab === 'photos'} onClick={() => setTab('photos')}>Photos</button>
        </div>
      </header>

      <footer>
        {(tab === 'map' || adding != null || building) && <Status scan={scan} adding={adding} />}
        <div className="actions">
          {onPhone && <button className={building || scan.map ? '' : 'main'} onClick={onShoot}>{building && scan.stage !== 'queued' ? 'Stop and take photos' : 'Take photos'}</button>}
          {scan.stage === 'queued' && scan.turn > 1 && <button onClick={() => act('first')}>Build this next</button>}
          {building
            ? <>
              {scan.preview && <button onClick={() => act('stop?keep')}>Stop and keep this map</button>}
              <button onClick={() => act('stop')}>{scan.stage === 'queued' ? 'Leave the line' : scan.map ? 'Stop and keep the old map' : 'Stop building'}</button>
            </>
            : <>
              <button onClick={() => files.current.click()} disabled={adding != null}>{onPhone ? 'Add from library' : 'Add files'}</button>
              {scan.frames >= minFrames && <button className={!scan.map && !onPhone ? 'main' : ''} onClick={() => act('build')} disabled={adding != null}>{scan.map ? 'Build again' : 'Build the map'}</button>}
            </>}
          <button onClick={() => setPanel(true)}>Settings</button>
        </div>
        <input ref={files} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => { bring(e.target.files); e.target.value = '' }} />
      </footer>
      {panel && (
        <Sheet title={scan.name} onClose={() => setPanel(false)}>
          <Settings values={scan.settings} locked={building} onChange={(changes) => act('settings', changes)} />
          <Files scan={scan} act={act} onDeleted={onClose} onError={onError} />
        </Sheet>
      )}
    </main>
  )
}

function Status({ scan, adding }) {
  if (adding != null) return <p className="status" aria-live="polite">{adding ? `${count(adding)} added so far. Keep this page open` : 'Opening your files'}</p>
  if (scan.stage === 'error') return <p className="status warn" role="alert">{scan.error}</p>
  if (scan.stage === 'queued') return <p className="status" aria-live="polite">{describe(scan)}</p>
  if (isBuilding(scan)) {
    const done = scan.stage === 'catchup' && scan.ready > 0 && `, ${scan.ready.toLocaleString('en')} of ${scan.frames.toLocaleString('en')} done`
    return <p className="status" aria-live="polite">{doing(scan)}{done}. {timeLeft(scan)}<progress value={progressOf(scan)} /></p>
  }
  if (scan.stage === 'capture') {
    return <p className="status">{describe(scan)}{scan.ready > 0 && `. ${scan.ready.toLocaleString('en')} are already processed`}{scan.preview && `. This is a rough map from ${count(scan.preview.placed)}`}</p>
  }
  const { placed, total = scan.frames, holes = [] } = scan.map
  const fresh = scan.frames - total
  return <p className="status">{placed.toLocaleString('en')} of {count(total)} are in this map{holes.length > 0 && holes.length < 4 && scan.settings.mode === 'room'
    ? `. Photos ${holes.map((hole) => hole.join(' to ')).join(', ')} did not fit, so what they show may be missing or smeared. Photograph it again, stepping sideways instead of turning`
    : total - placed > total * 0.15 && (scan.settings.mode === 'held'
      ? '. The rest did not fit. It has to keep its shape, fill most of the picture and show every side as you turn it'
      : '. The rest did not overlap enough. More photos in between can bring them in')}{scan.map.doubtful && '. Some parts may not line up. Photos that show two parts at once fix that'}{fresh > 0 && `. ${count(fresh)} came in later. Build again to add them`}</p>
}

function Files({ scan, act, onDeleted, onError }) {
  const file = (type) => `${scan.name.replace(/[\\/:*?"<>|]/g, '.')}.${type}`
  const remove = () => {
    if (confirm(`Move ${scan.name} to the laptop's Recycle Bin? That includes its ${count(scan.frames)}.`)) post(`delete?id=${scan.id}`).then(onDeleted, onError)
  }
  return (
    <section>
      <h3>Files</h3>
      <div className="files">
        {scan.map?.solid && <a href={`/api/model.glb?id=${scan.id}`} download={file('glb')}>Save as 3D model (GLB)</a>}
        {scan.map && <a href={`/api/map.spz?id=${scan.id}`} download={file('spz')}>Save as SPZ</a>}
        {scan.map?.ply && <a href={`/api/map.ply?id=${scan.id}`} download={file('ply')}>Save as PLY</a>}
        {!onPhone && <button onClick={() => act('open')}>Open folder</button>}
        <button onClick={remove}>Delete scan</button>
      </div>
    </section>
  )
}
