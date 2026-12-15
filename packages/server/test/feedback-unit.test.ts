import { DatabaseSync } from 'node:sqlite'
import {
  type Command,
  FEEDBACK_MAX_CHARS,
  FEEDBACK_MESSAGE_MAX_CHARS,
  type Feedback,
  FeedbackSchema,
  type JournalEvent,
  type Preview,
  routeCommand,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { feedbackView, type HopFacts, type StoredFeedback } from '../src/review/feedback/hops.ts'
import { anchorWords, messageOf, proposeRoute } from '../src/review/feedback/route.ts'
import { createFeedbackStore } from '../src/review/feedback/store.ts'

const c = (n: number) => n.toString(16).padStart(40, '0')
const preview = (extra: Partial<Preview> = {}): Preview => ({
  id: 'fld-1',
  source: 'folder',
  kind: 'image',
  label: 'Capture: home.png',
  evidence: 'rendered',
  commit: c(7),
  taskId: 'T2',
  attempt: 1,
  name: `${c(7)}/home.png`,
  mediaType: 'image/png',
  bytes: 10,
  sha256: null,
  createdAt: '2026-11-19T00:00:00.000Z',
  discovery: null,
  ...extra,
})

describe('feedback routes are proposed from what the comment is about (REV-6, ruling 21, WP E6.1)', () => {
  const statuses: Record<string, string> = { T1: 'ready', T2: 'accepted', T3: 'failed', T4: 'merged' }
  const facts = {
    taskStatus: (id: string) => statuses[id] ?? null,
    preview: (id: string) => (id === 'fld-1' ? preview() : id === 'fld-open' ? preview({ taskId: 'T3' }) : null),
  }
  it('sends words about open work to that task, and everything else to the planner, never to discovery', () => {
    expect(proposeRoute({ kind: 'task', taskId: 'T1' }, facts)).toEqual({ kind: 'task-guidance', taskId: 'T1' })
    expect(proposeRoute({ kind: 'task', taskId: 'T3' }, facts)).toEqual({ kind: 'task-guidance', taskId: 'T3' })
    expect(proposeRoute({ kind: 'task', taskId: 'T4' }, facts)).toEqual({ kind: 'planner-guidance', commit: null })
    const onPreview = { kind: 'preview' as const, previewId: 'fld-1', commit: c(7), region: null, time: null }
    expect(proposeRoute(onPreview, facts)).toEqual({ kind: 'planner-guidance', commit: c(7) })
    expect(proposeRoute({ ...onPreview, previewId: 'fld-open' }, facts)).toEqual({
      kind: 'task-guidance',
      taskId: 'T3',
    })
    expect(proposeRoute({ kind: 'requirement', requirementId: 'R01' }, facts)).toEqual({
      kind: 'planner-guidance',
      commit: null,
    })
    expect(proposeRoute({ kind: 'commit', commit: c(9) }, facts)).toEqual({ kind: 'planner-guidance', commit: c(9) })
  })

  it('says in the message what it is about, with the time and region, and carries the item id within Ratchet’s limit', () => {
    const about = anchorWords(
      {
        kind: 'preview',
        previewId: 'fld-1',
        commit: c(7),
        region: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
        time: 12.25,
      },
      preview(),
    )
    expect(about).toBe(
      `the preview “Capture: home.png” of version ${c(7).slice(0, 8)} (file ${c(7)}/home.png) at 0:12.3 in the area from 10 % to 40 % across and 20 % to 50 % down`,
    )
    const message = messageOf('fb-0123456789', 'The jump is too floaty.', about)
    expect(message).toMatch(/^The jump is too floaty\.\n\n\(Feedback fb-0123456789 from the review, about the preview/)
    const long = messageOf('fb-0123456789', 'x'.repeat(FEEDBACK_MAX_CHARS), 'y'.repeat(900))
    expect(long.length).toBeLessThanOrEqual(FEEDBACK_MESSAGE_MAX_CHARS)
    expect(long).toContain('fb-0123456789')
  })

  it('names the command and parameters that carry each route', () => {
    expect(routeCommand({ kind: 'task-guidance', taskId: 'T1' }, 'm')).toEqual({
      action: 'task.tell',
      params: { taskId: 'T1', text: 'm' },
    })
    expect(routeCommand({ kind: 'planner-guidance', commit: null }, 'm').action).toBe('plan.guidance')
    expect(routeCommand({ kind: 'directive' }, 'm').action).toBe('lessons.add')
    expect(routeCommand({ kind: 'discovery-change', element: 'E1', presentation: 'a'.repeat(64) }, 'm').params).toEqual(
      { elementId: 'E1', presentation: 'a'.repeat(64), feedback: 'm' },
    )
  })
})

describe('a feedback item’s hops, read from Ratchet’s records (REV-6, WP E6.2, E6.3)', () => {
  const item = (route: StoredFeedback['route'], commandId: string | null = 'cmd-1'): StoredFeedback => ({
    id: 'fb-abc',
    projectId: 'p',
    anchor: { kind: 'task', taskId: 'T1' },
    text: 'Use a loop',
    message: 'Use a loop\n\n(Feedback fb-abc …)',
    author: 'owner',
    createdAt: '2026-11-19T01:00:00.000Z',
    proposedRoute: { kind: 'task-guidance', taskId: 'T1' },
    route,
    commandId,
  })
  const command = (state: Command['state'], document: unknown = null, outcome = 'ok'): Command =>
    ({
      id: 'cmd-1',
      projectId: 'p',
      action: 'task.tell',
      state,
      createdAt: '2026-11-19T01:00:01.000Z',
      finishedAt: state === 'done' || state === 'failed' ? '2026-11-19T01:00:02.000Z' : null,
      result:
        state === 'done' || state === 'failed'
          ? { outcome, message: outcome === 'ok' ? null : 'refused: x', document }
          : null,
    }) as unknown as Command
  let seq = 0
  const ev = (type: string, ts: string, fields: Record<string, unknown>): JournalEvent =>
    ({ seq: ++seq, ts, type, ...fields }) as JournalEvent
  const facts = (cmd: Command | null, events: JournalEvent[], files: Record<string, string> = {}): HopFacts => ({
    command: cmd,
    events: (type) => events.filter((e) => e.type === type),
    readText: async (path) => files[path] ?? null,
  })
  const kinds = (f: Feedback) => f.hops.map((h) => h.hop)

  it('is received until its command is done, and failed with Ratchet’s words when the command failed', async () => {
    const guided = { kind: 'task-guidance' as const, taskId: 'T1' }
    expect((await feedbackView(item(null, null), facts(null, []))).state).toBe('received')
    expect((await feedbackView(item(guided), facts(command('running'), []))).state).toBe('received')
    const failed = await feedbackView(item(guided), facts(command('done', null, 'refused'), []))
    expect(failed).toMatchObject({ state: 'failed', problem: 'refused: x' })
    expect(v.safeParse(FeedbackSchema, failed).success).toBe(true)
  })

  it('task guidance: received → routed → in the brief of try N → accepted in commit X', async () => {
    const guided = { kind: 'task-guidance' as const, taskId: 'T1' }
    const events = [
      ev('guidance.briefed', '2026-11-19T01:05:00.000Z', { taskId: 'T9', attempt: 1, guidanceIds: ['G1'] }),
      ev('guidance.briefed', '2026-11-19T01:06:00.000Z', { taskId: 'T1', attempt: 2, guidanceIds: ['G1'] }),
      ev('integrate.result', '2026-11-19T01:07:00.000Z', { taskId: 'T1', attempt: 1, to: c(1) }), // an earlier try
      ev('integrate.result', '2026-11-19T01:09:00.000Z', { taskId: 'T1', attempt: 2, to: c(2) }),
    ]
    const view = await feedbackView(item(guided), facts(command('done', { guidanceId: 'G1' }), events))
    expect(kinds(view)).toEqual(['received', 'routed', 'in-brief', 'accepted'])
    expect(view.hops[2]).toMatchObject({ taskId: 'T1', attempt: 2, at: '2026-11-19T01:06:00.000Z' })
    expect(view.hops[3]).toMatchObject({ commit: c(2), attempt: 2 })
    expect(view).toMatchObject({ state: 'accepted', tasks: ['T1'] })
    expect(v.safeParse(FeedbackSchema, view).success).toBe(true)
  })

  it('planner guidance: in the first later plan whose prompt carries the id, linked to the tasks that plan made', async () => {
    const events = [
      ev('plan.result', '2026-11-19T00:59:00.000Z', { n: 3 }), // before routing
      ev('plan.result', '2026-11-19T01:10:00.000Z', { n: 4 }),
      ev('plan.result', '2026-11-19T01:20:00.000Z', { n: 5 }),
      ev('integrate.result', '2026-11-19T01:30:00.000Z', { taskId: 'T8', attempt: 1, to: c(8) }),
    ]
    const files = {
      'plans/3/planner.prompt.md': 'fb-abc',
      'plans/4/planner.prompt.md': 'nothing here',
      'plans/5/planner.prompt.md': 'Operator guidance …(Feedback fb-abc from the review…)',
      'plans/5/result.json': JSON.stringify({
        tasks: [
          { taskId: 'T7', admitted: true },
          { taskId: 'T8', admitted: true },
          { taskId: 'T9', admitted: false },
        ],
      }),
    }
    const view = await feedbackView(
      item({ kind: 'planner-guidance', commit: null }),
      facts(command('done'), events, files),
    )
    expect(kinds(view)).toEqual(['received', 'routed', 'in-plan', 'accepted'])
    expect(view.hops[2]).toMatchObject({ plan: 5 })
    expect(view.tasks).toEqual(['T7', 'T8'])
    expect(view.hops[3]).toMatchObject({ taskId: 'T8', commit: c(8) })
    // A plan that ran and came to nothing still read the guidance (Ratchet answers "no").
    const empty = { ...command('done', { ran: true, n: 5 }, 'no') }
    const nothing = await feedbackView(
      item({ kind: 'planner-guidance', commit: null }),
      facts(empty, events.slice(0, 3), { ...files, 'plans/5/result.json': '{"tasks":[]}' }),
    )
    expect(nothing).toMatchObject({ state: 'in-plan', tasks: [] })
    const notRun = await feedbackView(
      item({ kind: 'planner-guidance', commit: null }),
      facts(command('done', { ran: false }, 'no'), events),
    )
    expect(notRun.state).toBe('failed')
  })

  it('a directive: in the first brief written after routing that carries the id', async () => {
    const events = [
      ev('attempt.start', '2026-11-19T01:01:00.000Z', { taskId: 'T5', attempt: 1 }),
      ev('attempt.start', '2026-11-19T01:02:00.000Z', { taskId: '../x', attempt: 1 }), // never read
      ev('attempt.start', '2026-11-19T01:03:00.000Z', { taskId: 'T6', attempt: 2 }),
    ]
    const files = { 'evidence/T5/1/brief.md': 'no id', 'evidence/T6/2/brief.md': 'Lessons: … fb-abc …' }
    const view = await feedbackView(item({ kind: 'directive' }), facts(command('done'), events, files))
    expect(kinds(view)).toEqual(['received', 'routed', 'in-brief'])
    expect(view.hops[2]).toMatchObject({ taskId: 'T6', attempt: 2 })
  })
})

describe('the feedback store', () => {
  it('keeps items newest first per project and records a route once', () => {
    for (const store of [createFeedbackStore(null), createFeedbackStore(new DatabaseSync(':memory:'))]) {
      const base = {
        projectId: 'p',
        anchor: { kind: 'task' as const, taskId: 'T1' },
        text: 't',
        message: 'm',
        author: 'owner',
        proposedRoute: { kind: 'directive' as const },
        route: null,
        commandId: null,
      }
      store.add({ ...base, id: 'fb-1', createdAt: '2026-11-19T01:00:00.000Z' })
      store.add({ ...base, id: 'fb-2', createdAt: '2026-11-19T02:00:00.000Z' })
      store.add({ ...base, id: 'fb-3', projectId: 'q', createdAt: '2026-11-19T03:00:00.000Z' })
      expect(store.list('p').map((i) => i.id)).toEqual(['fb-2', 'fb-1'])
      expect(store.route('p', 'fb-1', { kind: 'directive' }, 'cmd-1')).toBe(true)
      expect(store.route('p', 'fb-1', { kind: 'directive' }, 'cmd-2')).toBe(false)
      expect(store.get('p', 'fb-1')).toMatchObject({ commandId: 'cmd-1', route: { kind: 'directive' } })
      expect(store.get('q', 'fb-1')).toBeNull()
    }
  })
})
