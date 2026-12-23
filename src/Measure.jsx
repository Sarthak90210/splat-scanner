import { useEffect, useRef, useState } from 'react'

const length = (metres) => (metres < 1 ? `${(metres * 100).toFixed(metres < 0.1 ? 1 : 0)} cm` : `${metres.toFixed(2)} m`)

// Calls back with the place on the map that was tapped. Dragging still turns the map.
export function useTap(stage, onTap) {
  const latest = useRef()
  latest.current = onTap
  useEffect(() => {
    let from
    const down = (e) => { from = e.isPrimary ? e : null }
    const up = (e) => {
      if (!from || Math.hypot(e.clientX - from.clientX, e.clientY - from.clientY) > 6) return
      const point = stage.pick(e)
      if (point) latest.current(point)
    }
    stage.tapping = true
    stage.canvas.addEventListener('pointerdown', down)
    stage.canvas.addEventListener('pointerup', up)
    return () => { stage.tapping = false; stage.canvas.removeEventListener('pointerdown', down); stage.canvas.removeEventListener('pointerup', up) }
  }, [stage])
}

// Tap two points on the map to see how far apart they are. Photos can't tell how big a room is,
// so the first length has to come from a tape measure. `scale` is metres per unit of the map, once it is known.
export default function Measure({ stage, scale, onScale }) {
  const [points, setPoints] = useState([])
  const [asking, setAsking] = useState(false)
  const drawing = useRef(null)
  const apart = points.length === 2 && points[0].distanceTo(points[1])
  useTap(stage, (point) => { setPoints(points.length === 1 ? [...points, point] : [point]); setAsking(false) })

  // Keeps the line on the map while the camera moves.
  useEffect(() => {
    stage.overlay = (camera) => {
      const { clientWidth: w, clientHeight: h } = stage.canvas
      const spots = points.map((p) => p.clone().project(camera))
      const at = spots.map((p) => [((p.x + 1) / 2) * w, ((1 - p.y) / 2) * h])
      const [line, ...dots] = drawing.current.children
      dots.forEach((dot, i) => { dot.style.display = at[i] && spots[i].z < 1 ? '' : 'none'; if (at[i]) dot.style.translate = `${at[i][0]}px ${at[i][1]}px` })
      line.style.display = at.length === 2 && spots.every((p) => p.z < 1) ? '' : 'none'
      if (at.length === 2) Object.entries({ x1: at[0][0], y1: at[0][1], x2: at[1][0], y2: at[1][1] }).forEach(([name, v]) => line.setAttribute(name, v))
    }
    stage.wake()
    return () => { stage.overlay = null }
  }, [stage, points])

  const save = (e) => {
    e.preventDefault()
    onScale(Number(new FormData(e.target).get('real')) / 100 / apart)
    setAsking(false)
  }

  return (
    <>
      <svg className="ruler" ref={drawing}><line /><circle r="6" /><circle r="6" /></svg>
      <div className="tool" aria-live="polite">
        {!apart ? (points.length ? 'Tap the second point' : 'Tap two points on the map')
          : scale && !asking ? <><strong>{length(apart * scale)}</strong><button onClick={() => setAsking(true)}>Correct it</button></>
            : <form onSubmit={save}>
              <label>{scale ? 'How long is it really?' : 'Measure this one with a tape. The rest follow from it.'}<span><input name="real" type="number" inputMode="decimal" min="0.1" step="any" required autoFocus /> cm</span></label>
              <button className="main">Save</button>
            </form>}
      </div>
    </>
  )
}
