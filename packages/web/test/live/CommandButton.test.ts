import type { ActionSpec, Command } from '@ratchet-ui/shared'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import CommandButton from '../../src/lib/live/CommandButton.svelte'
import { CommandsClient } from '../../src/lib/live/commands.svelte.ts'

const RETRY: ActionSpec = {
  name: 'task.retry',
  label: 'Retry',
  lock: 'lock',
  capability: null,
  consequence: 'Returns the failed or blocked task to the queue with its counters reset.',
  confirm: false,
  available: true,
  unavailableReason: null,
}
const STOP: ActionSpec = {
  ...RETRY,
  name: 'run.stop',
  label: 'Stop',
  lock: 'no-lock',
  confirm: true,
  consequence: 'Stops the supervisor at once: every running agent is killed within seconds.',
}

function command(overrides: Partial<Command> = {}): Command {
  return {
    id: 'c1',
    projectId: 'p',
    action: 'task.retry',
    params: { taskId: 'T1' },
    targets: [{ kind: 'task', id: 'T1' }],
    lock: 'lock',
    actor: 'ui:owner',
    via: 'ui',
    state: 'queued',
    position: 1,
    waitingFor: null,
    argv: [],
    createdAt: '2026-11-18T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    tries: 0,
    result: null,
    ...overrides,
  }
}

/** A client whose server answers each request with the next queued response. */
function fakeClient(...answers: Array<{ status: number; body: unknown }>) {
  const requests: Array<{ url: string; init: RequestInit }> = []
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(url), init: init ?? {} })
    const answer = answers.shift() ?? { status: 500, body: { error: { code: 'internal', message: 'no answer' } } }
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof globalThis.fetch
  return { client: new CommandsClient({ fetch, pollMs: 60_000 }), requests }
}

