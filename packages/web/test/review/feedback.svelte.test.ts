import { type Feedback, internalTermsIn, type Preview } from '@ratchet-ui/shared'
import { flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FeedbackStore, followFeedback } from '../../src/routes/review/feedback.svelte.ts'
import { hopWords, routeChoices, routeWords, stateWords } from '../../src/routes/review/feedback-words.ts'
import { PreviewsStore } from '../../src/routes/review/previews.svelte.ts'

const c = (n: number) => n.toString(16).padStart(40, '0')
const item = (extra: Partial<Feedback> = {}): Feedback => ({
  id: 'fb-1',
  anchor: { kind: 'preview', previewId: 'p1', commit: c(7), region: null, time: null },
  text: 'Too floaty',
  message: 'Too floaty\n\n(Feedback fb-1 …)',
  author: 'owner',
  createdAt: '2026-11-19T01:00:00.000Z',
  proposedRoute: { kind: 'planner-guidance', commit: c(7) },
  route: null,
  commandId: null,
  state: 'received',
  hops: [
    {
      hop: 'received',
      at: '2026-11-19T01:00:00.000Z',
      taskId: null,
      attempt: null,
      plan: null,
      commit: null,
      commandId: null,
    },
  ],
  tasks: [],
  problem: null,
  ...extra,
})

