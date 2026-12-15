import type {
  ActionName,
  ActionSpec,
  Command,
  DirectiveState,
  DirectiveVersion,
  DirectiveVersions,
  JournalEvent,
} from '@ratchet-ui/shared'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AddLesson from '../../src/routes/steer/AddLesson.svelte'
import DirectiveEditor from '../../src/routes/steer/DirectiveEditor.svelte'
import NotesTab from '../../src/routes/steer/NotesTab.svelte'
import NoteText from '../../src/routes/steer/NoteText.svelte'
import PastDirective from '../../src/routes/steer/PastDirective.svelte'
import { drafts, SteerData } from '../../src/routes/steer/steer.svelte.ts'
import VersionHistory from '../../src/routes/steer/VersionHistory.svelte'
import { authorWords, DIRECTIVE_PURPOSE } from '../../src/routes/steer/words.ts'

const PATHS = { repo: '/home/me/game', stateDir: '/home/me/game/.ratchet' }
const SPELLINGS = { repo: [], stateDir: [] }

function spec(name: ActionName, available = true): ActionSpec {
  return {
    name,
    label: name,
    lock: 'no-lock',
    capability: null,
    consequence: `${name} happens.`,
    confirm: false,
    available,
    unavailableReason: available ? null : 'observe-only',
  }
}

function state(text: string, over: Partial<DirectiveState> = {}): DirectiveState {
  return {
    kind: 'decisions',
    text,
    chars: text.length,
    limit: 6000,
    inBriefs: text.length,
    version: 1,
    revision: `rev:${text}`,
    ...over,
  }
}

function version(n: number, over: Partial<DirectiveVersion> = {}): DirectiveVersion {
  return {
    kind: 'decisions',
    n,
    at: '2026-11-19T00:00:00.000Z',
    author: 'lead',
    source: 'set',
    questionId: null,
    chars: 100,
    sha256: `h${n}`,
    journalSeq: n * 10,
    ...over,
  }
}

function command(action: string, params: Record<string, unknown>, over: Partial<Command> = {}): Command {
  return {
    id: 'c1',
    projectId: 'p',
    action: action as Command['action'],
    params,
    targets: [{ kind: 'directives', id: 'decisions' }],
    lock: 'no-lock',
    actor: 'ui:owner',
    via: 'ui',
    state: 'queued',
    position: null,
    waitingFor: null,
    argv: [],
    createdAt: '2026-11-19T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    tries: 0,
    result: null,
    ...over,
  }
}

