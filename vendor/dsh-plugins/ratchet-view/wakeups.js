/**
 * Wake-ups (stage 1b): a notice into the owner's registered operator session when the run needs a person. On
 * 20 and 21 November a run stood stopped for 7 h 18 min because nobody was told, while 4,395 skipped cycles
 * wrote 8,790 journal lines (`var/night/flow/fl17-evidence.md`). So:
 *
 * - **What wakes:** a stop (`halt`), a stop that lasts (`halt.reported`), a stall (`run.stalled`), a refused
 *   plan (`plan.refused`), from the journal; and a new question for the owner, from the status route's `forYou`.
 * - **Once per event:** every event has a key (its journal sequence number, or the question's id); a key is
 *   offered once. A newer report of a lasting condition (a stop, a stall) replaces the one still waiting.
 * - **Never a flood:** two notices are at least `quietMs` apart (15 min), and what comes in between is coalesced
 *   into the next, at most `LINES_MAX` lines and a count. Each topic (a stop, a stall, a refused plan; each
 *   question its own) is said again only after its own window, which doubles every time it is said (15 min,
 *   30 min, 1 h, … up to 4 h) and starts again when the journal shows the condition cleared (`unhalt`; a try
 *   started, ended or integrated, Ratchet's own sign of movement; a plan made).
 * - **Delivery is the caller's** (`index.js`): `inject` adds a record without starting a turn, `followup` starts
 *   one. A notice that cannot be delivered (the session is not live) waits and is tried again at the next poll.
 *
 * Pure but for `randomUUID` and the runner's timer. The words avoid Ratchet's internal terms, as the shared words
 * do ("stopped", not "halted").
 */
import { randomUUID } from 'node:crypto'
import { readStatus } from './lib.js'
import { linkLine } from './links.js'

