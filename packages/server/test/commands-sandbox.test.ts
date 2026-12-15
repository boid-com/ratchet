/**
 * The command queue against the real vendored Ratchet: a real cycle holding the real lock, a server process
 * killed and restarted, other operators acting at the same time (WP D2.1–D2.3, ACT-3, NOW-3, NOW-7).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { CommandsService } from '../src/commands/service.ts'
import {
  addTask,
  busyCycle,
  cleanups,
  HARNESS,
  humanActions,
  queue,
  sandboxFor,
  useCommandQueueCleanups,
  who,
} from './helpers/command-queue.ts'
import { until } from './helpers/sandbox.ts'

useCommandQueueCleanups()

describe('command queue against a sandbox (WP D2)', () => {
  it('D2.1 ACT-3: a command issued during a cycle waits, survives the server being killed, and runs once', async () => {
    const sandbox = sandboxFor(6)
    const tick = await busyCycle(sandbox, 'SLOW1')
    const database = join(sandbox.dir, 'ui.sqlite')
    const request = {
      action: 'task.add',
      params: { id: 'AFTER', title: 'After', goal: 'g', check: 'sh test/check.sh AFTER' },
    }
    const server: ChildProcess = spawn(
      process.execPath,
      [HARNESS, database, JSON.stringify(sandbox.project), join(sandbox.dir, 'data'), JSON.stringify(request)],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    cleanups.push(() => void server.kill('SIGKILL'))
    let out = ''
    server.stdout?.on('data', (chunk) => {
      out += chunk
    })
    const id = await until(() => /WAITING (\S+)/.exec(out)?.[1], 'the first server to report the command waiting')
    const before = new DatabaseSync(database)
      .prepare('SELECT state, waiting_for, pid FROM commands WHERE id = ?')
      .get(id) as Record<string, string | number>
    expect(before.state).toBe('waiting-lock')
    expect(JSON.parse(String(before.waiting_for))).toMatchObject({ kind: 'lock', holderPid: tick.pid })
    const orphan = Number(before.pid)

    // The server dies; its Ratchet child is still waiting for the lock.
    server.kill('SIGKILL')
    await new Promise((resolve) => server.on('exit', resolve))
    expect(() => process.kill(orphan, 0)).not.toThrow()

    const restarted = queue(sandbox)
    await restarted.start()
    expect(() => process.kill(orphan, 0)).toThrow()
    expect(restarted.get(sandbox.project.id, id).state).not.toBe('done')
    await tick.done
    await restarted.settled(sandbox.project.id)
    expect(restarted.get(sandbox.project.id, id)).toMatchObject({ state: 'done', result: { outcome: 'ok' } })
    expect(humanActions(sandbox, 'task.add').filter((e) => JSON.stringify(e.taskIds) === '["AFTER"]')).toHaveLength(1)
  }, 40_000)

  it('D2.2 NOW-7: lock-taking commands wait behind a cycle in order with their position; a note runs at once', async () => {
    const sandbox = sandboxFor(4)
    const service = queue(sandbox)
    const tick = await busyCycle(sandbox, 'SLOW1')
    const p = sandbox.project.id
    const first = await service.issue(
      p,
      { action: 'task.add', params: { id: 'X1', title: 'X1', goal: 'g', check: 'sh test/check.sh X1' } },
      who,
    )
    const second = await service.issue(
      p,
      { action: 'task.add', params: { id: 'X2', title: 'X2', goal: 'g', check: 'sh test/check.sh X2' } },
      who,
    )
    const note = await service.issue(p, { action: 'note.add', params: { text: 'while the cycle runs' } }, who)
    await until(() => service.get(p, note.id).state === 'done', 'the note to run')
    expect(sandbox.journal().some((e) => e.type === 'tick.end')).toBe(false)
    await until(() => service.get(p, first.id).state === 'waiting-lock', 'the first command to wait')
    expect(service.get(p, first.id)).toMatchObject({ position: 1, waitingFor: { kind: 'lock', holderPid: tick.pid } })
    expect(service.get(p, second.id)).toMatchObject({ state: 'queued', position: 2 })
    await tick.done
    await service.settled(p)
    expect([service.get(p, first.id).state, service.get(p, second.id).state]).toEqual(['done', 'done'])
    const added = humanActions(sandbox, 'task.add').map((e) => (e.taskIds as string[])[0])
    expect(added.indexOf('X1')).toBeLessThan(added.indexOf('X2'))
  }, 40_000)

  it("ruling 14: the user's own decisions run through the queue and are signed: answers, approval of the exact plan revision, a change request on a preview", async () => {
    const sandbox = sandboxFor(1)
    const service = queue(sandbox)
    const p = sandbox.project.id
    const run = async (request: Parameters<CommandsService['issue']>[1]) => {
      const command = await service.issue(p, request, who)
      await service.settled(p)
      return service.get(p, command.id)
    }
    type View = {
      phase: string
      revision: string | null
      questions: { id: string; answer: string | null }[]
      elements: { id: string; state: string; presentation: string | null }[]
    }
    const view = () => sandbox.ratchet(['discovery', 'show', '--json']).json as View
    const agent = (args: string[]) => {
      const result = sandbox.ratchet(args)
      if (result.code !== 0) throw new Error(`${args.join(' ')}: ${result.stderr}`)
    }

    agent(['config', 'set', 'authorization.mode', 'human'])
    agent(['discovery', 'start'])
    const answers = []
    for (const question of view().questions) {
      const params = { questionId: question.id, answer: 'As the goal says; decide the rest yourself.' }
      answers.push(await run({ action: 'discovery.answer', params }))
    }
    expect(answers.every((command) => command.state === 'done')).toBe(true)
    expect(view().questions.every((question) => question.answer !== null)).toBe(true)

    // The plan and the preview come from agents; here they are imported and presented by hand.
    const draft = {
      finalReview: 'files',
      summary: 'One element: the text files.',
      requirements: [
        {
          id: 'files',
          source: 'Small text files appear, one per task.',
          disposition: 'required',
          acceptance: ['A file per task'],
        },
      ],
      elements: [
        {
          id: 'files',
          title: 'Text files',
          outcome: 'Text files',
          isolation: 'A listing of src/ alone.',
          requirements: ['files'],
          dependsOn: [],
          scope: ['src/**'],
          criteria: ['Each task has its file'],
          reviewSteps: ['Open the listing.'],
          checks: [],
          required: true,
        },
      ],
    }
    writeFileSync(join(sandbox.dir, 'draft.json'), JSON.stringify({ draft, questions: [] }))
    agent(['discovery', 'import', join(sandbox.dir, 'draft.json')])
    const revision = view().revision as string

    const wrong = await run({
      action: 'discovery.approve',
      params: { revision: 'f'.repeat(64), confirmation: 'I approve.' },
    })
    expect(wrong).toMatchObject({ state: 'failed', result: { outcome: 'refused', code: 'E_PRECONDITION_DISCOVERY' } })
    expect(view().phase).toBe('plan-review')
    const approved = await run({
      action: 'discovery.approve',
      params: { revision, confirmation: 'I approve this plan.' },
      seen: { 'question:discovery:plan': revision },
    })
    expect(approved.state).toBe('done')
    expect(view().phase).toBe('building')

    writeFileSync(join(sandbox.dir, 'listing.txt'), 'src/A.txt\n')
    const commit = (sandbox.ratchet(['status', '--json']).json as { integration: string }).integration
    const artifacts = [{ path: join(sandbox.dir, 'listing.txt'), label: 'Listing of src/', kind: 'document' }]
    writeFileSync(join(sandbox.dir, 'preview.json'), JSON.stringify({ commit, artifacts }))
    agent(['discovery', 'present', 'files', '--file', join(sandbox.dir, 'preview.json')])
    const presentation = view().elements[0]?.presentation as string
    expect(view().elements[0]?.state).toBe('client-review')
    const changes = await run({
      action: 'discovery.feedback',
      params: { elementId: 'files', presentation, feedback: 'Show two files, not one.' },
      seen: { 'question:discovery:files': presentation },
    })
    expect(changes.state).toBe('done')
    expect(view().elements[0]?.state).toBe('changes-requested')

    const signed = (type: string) =>
      sandbox
        .journal()
        .filter((e) => e.type === type && e.by !== undefined)
        .map((e) => [e.by, e.request])
    expect(signed('discovery.answered')).toEqual(answers.map((command) => ['ui:owner', command.id]))
    expect(signed('discovery.approved')).toEqual([['ui:owner', approved.id]])
    expect(signed('discovery.reviewed')).toEqual([['ui:owner', changes.id]])
  }, 120_000)

  it('D2.3 NOW-3: an answer to a question another operator resolved first is not run and reports stale', async () => {
    const sandbox = sandboxFor(0)
    addTask(sandbox, 'FAIL1')
    const tick = sandbox.tick()
    await tick.done
    const question = sandbox.ratchet(['escalations', '--json']).json as {
      escalations: Array<{ id: string; taskId: string }>
    }
    const open = question.escalations.find((e) => e.taskId === 'FAIL1')
    expect(open).toBeDefined()
    const id = open?.id ?? ''
    // Another operator answers first, through the CLI.
    expect(sandbox.ratchet(['decide', id, 'withdraw it', '--supersede']).code).toBe(0)
    const service = queue(sandbox)
    const command = await service.issue(
      sandbox.project.id,
      {
        action: 'question.answer',
        params: { questionId: id, answer: 'retry it', follow: 'retry' },
        seen: { [`question:${id}`]: 'open' },
      },
      who,
    )
    await service.settled(sandbox.project.id)
    expect(service.get(sandbox.project.id, command.id)).toMatchObject({ state: 'failed', result: { outcome: 'stale' } })
    expect(humanActions(sandbox, 'decide')).toHaveLength(1)
  }, 40_000)

  it('D3: a command that finished while the server was down is found by its request id and not run again', async () => {
    const sandbox = sandboxFor(5)
    const tick = await busyCycle(sandbox, 'SLOW1')
    const database = join(sandbox.dir, 'ui.sqlite')
    const request = {
      action: 'task.add',
      params: { id: 'LATE', title: 'Late', goal: 'g', check: 'sh test/check.sh LATE' },
    }
    const server: ChildProcess = spawn(
      process.execPath,
      [HARNESS, database, JSON.stringify(sandbox.project), join(sandbox.dir, 'data'), JSON.stringify(request)],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    cleanups.push(() => void server.kill('SIGKILL'))
    let out = ''
    server.stdout?.on('data', (chunk) => {
      out += chunk
    })
    const id = await until(() => /WAITING (\S+)/.exec(out)?.[1], 'the first server to report the command waiting')
    const orphan = Number(
      (new DatabaseSync(database).prepare('SELECT pid FROM commands WHERE id = ?').get(id) as { pid: number }).pid,
    )
    server.kill('SIGKILL')
    // The orphaned Ratchet process takes the lock when the cycle ends and makes its change; nobody watches.
    await tick.done
    await until(
      () => {
        try {
          process.kill(orphan, 0)
          return false
        } catch {
          return true
        }
      },
      'the orphaned command to finish',
      30_000,
    )
    const done = humanActions(sandbox, 'task.add').filter((e) => JSON.stringify(e.taskIds) === '["LATE"]')
    expect(done).toHaveLength(1)
    expect(done[0]).toMatchObject({ by: 'ui:owner', request: id })

    const restarted = queue(sandbox)
    await restarted.start()
    await restarted.settled(sandbox.project.id)
    const command = restarted.get(sandbox.project.id, id)
    expect(command).toMatchObject({ state: 'done', result: { outcome: 'ok' } })
    expect(command.result?.message).toContain(`journal event ${done[0]?.seq}`)
    expect(humanActions(sandbox, 'task.add').filter((e) => JSON.stringify(e.taskIds) === '["LATE"]')).toHaveLength(1)
  }, 60_000)

  it('D4.3 WRK-4: a priority change issued during a cycle takes effect at its next choice; the moved task starts first', async () => {
    const sandbox = sandboxFor(3)
    expect(sandbox.ratchet(['config', 'set', 'tick.maxAttempts', '5']).code).toBe(0)
    const service = queue(sandbox)
    // The slow task runs first and holds the cycle; X and Y wait in creation order.
    const slow = sandbox.ratchet([
      'task',
      'add',
      '--id',
      'SLOW1',
      '--title',
      'slow',
      '--goal',
      'g',
      '--check',
      'sh test/check.sh SLOW1',
      '--priority',
      '1',
    ])
    expect(slow.code).toBe(0)
    addTask(sandbox, 'X')
    addTask(sandbox, 'Y')
    const tick = sandbox.tick()
    await until(
      () => sandbox.journal().some((e) => e.type === 'attempt.start' && e.taskId === 'SLOW1'),
      'SLOW1 to start',
    )
    const p = sandbox.project.id
    const moved = await service.issue(p, { action: 'task.priority', params: { taskId: 'Y', priority: 1 } }, who)
    await until(
      () => service.get(p, moved.id).state === 'done',
      'the priority change to run while the cycle holds the lock',
    )
    expect(sandbox.journal().some((e) => e.type === 'tick.end')).toBe(false)
    await tick.done
    const starts = sandbox
      .journal()
      .filter((e) => e.type === 'attempt.start')
      .map((e) => e.taskId)
    expect(starts).toEqual(['SLOW1', 'Y', 'X'])
    expect(sandbox.journal().find((e) => e.type === 'human.action' && e.action === 'task.priority')).toMatchObject({
      by: 'ui:owner',
      taskId: 'Y',
      before: 100,
      after: 1,
    })
  }, 60_000)
})