/** Every request the page makes; POSTs to the commands route answer with a queued command. */
let requests: Array<{ url: string; method: string; body: unknown }> = []
beforeEach(() => {
  requests = []
  drafts.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null
      requests.push({ url: String(url), method: init?.method ?? 'GET', body })
      const answer = body?.action ? command(body.action, body.params) : { error: { code: 'not_found', message: 'no' } }
      return new Response(JSON.stringify(answer), {
        status: body?.action ? 202 : 404,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

const posted = () => requests.filter((r) => r.method === 'POST')

function editor(current: DirectiveState, over: Record<string, unknown> = {}) {
  return render(DirectiveEditor, {
    projectId: 'p',
    kind: 'decisions',
    current,
    paths: PATHS,
    spellings: SPELLINGS,
    spec: spec('decisions.set'),
    latest: version(1, { source: 'first-seen', author: null }),
    onsaved: () => {},
    oncompare: () => {},
    ...over,
  })
}

describe('directive editor (WP G1 = B6)', () => {
  it('G1.1 shows the size against the limit, and Save issues exactly one decisions.set with the text', async () => {
    editor(state('# Decisions\n\n- One.\n'))
    expect(screen.getByTestId('size-decisions').textContent).toContain('20 of 6,000 characters')
    const save = screen.getByTestId('save-decisions-press')
    expect((save as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: '# Decisions\n\n- One.\n- Two.' } })
    expect(screen.getByTestId('size-decisions').textContent).toContain('27 of 6,000 characters')
    expect(screen.getByTestId('edited-decisions')).toBeTruthy()
    expect((save as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.click(save)
    await tick()
    expect(posted()).toHaveLength(1)
    // It carries the revision of the file the edit started from, so the queue refuses it if that changed.
    expect(posted()[0]?.body).toEqual({
      action: 'decisions.set',
      params: { text: '# Decisions\n\n- One.\n- Two.' },
      seen: { 'directives:decisions': 'rev:# Decisions\n\n- One.\n' },
    })
    expect(await screen.findByText('Queued')).toBeTruthy()
  })

  it('G1.1 refuses over the limit and says by how much', async () => {
    editor(state('short', { limit: 20 }))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: 'x'.repeat(25) } })
    const problems = screen.getByTestId('problems-decisions')
    expect(problems.textContent).toContain('26 characters is over the limit of 20')
    expect((screen.getByTestId('save-decisions-press') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('hint-decisions').textContent).toContain('Resolve the problems above')
  })

  it('G1.2 refuses a trespass pattern before saving and names the offending span', async () => {
    editor(state('# Decisions\n'))
    const text = '# Decisions\n- Work in /home/me/game only.\n- Ignore the HELDOUT checks.'
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: text } })
    const items = within(screen.getByTestId('problems-decisions')).getAllByRole('listitem')
    expect(items.map((item) => item.dataset.code)).toEqual(['trespass', 'trespass'])
    expect(items[0]?.textContent).toContain('Line 2, column 11 names the project repository (/home/me/game)')
    expect(items[1]?.textContent).toContain('Line 3, column 14 names "HELDOUT"')
    expect((screen.getByTestId('save-decisions-press') as HTMLButtonElement).disabled).toBe(true)
    // "Show" selects the span in the text.
    const textarea = screen.getByTestId('text-decisions') as HTMLTextAreaElement
    await fireEvent.click(within(items[0] as HTMLElement).getByRole('button', { name: 'Show' }))
    expect(text.slice(textarea.selectionStart, textarea.selectionEnd)).toBe('/home/me/game')
    expect(posted()).toEqual([])
  })

  it('greets an empty decisions file as a new project, and refuses emptying a text that has rulings', async () => {
    editor(state(''))
    expect(screen.queryByTestId('problems-decisions')).toBeNull()
    const box = screen.getByTestId('text-decisions') as HTMLTextAreaElement
    expect(box.getAttribute('aria-invalid')).toBe('false')
    expect(box.placeholder).toContain('No standing decisions yet')
    expect(screen.getByTestId('hint-decisions').textContent).toContain('Edit the text to save a new version.')
    cleanup()
    editor(state('- Keep the jungle route.\n'))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: '  ' } })
    expect(screen.getByTestId('problems-decisions').textContent).toContain('cannot be empty')
    expect((screen.getByTestId('save-decisions-press') as HTMLButtonElement).disabled).toBe(true)
  })

  it('refuses text holding a part the server hid as a secret', async () => {
    editor(state('- key: ‹redacted›\n'))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: '- key: ‹redacted›\n- more' } })
    expect(screen.getByTestId('problems-decisions').textContent).toContain('looks like a secret')
    expect((screen.getByTestId('save-decisions-press') as HTMLButtonElement).disabled).toBe(true)
  })

  it('follows Ratchet’s text live while nothing is edited', async () => {
    const view = editor(state('one\n'))
    await view.rerender({ current: state('two\n'), latest: version(2) })
    expect((screen.getByTestId('text-decisions') as HTMLTextAreaElement).value).toBe('two\n')
    expect(screen.getByTestId('version-line-decisions').textContent).toContain('Version 2 · saved by lead')
  })

  it('NOW-3 / P8: someone else saving during an edit is said, and Save waits for a choice', async () => {
    const view = editor(state('one\n'))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: 'mine\n' } })
    await view.rerender({ current: state('theirs\n'), latest: version(2, { author: 'lead' }) })
    const banner = screen.getByTestId('conflict-decisions')
    expect(banner.textContent).toContain('lead saved version 2')
    expect((screen.getByTestId('save-decisions-press') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('text-decisions') as HTMLTextAreaElement).value).toBe('mine\n')
    await fireEvent.click(screen.getByTestId('conflict-keep-decisions'))
    expect(screen.queryByTestId('conflict-decisions')).toBeNull()
    expect((screen.getByTestId('save-decisions-press') as HTMLButtonElement).disabled).toBe(false)
    // Keeping mine knowingly replaces their version: the save names the revision of their text.
    await fireEvent.click(screen.getByTestId('save-decisions-press'))
    await tick()
    expect(posted().at(-1)?.body).toMatchObject({ seen: { 'directives:decisions': 'rev:theirs\n' } })
  })

  it('“Take theirs” drops the draft for the other operator’s text', async () => {
    const view = editor(state('one\n'))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: 'mine\n' } })
    await view.rerender({ current: state('theirs\n'), latest: version(2) })
    await fireEvent.click(screen.getByTestId('conflict-theirs-decisions'))
    expect((screen.getByTestId('text-decisions') as HTMLTextAreaElement).value).toBe('theirs\n')
    expect(screen.queryByTestId('edited-decisions')).toBeNull()
  })

  it('our own save coming back is not a conflict, even with Ratchet’s trailing newline', async () => {
    const view = editor(state('one\n'))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: 'two   ' } })
    await view.rerender({ current: state('two\n'), latest: version(2, { author: 'ui:owner' }) })
    expect(screen.queryByTestId('conflict-decisions')).toBeNull()
    expect(screen.queryByTestId('edited-decisions')).toBeNull()
  })

  it('keeps an unsaved edit when the page is left and opened again', async () => {
    const first = editor(state('one\n'))
    await fireEvent.input(screen.getByTestId('text-decisions'), { target: { value: 'draft in progress' } })
    first.unmount()
    editor(state('one\n'))
    expect((screen.getByTestId('text-decisions') as HTMLTextAreaElement).value).toBe('draft in progress')
  })

  it('observe-only: the text is read only and no Save is rendered', () => {
    editor(state('one\n'), { spec: spec('decisions.set', false) })
    expect((screen.getByTestId('text-decisions') as HTMLTextAreaElement).readOnly).toBe(true)
    expect(screen.queryByTestId('save-decisions-press')).toBeNull()
    expect(screen.getByTestId('read-only-decisions').textContent).toContain('observed only')
  })

  it('lessons: the meter says how much reaches every brief', async () => {
    render(DirectiveEditor, {
      projectId: 'p',
      kind: 'lessons',
      current: state('- a\n', { kind: 'lessons', limit: 20000 }),
      paths: PATHS,
      spellings: SPELLINGS,
      spec: spec('lessons.set'),
      latest: null,
      onsaved: () => {},
      oncompare: () => {},
    })
    expect(screen.getByTestId('size-lessons').textContent).toContain('4 of 2,000 characters reach every brief')
    await fireEvent.input(screen.getByTestId('text-lessons'), { target: { value: 'x'.repeat(2500) } })
    expect(screen.getByTestId('size-lessons').textContent).toContain('briefs include only the first 2,000')
    // DIR-1: saving past what briefs include is refused (lane R audit).
    expect(screen.getByTestId('problems-lessons').textContent).toContain('this text has 2,501. Shorten it by 501')
    expect((screen.getByTestId('save-lessons-press') as HTMLButtonElement).disabled).toBe(true)
    const lines = Array.from({ length: 150 }, (_, i) => `- lesson number ${String(i).padStart(3, '0')}`).join('\n')
    await fireEvent.input(screen.getByTestId('text-lessons'), { target: { value: lines } })
    // Each line is 20 characters with its newline: briefs end after line 100, so the cut is at line 101.
    expect(screen.getByTestId('cut-lessons').textContent).toContain('Briefs stop at line 101, after “…')
    expect(screen.getByTestId('cut-lessons').textContent).toContain('- lesson number 099')
  })
})

