// Light or dark, chosen on each device for itself. Kept in a cookie, because the laptop's page gets a new port at every start and only cookies survive that.
export const LOOKS = {
  auto: { label: 'Automatic', hint: 'Follows this device' },
  light: { label: 'Light', hint: 'Always light on this device' },
  dark: { label: 'Dark', hint: 'Always dark on this device' },
}

const night = matchMedia('(prefers-color-scheme: dark)')
export const look = () => document.cookie.match(/\blook=(auto|light|dark)\b/)?.[1] ?? 'auto'

// index.html does the same before the first paint, so a dark page never starts with a white flash.
export function setLook(id) {
  document.cookie = `look=${id}; max-age=31536000; path=/; samesite=strict`
  document.documentElement.classList.toggle('night', id === 'dark' || (id === 'auto' && night.matches))
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.documentElement).getPropertyValue('--wall').trim()
}

night.addEventListener('change', () => setLook(look()))
