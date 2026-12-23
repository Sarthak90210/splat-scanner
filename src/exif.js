// The lens a photo was taken with, from the details phones store in a JPEG. A wide and a normal lens must not be mixed up.
export async function focalLength(file) {
  const view = new DataView(await file.slice(0, 131072).arrayBuffer())
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return ''
  let at = 2
  while (at + 10 < view.byteLength && view.getUint16(at) !== 0xffe1) at += 2 + view.getUint16(at + 2)
  if (at + 18 >= view.byteLength || view.getUint32(at + 4) !== 0x45786966) return ''
  const start = at + 10
  const little = view.getUint16(start) === 0x4949
  const entries = (offset) => {
    const found = new Map()
    for (let i = 0; i < view.getUint16(start + offset, little); i++) {
      const entry = start + offset + 2 + i * 12
      found.set(view.getUint16(entry, little), entry + 8)
    }
    return found
  }
  try {
    const details = entries(view.getUint32(start + 4, little)).get(0x8769)
    const focal = details && entries(view.getUint32(details, little)).get(0x920a)
    if (!focal) return ''
    const value = start + view.getUint32(focal, little)
    return (view.getUint32(value, little) / view.getUint32(value + 4, little)).toFixed(1)
  } catch { return '' } // cut off or damaged
}
