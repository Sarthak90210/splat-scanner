import { useEffect, useState } from 'react'

export const onPhone = location.pathname.startsWith('/phone')

// `body` is a photo, or anything that can be sent as JSON.
export async function post(path, body) {
  const res = await fetch(`/api/${path}`, { method: 'POST', body: body !== undefined && !(body instanceof Blob) ? JSON.stringify(body) : body })
  const data = await res.json()
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status })
  return data
}

// Tries again until the laptop has answered. `onTrouble` hears about answers that may change on another try.
export async function deliver(path, body, onTrouble) {
  for (;;) {
    try { return await post(path, body) } catch (err) {
      if (err.status >= 400 && err.status < 500) throw err
      if (err.status) onTrouble(err)
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

// Keeps the screen on until the function it returns is called. The phone forgets this whenever the page is hidden.
export function stayAwake() {
  let lock
  let over = false
  const ask = () => {
    if (!document.hidden) navigator.wakeLock?.request('screen').then((l) => { if (over) l.release(); else lock = l }, () => {})
  }
  ask()
  document.addEventListener('visibilitychange', ask)
  return () => { over = true; document.removeEventListener('visibilitychange', ask); lock?.release() }
}

// Asks for the next state again and again. The laptop answers the moment something changes.
export function useScans() {
  const [state, setState] = useState(null)
  const [offline, setOffline] = useState(false)
  useEffect(() => {
    let timer
    let seen = ''
    const stop = new AbortController()
    const ask = async () => {
      let wait = 0
      try {
        // Longer than the laptop ever takes to answer. After sleep, a phone can hold on to a dead connection.
        const res = await fetch(`/api/state?seen=${seen}`, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]) })
        if (!res.ok) throw new Error()
        const next = await res.json()
        seen = next.version
        setState(next)
        setOffline(false)
      } catch {
        if (stop.signal.aborted) return
        setOffline(true)
        seen = ''
        wait = 1000
      }
      timer = setTimeout(ask, wait)
    }
    ask()
    return () => { stop.abort(); clearTimeout(timer) }
  }, [])
  return { state, offline }
}
