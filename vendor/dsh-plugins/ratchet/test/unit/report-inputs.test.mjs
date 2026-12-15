import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { renderDigest } from '../../src/checkpoint.mjs'
import { statusDocument } from '../../src/cli.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { progressReport, reportInputs } from '../../src/progress.mjs'
import { pageState } from '../../src/serve.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

test('a single report shares task, escalation and journal reads across status, progress and the page', async () => {
  const p = await makeProject()
  p.task({ id: 'first' })
  const reads = { tasksDir: 0, escalationsDir: 0, state: 0, journal: 0 }
  const paths = { ...p.ctx.paths }
  for (const key of ['tasksDir', 'escalationsDir', 'state']) {
    paths[key] = () => {
      reads[key] += 1
      return p.ctx.paths[key]()
    }
  }
  const ctx = {
    ...p.ctx, paths,
    journal: { ...p.ctx.journal, read: () => { reads.journal += 1; return p.ctx.journal.read() } },
  }
  const facts = reportInputs(ctx)

  // Changes between two parts of the report belong only to the next request.
  p.task({ id: 'later' })
  await openEscalation(p.ctx, { kind: 'infra', taskId: null, question: 'Check the runner', notify: false })
  const status = statusDocument(ctx, facts)
  const progress = progressReport(ctx, { facts })
  const page = pageState(ctx, { facts })
  await renderDigest(ctx, { ...facts, escalations: facts.open })
  assert.deepEqual(status.tasks.ready, ['first'])
  assert.deepEqual(progress.areas.flatMap((area) => area.next.map((task) => task.id)), ['first'])
  assert.deepEqual(status.attention.operatorIssues, [])
  assert.deepEqual(page.questions, [])
  assert.deepEqual(page.progress, progress)
  assert.deepEqual(reads, { tasksDir: 1, escalationsDir: 1, state: 1, journal: 1 })
  const refreshed = pageState(ctx)
  assert.deepEqual(refreshed.progress.areas.flatMap((area) => area.next.map((task) => task.id)), ['first', 'later'])
  assert.equal(refreshed.questions.length, 1)
})
