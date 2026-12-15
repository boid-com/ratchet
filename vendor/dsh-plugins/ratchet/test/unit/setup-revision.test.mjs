/**
 * RR-4 (FLOW.md F25.4). On a running project of 28 Nov a change of `project.setup.timeoutSec` from 60 to 300 made every
 * ready task of an element "use an older specification" (`elementRevision` hashed the whole of project.setup),
 * and dispatch skipped them without a word; the operator found out by reading the code. Now the revision holds
 * the setup's command only, a task or review stamped the older way still matches, and ready tasks that will not
 * start as they stand are a notice, set by an idle cycle too.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { openProject } from '../../src/context.mjs'
import { decideElement, elementAccepted, elementRevision, legacyElementRevision, loadDiscovery } from '../../src/discovery.mjs'
import { presentElement } from '../../src/discovery-runner.mjs'
import { dispatchCandidates, loadTasks, updateTask } from '../../src/ledger.mjs'
import { loadState } from '../../src/state.mjs'
import { DRAFT, approve, discoveryProject } from '../helpers/discovery-project.mjs'
import { cleanEnv, cleanup } from '../helpers/unit-tick.mjs'

after(cleanup)

/** Run the CLI in this process; `--json` output parsed into `value`. */
async function cli(p, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], {
    env: cleanEnv(),
    cwd: p.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

/** A worker that does any task below: its check wants src/<task id>.txt to say "fixed". */
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

/** An approved discovery project whose setup has a command and a time limit, and whose notify.cmd logs events. */
async function project() {
  const p = await discoveryProject({ agents: { w: WORKER }, config: (repo) => ({ project: { protected: ['test/**'], setup: { cmd: 'true', timeoutSec: 60 } }, notify: { cmd: `printf '%s\\n' "$RATCHET_EVENT" >> '${join(repo.aux, 'notified')}'` } }) })
  approve(p)
  p.notified = () => {
    const file = join(p.aux, 'notified')
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
  }
  return p
}

/** A task for an element of the fixture's plan. */
function task(p, id) {
  const e = DRAFT.elements.find((entry) => entry.id === id)
  return p.addTask({ id, element: id, title: e.title, goal: e.outcome, acceptance: e.criteria, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
}

/** The client accepts the element's preview. */
async function accepted(p, id) {
  const path = p.write(`preview-${id}.txt`, id)
  const r = await presentElement(p.ctx, id, { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: `Review ${id}`, kind: 'document' }] })
  const e = loadDiscovery(p.ctx).approved.elements.find((entry) => entry.id === id)
  decideElement(p.ctx, id, r.presentation, { accept: true, feedback: 'Reviewed and happy with this version.', criteria: e.criteria.map((_, i) => i + 1) })
}

/** The project as a command opens it now: the configuration as config.json holds it. */
const fresh = (p) => openProject({ repo: p.dir, env: cleanEnv(), log: () => {} })
const ready = async (p) => {
  const ctx = await fresh(p)
  return dispatchCandidates(loadTasks(ctx), ctx).map((entry) => entry.id).sort()
}

describe('a change of the setup command, not of its time limit, makes tasks older; a skipped task is said (RR-4)', () => {
  test('project.setup.timeoutSec 60 to 300: every ready task still dispatches, every accepted review still counts', async () => {
    const p = await project()
    await accepted(p, 'design')
    await task(p, 'animation')
    await task(p, 'menu')
    assert.deepEqual(await ready(p), ['animation', 'menu'])

    assert.equal((await cli(p, ['config', 'set', 'project.setup.timeoutSec', '300'])).code, 0)
    const ctx = await fresh(p)
    assert.equal(ctx.config.project.setup.timeoutSec, 300)
    assert.equal(elementAccepted(ctx, loadDiscovery(ctx), 'design'), true)
    assert.deepEqual(await ready(p), ['animation', 'menu'])
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.deepEqual(p.events('attempt.start').map((event) => event.taskId).sort(), ['animation', 'menu'])
    assert.deepEqual(loadState(p.ctx).notices.filter((notice) => notice.kind === 'dispatch-skipped'), [])
  })

  test('a task stamped the older way (the whole setup in its revision) still matches while the setup is as it was', async () => {
    const p = await project()
    await task(p, 'menu')
    const d = loadDiscovery(p.ctx)
    const legacy = legacyElementRevision(p.ctx, d, 'menu')
    assert.notEqual(legacy, elementRevision(p.ctx, d, 'menu'), 'the two forms differ')
    updateTask(p.ctx, 'menu', (stored) => {
      stored.elementRevision = legacy
    })
    assert.deepEqual(await ready(p), ['menu'], 'the upgrade does not make every task older')

    // The limit, as FLOW.md F25.4 says it: the older form holds the time limit it was stamped with.
    assert.equal((await cli(p, ['config', 'set', 'project.setup.timeoutSec', '300'])).code, 0)
    assert.deepEqual(await ready(p), [])
  })

  test('project.setup.cmd changed: the ready task is not started, and a notice names it and why, set by an idle cycle, once', async () => {
    const p = await project()
    await task(p, 'menu')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.equal(p.task('menu').status, 'accepted')
    assert.equal((await cli(p, ['tick'])).code, 0, 'the goal check of the new tip: the next cycle with nothing to start is idle')
    await task(p, 'design')
    assert.equal((await cli(p, ['config', 'set', 'project.setup.cmd', '"true && true"'])).code, 0)
    assert.deepEqual(await ready(p), [])

    const before = p.events('attempt.start').length
    const idle = p.events('tick.idle').length
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.equal(p.events('tick.idle').length, idle + 1, 'nothing could start: an idle cycle')
    assert.equal(p.events('attempt.start').length, before)
    const [notice] = loadState(p.ctx).notices.filter((entry) => entry.kind === 'dispatch-skipped')
    assert.equal(notice.reason, '1 ready task will not start as it stands: design (Character design: task uses an older specification; replan it)')
    assert.deepEqual(p.events('notice').map((event) => event.kind), ['dispatch-skipped'])
    assert.deepEqual(p.notified().filter((event) => event === 'notice'), ['notice'])
    assert.match((await cli(p, ['status'])).stdout, /notices \(nothing is stopped\): dispatch-skipped \(1 ready task will not start as it stands: design/)

    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.equal(p.events('notice').length, 1, 'said once')
    assert.equal((await cli(p, ['task', 'reject', 'design'])).code, 0)
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.deepEqual(p.events('notice.cleared').map((event) => event.kind), ['dispatch-skipped'])
  })

  test('a task that waits for the client is not said to be skipped', async () => {
    const p = await project()
    await task(p, 'animation')
    assert.deepEqual(await ready(p), [], 'animation waits for the client to accept design')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.deepEqual(loadState(p.ctx).notices.filter((notice) => notice.kind === 'dispatch-skipped'), [])
  })
})
