/**
 * NX-13: one run of a project shaped as release da327fb writes it, no option of the later packages set, normalized
 * so that two releases can be compared. A builder task with a protected check, a regression suite and a reviewer
 * that passes it goes through admission, a worker, the done gate, review and integration in one cycle.
 *
 *   node test/fixtures/off-unchanged/probe.mjs <ratchet root>   prints the normalized run as JSON
 *
 * `baseline.json` beside this file is that output for da327fb (the vendored release, `vendor-baseline-da327fb` in
 * ratchet-ui), made with da327fb's own `ratchet` and test kit. `test/unit/off-unchanged.test.mjs` runs the probe on
 * this tree and compares.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The configuration `ratchet init --main main` of da327fb writes, as the release wrote it (no later key). */
export const CONFIG_FILE = new URL('./da327fb-config.json', import.meta.url)

const SUITE = 'grep -q kept test/keep.txt\n'
const WORKER = "write('src/fix.txt', 'fixed\\n')"
const REVIEWER = "out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })"

/** Files under a directory, relative to it, sorted. */
function walk(dir, base = dir, found = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, base, found)
    else found.push(path.slice(base.length + 1))
  }
  return found.sort()
}

/**
 * Run the project with the ratchet at `root` and return what a release must keep.
 * @param {string} root a ratchet directory (holding `bin/`, `src/`, `test/helpers/kit.mjs`)
 * @returns {Promise<object>}
 */
export async function probe(root) {
  const kit = await import(pathToFileURL(join(root, 'test/helpers/kit.mjs')).href)
  const repo = kit.makeRepo({ files: { 'src/fix.txt': 'broken\n', 'test/keep.txt': 'kept\n', 'test/suite.sh': SUITE, 'test/fix.check.sh': 'grep -qx fixed src/fix.txt\n' } })
  try {
    const must = (args) => {
      const result = kit.ratchet(repo, args)
      if (result.code !== 0) throw new Error(`ratchet ${args.join(' ')} failed (${result.code})\n${result.stderr}\n${result.stdout}`)
      return result
    }
    must(['init', '--main', repo.main])
    writeFileSync(repo.state('GOAL.md'), kit.DEFAULT_GOAL)
    must(['goal', 'approve'])
    // The configuration as da327fb wrote it, with this run's settings: no key a later release added.
    const config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    const settings = {
      worktreeRoot: repo.work,
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: kit.agent(repo, 'w', WORKER), v: kit.agent(repo, 'v', REVIEWER) },
      project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', timeoutSec: 60 } },
      verification: { mode: 'required', timeoutSec: 60, canary: { required: false } },
      limits: { attemptSeconds: 60 },
      monitor: { pollSeconds: 0.2, killGraceSeconds: 1, stallSeconds: 60, silenceSeconds: 60 },
      tick: { maxSeconds: 120 },
    }
    const merged = { ...config }
    for (const [key, value] of Object.entries(settings)) merged[key] = value !== null && typeof value === 'object' && !Array.isArray(value) && typeof config[key] === 'object' ? { ...config[key], ...value } : value
    writeFileSync(repo.state('config.json'), `${JSON.stringify(merged, null, 2)}\n`)
    must(['trust'])
    must(['task', 'add', '--id', 'FIX', '--title', 'Fix the file', '--goal', 'src/fix.txt says fixed', '--accept', 'src/fix.txt says fixed', '--check', 'sh test/fix.check.sh'])
    must(['tick'])

    const scrub = (text) => text.split(repo.dir).join('<REPO>').split(repo.aux).join('<AUX>').split(repo.work).join('<WORK>')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<TS>').replace(/\b[0-9a-f]{40}\b/g, '<SHA>').replace(/\b[0-9a-f]{12,16}\b/g, '<ID>')
    const task = repo.task('FIX')
    const journal = repo.journal()
    const brief = readFileSync(repo.state('evidence', 'FIX', '1', 'brief.md'), 'utf8')
    return {
      status: task.status,
      outcomes: task.attempts.map((attempt) => attempt.outcome),
      types: journal.map((event) => event.type),
      fields: Object.fromEntries([...new Set(journal.map((event) => event.type))].map((type) => [type, [...new Set(journal.filter((event) => event.type === type).flatMap((event) => Object.keys(event)))].sort()])),
      taskKeys: Object.keys(task).sort(),
      attemptKeys: Object.keys(task.attempts[0]).sort(),
      stateKeys: Object.keys(JSON.parse(readFileSync(repo.state('state.json'), 'utf8'))).sort(),
      evidence: walk(repo.state('evidence')).map(scrub),
      brief: scrub(brief),
      workerPrompt: scrub(kit.prompts(repo, 'w')[0].prompt),
      reviewerPrompt: scrub(kit.prompts(repo, 'v')[0].prompt),
    }
  } finally {
    kit.cleanup()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(`${JSON.stringify(await probe(process.argv[2]), null, 2)}\n`)
}
