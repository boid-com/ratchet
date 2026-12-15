/**
 * Review finding cli-and-reports-3: `doctor` runs setup and regression inside a misplaced work root.
 *
 * DESIGN.md section 2: the work root "MUST be outside the repository's working tree and outside the state
 * directory; `doctor` fails otherwise", and ratchet "MUST NOT ... touch the user's working tree or index".
 * Section 11: doctor runs setup and regression "in a scratch repository of `mainBranch`", and a scratch
 * repository is a directory under `worktreeRoot`. SPEC-ISSUES E2-10: "`doctor` writes nothing to the state
 * directory".
 *
 * A relative `worktreeRoot` passes config validation and resolves inside the repository. Every other
 * command refuses to open such a project (E_CONFIG_WORKROOT, exit 3); `doctor` opens it with
 * `checkWorkRoot: false`, reports the `work-root` failure, and then still materializes a checkout of
 * `mainBranch` under that work root and runs `project.setup` and `project.regression` there.
 *
 * Black-box: drives the CLI only.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

/** Every directory and file under `dir` (relative paths), with a hash for files. */
function tree(dir, rel = '', out = {}) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      out[`${name}/`] = 'dir'
      tree(join(dir, entry.name), name, out)
    } else if (entry.isFile()) {
      out[name] = createHash('sha256').update(readFileSync(join(dir, entry.name))).digest('hex')
    }
  }
  return out
}

/**
 * A project whose setup and regression commands log where they ran (into the aux directory, outside the
 * repository), with `worktreeRoot` then hand-edited to `misplaced` (not re-sealed: `trust` refuses such a
 * project, which is exactly when a human turns to `doctor`).
 */
function misplacedProject(misplaced) {
  const repo = makeRepo({ files: { 'src/value.txt': 'v\n', 'test/check.sh': 'exit 0\n' } })
  const setupLog = join(repo.aux, 'setup-cwd.log')
  const statusLog = join(repo.aux, 'user-git-status.log')
  const regressionLog = join(repo.aux, 'regression-cwd.log')
  initProject(repo, {
    config: {
      project: {
        protected: ['test/**'],
        setup: { cmd: `pwd >> '${setupLog}'; git -C '${repo.dir}' status --porcelain >> '${statusLog}'`, timeoutSec: 60 },
        regression: { cmd: `pwd >> '${regressionLog}'`, timeoutSec: 60 },
      },
    },
  })
  const file = repo.state('config.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  config.worktreeRoot = misplaced
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim() : '')
  return { repo, logs: () => ({ setup: read(setupLog), regression: read(regressionLog), userGitStatus: read(statusLog) }) }
}

test('cli-and-reports-3: with worktreeRoot "work" (inside the repository) doctor reports the failure and touches nothing in the working tree', () => {
  const { repo, logs } = misplacedProject('work')

  // Every other command refuses to open this project.
  const gc = repo.run(['gc'])
  assert.equal(gc.code, 3, `gc refuses a misplaced work root\n${gc.stdout}\n${gc.stderr}`)
  assert.match(`${gc.stdout}\n${gc.stderr}`, /worktreeRoot must be outside the repository/)
  assert.equal(existsSync(join(repo.dir, 'work')), false, 'precondition: <repo>/work does not exist')

  const r = repo.run(['doctor', '--json'])
  assert.equal(r.code, 4, `${r.stdout}\n${r.stderr}`)
  const report = JSON.parse(r.stdout)
  const check = (id) => report.checks.find((c) => c.id === id)
  assert.equal(check('work-root')?.status, 'fail', 'doctor reports the misplaced work root')

  const seen = logs()
  assert.equal(seen.setup, '',
    `doctor must not run project.setup in a work root it has just reported as inside the repository; it ran in:\n${seen.setup}\n` +
    `and the user's own "git status --porcelain" at that moment was:\n${seen.userGitStatus}`)
  assert.equal(seen.regression, '', `doctor must not run project.regression there either; it ran in:\n${seen.regression}`)
  assert.deepEqual(tree(join(repo.dir, 'work')), {}, 'doctor leaves nothing under <repo>/work')
  assert.equal(existsSync(join(repo.dir, 'work')), false, 'doctor does not create <repo>/work in the user\'s working tree')
  assert.equal(check('setup')?.status, 'skip', `setup: ${JSON.stringify(check('setup'))}`)
  assert.equal(check('regression-run')?.status, 'skip', `regression-run: ${JSON.stringify(check('regression-run'))}`)
})

test('cli-and-reports-3: with worktreeRoot ".ratchet/work" (inside the state directory) doctor writes nothing into the state directory', () => {
  const { repo, logs } = misplacedProject('.ratchet/work')
  const before = tree(repo.state())

  const r = repo.run(['doctor', '--json'])
  assert.equal(r.code, 4, `${r.stdout}\n${r.stderr}`)
  const report = JSON.parse(r.stdout)
  assert.equal(report.checks.find((c) => c.id === 'work-root')?.status, 'fail', 'doctor reports the misplaced work root')

  const seen = logs()
  assert.equal(seen.setup, '', `doctor must not run project.setup inside the state directory; it ran in:\n${seen.setup}`)
  assert.deepEqual(tree(repo.state()), before, 'doctor changes nothing in the state directory (E2-10)')
})
