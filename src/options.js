// Every setting a scan has, in the order the pages show them. The server checks changes against this same list.
// Detail is a shortcut that sets several of the others at once.
export const DETAIL = {
  quick: { label: 'Quick', hint: 'Fastest', steps: 2000, splats: 500000 },
  normal: { label: 'Normal', hint: 'A good balance', steps: 12000, splats: 1000000 },
  fine: { label: 'Fine', hint: 'Sharpest, takes longest', steps: 30000, splats: 1500000 },
}

export const SETTINGS = {
  mode: {
    group: 'Scanning', name: 'How you scan it', start: 'room',
    options: {
      object: { label: 'On a table', hint: 'You walk around it' },
      held: { label: 'In your hand', hint: 'You turn it, the phone stays still' },
      room: { label: 'A room', hint: 'You walk along the walls' },
    },
  },
  goal: { group: 'Scanning', name: 'Photos to aim for', hint: 'The phone tells you when they are in and keeps taking photos', start: 300, min: 40, max: 5000, step: 20 },
  pace: { group: 'Scanning', name: 'Most photos per second', hint: 'More photos link up better and take longer to build', start: 4, min: 1, max: 8, step: 1 },
  overlay: { group: 'Scanning', name: 'Show what is covered on the camera picture', start: true },
  live: { group: 'Scanning', name: 'Build the map while you scan', start: true },
  steps: { group: 'Building', name: 'Training steps', hint: 'More steps make a sharper map and take longer. Above 300 photos, a scan gets more in proportion', start: 12000, min: 500, max: 30000, step: 500 },
  splats: { group: 'Building', name: 'Most splats', hint: 'More splats hold more detail and need more graphics memory. Objects use a third of this', start: 1000000, min: 100000, max: 3000000, step: 100000 },
  size: { group: 'Building', name: 'Photo size used', hint: 'Longest side in pixels', start: 1600, min: 800, max: 1920, step: 80 },
  around: { group: 'Building', name: 'For a scan on a table, also keep what is around the object', start: false },
  hide: {
    group: 'Building', name: 'Leave out of the map', hint: 'They stay visible where no photo shows what is behind them', start: ['person'], many: true,
    options: {
      person: { label: 'People' }, animal: { label: 'Animals' }, screen: { label: 'Screens' }, mirror: { label: 'Mirrors' }, glass: { label: 'Glass' }, sky: { label: 'Sky' }, vehicle: { label: 'Vehicles' },
    },
  },
}

export const starting = () => Object.fromEntries(Object.entries(SETTINGS).map(([id, { start }]) => [id, start]))

export const detailOf = (settings) => Object.keys(DETAIL).find((id) => DETAIL[id].steps === settings.steps && DETAIL[id].splats === settings.splats) ?? null

// The changes in `wanted` that are allowed, or null when one of them is not.
export function checked(wanted) {
  const changes = {}
  for (const [id, value] of Object.entries(wanted)) {
    const { options, many, min, max, start } = SETTINGS[id] ?? {}
    const fine = many ? Array.isArray(value) && value.every((v) => Object.hasOwn(options, v))
      : options ? Object.hasOwn(options, value)
        : min != null ? Number.isFinite(value) && value >= min && value <= max
          : typeof start === 'boolean' && typeof value === 'boolean'
    if (!fine) return null
    changes[id] = value
  }
  return changes
}
