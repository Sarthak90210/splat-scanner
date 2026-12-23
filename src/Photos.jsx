import { useEffect, useRef, useState } from 'react'
import { post } from './api.js'
import { count } from './progress.js'

export const photo = (scan, n) => `/api/photo.jpg?id=${scan.id}&n=${n}`
export const thumb = (scan, n) => `/api/thumb.jpg?id=${scan.id}&n=${n}`

// All photos of a scan. Tap one to see it, or pick several to delete.
export default function Photos({ scan, locked, onError }) {
  const [list, setList] = useState({ frames: 0, gone: [], missed: [] })
  const [large, setLarge] = useState(null)
  const [picked, setPicked] = useState(null) // a set while choosing
  const [only, setOnly] = useState(false)
  useEffect(() => { fetch(`/api/photos?id=${scan.id}`).then((r) => r.json()).then(setList) }, [scan.id, scan.frames, scan.map?.built])

  const gone = new Set(list.gone)
  const missed = new Set(scan.map ? list.missed : [])
  const numbers = Array.from({ length: list.frames }, (_, i) => i + 1).filter((n) => !gone.has(n) && (!only || missed.has(n)))
  const left = numbers.filter((n) => missed.has(n)).length
  const toggle = (n) => setPicked((old) => { const next = new Set(old); if (!next.delete(n)) next.add(n); return next })

  const remove = async (which) => {
    if (!confirm(`Move ${count(which.length)} to the laptop's Recycle Bin? The map changes the next time you build it.`)) return
    await post(`photos/remove?id=${scan.id}`, which).then(() => { setPicked(null); setLarge(null) }, onError)
  }
  const step = (by) => { const next = numbers[numbers.indexOf(large) + by]; if (next) setLarge(next) }

  return (
    <div className="photos">
      <div className="tools">
        {picked
          ? <>
            <button className="main" disabled={!picked.size} onClick={() => remove([...picked])}>Delete {picked.size ? count(picked.size) : 'photos'}</button>
            {only && <button onClick={() => setPicked(new Set(numbers))}>Pick all</button>}
            <button onClick={() => setPicked(null)}>Cancel</button>
          </>
          : <button disabled={locked || !numbers.length} onClick={() => setPicked(new Set())}>Pick photos</button>}
        {(left > 0 || only) && <button aria-pressed={only} onClick={() => setOnly(!only)}>{only ? 'Show all photos' : `${count(left)} not in the map`}</button>}
      </div>
      <ul>
        {numbers.map((n) => (
          <li key={n}>
            <button className={missed.has(n) ? 'missed' : ''} aria-pressed={picked ? picked.has(n) : undefined} aria-label={`Photo ${n}${missed.has(n) ? ', not in the map' : ''}`} onClick={() => (picked ? toggle(n) : setLarge(n))}>
              <img src={thumb(scan, n)} alt="" loading="lazy" decoding="async" />
            </button>
          </li>
        ))}
      </ul>
      {large && (
        <Large onClose={() => setLarge(null)} onStep={step} src={photo(scan, large)} n={large} missed={missed.has(large)}>
          <button onClick={() => post(`cover?id=${scan.id}&n=${large}`).catch(onError)} disabled={scan.cover === large}>{scan.cover === large ? 'This is the cover' : 'Use as cover'}</button>
          {!locked && <button onClick={() => remove([large])}>Delete</button>}
        </Large>
      )}
    </div>
  )
}

function Large({ src, n, missed, onClose, onStep, children }) {
  const dialog = useRef(null)
  useEffect(() => { dialog.current.showModal() }, [])
  const keys = (e) => { if (e.key === 'ArrowLeft') onStep(-1); if (e.key === 'ArrowRight') onStep(1) }
  return (
    <dialog ref={dialog} className="enlarged" onClose={onClose} onKeyDown={keys} onClick={(e) => e.target.tagName !== 'BUTTON' && dialog.current.close()} aria-label={`Photo ${n}`}>
      <img src={src} alt={`Photo ${n}`} />
      <p>Photo {n}{missed && ', not in the map because it did not overlap enough'}</p>
      <div className="tools">
        <button onClick={() => onStep(-1)}>Previous</button>
        <button onClick={() => onStep(1)}>Next</button>
        {children}
        <button onClick={() => dialog.current.close()}>Close</button>
      </div>
    </dialog>
  )
}
