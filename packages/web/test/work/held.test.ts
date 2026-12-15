/**
 * RS-4: a task held while the rest of the run goes on (S5, S6) is marked wherever the Work pages show it: the
 * board's card, the list's row, the board's panel, and the map's outline and panel, with why and what ends it.
 * The end-to-end proof on records the real Ratchet wrote is in `e2e/work-held.spec.ts`.
 */
import type { TaskHeld, TaskNode, TaskSummary, WorkNode } from '@ratchet-ui/shared'
import { render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BoardView from '../../src/routes/work/board/BoardView.svelte'
import ListView from '../../src/routes/work/board/ListView.svelte'
import TaskPanel from '../../src/routes/work/board/TaskPanel.svelte'
import { boardLanes } from '../../src/routes/work/board.ts'
import NodeSummary from '../../src/routes/work/map/NodeSummary.svelte'
import Outline from '../../src/routes/work/map/Outline.svelte'
import { task } from '../fixtures/project-view.ts'
import { generatedGraph } from './graph-fixture.ts'

const held: TaskHeld = {
  reason: 'check-missing',
  since: '2026-11-21T08:00:00.000Z',
  detail: 'test/mask.check.mjs is in no commit Ratchet can take it from',
  question: null,
  remedy: [
    {
      action: 'task-contract',
      command: ['ratchet', 'task', 'contract', 'T2', '--contract-ref', 'REF'],
      targets: ['T2'],
    },
  ],
}
const tasks: TaskSummary[] = [
  task({ id: 'T1', status: 'ready' }),
  task({ id: 'T2', status: 'blocked', statusReason: 'check-missing', held }),
]
const SENTENCE = 'Held: its test file exists nowhere Ratchet can take it from'

// The panels load the task's feedback; no server answers here.
beforeEach(() =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 404 })),
  ),
)
afterEach(() => vi.unstubAllGlobals())

describe('the board marks a held task', () => {
  it('says on the card why it is held, to the eye and to a screen reader; a task not held says nothing', () => {
    render(BoardView, {
      props: {
        project: 'p',
        lanes: boardLanes(tasks, null),
        catalogue: null,
        selection: new Set<string>(),
        onselect: () => {},
        onopen: () => {},
      },
    })
    const card = (id: string) => screen.getAllByTestId('task-card').find((c) => c.dataset.task === id) as HTMLElement
    expect(card('T2').dataset.held).toBe('check-missing')
    expect(within(card('T2')).getByTestId('task-held-line').textContent).toBe(SENTENCE)
    expect(card('T2').getAttribute('aria-label')).toBe(`T2, Blocked: Task T2. ${SENTENCE}`)
    expect(within(card('T1')).queryByTestId('task-held-line')).toBeNull()
    expect(card('T1').dataset.held).toBeUndefined()
  })

  it('marks the row in the list, with the sentence as its tooltip', () => {
    const cards = boardLanes(tasks, null).flatMap((lane) => lane.cards)
    render(ListView, {
      props: { cards, selection: new Set<string>(), onselect: () => {}, onopen: () => {}, selected: null },
    })
    const marks = screen.getAllByTestId('row-held')
    expect(marks).toHaveLength(1)
    expect(marks[0]?.textContent).toBe('held')
    expect(marks[0]?.getAttribute('title')).toBe(SENTENCE)
    expect(marks[0]?.closest('tr')?.textContent).toContain('T2')
  })

  it('shows in the panel why, and the remedy as a command to copy', () => {
    render(TaskPanel, {
      props: { project: 'p', task: tasks[1] as TaskSummary, tasks, catalogue: null, onedit: () => {} },
    })
    const note = screen.getByTestId('task-held')
    expect(note.textContent).toContain(SENTENCE)
    expect(within(note).getByTestId('remedy-command').textContent).toContain(
      'ratchet task contract T2 --contract-ref REF',
    )
  })

  it('shows no held note for a task that is not held', () => {
    render(TaskPanel, {
      props: { project: 'p', task: tasks[0] as TaskSummary, tasks, catalogue: null, onedit: () => {} },
    })
    expect(screen.queryByTestId('task-held')).toBeNull()
  })
})

describe('the map marks a held task', () => {
  const graph = generatedGraph({ tasks: 6, requirements: 2 })
  const first = graph.nodes.find((n): n is TaskNode => n.kind === 'task') as TaskNode
  const byTask = new Map([[first.taskId, held]])

  it('says why in the outline, for the held task only', () => {
    render(Outline, { props: { nodes: graph.nodes, edges: graph.edges, project: 'p', held: byTask } })
    const marks = screen.getAllByTestId('outline-held')
    expect(marks).toHaveLength(1)
    expect(marks[0]?.textContent).toBe(SENTENCE)
    expect(marks[0]?.closest('li')?.textContent).toContain(first.taskId)
  })

  it('shows the held note in the panel of a selected task', () => {
    const nodes = new Map<string, WorkNode>(graph.nodes.map((n) => [n.id, n]))
    render(NodeSummary, { props: { node: first, nodes, edges: graph.edges, project: 'p', held } })
    expect(within(screen.getByTestId('node-summary')).getByTestId('task-held').textContent).toContain(SENTENCE)
  })
})
