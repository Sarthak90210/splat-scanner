import { createRoot } from 'react-dom/client'
import '@fontsource-variable/instrument-sans/wdth.css'
import App from './App.jsx'
import { look, setLook } from './look.js'
import './style.css'

// Missing before iOS 17.4.
AbortSignal.any ??= (signals) => {
  const either = new AbortController()
  for (const s of signals) {
    if (s.aborted) either.abort(s.reason)
    else s.addEventListener('abort', () => either.abort(s.reason), { once: true })
  }
  return either.signal
}

setLook(look())
createRoot(document.getElementById('root')).render(<App />)