/** A fetch whose answers are released by hand, in any order. */
function deferredFetch() {
  const pending: { url: string; resolve: (r: Response) => void }[] = []
  const fetcher = ((url: string) =>
    new Promise<Response>((resolve) => pending.push({ url: String(url), resolve }))) as unknown as typeof fetch
  return { fetcher, pending }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('feedback in words (REV-5, REV-6)', () => {
  it('offers the proposal first, then the planner and a lesson; a formal change only where an element is reviewed', () => {
    const task = item({
      anchor: { kind: 'task', taskId: 'T1' },
      proposedRoute: { kind: 'task-guidance', taskId: 'T1' },
    })
    expect(routeChoices(task, null).map((r) => r.kind)).toEqual(['task-guidance', 'planner-guidance', 'directive'])
    expect(routeChoices(item(), null)).toEqual([{ kind: 'planner-guidance', commit: c(7) }, { kind: 'directive' }])
    const discovery = { element: 'E1', presentation: 'a'.repeat(64) }
    expect(routeChoices(item(), discovery).at(-1)).toEqual({ kind: 'discovery-change', ...discovery })
    for (const route of routeChoices(task, discovery)) {
      const words = routeWords(route)
      expect(internalTermsIn(`${words.label} ${words.detail}`), route.kind).toEqual([])
    }
    expect(routeWords({ kind: 'discovery-change', ...discovery }).detail).toMatch(/held back/)
  })

  it('says where an item has got to', () => {
    expect(stateWords(item())).toEqual({ label: 'Not sent yet', tone: 'wait' })
    expect(stateWords(item({ route: { kind: 'directive' }, commandId: 'x' })).label).toBe('Sending')
    expect(stateWords(item({ state: 'failed', route: { kind: 'directive' }, commandId: 'x' })).tone).toBe('bad')
    const at = '2026-11-19T01:05:00.000Z'
    const base = { at, taskId: 'T1', attempt: 2, plan: null, commit: null, commandId: null }
    expect(hopWords({ ...base, hop: 'in-brief' })).toBe('In the brief of T1, try 2')
    expect(hopWords({ ...base, hop: 'in-plan', plan: 5 })).toBe('Read by plan 5')
    expect(hopWords({ ...base, hop: 'accepted', commit: c(9) })).toBe(`Accepted in ${c(9).slice(0, 8)} (T1)`)
  })
})

describe('the feedback store', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('routes an item by issuing its command through the queue first, then telling the server which command it was', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`)
        return json({ id: 'cmd-9', projectId: 'p', action: 'lessons.add', state: 'queued' }, 202)
      }),
    )
    const own = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`)
      return json(item({ route: { kind: 'directive' }, commandId: 'cmd-9' }))
    }) as unknown as typeof fetch
    const store = new FeedbackStore('p', {}, own)
    store.items = [item()]
    const routed = await store.route(item(), { kind: 'directive' })
    expect(calls[0]).toMatch(/^POST \/api\/projects\/p\/commands .*"action":"lessons.add".*"text":"Too floaty/)
    expect(calls[1]).toBe('PATCH /api/projects/p/feedback/fb-1 {"route":{"kind":"directive"},"commandId":"cmd-9"}')
    expect(routed.commandId).toBe('cmd-9')
    expect(store.items[0]?.commandId).toBe('cmd-9')
  })

  it('sends guidance for a task through the guidance service, naming the item; without one, through the queue', async () => {
    const calls: string[] = []
    const routed = item({ route: { kind: 'task-guidance', taskId: 'T1' }, commandId: 'cmd-g' })
    const own = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`)
      if (url.endsWith('/guidance')) return json({ id: 'g1', commandId: 'cmd-g', state: 'queued' }, 202)
      return json(routed)
    }) as unknown as typeof fetch
    const store = new FeedbackStore('p', {}, own)
    await store.route(item(), { kind: 'task-guidance', taskId: 'T1' })
    expect(JSON.parse(calls[0]?.split(' ').slice(2).join(' ') ?? '{}')).toEqual({
      target: { kind: 'task', taskId: 'T1' },
      text: 'Too floaty\n\n(Feedback fb-1 …)',
      feedbackId: 'fb-1',
    })
    expect(calls[1]).toBe(
      'PATCH /api/projects/p/feedback/fb-1 {"route":{"kind":"task-guidance","taskId":"T1"},"commandId":"cmd-g"}',
    )

    // A server without the guidance service: the queue carries it.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ id: 'cmd-q', projectId: 'p', action: 'task.tell', state: 'queued' }, 202)),
    )
    const bare = vi.fn(async (url: string) =>
      url.endsWith('/guidance') ? json({ error: { code: 'not_found', message: 'no' } }, 404) : json(routed),
    ) as unknown as typeof fetch
    await new FeedbackStore('p', {}, bare).route(item(), { kind: 'task-guidance', taskId: 'T1' })
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/projects/p/commands')
    expect(JSON.parse(String(vi.mocked(bare).mock.calls.at(-1)?.[1]?.body))).toMatchObject({ commandId: 'cmd-q' })
  })

  it('asks the server once when a component loads it: loading does not make the caller load again', async () => {
    // A panel loads its store in an effect. Reading the store's own state while loading subscribed that effect
    // to it, so each answer ran the effect again: three reads per panel on every Review page (two panels).
    const { fetcher, pending } = deferredFetch()
    const feedback = new FeedbackStore('p', { commit: c(1) }, fetcher)
    const stop = $effect.root(() => {
      $effect(() => {
        void feedback.load()
      })
    })
    try {
      flushSync()
      expect(pending).toHaveLength(1)
      pending[0]?.resolve(json({ items: [item()] }))
      await vi.waitFor(() => expect(feedback.status).toBe('ready'))
      flushSync()
      await Promise.resolve()
      flushSync()
      expect(pending).toHaveLength(1)
    } finally {
      stop()
    }
  })

  it('preserves a draft saved while an older read was in flight', async () => {
    const { fetcher, pending } = deferredFetch()
    const store = new FeedbackStore('p', {}, fetcher)
    const old = store.load()
    const draft = item()
    const saved = store.create(draft.anchor, draft.text)
    pending[1]?.resolve(json(draft))
    await saved
    pending[0]?.resolve(json({ items: [] }))
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    expect(store.items).toEqual([draft])
    pending[2]?.resolve(json({ items: [draft, item({ id: 'older' })] }))
    await old
    expect(store.items.map((i) => i.id)).toEqual(['fb-1', 'older'])
  })

  it('polls only sent feedback and stops after release, even during a slow request', async () => {
    vi.useFakeTimers()
    const { fetcher, pending } = deferredFetch()
    const store = new FeedbackStore('p', {}, fetcher)
    const stop = $effect.root(() => followFeedback(() => store))
    try {
      flushSync()
      pending[0]?.resolve(json({ items: [item()] }))
      await vi.advanceTimersByTimeAsync(10000)
      flushSync()
      expect(pending).toHaveLength(1)
      store.items = [item({ commandId: 'sent', route: { kind: 'directive' } })]
      flushSync()
      await vi.advanceTimersByTimeAsync(15000)
      expect(pending).toHaveLength(2)
      stop()
      pending[1]?.resolve(json({ items: [] }))
      await vi.advanceTimersByTimeAsync(10000)
      expect(store.items[0]?.commandId).toBe('sent')
      expect(pending).toHaveLength(2)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('keeps the newest answer when an older one arrives last (feedback and previews alike)', async () => {
    const { fetcher, pending } = deferredFetch()
    const feedback = new FeedbackStore('p', { commit: c(1) }, fetcher)
    const first = feedback.load()
    const second = feedback.load()
    pending[1]?.resolve(json({ items: [item({ id: 'fb-new' })] }))
    await second
    pending[0]?.resolve(json({ items: [item({ id: 'fb-old' })] }))
    await first
    expect(feedback.items.map((i) => i.id)).toEqual(['fb-new'])

    const previews = deferredFetch()
    const store = new PreviewsStore('p', previews.fetcher)
    const preview = (id: string): Preview => ({
      id,
      source: 'folder',
      kind: 'image',
      label: id,
      evidence: 'rendered',
      commit: c(1),
      taskId: null,
      attempt: null,
      name: null,
      mediaType: 'image/png',
      bytes: null,
      sha256: null,
      createdAt: '2026-11-19T00:00:00.000Z',
      discovery: null,
    })
    const older = store.load(c(1))
    const newer = store.load(c(2))
    previews.pending[1]?.resolve(json({ previews: [preview('of-2')] }))
    await newer
    previews.pending[0]?.resolve(json({ previews: [preview('of-1')] }))
    await older
    expect(store.previews.map((p) => p.id)).toEqual(['of-2'])
  })
})
