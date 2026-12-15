<script lang="ts">
  import type { ActionName, ActionSpec, Command } from '@ratchet-ui/shared'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import { CommandsClient } from '../../lib/live/commands.svelte.ts'
  import type { ViewProps } from '../../router.ts'

  let _props: ViewProps = $props()

  /**
   * Development gallery of `CommandButton` (lane D): each button talks to a scripted fake server that walks
   * its command through a sequence of states, so every state can be looked at and screenshotted.
   */
  type Step = Partial<Command>
  const NOW = '2026-11-18T23:00:00.000Z'
  const ok = { outcome: 'ok' as const, exitCode: 0, code: null, message: null, document: {}, stderrTail: '', ms: 95 }
  const scripts: Record<string, Step[]> = {
    retry: [
      { state: 'queued', position: 2 },
      {
        state: 'waiting-lock',
        position: 1,
        waitingFor: { kind: 'lock', holderPid: 4242, holderMode: 'tick', since: NOW },
      },
      { state: 'running', position: null },
      { state: 'done', result: ok },
    ],
    stale: [
      { state: 'queued', position: 1 },
      {
        state: 'failed',
        result: {
          ...ok,
          outcome: 'stale',
          exitCode: null,
          code: 'stale',
          message: 'question E0007 changed after you saw it',
        },
      },
    ],
    refused: [
      { state: 'running' },
      {
        state: 'failed',
        result: {
          ...ok,
          outcome: 'refused',
          exitCode: 3,
          code: 'E_TRANSITION',
          message: 'task T0012 is merged; only a failed or blocked task can be retried',
        },
      },
    ],
    stop: [{ state: 'running' }, { state: 'done', result: ok }],
    waiting: [
      {
        state: 'waiting-lock',
        position: 3,
        waitingFor: { kind: 'lock', holderPid: 4242, holderMode: 'tick', since: NOW },
      },
    ],
  }
  const issued = new Map<string, { script: Step[]; step: number; base: Command }>()

  function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = String(input)
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { action: ActionName; params: Record<string, unknown> }
      const key = String(body.params.demo ?? 'retry')
      if (key === 'offline')
        return json({ error: { code: 'missing_capability', message: 'this project’s Ratchet cannot hold tasks' } }, 403)
      const id = `demo-${issued.size + 1}`
      const base: Command = {
        id,
        projectId: 'gallery',
        action: body.action,
        params: body.params,
        targets: [{ kind: 'task', id: 'T0012' }],
        lock: 'lock',
        actor: 'ui:owner',
        via: 'ui',
        state: 'queued',
        position: 1,
        waitingFor: null,
        argv: [],
        createdAt: NOW,
        startedAt: null,
        finishedAt: null,
        tries: 1,
        result: null,
      }
      issued.set(id, { script: scripts[key] ?? [], step: 0, base })
      return json({ ...base, ...(scripts[key]?.[0] ?? {}) }, 202)
    }
    const id = url.split('/').at(-1) ?? ''
    const entry = issued.get(id)
    if (entry === undefined) return json({ error: { code: 'not_found', message: 'no command' } }, 404)
    if (init?.method === 'DELETE') return json({ ...entry.base, state: 'cancelled', position: null })
    entry.step = Math.min(entry.step + 1, entry.script.length - 1)
    return json({ ...entry.base, ...entry.script[entry.step] })
  }

  const client = new CommandsClient({ fetch: fakeFetch, pollMs: 700 })
  const spec = (name: ActionName, label: string, consequence: string, confirm = false): ActionSpec => ({
    name,
    label,
    consequence,
    confirm,
    lock: 'lock',
    capability: null,
    available: true,
    unavailableReason: null,
  })
  const rows = [
    {
      title: 'Waits for the cycle, then runs',
      action: 'task.retry' as const,
      demo: 'retry',
      spec: spec('task.retry', 'Retry', 'Returns the failed or blocked task to the queue with its counters reset.'),
    },
    {
      title: 'Third in line, can be cancelled',
      action: 'task.retry' as const,
      demo: 'waiting',
      spec: spec('task.retry', 'Retry', 'Returns the failed or blocked task to the queue with its counters reset.'),
    },
    {
      title: 'Target changed since it was shown',
      action: 'question.answer' as const,
      demo: 'stale',
      spec: spec(
        'question.answer',
        'Answer and retry',
        'Records your answer in the standing decisions and returns the task to the queue.',
      ),
    },
    {
      title: 'Refused by Ratchet',
      action: 'task.retry' as const,
      demo: 'refused',
      spec: spec('task.retry', 'Retry', 'Returns the failed or blocked task to the queue with its counters reset.'),
    },
    {
      title: 'Refused by this server',
      action: 'task.hold' as const,
      demo: 'offline',
      spec: spec('task.hold', 'Hold', 'The task does not start until you release it.'),
    },
    {
      title: 'Not in this project’s Ratchet (ruling 41)',
      action: 'task.hold' as const,
      demo: 'lacking',
      spec: {
        ...spec('task.hold', 'Hold', 'The task does not start until you release it.'),
        capability: 'task.hold',
        available: false,
        unavailableReason: 'missing-capability',
      } satisfies ActionSpec,
    },
    {
      title: 'Destructive: asks first',
      action: 'run.stop' as const,
      demo: 'stop',
      spec: spec(
        'run.stop',
        'Stop',
        'Stops the supervisor at once: every running agent is killed within seconds and its try is recorded as interrupted. Nothing runs again until you restart.',
        true,
      ),
    },
  ]
</script>

<main class="gallery" data-testid="commands-gallery">
  <h1>Command buttons</h1>
  <p class="lead">Each button talks to a scripted stand-in for the server and walks through the states a real command goes through.</p>
  {#each rows as row, index (index)}
    <section class="row" data-testid="gallery-row-{row.demo}">
      <h2>{row.title}</h2>
      <CommandButton
        projectId="gallery"
        action={row.action}
        params={{ demo: row.demo }}
        spec={row.spec}
        {client}
        reasonParam={row.action === 'run.stop' ? 'reason' : undefined}
        testid="cmd-{row.demo}"
      />
    </section>
  {/each}
</main>

<style>
  .gallery {
    max-width: 760px;
    margin: 0 auto;
    padding: var(--sp-6, 24px) var(--sp-4, 16px);
  }
  h1 {
    font-size: var(--fs-20, 20px);
    font-weight: 600;
    margin: 0 0 var(--sp-2);
  }
  .lead {
    color: var(--text-dim);
    margin: 0 0 var(--sp-6, 24px);
  }
  .row {
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
  }
  h2 {
    font-size: var(--fs-13);
    font-weight: 600;
    color: var(--text-dim);
    margin: 0 0 var(--sp-2);
  }
</style>