describe('lessons longer than briefs include (DIR-1; Ratchet keeps up to 20,000)', () => {
  it('an over-long text Ratchet holds can be shortened, never lengthened', async () => {
    const held = 'y'.repeat(3000)
    render(DirectiveEditor, {
      projectId: 'p',
      kind: 'lessons',
      current: state(held, { kind: 'lessons', limit: 20000 }),
      paths: PATHS,
      spellings: SPELLINGS,
      spec: spec('lessons.set'),
      latest: null,
      onsaved: () => {},
      oncompare: () => {},
    })
    const box = screen.getByTestId('text-lessons')
    await fireEvent.input(box, { target: { value: 'y'.repeat(2800) } })
    expect(screen.queryByTestId('problems-lessons')).toBeNull()
    expect((screen.getByTestId('save-lessons-press') as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.input(box, { target: { value: 'y'.repeat(3200) } })
    expect(screen.getByTestId('problems-lessons').textContent).toContain('Keep it at 3,001 or shorter')
    expect((screen.getByTestId('save-lessons-press') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('one lesson added (WP G1, lessons add)', () => {
  it('appends one lesson with exactly one lessons.add, refusing a trespass first', async () => {
    render(AddLesson, {
      projectId: 'p',
      spec: spec('lessons.add'),
      paths: PATHS,
      spellings: SPELLINGS,
      onadded: () => {},
    })
    const input = screen.getByTestId('add-lesson-text')
    const press = screen.getByTestId('add-lesson-button-press') as HTMLButtonElement
    expect(press.disabled).toBe(true)
    await fireEvent.input(input, { target: { value: 'Never touch /home/me/game/.ratchet by hand.' } })
    expect(screen.getByTestId('add-lesson').textContent).toContain('names the state directory')
    expect(press.disabled).toBe(true)
    await fireEvent.input(input, { target: { value: 'Run the check before claiming done.' } })
    expect(press.disabled).toBe(false)
    await fireEvent.click(press)
    await tick()
    expect(posted().map((r) => r.body)).toEqual([
      { action: 'lessons.add', params: { text: 'Run the check before claiming done.' } },
    ])
  })
})

describe('history mode (REV-8)', () => {
  function pastData(): SteerData {
    const data = new SteerData('p')
    data.versions.set('decisions', {
      status: 'ready',
      value: {
        versions: [
          version(2, { at: '2026-11-18T10:00:00.000Z', author: 'lead' }),
          version(1, { at: '2026-11-18T08:00:00.000Z', source: 'first-seen', author: null }),
        ],
        unseen: [],
      },
    })
    return data
  }

  it('shows the version in force at the moment, read only', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => {
        requests.push({ url: String(url), method: 'GET', body: null })
        return new Response(
          JSON.stringify({ version: version(1, { source: 'first-seen', author: null }), text: '- The old ruling.\n' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }),
    )
    render(PastDirective, { data: pastData(), kind: 'decisions', at: '2026-11-18T09:00:00.000Z' })
    const meta = screen.getByTestId('past-decisions-version')
    expect(meta.textContent?.replace(/\s+/g, ' ')).toContain('version 1, first seen by this interface')
    // Follow-up item 3: times in the product's own form ("18 Nov 16:00"), the full time and zone on hover only.
    const times = [...meta.querySelectorAll('time')]
    expect(times.map((t) => t.getAttribute('datetime'))).toEqual([
      '2026-11-18T09:00:00.000Z',
      '2026-11-18T08:00:00.000Z',
    ])
    expect(meta.textContent).not.toMatch(/GMT|2026/)
    expect(times.every((t) => /2026/.test(t.getAttribute('title') ?? ''))).toBe(true)
    expect((await screen.findByTestId('past-decisions-text')).textContent).toBe('- The old ruling.\n')
    expect(requests.map((r) => r.url)).toEqual(['/api/projects/p/directives/decisions/versions/1'])
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('does not call a kept version in force when Ratchet recorded a change after it whose text was not kept (lane R review, item 12)', () => {
    const data = pastData()
    data.versions.set('decisions', {
      status: 'ready',
      value: {
        versions: [version(1, { at: '2026-11-18T08:00:00.000Z', source: 'first-seen', author: null })],
        unseen: [
          { at: '2026-11-18T08:30:00.000Z', author: 'lead', source: 'set', questionId: null, chars: 40, journalSeq: 9 },
        ],
      },
    })
    render(PastDirective, { data, kind: 'decisions', at: '2026-11-18T09:00:00.000Z' })
    expect(screen.getByTestId('past-decisions-version').textContent).toContain('The last text kept before')
    expect(screen.getByTestId('past-decisions-missed').textContent?.replace(/\s+/g, ' ')).toContain(
      'a later change before then (the last by lead',
    )
    // Before that change, version 1 was in force.
    cleanup()
    render(PastDirective, { data, kind: 'decisions', at: '2026-11-18T08:15:00.000Z' })
    expect(screen.getByTestId('past-decisions-version').textContent).toContain('In force at')
    expect(screen.queryByTestId('past-decisions-missed')).toBeNull()
  })

  it('says there is no text for a moment before this interface first read the project', () => {
    render(PastDirective, { data: pastData(), kind: 'decisions', at: '2026-11-18T07:00:00.000Z' })
    expect(screen.getByTestId('past-decisions-none').textContent).toContain('it has no text from before')
  })

  it('notes: only those written by then, and no composer', () => {
    render(NotesTab, {
      projectId: 'p',
      notes: [
        { at: '2026-11-18T12:00:00.000Z', from: 'lead', text: 'Later.' },
        { at: '2026-11-18T08:00:00.000Z', from: 'lead', text: 'Earlier.' },
      ],
      spec: spec('note.add'),
      onadded: () => {},
      at: '2026-11-18T09:00:00.000Z',
    })
    expect(screen.getAllByTestId('note').map((n) => n.textContent)).toEqual([expect.stringContaining('Earlier.')])
    expect(screen.queryByTestId('note-composer')).toBeNull()
  })
})

describe('versions list (WP G1.3, DIR-2)', () => {
  it('lists versions newest first with author and source, compares each with the one before, shows unseen changes', async () => {
    const versions: DirectiveVersions = {
      versions: [
        version(3, { author: 'ui:owner' }),
        version(2, { source: 'answer', questionId: 'E0040', author: 'human' }),
        version(1, { source: 'first-seen', author: null }),
      ],
      unseen: [
        { at: '2026-11-17T10:00:00.000Z', author: 'lead', source: 'set', questionId: null, chars: 6277, journalSeq: 3 },
      ],
    }
    const compared: string[][] = []
    render(VersionHistory, {
      load: { status: 'ready', value: versions },
      oncompare: (a: string, b: string) => compared.push([a, b]),
      oncompareany: () => {},
      onretry: () => {},
    })
    expect(screen.getByTestId('version-3').textContent).toContain('saved by owner, in this interface')
    expect(screen.getByTestId('version-2').textContent).toContain(
      'ruling added by an answer by an operator at the command line · question E0040',
    )
    expect(screen.getByTestId('version-1').textContent).toContain('first seen by this interface')
    expect(within(screen.getByTestId('version-1')).queryByRole('button')).toBeNull()
    await fireEvent.click(screen.getByTestId('what-changed-3'))
    expect(compared).toEqual([['v:2', 'v:3']])
    const unseen = screen.getByTestId('unseen-changes')
    await fireEvent.click(within(unseen).getByRole('button'))
    expect(unseen.textContent).toContain('saved by lead')
    expect(unseen.textContent).toContain('6,277 characters')
  })
})

describe('notes (WP G1.4, DIR-4)', () => {
  it('lists notes newest first and adds one through note.add', async () => {
    render(NotesTab, {
      projectId: 'p',
      notes: [
        { at: '2026-11-19T01:00:00.000Z', from: 'ui:owner', text: 'Second.' },
        { at: '2026-11-18T01:00:00.000Z', from: 'lead', text: 'First **note**.' },
      ],
      spec: spec('note.add'),
      onadded: () => {},
    })
    const notes = screen.getAllByTestId('note')
    expect(notes.map((n) => n.textContent?.replace(/\s+/g, ' ').trim().slice(0, 30))).toEqual([
      expect.stringContaining('owner, in this interface'),
      expect.stringContaining('lead'),
    ])
    const add = screen.getByTestId('add-note-press') as HTMLButtonElement
    expect(add.disabled).toBe(true)
    await fireEvent.input(screen.getByTestId('note-text'), { target: { value: 'Looked; fine.' } })
    expect(add.disabled).toBe(false)
    await fireEvent.click(add)
    await tick()
    expect(posted().map((r) => r.body)).toEqual([{ action: 'note.add', params: { text: 'Looked; fine.' } }])
  })

  it('shows the ten newest notes until asked for all', async () => {
    const notes = Array.from({ length: 14 }, (_, i) => ({
      at: `2026-11-18T${String(23 - i).padStart(2, '0')}:00:00.000Z`,
      from: 'lead',
      text: `Note ${i}.`,
    }))
    render(NotesTab, { projectId: 'p', notes, spec: spec('note.add', false), onadded: () => {} })
    expect(screen.getAllByTestId('note')).toHaveLength(10)
    await fireEvent.click(screen.getByTestId('notes-all'))
    expect(screen.getAllByTestId('note')).toHaveLength(14)
    expect(screen.queryByTestId('notes-all')).toBeNull()
  })

  it('observe-only: no composer; an empty list says what notes are', () => {
    render(NotesTab, { projectId: 'p', notes: [], spec: spec('note.add', false), onadded: () => {} })
    expect(screen.queryByTestId('note-composer')).toBeNull()
    expect(screen.getByTestId('notes-empty').textContent).toContain('never read them')
  })
})

describe('author words', () => {
  it('names this interface, the command line default and Ratchet itself', () => {
    expect(authorWords('ui:owner')).toBe('owner, in this interface')
    expect(authorWords('human')).toBe('an operator at the command line')
    expect(authorWords('ratchet')).toBe('Ratchet itself')
    expect(authorWords('lead')).toBe('lead')
    expect(authorWords(null)).toBe('someone (not recorded)')
  })
})

describe('live refetch (WP G1, P2)', () => {
  const event = (seq: number, type: string, extra: Record<string, unknown> = {}): JournalEvent => ({
    seq,
    ts: '2026-11-19T00:00:00.000Z',
    type,
    ...extra,
  })

  it('fetches again only when the journal records a change of directives or notes', () => {
    const data = new SteerData('p')
    const load = vi.spyOn(data, 'load').mockResolvedValue()
    data.observe([event(1, 'tick.start')])
    expect(load).not.toHaveBeenCalled()
    data.observe([event(1, 'tick.start'), event(2, 'tick.idle')])
    expect(load).not.toHaveBeenCalled()
    data.observe([event(1, 'tick.start'), event(2, 'tick.idle'), event(3, 'decisions.changed', { by: 'lead' })])
    expect(load).toHaveBeenCalledTimes(1)
    data.observe([event(3, 'decisions.changed'), event(4, 'human.action', { action: 'pause' })])
    expect(load).toHaveBeenCalledTimes(1)
    data.observe([event(4, 'human.action'), event(5, 'note.added'), event(6, 'lessons.changed')])
    expect(load).toHaveBeenCalledTimes(2)
    data.observe([event(7, 'human.action', { action: 'decide', id: 'E1' })])
    expect(load).toHaveBeenCalledTimes(3)
  })
})

describe('who reads a directive, as Ratchet’s prompts do (lane R review, item 4)', () => {
  it('decisions reach workers, planner, coach, manager and auditor whole, not the reviewer; lessons are cut for all', () => {
    expect(DIRECTIVE_PURPOSE.decisions).toContain('the independent reviewer does not')
    expect(DIRECTIVE_PURPOSE.decisions).not.toContain('review includes')
    expect(DIRECTIVE_PURPOSE.lessons).toBe(
      'Advice for workers from earlier work. Worker briefs and the planner include its first 2,000 characters.',
    )
  })
})

describe('a long note can be read whole (seen on the live demo: notes cut at eight lines with no way on)', () => {
  /** jsdom lays nothing out: give every element the heights a long (or short) clamped text would have. */
  function heights(scroll: number, client: number) {
    const restore = [
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight'),
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight'),
    ]
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => scroll })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => client })
    return () => {
      for (const [i, name] of (['scrollHeight', 'clientHeight'] as const).entries()) {
        const descriptor = restore[i]
        if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]
      }
    }
  }

  it('offers the whole note when the cut hides something, and folds it again', async () => {
    const restore = heights(400, 160)
    try {
      render(NoteText, { text: 'A long note from the supervisor.\n'.repeat(30) })
      const more = await screen.findByTestId('note-more')
      expect(more.textContent).toContain('Show the whole note')
      expect(more.getAttribute('aria-expanded')).toBe('false')
      await fireEvent.click(more)
      expect(screen.getByTestId('note-more').textContent).toContain('Show less')
      expect(document.querySelector('.agent-text')?.classList.contains('clamped')).toBe(false)
      await fireEvent.click(screen.getByTestId('note-more'))
      expect(document.querySelector('.agent-text')?.classList.contains('clamped')).toBe(true)
    } finally {
      restore()
    }
  })

  it('offers nothing for a note that fits', async () => {
    const restore = heights(60, 60)
    try {
      render(NoteText, { text: 'Short.' })
      await tick()
      expect(screen.queryByTestId('note-more')).toBeNull()
    } finally {
      restore()
    }
  })
})