describe('CommandButton (WP D2.8)', () => {
  it('issues the action, shows it pending in place, then its final state', async () => {
    const { client, requests } = fakeClient({ status: 202, body: command() })
    const onresult = vi.fn()
    render(CommandButton, {
      props: { projectId: 'p', action: 'task.retry', params: { taskId: 'T1' }, spec: RETRY, client, onresult },
    })
    await fireEvent.click(screen.getByTestId('command-button-press'))
    await vi.waitFor(() => expect(screen.getByTestId('command-button-status').textContent).toBe('Queued'))
    expect(requests[0]?.init.method).toBe('POST')
    expect(((requests[0]?.init.headers ?? {}) as Record<string, string>)['x-ratchet-ui']).toBe('1')
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ action: 'task.retry', params: { taskId: 'T1' } })

    client.receive(
      command({
        state: 'waiting-lock',
        position: 2,
        waitingFor: { kind: 'lock', holderPid: 7, holderMode: 'tick', since: null },
      }),
    )
    await tick()
    expect(screen.getByTestId('command-button-status').textContent).toBe(
      'Waiting for the supervisor to finish its current cycle (2 in line)',
    )
    expect(screen.getByTestId('command-button-cancel')).toBeTruthy()

    client.receive(
      command({
        state: 'done',
        position: null,
        result: { outcome: 'ok', exitCode: 0, code: null, message: null, document: {}, stderrTail: '', ms: 90 },
      }),
    )
    await tick()
    expect(screen.getByTestId('command-button-status').textContent).toBe('Done')
    expect(screen.queryByTestId('command-button-cancel')).toBeNull()
    expect(onresult).toHaveBeenCalledOnce()
  })

  it('states the consequence of a destructive action and runs nothing until confirmed', async () => {
    const { client, requests } = fakeClient({ status: 202, body: command({ action: 'run.stop', lock: 'no-lock' }) })
    render(CommandButton, {
      props: { projectId: 'p', action: 'run.stop', params: { reason: 'wrong turn' }, spec: STOP, client },
    })
    await fireEvent.click(screen.getByTestId('command-button-press'))
    expect(screen.getByTestId('confirm-consequence').textContent).toBe(STOP.consequence)
    expect(requests).toHaveLength(0)
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(requests).toHaveLength(1))
  })

  it('NOW-12: asks for a required reason in the confirmation and sends it', async () => {
    const { client, requests } = fakeClient({ status: 202, body: command({ action: 'run.stop', lock: 'no-lock' }) })
    render(CommandButton, {
      props: { projectId: 'p', action: 'run.stop', params: {}, spec: STOP, client, reasonParam: 'reason' },
    })
    await fireEvent.click(screen.getByTestId('command-button-press'))
    expect((screen.getByTestId('confirm-button') as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.input(screen.getByTestId('command-button-reason'), { target: { value: '  wrong direction ' } })
    expect((screen.getByTestId('confirm-button') as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      action: 'run.stop',
      params: { reason: 'wrong direction' },
    })
  })

  it('reports a stale command and a refusal in words', async () => {
    const { client } = fakeClient(
      { status: 202, body: command() },
      {
        status: 403,
        body: { error: { code: 'missing_capability', message: 'this project’s Ratchet cannot hold tasks' } },
      },
    )
    render(CommandButton, {
      props: { projectId: 'p', action: 'task.retry', params: { taskId: 'T1' }, spec: RETRY, client },
    })
    await fireEvent.click(screen.getByTestId('command-button-press'))
    await vi.waitFor(() => expect(screen.getByTestId('command-button-status')).toBeTruthy())
    client.receive(
      command({
        state: 'failed',
        result: {
          outcome: 'stale',
          exitCode: null,
          code: 'stale',
          message: 'task T1 changed',
          document: null,
          stderrTail: '',
          ms: null,
        },
      }),
    )
    await tick()
    expect(screen.getByTestId('command-button-status').textContent).toContain('changed after you looked')
    await fireEvent.click(screen.getByTestId('command-button-press'))
    await vi.waitFor(() =>
      expect(screen.getByTestId('command-button-refusal').textContent).toBe(
        'Not sent: this project’s Ratchet cannot hold tasks',
      ),
    )
  })

  it('cancels a waiting command; its Cancel button names the command for a screen reader', async () => {
    const { client, requests } = fakeClient(
      { status: 202, body: command() },
      { status: 200, body: command({ state: 'cancelled' }) },
    )
    render(CommandButton, {
      props: { projectId: 'p', action: 'task.retry', params: { taskId: 'T1' }, spec: RETRY, client },
    })
    await fireEvent.click(screen.getByTestId('command-button-press'))
    await vi.waitFor(() => expect(screen.getByTestId('command-button-cancel')).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: `Cancel the waiting command: ${RETRY.label}` }))
    await vi.waitFor(() => expect(screen.getByTestId('command-button-status').textContent).toBe('Cancelled'))
    expect(requests[1]?.init.method).toBe('DELETE')
  })

  it('renders nothing for an observe-only project', () => {
    const { client } = fakeClient()
    const { container } = render(CommandButton, {
      props: {
        projectId: 'p',
        action: 'task.retry',
        params: { taskId: 'T1' },
        spec: { ...RETRY, available: false, unavailableReason: 'observe-only' },
        client,
      },
    })
    expect(container.querySelector('[data-testid="command-button"]')).toBeNull()
    expect(container.textContent?.trim()).toBe('')
  })

  it('ruling 41 (3): an action the project’s Ratchet lacks is not offered; one line says why and what makes it available', () => {
    const { client } = fakeClient()
    const { container } = render(CommandButton, {
      props: {
        projectId: 'p',
        action: 'task.hold',
        params: { taskId: 'T1' },
        spec: {
          ...RETRY,
          name: 'task.hold',
          label: 'Hold',
          capability: 'task.hold',
          available: false,
          unavailableReason: 'missing-capability',
        },
        client,
      },
    })
    expect(container.querySelector('[data-testid="command-button"]')).toBeNull()
    expect(container.querySelector('button')).toBeNull()
    const line = container.querySelector('[data-testid="command-button-unavailable"]')
    expect(line?.textContent).toBe(
      'Hold: this project’s Ratchet cannot do this. Updating the project’s Ratchet release makes it available.',
    )
    // The capability's name, for whoever updates the release, is in the tooltip, not the sentence (lane R).
    expect(line?.getAttribute('title')).toBe('Needs the capability “task.hold”')
  })

  it('keeps a finished command finished when a late answer says it is pending', () => {
    const { client } = fakeClient()
    client.receive(command({ state: 'done' }))
    client.receive(command({ state: 'queued' }))
    expect(client.get('c1')?.state).toBe('done')
    expect(client.pendingFor('p', { kind: 'task', id: 'T1' })).toEqual([])
  })
})
