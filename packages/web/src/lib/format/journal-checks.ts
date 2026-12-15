/** Full test suites, accepted work, migrations, recovery and intermittent failures. */
import { type EventFormatter, line, num, plural, str, strings } from './journal-fields.ts'
import { formatDuration } from './time.ts'

/** A check of the test catalogue (FLOW.md F11: `check:<task>:main|<check>`, `suite:<suite>:<test>`). */
function checkWords(id: string | null): string {
  const [kind, owner, ...rest] = (id ?? '').split(':')
  const name = rest.join(':')
  if (kind === 'check' && owner)
    return name === '' || name === 'main' ? `the check of ${owner}` : `check ${name} of ${owner}`
  if (kind === 'suite') return name !== '' && name !== '*' ? `the test “${name}”` : 'a test of the full suite'
  return 'a check'
}

export const checkEvents = {
  'canary.result': ({ event }) =>
    line('planning', `The reviewer self-test ${event.passed ? 'passed' : 'failed'}`, event.passed ? 'ok' : 'bad'),
  'batch.result': ({ event }) => {
    const reverted = Array.isArray(event.reverted) ? (event.reverted as string[]) : []
    const setAside = Array.isArray(event.setAside) ? event.setAside.length : 0
    // RR-6: tests that failed on one run and not on another of the same code are named, not blamed.
    const flaky = Array.isArray(event.flakes)
      ? new Set((event.flakes as Record<string, unknown>[]).map((flake) => str(flake?.test))).size
      : 0
    if (event.result === 'pass')
      return flaky > 0
        ? line(
            'supervisor',
            `The full test suite passed on the finished work; ${plural(flaky, 'flaky test was', 'flaky tests were')} recorded`,
            'ok',
          )
        : line('supervisor', 'The full test suite passed on the finished work', 'ok')
    if (setAside > 0)
      return line(
        'supervisor',
        `The full test suite failed on work no task made; ${plural(setAside, 'commit was', 'commits were')} taken out and the tasks’ work kept`,
        'warn',
      )
    if (reverted.length > 0)
      return line('supervisor', `The full test suite failed; ${reverted.join(', ')} taken back out`, 'bad')
    // Work no task made broke it and nothing could be taken out (ruling 38, onForeign "hold"): name that work,
    // and that no task is blamed (lane R's RS38-L2).
    const foreign = Array.isArray(event.foreign) ? (event.foreign as Record<string, unknown>[]) : []
    if (event.result === 'fail' && (event.reason === 'no-task' || event.reason === 'foreign') && foreign.length > 0) {
      const [first] = foreign
      const subject = str(first?.subject) ?? str(first?.commit)?.slice(0, 8) ?? 'a commit'
      const author = str(first?.author)
      const more = foreign.length > 1 ? ` and ${plural(foreign.length - 1, 'more commit', 'more commits')}` : ''
      return line(
        'supervisor',
        `The full test suite failed on work no task made (${subject}${author ? `, by ${author}` : ''}${more}); nothing was taken out`,
        'bad',
      )
    }
    return line('supervisor', `The full test suite ${event.result === 'fail' ? 'failed' : 'could not decide'}`, 'bad')
  },
  'sync.result': ({ event }) =>
    line(
      'supervisor',
      `Bringing the main branch in: ${str(event.result) ?? 'done'}`,
      event.result === 'conflict' || event.result === 'failed' ? 'bad' : 'mute',
    ),
  'gate.flaky': ({ tryOf }) =>
    line('tries', `${tryOf}: the full test suite gave different results on two runs`, 'warn'),
  'suite.flaky': ({ event }) => {
    // RR-6: a batched run found tests that fail on one run and not on another of the same code.
    const tests = Array.isArray(event.tests) ? (event.tests as unknown[]).map(String) : []
    const named = tests.length === 1 ? `“${tests[0]}”` : plural(tests.length, 'test', 'tests')
    return line(
      'supervisor',
      `The full test suite: ${named} failed on one run and not on another of the same code; recorded as flaky, nobody blamed`,
      'warn',
    )
  },
  'test-migration.validated': () => line('supervisor', 'The replacement tests passed the migration checks', 'ok'),
  'test-migration.reconcile-requested': ({ event }) =>
    line('operator', 'requested a review of the protected tests', 'mute', str(event.by)),
  'test-migration.reconciled': ({ event }) =>
    line(
      'operator',
      event.disabled === true ? 'disabled test migration tracking' : 'updated the protected test list',
      'mute',
      str(event.by),
    ),
  'look.result': ({ event, tryOf }) => {
    const state = str(event.state)
    const images = num(event.images) ?? 0
    return state === 'ok'
      ? { group: 'tries', text: `${tryOf} was looked at: ${plural(images, 'picture', 'pictures')} kept`, tone: 'ok' }
      : {
          group: 'tries',
          text: `${tryOf}: looking at the result ${state === 'failed' ? 'failed' : 'decided nothing'}`,
          tone: 'warn',
        }
  },
  'flaky.recorded': ({ event, id }) => {
    const count = num(event.count) ?? 1
    return {
      group: 'tries',
      text: `${checkWords(id)} failed and then passed when run again (${plural(count, 'time', 'times')} so far)`,
      tone: 'warn',
    }
  },
  'flaky.confirmed': ({ by, id }) => ({
    group: 'operator',
    text: `confirmed that ${checkWords(id)} fails now and then`,
    tone: 'mute',
    actor: by,
  }),
  'flaky.escalated': ({ event, task, id }) => {
    const check = checkWords(id)
    if (event.ask === 'confirm')
      return { group: 'questions', text: `A person is asked whether ${check} fails now and then`, tone: 'warn' }
    const times = plural(num(event.count) ?? 0, 'time', 'times')
    return task
      ? {
          group: 'planning',
          text: `${check} failed now and then (${times}): ${task} was made to find out why`,
          tone: 'warn',
        }
      : {
          group: 'questions',
          text: `${check} failed now and then (${times}): a person is asked to look`,
          tone: 'warn',
        }
  },
  'flaky.closed': ({ id }) => ({
    group: 'supervisor',
    text: `The record of ${checkWords(id)} failing now and then was closed`,
    tone: 'ok',
  }),
  'suite.measured': ({ event }) => {
    const ms = num(event.ms)
    const state = str(event.state)
    return {
      group: 'supervisor',
      text: `The full test suite ran on the finished work${ms !== null ? ` in ${formatDuration(ms)}` : ''}: ${state === 'pass' ? 'it passed' : state === 'fail' ? 'it failed' : 'it decided nothing'}`,
      tone: state === 'pass' ? 'ok' : state === 'fail' ? 'bad' : 'warn',
    }
  },
  'selection.failed': () => ({
    group: 'supervisor',
    text: 'Choosing which tests a change needs failed, so every test ran',
    tone: 'warn',
  }),
  'selection.miss': ({ event, task }) => {
    const missed = strings(event.tests).length
    return {
      group: 'supervisor',
      text: `${task ? `${task}’s check` : 'A check'} ran only the tests chosen for it and missed ${plural(missed, 'test', 'tests')} that the full suite caught later`,
      tone: 'warn',
    }
  },
  'check.found': ({ task }) => ({
    group: 'planning',
    text: `${task ?? 'A task'} can start: the test files it needs are now in the finished work`,
    tone: 'ok',
  }),
  'integration.accepted': ({ event }) => {
    const commits = num(event.truncated) ?? strings(event.commits).length
    return event.by === 'sync'
      ? {
          group: 'supervisor',
          text: `The finished work caught up with the main branch (${plural(commits, 'commit', 'commits')})`,
          tone: 'mute',
        }
      : {
          group: 'supervisor',
          text: `The finished work, moved outside Ratchet, was taken as it is (${plural(commits, 'commit', 'commits')})`,
          tone: 'warn',
        }
  },
  'integration.restored': ({ event }) => ({
    group: 'supervisor',
    text: `The finished work was moved outside Ratchet and put back as Ratchet had it${str(event.kept) ? '; what was put on it is kept aside' : ''}`,
    tone: 'warn',
  }),
  'integration.discarded': ({ event }) => {
    const commit = str(event.commit)
    return {
      group: 'operator',
      text:
        event.deleted === true
          ? 'recorded that work no task made is not wanted, and removed the branch it was kept on'
          : 'recorded that work no task made is not wanted; its branch stays, so it can still be brought in',
      tone: 'mute',
      ...(str(event.by) ? { actor: str(event.by) as string } : {}),
      ...(commit ? { detail: `${commit.slice(0, 12)} on ${str(event.ref) ?? 'its branch'}` } : {}),
    }
  },
} satisfies Record<string, EventFormatter>
