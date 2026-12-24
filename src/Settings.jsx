import { useEffect, useRef, useState } from 'react'
import { onPhone, post } from './api.js'
import { look, LOOKS, setLook } from './look.js'
import { DETAIL, detailOf, SETTINGS } from './options.js'

// Opens over the page. Escape, the back gesture's tap outside, or Close puts it away.
export function Sheet({ title, onClose, children }) {
  const dialog = useRef(null)
  useEffect(() => { dialog.current.showModal() }, [])
  return (
    <dialog ref={dialog} className="sheet" onClose={onClose} onClick={(e) => e.target === dialog.current && dialog.current.close()} aria-label={title}>
      <div>
        <h2>{title}<button onClick={() => dialog.current.close()}>Close</button></h2>
        {children}
      </div>
    </dialog>
  )
}

// Every setting in the list gets a control. A new one in options.js shows up here, and on the phone, by itself.
export function Settings({ values, locked, onChange, groups = ['Building', 'Scanning'] }) {
  const detail = detailOf(values)
  return groups.map((group) => {
    const off = locked && group === 'Building'
    const control = ([id, setting]) => <Control key={id} {...setting} value={values[id]} off={off || (locked && id === 'mode')} onChange={(value) => onChange({ [id]: value })} />
    const mine = Object.entries(SETTINGS).filter(([, s]) => s.group === group)
    return (
      <section key={group}>
        <h3>{group === 'Building' ? 'The map' : 'Taking photos'}</h3>
        {group === 'Building' && (
          <Segments name="Detail" options={DETAIL} value={detail} off={off} onPick={(id) => onChange({ steps: DETAIL[id].steps, splats: DETAIL[id].splats })}
            note={off ? 'Stop the build to change how the map is made.' : detail ? DETAIL[detail].hint : 'Your own mix'} />
        )}
        {group === 'Scanning' && mine.slice(0, 1).map(control)}
        <details>
          <summary>{group === 'Building' ? 'Fine-tune the map' : 'Fine-tune the capture'}</summary>
          {mine.slice(group === 'Scanning' ? 1 : 0).map(control)}
        </details>
      </section>
    )
  })
}

export function Look() {
  const [value, setValue] = useState(look)
  return (
    <section>
      <h3>This app</h3>
      <Segments name="Look" options={LOOKS} value={value} onPick={(id) => { setLook(id); setValue(id) }} note={LOOKS[value].hint} />
    </section>
  )
}

// The folder on the laptop with all scans. Both pages can pick a drive, and the laptop any other folder.
export function Home({ move }) {
  const [home, setHome] = useState(null)
  const [error, setError] = useState(null)
  const moving = move?.share != null
  useEffect(() => { if (!moving) fetch('/api/home').then((res) => res.json()).then(setHome, () => {}) }, [moving])
  if (!home) return null
  const go = (path) => { setError(null); post(path).catch((err) => setError(err.message)) }
  const pick = ({ folder }) => { if (confirm(`Move all scans to ${folder}? The app is busy until that is done.`)) go(`move?to=${encodeURIComponent(folder)}`) }
  const wrong = error ?? move?.error
  return (
    <section className="home">
      <h3>Where all scans are kept</h3>
      {moving
        ? <p aria-live="polite">Moving your scans, {Math.round(move.share * 100)}% done<progress value={move.share} /></p>
        : <>
          <p>{home.folder}<br />{room(home.free)} free on this drive</p>
          {wrong && <p className="warn" role="alert">{wrong}</p>}
          <div className="files">
            {home.others.map((place) => <button key={place.folder} onClick={() => pick(place)}>Move to {place.folder.slice(0, 2)} ({room(place.free)} free)</button>)}
            {!onPhone && <button onClick={() => go('move')}>Move to another folder</button>}
          </div>
        </>}
    </section>
  )
}

const room = (bytes) => `${Math.floor(bytes / 2 ** 30).toLocaleString('en')} GB`

function Control({ name, hint, options, many, min, max, step, value, off, onChange }) {
  if (many) {
    return (
      <fieldset disabled={off} className="chips">
        <legend>{name}</legend>
        {Object.entries(options).map(([id, { label }]) => (
          <label key={id}><input type="checkbox" checked={value.includes(id)} onChange={() => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id])} />{label}</label>
        ))}
        <p>{hint}</p>
      </fieldset>
    )
  }
  if (options) return <Segments name={name} options={options} value={value} off={off} onPick={onChange} note={options[value].hint} />
  if (min != null) return <Range {...{ name, hint, min, max, step, value, off, onChange }} />
  return <label className="switch"><span>{name}</span><input type="checkbox" role="switch" checked={value} disabled={off} onChange={(e) => onChange(e.target.checked)} /></label>
}

const Segments = ({ name, options, value, off, onPick, note }) => (
  <fieldset disabled={off} className="segments">
    <legend>{name}</legend>
    <div>
      {Object.entries(options).map(([id, { label }]) => (
        <label key={id}><input type="radio" name={name} checked={id === value} onChange={() => onPick(id)} />{label}</label>
      ))}
    </div>
    <p>{note}</p>
  </fieldset>
)

// Shows the number while it is dragged, and saves it once the finger stops.
function Range({ name, hint, min, max, step, value, off, onChange }) {
  const [shown, setShown] = useState(value)
  useEffect(() => { setShown(value) }, [value])
  useEffect(() => {
    if (shown === value) return
    const timer = setTimeout(() => onChange(shown), 350)
    return () => clearTimeout(timer)
  }, [shown])
  return (
    <label className="range">
      <span>{name}<output>{shown.toLocaleString('en')}</output></span>
      <input type="range" {...{ min, max, step }} value={shown} disabled={off} onChange={(e) => setShown(Number(e.target.value))} style={{ '--at': `${((shown - min) / (max - min)) * 100}%` }} />
      <small>{hint}</small>
    </label>
  )
}
