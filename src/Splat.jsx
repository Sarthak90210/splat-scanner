import { useEffect, useRef } from 'react'

const [AREA, MARGIN] = [480 * 640, 48]
const MOST = 2600
const CELLS = 72 * 96

// Evenly spread numbers from 0 to 1 that look random, and are the same every time.
function spread(i, base) {
  let result = 0
  for (let f = 1 / base; i > 0; f /= base) { result += f * (i % base); i = Math.floor(i / base) }
  return result
}

// A photo painted with soft dots, the way a map is. A few big ones at first, many small ones later.
// Once the map is done, the photo itself shows through them.
export default function Splat({ src, shape = 3 / 4, progress, alt }) {
  const canvas = useRef(null)
  const shown = Math.round(progress * 40) / 40 // repaints now and then, not every second

  useEffect(() => {
    let live = true
    const image = new Image()
    image.onload = () => { if (live && canvas.current) paint(canvas.current, image, shown) }
    image.src = src
    return () => { live = false }
  }, [src, shown, shape])

  return <canvas ref={canvas} className="splat" width={Math.round(Math.sqrt(AREA * shape))} height={Math.round(Math.sqrt(AREA / shape))} style={{ '--shape': shape }} role="img" aria-label={alt} />
}

function paint(canvas, image, progress) {
  const [w, h] = [canvas.width - 2 * MARGIN, canvas.height - 2 * MARGIN]
  const small = document.createElement('canvas')
  small.width = Math.round(Math.sqrt((CELLS * w) / h))
  small.height = Math.round(Math.sqrt((CELLS * h) / w))
  const from = small.getContext('2d', { willReadFrequently: true })
  from.drawImage(image, 0, 0, small.width, small.height)
  const { data } = from.getImageData(0, 0, small.width, small.height)
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, canvas.width, canvas.height)

  const count = Math.round(90 + (MOST - 90) * progress ** 1.6)
  for (let i = 1; i <= count; i++) {
    const [x, y] = [spread(i, 2), spread(i, 3)]
    // Thins out towards rounded edges, so the picture has no frame.
    const edge = Math.abs(2 * x - 1) ** 3.5 + Math.abs(2 * y - 1) ** 3.5
    if (edge > 0.6 + 0.6 * spread(i, 5)) continue
    const p = (Math.floor(y * small.height) * small.width + Math.floor(x * small.width)) * 4
    const size = (20 + 40 * spread(i, 7)) * (1 - 0.6 * (i / MOST) ** 0.35)
    ctx.save()
    ctx.translate(MARGIN + x * w, MARGIN + y * h)
    ctx.rotate(spread(i, 11) * Math.PI)
    ctx.scale(1, 0.45 + 0.55 * spread(i, 13))
    const colour = `${data[p]} ${data[p + 1]} ${data[p + 2]}`
    const soft = ctx.createRadialGradient(0, 0, 0, 0, 0, size)
    soft.addColorStop(0, `rgb(${colour} / 0.95)`)
    soft.addColorStop(0.45, `rgb(${colour} / 0.6)`)
    soft.addColorStop(1, `rgb(${colour} / 0)`)
    ctx.fillStyle = soft
    ctx.fillRect(-size, -size, size * 2, size * 2)
    ctx.restore()
  }
  if (progress === 1) {
    ctx.globalCompositeOperation = 'source-atop'
    ctx.drawImage(image, MARGIN, MARGIN, w, h)
    ctx.globalCompositeOperation = 'source-over'
  }
}
