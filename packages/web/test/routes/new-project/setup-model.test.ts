import { internalTermsIn, SETUP_STEP_WORDS, type SetupRun, type SetupSession } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import {
  canOpen,
  checkSummary,
  commandLine,
  healthy,
  pathList,
  runWords,
  stepState,
} from '../../../src/routes/projects/new/setup-model.ts'

const run = (step: SetupRun['step'], ok: boolean, fields: Partial<SetupRun['result']> = {}): SetupRun => ({
  step,
  ok,
  command: ['ratchet', step],
  at: '2026-11-19T02:00:00.000Z',
  result: {
    outcome: ok ? 'ok' : 'refused',
    exitCode: ok ? 0 : 3,
    code: ok ? null : 'E_USAGE_GOAL',
    message: ok ? null : 'GOAL.md is empty: write the goal first',
    document: null,
    stderrTail: '',
    ms: 420,
    ...fields,
  },
  checks: null,
})

const session = (runs: SetupRun[], running: SetupSession['running'] = null): SetupSession => ({
  id: 's1',
  path: '/tmp/shop',
  stateDir: '/tmp/shop/.ratchet',
  projectId: 'shop-12345678',
  plan: 'existing',
  steps: ['init', 'goal', 'configure', 'doctor', 'schedule'],
  runs,
  running,
  canSetGoal: true,
  createdAt: '2026-11-19T02:00:00.000Z',
})

describe('WP B9: the wizard page model', () => {
  it('opens each step once the earlier ones succeeded; a failed step stays open to run again', () => {
    const fresh = session([])
    expect(stepState(fresh, 'init')).toBe('ready')
    expect(stepState(fresh, 'goal')).toBe('locked')
    const failed = session([run('init', true), run('goal', false)])
    expect(stepState(failed, 'goal')).toBe('failed')
    expect(stepState(failed, 'configure')).toBe('locked')
    expect(stepState(session([run('init', true)], 'goal'), 'goal')).toBe('running')
  })

  it('the project can be opened after init, and is healthy only after the health check passed', () => {
    expect(canOpen(session([]))).toBe(false)
    expect(canOpen(session([run('init', true)]))).toBe(true)
    expect(healthy(session([run('init', true)]))).toBe(false)
    expect(healthy(session([run('init', true), run('doctor', true)]))).toBe(true)
  })

  it('says what a run did: success with its time, or Ratchet’s own reason', () => {
    expect(runWords(run('init', true))).toBe('Done in under a second.')
    expect(runWords(run('init', true, { ms: 12_500 }))).toBe('Done in 12 s.')
    expect(runWords(run('goal', false))).toBe('Not done: GOAL.md is empty: write the goal first')
    const doctor: SetupRun = {
      ...run('doctor', false, { outcome: 'no', exitCode: 4 }),
      checks: [
        { id: 'git', status: 'pass', detail: 'git 2.53.0' },
        { id: 'regression-run', status: 'fail', detail: 'project.regression is fail on main' },
        { id: 'verification', status: 'warn', detail: 'off' },
        { id: 'dsh', status: 'skip', detail: 'no dsh runner' },
      ],
    }
    expect(runWords(doctor)).toBe('The health check found 1 problem in under a second. Fix it and run it again.')
    expect(checkSummary(doctor.checks ?? [])).toBe('1 passed · 1 warning · 1 failed · 1 not run')
  })

  it('shows the command line as a shell would need it', () => {
    expect(commandLine(['ratchet', 'init', '--main=main'])).toBe('ratchet init --main=main')
    expect(commandLine(['git', 'commit', '--message=Start the project'])).toBe(
      "git commit '--message=Start the project'",
    )
    expect(commandLine(['a', "it's"])).toBe(`a 'it'\\''s'`)
  })

  it('reads protected paths one per line or separated by commas', () => {
    expect(pathList('test/**\n package.json , \n\npackage-lock.json')).toEqual([
      'test/**',
      'package.json',
      'package-lock.json',
    ])
  })

  it('words every step without an internal term', () => {
    for (const words of Object.values(SETUP_STEP_WORDS)) {
      expect(internalTermsIn(`${words.title} ${words.does} ${words.button}`)).toEqual([])
    }
  })
})
