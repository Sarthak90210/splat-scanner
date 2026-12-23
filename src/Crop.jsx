import { SplatEdit, SplatEditSdf, SplatEditSdfType } from '@sparkjsdev/spark'
import { useEffect, useState } from 'react'
import { useTap } from './Measure.jsx'

const RANGE = Math.log(200) // the largest ball is this many times the smallest, and the slider feels even in between

// Tap what you want to keep and set how much around it stays. What goes is shown faintly until you decide.
export default function Crop({ stage, crop, onCrop }) {
  const smallest = stage.distance / 40
  const [ball, setBall] = useState(crop) // [x, y, z, radius]
  const [busy, setBusy] = useState(false)
  const size = ball && Math.log(ball[3] / smallest) / RANGE
  useTap(stage, (point) => { setBall([...point.toArray(), ball?.[3] ?? stage.distance / 3]); stage.turnAround(point) })

  useEffect(() => {
    if (!ball) return
    const outside = new SplatEditSdf({ type: SplatEditSdfType.SPHERE, invert: true, opacity: 0.06, radius: ball[3] })
    outside.position.set(...ball)
    const edit = new SplatEdit({ sdfs: [outside] })
    edit.add(outside)
    stage.scene.add(edit)
    stage.wake()
    return () => { stage.scene.remove(edit); stage.wake() }
  }, [stage, ball])

  const save = (next) => { setBusy(true); onCrop(next).finally(() => setBusy(false)) }
  return (
    <div className="tool" aria-live="polite">
      {!ball ? 'Tap the middle of what you want to keep' : (
        <div>
          <label className="range">
            <span>How much to keep</span>
            <input type="range" min="0" max="1" step="0.005" value={size} style={{ '--at': `${size * 100}%` }}
              onChange={(e) => setBall([...ball.slice(0, 3), smallest * Math.exp(Number(e.target.value) * RANGE)])} />
          </label>
          <div className="choices">
            <button className="main" disabled={busy} onClick={() => save(ball)}>Remove the rest</button>
            {crop && <button disabled={busy} onClick={() => save(null)}>Bring everything back</button>}
          </div>
        </div>
      )}
    </div>
  )
}