export const NOTICE_SOURCE = 'ratchet-view'
const MAX_QUIET_MS = 4 * 60 * 60_000
const KEYS_KEPT = 1000
const PENDING_MAX = 50
const LINES_MAX = 5
const SUMMARY_MAX = 120
const JOURNAL_PAGE = 200
/** At most this many journal pages per poll: a night of skipped cycles is read in a few polls, not in one. */
const PAGES_PER_POLL = 10

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** A length of time in words, as `durationWords` in `@ratchet-ui/shared`. */
function durationWords(ms) {
  const value = Math.max(0, Number.isFinite(ms) ? ms : 0)
  if (value < MINUTE) return 'under a minute'
  if (value < HOUR) return `${Math.floor(value / MINUTE)} min`
  if (value < 48 * HOUR) {
    const hours = Math.floor(value / HOUR)
    const minutes = Math.floor((value % HOUR) / MINUTE)
    return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`
  }
  const days = Math.floor(value / (24 * HOUR))
  const hours = Math.floor((value % (24 * HOUR)) / HOUR)
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`
}

const clip = (text, max) => {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

function forHowLong(iso, now) {
  const at = Date.parse(iso ?? '')
  return Number.isFinite(at) ? durationWords(now - at) : null
}

/** The journal events that end a topic's condition, and so start its window again (`tick.mjs` MOVED). */
const CLEARED_BY = Object.freeze({
  unhalt: ['stopped'],
  'attempt.start': ['stalled'],
  'attempt.end': ['stalled'],
  'integrate.result': ['stalled'],
  'plan.result': ['plan'],
})

/**
 * What one journal event says, or null for an event that wakes nobody. `topic` groups what is said again only
 * with back-off; `replaces` lets a newer report of a lasting condition stand for the older one still waiting.
 * @param {{ seq: number, type: string, [field: string]: unknown }} event
 * @param {number} now
 * @returns {{ key: string, topic: string, replaces?: string, summary: string, line: string } | null}
 */
export function journalCandidate(event, now) {
  const key = `seq:${event.seq}`
  const reason = typeof event.reason === 'string' && event.reason !== '' ? ` Reason given: "${clip(event.reason, 120)}".` : ''
  switch (event.type) {
    case 'halt':
      return {
        key,
        topic: 'stopped',
        summary: 'All work was stopped',
        line: `All work was stopped, and nothing runs until someone restarts the run.${reason}`,
      }
    case 'halt.reported': {
      const long = forHowLong(event.since, now)
      return {
        key,
        topic: 'stopped',
        replaces: 'halt.reported',
        summary: long === null ? 'All work is still stopped' : `All work has been stopped for ${long}`,
        line: `All work is still stopped${long === null ? '' : `, for ${long} now`}.${reason}`,
      }
    }
    case 'run.stalled': {
      const long = forHowLong(event.since, now)
      const ready = Number.isInteger(event.ready) ? event.ready : null
      const held = Array.isArray(event.holds) && event.holds.length > 0 ? '; new work is held' : ''
      return {
        key,
        topic: 'stalled',
        replaces: 'run.stalled',
        summary: long === null ? 'Nothing is moving' : `Nothing has moved for ${long}`,
        line: `Nothing has moved${long === null ? '' : ` for ${long}`}${ready === null ? '' : ` while ${ready} ${ready === 1 ? 'task is' : 'tasks are'} ready`}${held}.`,
      }
    }
    case 'plan.refused': {
      const count = Number.isInteger(event.count) ? event.count : null
      const roots = Array.isArray(event.roots) ? event.roots.filter((id) => typeof id === 'string') : []
      return {
        key,
        topic: 'plan',
        summary: 'A new plan was refused',
        line: `The planner's new plan was refused: ${count === null ? 'its tasks' : `${count} of its tasks`} could not be admitted, because their checks could not be used${roots.length > 0 ? ` (${roots.slice(0, 3).join(', ')})` : ''}.`,
      }
    }
    default:
      return null
  }
}

/**
 * A new question for the owner, or null for one a journal event already says (a refused plan's).
 * @param {{ id: string, kind: string, summary: string }} question
 */
export function questionCandidate(question) {
  if (question.kind === 'plan-refused') return null
  const key = `question:${question.id}`
  return { key, topic: key, summary: `A question for you (${question.id})`, line: `A question for you, ${question.id}: ${clip(question.summary, 200)}` }
}

/**
 * The de-duplication, coalescing and back-off, with no clock or I/O of its own.
 * @param {{ quietMs: number, maxQuietMs?: number }} options
 */
export function createWakeups({ quietMs, maxQuietMs = MAX_QUIET_MS }) {
  const seen = new Set()
  /** topic → its window, when it may next be said, and what waits */
  const topics = new Map()
  let arrival = 0
  let dropped = 0
  let lastSentAt = null
  const topicOf = (name) => {
    if (!topics.has(name)) topics.set(name, { window: quietMs, nextAt: Number.NEGATIVE_INFINITY, pending: [] })
    return topics.get(name)
  }
  const waiting = () => [...topics.values()].reduce((sum, topic) => sum + topic.pending.length, 0)
  return {
    /** Offer candidates; each key is taken once, ever (the newest `KEYS_KEPT` keys are remembered). */
    offer(candidates) {
      for (const candidate of candidates) {
        if (candidate === null || seen.has(candidate.key)) continue
        seen.add(candidate.key)
        if (seen.size > KEYS_KEPT) seen.delete(seen.values().next().value)
        const topic = topicOf(candidate.topic)
        if (candidate.replaces !== undefined) topic.pending = topic.pending.filter((old) => old.replaces !== candidate.replaces)
        topic.pending.push({ ...candidate, arrival: arrival++ })
      }
      // Too much waiting: the oldest go, and are counted.
      for (let over = waiting() - PENDING_MAX; over > 0; over -= 1) {
        const oldest = [...topics.values()].filter((topic) => topic.pending.length > 0).sort((a, b) => a.pending[0].arrival - b.pending[0].arrival)[0]
        oldest.pending.shift()
        dropped += 1
      }
    },
    /** A journal event of this type ends a condition: its topic's window starts again, and its stale news goes. */
    clear(type) {
      for (const name of CLEARED_BY[type] ?? []) topics.delete(name)
    },
    /** What may be said now, from every topic that is due; else null. */
    take(now) {
      if (lastSentAt !== null && now - lastSentAt < quietMs) return null
      const due = [...topics.entries()].filter(([, topic]) => topic.pending.length > 0 && now >= topic.nextAt)
      if (due.length === 0) return null
      const candidates = due.flatMap(([, topic]) => topic.pending).sort((a, b) => a.arrival - b.arrival)
      for (const [, topic] of due) topic.pending = []
      const batch = { candidates, topics: due.map(([name]) => name), dropped }
      dropped = 0
      return batch
    },
    /** The batch was delivered: each of its topics waits its window, which doubles, and so does every notice. */
    sent(batch, now) {
      lastSentAt = now
      for (const name of batch.topics) {
        const topic = topicOf(name)
        topic.nextAt = now + topic.window
        topic.window = Math.min(topic.window * 2, maxQuietMs)
      }
    },
    /** The batch could not be delivered: it waits again, and no window is spent. */
    putBack(batch) {
      for (const candidate of batch.candidates) topicOf(candidate.topic).pending.unshift(candidate)
      for (const topic of topics.values()) topic.pending.sort((a, b) => a.arrival - b.arrival)
      dropped += batch.dropped
    },
    /** A topic's current window, for tests and the log. */
    windowOf(name) {
      return topics.get(name)?.window ?? quietMs
    },
  }
}

/**
 * One notice from a batch: a one-line summary for the collapsed row, and the text. With a website, the text ends with
 * the bare address of the page that shows the matter (a notice is drawn as plain text): the question, when the
 * notice is about one question; else the Now page, where a stopped or stalled run says so.
 * @param {{ candidates: { key: string, summary: string, line: string }[], dropped: number }} batch
 * @param {{ id: string, name: string }} project
 * @param {string | null} [website] from `websiteOrigin`
 */
export function composeNotice(batch, project, website = null) {
  const projectName = project.name
  const [first] = batch.candidates
  const more = batch.candidates.length - 1 + batch.dropped
  const lines = batch.candidates.slice(0, LINES_MAX).map((candidate) => `- ${candidate.line}`)
  const left = batch.candidates.length - Math.min(batch.candidates.length, LINES_MAX) + batch.dropped
  if (left > 0) lines.push(`- and ${left} more`)
  const question = more === 0 && first.key.startsWith('question:') ? first.key.slice('question:'.length) : null
  const link = linkLine(website, question === null ? 'now' : 'question', project.id, { form: 'plain', id: question ?? undefined })
  return {
    summary: clip(`Ratchet, ${projectName}: ${first.summary}${more > 0 ? ` (and ${more} more)` : ''}`, SUMMARY_MAX),
    text: [
      `Ratchet, ${projectName}:`,
      ...lines,
      'The ratchet_status tool says where the run stands. Change the run only with ratchet commands: do not edit files under .ratchet/ or move ratchet/* branches by hand.',
      ...(link === null ? [] : [link]),
    ].join('\n'),
  }
}

/**
 * The message a notice is delivered as: the shape DSH's agent loop expects (`createUserMessage`), with this
 * plugin's own source kind, so DSH's web client shows it as a collapsed notice row.
 * @param {{ summary: string, text: string }} notice
 */
export function noticeMessage(notice) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: notice.text }],
    source: { kind: NOTICE_SOURCE, form: 'notice', summary: notice.summary },
  }
}

