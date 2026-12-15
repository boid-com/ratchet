import { TaskSchema, type TaskView } from '@ratchet-ui/shared'
import { render, screen } from '@testing-library/svelte'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectStore } from '../../src/lib/live/project.svelte.ts'
import TaskHeader from '../../src/routes/task/TaskHeader.svelte'

/** TSK-1, P1 facts first: the header says when Ratchet's "being worked on" is not what is happening. */
describe('task header', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  const view = {
    task: v.parse(TaskSchema, { id: 'T1', title: 'Jump', status: 'running', statusReason: 'attempt' }),
  } as unknown as TaskView
  const project = (state: string) =>
    ({
      runState: { state, idleReason: null, since: '2026-11-19T00:00:00.000Z', detail: null, agents: 0 },
      runOrder: null,
      tasks: new Map(),
    }) as unknown as ProjectStore

  it("says the supervisor stopped answering beside Ratchet's 'being worked on' when the run is stuck", () => {
    render(TaskHeader, { props: { view, project: project('stuck'), projectId: 'p' } })
    expect(screen.getByTestId('task-stuck').textContent).toMatch(
      /Ratchet still records it as being worked on; the supervisor stopped answering/,
    )
    expect(screen.getByTestId('task-header').textContent).not.toContain('a try is under way')
  })

  it('says the reason in words while the run works', () => {
    render(TaskHeader, { props: { view, project: project('working'), projectId: 'p' } })
    expect(screen.queryByTestId('task-stuck')).toBeNull()
    expect(screen.getByTestId('task-header').textContent).toContain('a try is under way')
  })
})
