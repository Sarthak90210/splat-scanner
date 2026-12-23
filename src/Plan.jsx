import { useEffect, useState } from 'react'

// Where the photos were taken, seen from above. Refreshes when the laptop has placed more of them.
export function usePlan(scan) {
  const [plan, setPlan] = useState(null)
  useEffect(() => {
    if (scan.planned) fetch(`/api/plan?id=${scan.id}`).then((r) => (r.ok ? r.json() : null)).then(setPlan, () => {})
  }, [scan.id, scan.planned])
  return plan
}

// How many of the latest photos found no connection to the rest, and the last one that did.
export function looseEnd({ spots, tried }) {
  const last = Math.max(...spots.map(([n]) => n))
  return { last, loose: tried - last }
}

export function Plan({ plan }) {
  const { last } = looseEnd(plan)
  const [, x, y] = plan.spots.find(([n]) => n === last)
  return (
    <svg className="plan" viewBox="-1.15 -1.15 2.3 2.3" role="img" aria-label={`Seen from above: ${plan.spots.length} photos connected`}>
      <polyline points={plan.spots.map(([, a, b]) => `${a},${b}`).join(' ')} />
      <circle cx={x} cy={y} r="0.1" />
    </svg>
  )
}