/**
 * Follow the run and deliver notices, every `config.wakeups.pollMs`, until `stop()`.
 *
 * The first poll only takes note of where the run stands (the journal's last sequence number, the questions open
 * now): what was there before the plugin started is not news. A failed read is logged once until a read
 * succeeds again.
 *
 * @param {object} options
 * @param {ReturnType<import('./lib.js').createBridge>} options.bridge
 * @param {{ project: string | null, website?: string | null, wakeups: { pollMs: number, quietMs: number } }} options.config
 * @param {(notice: { summary: string, text: string }) => Promise<'delivered' | 'not-live' | 'failed'> | 'delivered' | 'not-live' | 'failed'} options.deliver
 * @param {(message: string) => void} options.log
 * @param {() => number} [options.now]
 * @param {(callback: () => void, ms: number) => unknown} [options.schedule]
 * @param {(handle: unknown) => void} [options.cancel]
 * @returns {{ stop(): void, poll(): Promise<void> }} `poll` runs one round now (tests).
 */
export function startWakeups({ bridge, config, deliver, log, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const core = createWakeups({ quietMs: config.wakeups.quietMs })
  let cursor = null
  let known = new Set()
  let stopped = false
  let timer = null
  let lastProblem = null
  let running = null

  async function round() {
    const status = await readStatus(bridge, config.project)
    const at = now()
    if (cursor === null) {
      cursor = status.seq ?? 0
      known = new Set(status.forYou.map((question) => question.id))
    } else {
      // A journal that restarted below the cursor (a new state directory) is followed from its own end.
      if (typeof status.seq === 'number' && status.seq < cursor) cursor = status.seq
      for (let page = 0; page < PAGES_PER_POLL; page += 1) {
        const journal = await bridge.get(
          `/api/projects/${encodeURIComponent(status.project.id)}/journal?after=${cursor}&limit=${JOURNAL_PAGE}`,
        )
        const events = Array.isArray(journal?.events) ? journal.events : []
        for (const event of events) {
          core.offer([journalCandidate(event, at)])
          core.clear(event.type)
        }
        if (events.length > 0) cursor = events.at(-1).seq
        if (journal?.next === null || journal?.next === undefined || events.length === 0) break
      }
      core.offer(status.forYou.filter((question) => !known.has(question.id)).map(questionCandidate))
      known = new Set(status.forYou.map((question) => question.id))
    }
    const batch = core.take(at)
    if (batch === null) return
    let outcome = 'failed'
    try {
      outcome = await deliver(composeNotice(batch, status.project, config.website ?? null))
    } catch (error) {
      log(`wake-ups: the notice could not be delivered: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (outcome === 'delivered') core.sent(batch, now())
    else core.putBack(batch)
  }

  async function poll() {
    try {
      await round()
      lastProblem = null
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error)
      if (problem !== lastProblem) log(`wake-ups: ${problem}`)
      lastProblem = problem
    }
  }

  function next() {
    if (stopped) return
    timer = schedule(() => {
      running = poll().finally(next)
    }, config.wakeups.pollMs)
  }

  running = poll().finally(next)
  return {
    stop() {
      stopped = true
      cancel(timer)
    },
    poll: () => running.then(poll),
  }
}

/**
 * Deliver notices into one session through the host's agent registry: `inject` (no turn) or `followup` (a turn).
 * A session that is not live now gets its notice later; the plugin never resumes a session itself.
 * @param {{ get(id: string): { inject(message: object): void, followup(message: object): void } | undefined }} agents
 * @param {string} sessionId
 * @param {'inject' | 'followup'} mode
 */
export function deliverTo(agents, sessionId, mode) {
  return (notice) => {
    const agent = agents.get(sessionId)
    if (agent === undefined) return 'not-live'
    const message = noticeMessage(notice)
    if (mode === 'followup') agent.followup(message)
    else agent.inject(message)
    return 'delivered'
  }
}
