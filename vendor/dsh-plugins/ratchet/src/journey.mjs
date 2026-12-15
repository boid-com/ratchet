/** Ordered product journeys. Observations come from a protected project adapter, not worker prose. */
export function assessJourney({ steps, observations }) {
  const results = []
  let cursor = -1
  for (const step of steps) {
    const at = observations.findIndex((event, i) => i > cursor && event.id === step.id)
    const event = observations[at]
    const errors = []
    if (!event) errors.push('required event missing or out of order')
    else {
      for (const [key, value] of Object.entries(step.equals ?? {})) if (event[key] !== value) errors.push(`${key} differs`)
      for (const [key, value] of Object.entries(step.minimum ?? {})) if (!Number.isFinite(event[key]) || event[key] < value) errors.push(`${key} below minimum`)
      for (const [key, value] of Object.entries(step.maximum ?? {})) if (!Number.isFinite(event[key]) || event[key] > value) errors.push(`${key} above maximum`)
      cursor = at
    }
    results.push({ id: step.id, status: errors.length ? 'fail' : 'pass', errors })
  }
  return { passed: results.length > 0 && results.every((r) => r.status === 'pass'), assertions: results }
}

/** Reusable minimum journey; projects extend it for checkpoints, ending, audio and platform launch. */
export const PLAYABLE_SLICE = Object.freeze([
  { id: 'launch', equals: { packaged: true } },
  { id: 'new-game', equals: { reached: true } },
  { id: 'spawn', equals: { visible: true, grounded: true }, minimum: { observedFrames: 30 }, maximum: { invisibleFrames: 0 } },
  { id: 'move', minimum: { distance: 1 } },
  { id: 'jump', minimum: { height: 0.1 } },
  { id: 'respawn', equals: { visible: true, grounded: true }, maximum: { seconds: 2 } },
])
