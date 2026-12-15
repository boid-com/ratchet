/**
 * Generated examples for the flow and requirements tests.
 * The values are deliberately uneven so rounding, percentiles, links and
 * partially completed requirements can be checked without any saved project.
 */
export function sampleJournal() {
  const clocks = [
    ...Array(35).fill(16),
    19.6, 19.6,
    ...Array(28).fill(20.7),
    ...Array(8).fill(45),
    66.55,
  ]
  const base = Date.UTC(2025, 0, 1)
  const at = (minutes) => new Date(base + Math.round(minutes * 60_000)).toISOString()
  const events = []
  let offset = 0
  for (const [index, duration] of clocks.entries()) {
    const tick = index + 1
    const taskId = 'T' + String(tick).padStart(4, '0')
    const emit = (minute, type, detail) => events.push({ ts: at(offset + minute), type, ...detail })
    emit(0, 'tick.start', { tick })
    emit(0.1, 'attempt.start', { taskId, attempt: 1 })
    emit(1, 'human.action', { action: 'decide' })
    emit(2, 'human.action', { action: 'review.ack' })
    emit(14.5, 'attempt.end', {
      taskId, attempt: 1, outcome: tick <= 50 ? 'accepted' : 'verify-fail',
      ranAt: at(offset + 0.5), ranTo: at(offset + 14.22), ms: 823_200,
    })
    if (tick === 50) emit(15, 'batch.result', { result: 'fail', reverted: ['T0043', 'T0044'] })
    emit(duration, 'tick.end', { tick })
    offset += duration + 1
  }
  return { events, since: base, now: base + 102_151_000 }
}

/** 176 statements spread over 20 requirements, plus 36 unrelated tasks. */
export function sampleRequirements() {
  const plan = { revision: 1, requirements: [], elements: [] }
  const tasks = []
  const receipts = {}
  function add(requirements, statement) {
    const id = 'B' + String(tasks.length + 1).padStart(4, '0')
    tasks.push({
      id, element: 'shop', status: 'merged', title: 'Check ' + id, requirements,
      acceptance: [statement], extraChecks: [], accepted: true,
    })
    receipts[id] = { check: 'pass', extraChecks: {} }
  }
  for (let i = 0; i < 20; i++) {
    const id = 'R' + (i + 1)
    const acceptance = Array.from({ length: i < 16 ? 9 : 8 }, (_, n) => 'Rule ' + id + ' handles case ' + (n + 1))
    plan.requirements.push({ id, source: 'Example business rules', disposition: 'required', acceptance })
    const linked = i === 0 ? 9 : i < 14 ? 5 : i < 16 ? 4 : 0
    for (const statement of acceptance.slice(0, linked)) add([id], statement)
  }
  for (let i = 0; i < 36; i++) add([], 'Maintenance item ' + i)
  plan.elements.push({ id: 'shop', requirements: plan.requirements.map((r) => r.id) })
  return { plan, tasks, receipts }
}
