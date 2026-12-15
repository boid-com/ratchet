/**
 * The command line of DESIGN.md section 11: `ratchet <command> [--repo <dir>] [--state <dir>] [--json]
 * [--wait <sec>]`. `bin/ratchet.mjs` calls `main(argv)` and exits with the code it resolves to.
 *
 * Exit codes, all commands: 0 success; 1 internal error; 2 halted or paused (`tick`, `run`, `plan`,
 * `canary`, `sync`), or the command found the state changed outside ratchet and halted the supervisor;
 * 3 refused before doing anything (bad arguments, invalid `config.json`, unknown id, illegal transition,
 * no approved goal, `roles.worker` empty, lock busy); 4 the command ran and the answer is no; 5
 * interrupted by a signal; 6 the wait ended with an unsettled request (FLOW.md F1.2).
 *
 * Locking. `pause`, `resume`, `halt`, `unhalt`, `note`, `lessons add` and `lessons set` never take the supervisor lock: they create or remove
 * the sentinel and return. Read-only commands (`status`, `metrics`, `digest`, `progress`, `watch`, `serve`,
 * `task list`, `task show`, `review list`, `escalations`, `notes`, `lessons show`, `timer`) take no lock either. Every other command waits up to
 * `--wait` seconds for the lock and exits 3 naming the holder when it cannot have it. Without `--wait` it
 * waits as long as a tick can run (`defaultWaitSeconds`), so a command issued during a tick runs when the
 * tick ends instead of failing; it says so on stderr once.
 *
 * Integrity. Every state-changing command except `trust` (and the four sentinel commands, which must
 * always work) verifies the integrity manifest once it holds the lock. A mismatch is an integrity
 * violation: `HALT`, `integrity.violation` in the journal, one `integrity` escalation, and exit 2.
 *
 * Output. stdout carries the command's output only; with `--json` that is exactly one JSON document (an
 * `{ "error": { code, message } }` document when the command is refused). Diagnostics go to stderr.
 */
import { readFileSync } from 'node:fs'
import { usage } from './cli-common.mjs'
import { cmdConfigPreset, cmdConfigSet, cmdConfigShow } from './cli-config.mjs'
import { cmdAuditRequirements, cmdHealth, cmdJobs, cmdProtection, cmdTestMigrationReconcile, cmdTests } from './cli-health.mjs'
import {
  cmdAreaList, cmdAreaSet, cmdAreaShow, cmdFlakyClose, cmdFlakyConfirm, cmdFlakyList, cmdFlakyShow,
  cmdLinkAdd, cmdLinkDrop, cmdLinkList, cmdRulingAdd, cmdRulingList, cmdRulingSettle, cmdRulingShow,
} from './cli-policy.mjs'
import { cmdDiscovery, cmdGoalApprove, cmdGoalSet, cmdGoalShow, cmdInit } from './cli-project.mjs'
import {
  cmdHalt, cmdIntegrationAdopt, cmdIntegrationDiscard, cmdPause, cmdRestore, cmdResume, cmdSync, cmdTrust,
  cmdUnhalt,
} from './cli-recovery.mjs'
import {
  cmdDecide, cmdDecisionsSet, cmdDecisionsShow, cmdEscalations, cmdFeedback, cmdLessonsAdd, cmdLessonsSet,
  cmdLessonsShow, cmdNote, cmdNotes, cmdReviewAck, cmdReviewList,
} from './cli-review.mjs'
import {
  cmdCanary, cmdCommandShow, cmdCommandWithdraw, cmdDoctor, cmdDshSetup, cmdGc, cmdManager, cmdPlan, cmdRun,
  cmdServe, cmdTick, cmdTimer,
} from './cli-run.mjs'
import { cmdDigest, cmdFlow, cmdJournal, cmdMetrics, cmdProgress, cmdStatus, cmdWatch } from './cli-status.mjs'
import {
  cmdTaskAdd, cmdTaskApprove, cmdTaskCancel, cmdTaskContract, cmdTaskDropCheck, cmdTaskEdit, cmdTaskHold,
  cmdTaskImport, cmdTaskList, cmdTaskPriority, cmdTaskReject, cmdTaskReplace, cmdTaskRetry, cmdTaskShow,
  cmdTaskTell,
} from './cli-tasks.mjs'
import { createLog } from './context.mjs'
import { EXIT, RatchetError, exitCodeFor, isRatchetError } from './errors.mjs'
import { TICK_SIGNALS } from './tick.mjs'

// Register the budget job for both scheduled and direct runs.
import './budgets.mjs'

// Preserve the public module API for callers that embed the CLI.
export { defaultWaitSeconds } from './cli-lock.mjs'
export { DEFAULT_RUN_INTERVAL_SEC } from './cli-run.mjs'
export { GOAL_TEMPLATE, GOAL_TEMPLATE_MARKER, isGoalTemplate } from './cli-project.mjs'
export { lockSummary, statusDocument } from './cli-status.mjs'

/** The help text (`ratchet help`). */
export const USAGE = `ratchet: a supervisor for unattended agent work on a git repository

usage: ratchet <command> [--repo <dir>] [--state <dir>] [--json] [--wait <sec>] [--by <name>] [--request <id>] [--announce-lock] [--no-wait]

  init [--main <branch>] [--preset unattended] [--authorization project|human]
                                     create the state directory, config, goal template and integration branch;
                                     initiation grants project authorization; human review is opt-in
                                     --preset merges a supported preset into the new config.json
  goal approve                       pin the hash of GOAL.md
  goal show                          the approved goal, and an edited GOAL.md waiting for approval
  goal set --file PATH [--approve]   write GOAL.md from a file (same rules as approve); --approve also pins it
  task add --title T --goal G --check CMD [--id ID] [--accept S]... [--protect GLOB]... [--scope GLOB]...
           [--dep ID]... [--priority N] [--timeout SEC] [--contract-ref REF] [--unprotected]
           [--profile builder|refactorer|test-steward] [--rewrite PATH]... [--look CMD [--look-timeout SEC]]
                                     create a task and run the contract gate
  task import <file.json>            create tasks from a JSON array of partial task records
  task list [--status S]... [--full] list the ledger (--full with --json: whole records)
  task show <id>                     show one task
  task approve <id>... | --all       approve proposed tasks
  task reject <id>                   withdraw a task (status superseded)
  task replace <old> <accepted>       retire obsolete work in favor of an accepted equivalent; keep dependent work linked
  task retry <id>                    return a failed or blocked task to ready
  task drop-check <id> <checkId>     remove a verifier-added extra check
  task contract <id> --contract-ref REF
                                     give a task that is not running the test files REF adds (FLOW.md F15.4):
                                     through the contract gate; on the branch only once the task is accepted
  task priority <id> <n>             change a waiting task's priority (lower runs first; takes no lock)
  task edit <id> [--title T] [--goal G] [--accept S]... [--scope GLOB]... [--protect GLOB]... [--dep ID]...
            [--no-deps] [--requirement ID]... [--priority N] [--look CMD [--look-timeout SEC] | --no-look]
                                     change a waiting task's fields (takes no lock; the check stays)
  task hold <id> "<why>"             keep a ready task from starting until "task retry" releases it
  task cancel <id> "<why>" [--attempt N] [--hold]
                                     stop the worker running the task now (only try N with --attempt); the try is not a failure
  task tell <id> "<text>" | --clear [<guidanceId>]
                                     guidance for the task: its next brief, or its running worker at the next step
  discovery start [--file BRIEF]     begin interactive product planning
  discovery show                     questions, requirements, isolated review cards and current revision
  discovery answer ID "CLIENT TEXT"  record a client answer
  discovery propose                  frontier interview and draft proposal (never approval)
  discovery import FILE.json         import a draft and optional follow-up questions
  discovery approve --revision HASH --confirm "CLIENT TEXT"
                                     approve the exact specification; does not accept any built element
  discovery present ID --file FILE.json
                                     preserve real previews and run technical checks
  discovery accept ID --presentation HASH --criterion N... --feedback "CLIENT TEXT"
                                     accept this exact preview after checking every criterion
  discovery feedback ID --presentation HASH --feedback "CLIENT TEXT"
                                     request changes and block dependent elements
  manager [--now [--note TEXT]]      run the hourly alignment review if due; --now runs it now, with an operator note
  plan [--guidance TEXT]             run the planner now, with the operator's guidance as a hypothesis
  tick                               one supervisor cycle
  run [--ticks N] [--interval SEC]   loop ticks in the foreground until one exits non-zero
  progress [--since HOURS]           progress toward the goal in plain words: done, being built, next, what needs you
  status | metrics | digest          read-only reports
  flow [--since ISO|90m|6h|3d]       how work moved: the lock, cycles, command waits, slots, tries, integration
  command show <request>             a command queued for the running cycle (commands.inbox), and its outcome
  tests list [--kind K] [--tier T] [--flaky] [--unprotected-paths] | tests show <id> | tests rebuild
  tests for <path>... [--task ID] [--role worker|planner|reviewer|operator]
                                     the test catalogue (tests.catalogue): records, and the tests for a change
  command withdraw <request>         withdraw a queued command nobody has started to apply (takes no lock)
  audit requirements [--no-auditor]  audit every requirement against its proofs, sealed (FLOW.md F4)
  audit requirements --show [N|last] print a sealed requirement audit (takes no lock)
  health [--commit REV]              code health of the accepted work: file sizes, duplicated blocks, findings (read-only)
  protection <path> [--sample N]     plant small bugs in a source file and count how many the tests catch
  journal [--since SEQ] [--limit N] [--type T]...
                                     journal events after SEQ, oldest first (--json: { events, next, last })
  note "<text>" [--from NAME]         leave a note for the operator (shown by status and digest; takes no lock)
  notes [--all]                      the notes for the operator, newest first
  watch [TASK] [--follow] [--lines N] [--thinking]
                                     what the running worker is doing (its tool calls and messages), live with --follow
  serve [--port N] [--host H] [--once]
                                     the progress page: a read-only web page at http://127.0.0.1:8765/ (--host 0.0.0.0
                                     for your network; no login); --once prints it once
  serve print|install|uninstall [--port N] [--host H]
                                     a launchd agent (macOS) or systemd user service that keeps the page running
  lessons show                       LESSONS.md, the advice every worker brief includes
  lessons add "<text>"               append a lesson, sealed (safe while a tick runs; takes no lock)
  lessons set --file PATH            replace LESSONS.md with a file, sealed (an empty file clears it)
  decisions show                     DECISIONS.md and its size against the limit briefs include
  decisions set --file PATH          replace DECISIONS.md with a consolidated version, sealed (safe while a tick runs;
                                     with rulings.scoped: one ruling replacing the unscoped ones, under the lock)
  area list | area show <name>       the areas of the repository and their tasks (FLOW.md F3)
  area set --file F                  set the areas (validated, sealed)
  flaky list [--all]                 the flaky checks recorded (FLOW.md F8), highest count first
  flaky show <id>                    one flaky record with its occurrences' output
  flaky close <id> "<reason>"        close a flaky record (the race was found, or the check is gone)
  flaky confirm <id> "<reason>"      say a recorded check is flaky: its tries may then be judged on their rerun
  ruling list [--state S] [--for-task ID] [--role R]
                                     the rulings, newest first; with --for-task/--role, which a brief carries in full
  ruling show <n>                    one ruling
  ruling add "<text>" [--reason R] [--about A] [--scope KIND:VALUE]... [--replaces N]...
                                     a person's ruling, in force at once (rulings.scoped; KIND: area, path,
                                     requirement, task, role)
  ruling adopt <n> | ruling reject <n>
                                     settle a proposed ruling
  link list                          links from accepted work to the requirements it serves (FLOW.md F14)
  link add <task> <requirement> <statement>... --reason R
                                     link accepted work to the statements its check proves (a claim the
                                     requirement audit judges; requirementLinks.mode "ask")
  link drop <n>                      withdraw a link
  config show [KEY]                  config.json, or one dotted key of it
  config set KEY JSON                change one dotted key of config.json, validated and sealed (safe while a tick runs)
  config set --file PATH             replace config.json with a file, validated and sealed (applies a set-aside edit)
  config preset NAME [--print]       merge a preset (unattended) into config.json: a key at its default takes the
                                     preset's value, a value of the project's own is kept; validated and sealed.
                                     --print prints the block
  test-migration reconcile --baseline SHA [--disable] [--retire PATH] [--enroll PATH]  verify and reconcile migration protection
  review list [--limit N]            list accepted work, oldest first when bounded
  review ack <id>... | --all         acknowledge accepted work (status merged)
             [--commit HASH --evidence TEXT]  record reviewed commit and evidence for one task
  escalations [<id>] [--all]         list open escalations, or show one
  decide <id> "<answer>" [--retry | --supersede | --apply] [--scope KIND:VALUE]...
                                     resolve an escalation and record the ruling in DECISIONS.md; --apply applies
                                     the fix for a task's test that a test-fix question asks about
  pause [--for 30m|2h|1d] [--reason "<text>"]
                                     stop dispatch, saying why; with --for it resumes by itself after that long
  resume                             restart dispatch; also clears no-progress and the role retry caps
  halt "<reason>" | unhalt           stop the supervisor at once, and let it work again
  canary                             test the verifier now
  sync                               merge the main branch into integration behind the regression gate
  integration adopt <commit>         the same for one commit (FLOW.md F17.3): what was put on the branch by hand
  integration discard <branch> [--delete]
                                     record that set-aside work on a ratchet/foreign/ branch is not wanted
                                     (FLOW.md F20); the branch stays unless --delete
  trust                              re-seal the integrity manifest after a manual edit
  restore                            the opposite (FLOW.md F19): put back what was changed outside ratchet from
                                     its own record (state.json, the operator files, the integration branch,
                                     its commits kept on ratchet/foreign/); allowed while halted, ends no halt
  doctor                             check git, runners, config, protected set, regression, branches and the DSH setup
  gc                                 run the housekeeping sweep
  timer print|install|uninstall [--interval SEC]
                                     a launchd agent (macOS) or systemd user timer (Linux) that runs tick
  jobs [list] | jobs run <id>        the standing jobs (previews, scheduled runs) and their last runs; run one now
  feedback add --on task:<id>|commit:<sha>|preview:<job>|requirement:<id> --text "<remark>" [--file <image>]
                                     record a remark about what you see; feedback [list|show <id>] [--all];
                                     feedback dispose <id> --as no-action --reason "…" | --as task --task <id>
  dsh setup [--from-profile NAME] [--provider ROUTE --model ID] [--with-plugin PATH]...
                                     generate the DSH worker overlay and the runner "local"
  dsh setup --refresh-plugins [--with-plugin PATH]...
                                     update existing plugin paths and preserve runner settings
  help | version                     usage; version --json adds the release commit and the capabilities

exit codes: 0 success, 1 internal error, 2 halted or paused, 3 refused (nothing changed),
            4 the command ran and the answer is no, 5 interrupted,
            6 still pending. Check "ratchet command show <request>" before retrying.
`

const GLOBAL_OPTIONS = Object.freeze({ repo: 'value', state: 'value', wait: 'value', json: 'flag', help: 'flag', by: 'value', request: 'value', 'announce-lock': 'flag', 'no-wait': 'flag' })

/** An actor name (section 11.2): `ui:<user>`, an agent's name, a script's. */
const ACTOR_NAME = /^[A-Za-z0-9 ._@:-]{1,64}$/

/** A client's request id (section 11.2). */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/

/**
 * An error's details as a refusal document carries them (section 11.3): plain JSON, without any key named
 * `token` or `lockToken`; undefined when there is nothing to show or it cannot be printed.
 * @param {unknown} details
 * @returns {object | undefined}
 */
export function printableDetails(details) {
  if (details === null || typeof details !== 'object') return undefined
  let text
  try {
    text = JSON.stringify(details, (key, value) => (key === 'token' || key === 'lockToken' ? undefined : value))
  } catch {
    return undefined
  }
  return text === undefined || text === '{}' || text === '[]' ? undefined : JSON.parse(text)
}

/**
 * Parse the command line. Options may appear anywhere after the command and are written `--name value`,
 * `--name=value` or, for a flag, `--name`; `--` ends option parsing.
 *
 * @param {readonly string[]} argv the arguments after `ratchet`
 * @returns {{ command: string | null, options: Record<string, unknown>, args: string[],
 *   globals: { repo: string | null, state: string | null, wait: string | null, json: boolean, help: boolean,
 *   by: string | null, request: string | null, 'announce-lock': boolean } }}
 * @throws {RatchetError} `E_USAGE` for an unknown command or option, or an option without its value
 */
export function parseArgs(argv) {
  const globals = { repo: null, state: null, wait: null, json: false, help: false, by: null, request: null, 'announce-lock': false }
  const options = {}
  const words = []
  let command = null
  let spec = null
  let literal = false
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i])
    if (!literal && token === '--') {
      literal = true
      continue
    }
    if (!literal && (token === '-h' || token === '-?')) {
      globals.help = true
      continue
    }
    if (!literal && token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=')
      const name = eq < 0 ? token.slice(2) : token.slice(2, eq)
      const kind = Object.hasOwn(GLOBAL_OPTIONS, name) ? GLOBAL_OPTIONS[name] : spec !== null && Object.hasOwn(spec.options, name) ? spec.options[name] : null
      if (kind === null) throw usage(`unknown option --${name}${command === null ? '' : ` for "${command}"`}`)
      let value = true
      if (kind === 'flag') {
        if (eq >= 0) throw usage(`--${name} takes no value`)
      } else if (eq >= 0) {
        value = token.slice(eq + 1)
      } else {
        if (i + 1 >= argv.length) throw usage(`--${name} needs a value`)
        i += 1
        value = String(argv[i])
      }
      if (Object.hasOwn(GLOBAL_OPTIONS, name)) globals[name] = value
      else if (kind === 'list') (options[name] ??= []).push(value)
      else options[name] = value
      continue
    }
    words.push(token)
    if (spec !== null) continue
    if (COMMAND_GROUPS.has(words[0]) && words.length === 1) continue
    command = words.join(' ')
    if (!Object.hasOwn(COMMANDS, command)) throw usage(`unknown command "${command}"`)
    spec = COMMANDS[command]
  }
  if (spec === null && words.length > 0) throw usage(`"${words[0]}" needs a subcommand`)
  return { command, options, args: spec === null ? [] : words.slice(command.split(' ').length), globals }
}

/**
 * The command line that runs a queued request's command again: the command, its options in `--name=value`
 * form (a value that begins with `--` stays a value), `--json` when the client asked for it, the actor, the
 * request id, then `--` and the arguments.
 * @param {object} record
 * @returns {string[]}
 */
export function requestArgv(record) {
  if (!Object.hasOwn(COMMANDS, record.command)) throw new RatchetError('E_USAGE', `request ${record.id} names an unknown command: ${JSON.stringify(record.command)}`, {})
  const spec = COMMANDS[record.command]
  const argv = record.command.split(' ')
  for (const [name, value] of Object.entries(record.options ?? {})) {
    const kind = spec.options[name]
    if (kind === 'flag') {
      if (value === true) argv.push(`--${name}`)
    } else if (kind === 'list') {
      for (const item of value) argv.push(`--${name}=${item}`)
    } else if (kind === 'value') {
      argv.push(`--${name}=${value}`)
    }
  }
  if (record.json === true) argv.push('--json')
  if (typeof record.by === 'string') argv.push(`--by=${record.by}`)
  argv.push(`--request=${record.id}`, '--', ...record.args)
  return argv
}

/**
 * FLOW.md F1.4: apply a queued request through its command's own code, for the process that holds the lock.
 * Its output is captured instead of printed.
 * @param {object} ctx holding the supervisor lock
 * @param {object} record the request
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function applyRequest(ctx, record, { signal = null } = {}) {
  let stdout = ''
  let stderr = ''
  const waitedMs = Math.max(1, ctx.clock.now().getTime() - Date.parse(record.queuedAt))
  // The record's actor, or none: never the applier's own RATCHET_ACTOR (the cycle's timer, say).
  const { RATCHET_ACTOR: _applier, ...env } = ctx.env
  const code = await main(requestArgv(record), {
    env,
    cwd: ctx.repo,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
    cycle: { ctx, signal, waitedMs, requestCommand: record.command, reviewSnapshot: record.reviewSnapshot ?? null },
  })
  return { code, stdout, stderr }
}

/** `ratchet help`. */
function cmdHelp(cli) {
  cli.print({ usage: USAGE }, [USAGE.trimEnd()])
  return EXIT.OK
}

/**
 * Keep this literal declaration here. The UI inspects it without executing a release.
 * What this release can do that a client may need to detect (section 11.1), one name per addition, in the
 * order the additions were made. A listed name keeps its meaning in every later release.
 */
export const CAPABILITIES = Object.freeze([
  'capabilities', 'actor', 'json.v2', 'task.priority', 'task.edit', 'task.hold', 'task.tell', 'tell.live.dsh', 'tell.live.claude',
  'plan.guidance', 'manager.now', 'lock.calloff', 'goal.set', 'task.cancel',
  // FLOW.md: the flow packages.
  'flow.measures', 'commands.inbox', 'jobs', 'feedback',
  'areas',
  'rulings.scoped',
  'audit.requirements',
  'assurance',
  'verify.observations', 'task.look', 'verify.ambiguities',
  'flaky.ledger',
  'budgets',
  'tests.catalogue',
  'suites.tiers',
  'plan.claims',
  'agents.contained',
  'requirements.links',
  // FLOW.md F15: foreign work in the batched suite, missing check files, accepted moves, contracts given later.
  'batch.foreign', 'checks.missing', 'integration.accepted', 'task.contract',
  // FLOW.md F16: plans whose tasks were refused, counted apart from runner failures.
  'plan.refusals',
  // FLOW.md F17: outside edits put back from the sealed record; a commit adopted behind the sync gate; work no
  // task made taken out alone; a crash loop that holds the task.
  'records.restore', 'integration.adopt', 'batch.set-aside', 'crash.hold-task',
  // FLOW.md F19: the same restore on a person's word, while halted too.
  'records.restore-command',
  // FLOW.md F20: set-aside work recorded as not wanted, and where each piece stands in status.
  'integration.discard',
  // FLOW.md F11.8: the tests block in a worker's brief, and the reviewer's and the planner's slices (NX-12).
  'tests.brief',
  // QUALITY.md (NX-12; before, a client could not tell a release with the quality packages): the suite's time and
  // the step record (Q4, Q12); task profiles and test rewrites (Q2, Q11); the steward, protection and teeth (Q5,
  // Q6, Q13); the focused brief (Q7); the task lint (Q8); the plugin's scope guard, budget after a pass and
  // notices (Q9, Q14); late findings deferred to follow-up tasks (Q10).
  'quality.measures', 'quality.profiles', 'quality.steward', 'brief.focused', 'tasks.lint', 'plugin.focus', 'review.defer',
  // FLOW.md F21: a provider that stops serving is recognised and waited out uncharged; listed fallbacks serve.
  'providers.unavailable', 'runners.fallback',
  // FLOW.md F24: trust, integration adopt, task drop-check, flaky confirm, a config set or config preset that turns a
  // gate down (NX-21), goal approve, goal set --approve, task edit --accept, ruling adopt and ruling add (NX-24),
  // and decide / decisions set (R-APPROVAL-1, the same adopted-ruling and protected-test approval boundary)
  // refuse an agent.
  'vouch.person',
  'authorization.project',
  // QUALITY.md, "Two supported configurations" (NX-23): `init --preset`, `config preset`, doctor's `experimental`.
  'config.presets',
  // FLOW.md F25.2: `pause --for --reason`, a timed pause that ends by itself, `status --json` `pause`, the
  // notice paused-long.
  'pause.timed',
])

const RELEASE_COMMIT = /^[0-9a-f]{7,40}$/

/**
 * The commit a deployment recorded in the file `RELEASE` of a release directory (section 11.1).
 * @param {URL | string} file the `RELEASE` file beside `package.json`
 * @returns {string | null} its first line when that is 7 to 40 lowercase hex characters, else null
 */
export function releaseCommit(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code)) return null
    throw error
  }
  const line = text.split('\n', 1)[0].trim()
  return RELEASE_COMMIT.test(line) ? line : null
}

/** `ratchet version`: the version, the release commit and the capabilities (section 11.1). */
function cmdVersion(cli) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const commit = releaseCommit(new URL('../RELEASE', import.meta.url))
  cli.print({ version, commit, capabilities: [...CAPABILITIES] }, [commit === null ? version : `${version} (${commit})`])
  return EXIT.OK
}

/**
 * Every command: its options (`value`, `flag` or `list`), how many positional arguments it takes, and
 * its handler, which resolves to the exit code.
 */
const COMMANDS = Object.freeze({
  'discovery start': { options: { file: 'value' }, min: 0, max: 0, run: cmdDiscovery },
  'discovery show': { options: {}, min: 0, max: 0, run: cmdDiscovery },
  'discovery answer': { options: {}, min: 2, max: 2, run: cmdDiscovery },
  'discovery propose': { options: {}, min: 0, max: 0, run: cmdDiscovery },
  'discovery import': { options: {}, min: 1, max: 1, run: cmdDiscovery },
  'discovery approve': { options: { revision: 'value', confirm: 'value' }, min: 0, max: 0, run: cmdDiscovery },
  'discovery present': { options: { file: 'value' }, min: 1, max: 1, run: cmdDiscovery },
  'discovery accept': { options: { presentation: 'value', criterion: 'list', feedback: 'value' }, min: 1, max: 1, run: cmdDiscovery },
  'discovery feedback': { options: { presentation: 'value', feedback: 'value' }, min: 1, max: 1, run: cmdDiscovery },
  init: { options: { main: 'value', preset: 'value', authorization: 'value' }, min: 0, max: 0, run: cmdInit },
  'goal approve': { options: {}, min: 0, max: 0, run: cmdGoalApprove },
  'goal show': { options: {}, min: 0, max: 0, run: cmdGoalShow },
  'goal set': { options: { file: 'value', approve: 'flag' }, min: 0, max: 0, run: cmdGoalSet },
  'task add': {
    options: { title: 'value', goal: 'value', check: 'value', id: 'value', accept: 'list', requirement: 'list', element: 'value', area: 'value', protect: 'list', scope: 'list', dep: 'list', priority: 'value', timeout: 'value', 'contract-ref': 'value', unprotected: 'flag', profile: 'value', rewrite: 'list', look: 'value', 'look-timeout': 'value' },
    min: 0,
    max: 0,
    run: cmdTaskAdd,
  },
  'task import': { options: {}, min: 1, max: 1, run: cmdTaskImport },
  'task list': { options: { status: 'list', full: 'flag' }, min: 0, max: 0, run: cmdTaskList },
  'task show': { options: {}, min: 1, max: 1, run: cmdTaskShow },
  'task approve': { options: { all: 'flag' }, min: 0, max: Infinity, run: cmdTaskApprove },
  'task reject': { options: {}, min: 1, max: 1, run: cmdTaskReject },
  'task replace': { options: {}, min: 2, max: 2, run: cmdTaskReplace },
  'task retry': { options: {}, min: 1, max: 1, run: cmdTaskRetry },
  'task drop-check': { options: {}, min: 2, max: 2, run: cmdTaskDropCheck },
  'task contract': { options: { 'contract-ref': 'value' }, min: 1, max: 1, run: cmdTaskContract },
  'task priority': { options: {}, min: 2, max: 2, run: cmdTaskPriority },
  'task edit': {
    options: { title: 'value', goal: 'value', accept: 'list', scope: 'list', protect: 'list', dep: 'list', 'no-deps': 'flag', requirement: 'list', priority: 'value', area: 'value', look: 'value', 'look-timeout': 'value', 'no-look': 'flag' },
    min: 1,
    max: 1,
    run: cmdTaskEdit,
  },
  'task hold': { options: {}, min: 2, max: Infinity, run: cmdTaskHold },
  'task cancel': { options: { hold: 'flag', attempt: 'value' }, min: 2, max: Infinity, run: cmdTaskCancel },
  'task tell': { options: { clear: 'flag' }, min: 1, max: Infinity, run: cmdTaskTell },
  manager: { options: { now: 'flag', note: 'value' }, min: 0, max: 0, run: cmdManager },
  plan: { options: { guidance: 'value' }, min: 0, max: 0, run: cmdPlan },
  tick: { options: {}, min: 0, max: 0, run: cmdTick },
  run: { options: { ticks: 'value', interval: 'value' }, min: 0, max: 0, run: cmdRun },
  status: { options: {}, min: 0, max: 0, run: cmdStatus },
  metrics: { options: {}, min: 0, max: 0, run: cmdMetrics },
  flow: { options: { since: 'value' }, min: 0, max: 0, run: cmdFlow },
  'command show': { options: {}, min: 1, max: 1, run: cmdCommandShow },
  'tests list': { options: { kind: 'value', tier: 'value', flaky: 'flag', 'unprotected-paths': 'flag', role: 'value' }, min: 0, max: 0, run: cmdTests },
  'tests show': { options: { role: 'value' }, min: 1, max: 1, run: cmdTests },
  'tests for': { options: { task: 'value', role: 'value' }, min: 1, max: Infinity, run: cmdTests },
  'tests rebuild': { options: {}, min: 0, max: 0, run: cmdTests },
  'command withdraw': { options: {}, min: 1, max: 1, run: cmdCommandWithdraw },
  'audit requirements': { options: { 'no-auditor': 'flag', show: 'flag' }, min: 0, max: 1, run: cmdAuditRequirements },
  jobs: { options: { trigger: 'value', commit: 'value' }, min: 0, max: 2, run: cmdJobs },
  feedback: { options: { on: 'value', text: 'value', file: 'value', as: 'value', reason: 'value', task: 'value', all: 'flag' }, min: 0, max: 2, run: cmdFeedback },
  health: { options: { commit: 'value' }, min: 0, max: 0, run: cmdHealth },
  protection: { options: { sample: 'value' }, min: 1, max: 1, run: cmdProtection },
  digest: { options: {}, min: 0, max: 0, run: cmdDigest },
  progress: { options: { since: 'value' }, min: 0, max: 0, run: cmdProgress },
  note: { options: { from: 'value' }, min: 1, max: Infinity, run: cmdNote },
  notes: { options: { all: 'flag' }, min: 0, max: 0, run: cmdNotes },
  watch: { options: { follow: 'flag', lines: 'value', thinking: 'flag' }, min: 0, max: 1, run: cmdWatch },
  serve: { options: { port: 'value', host: 'value', once: 'flag' }, min: 0, max: 1, run: cmdServe },
  'lessons show': { options: {}, min: 0, max: 0, run: cmdLessonsShow },
  'decisions set': { options: { file: 'value' }, min: 0, max: 0, run: cmdDecisionsSet },
  'decisions show': { options: {}, min: 0, max: 0, run: cmdDecisionsShow },
  journal: { options: { since: 'value', limit: 'value', type: 'list' }, min: 0, max: 0, run: cmdJournal },
  'test-migration reconcile': { options: { baseline: 'value', disable: 'flag', retire: 'value', enroll: 'value' }, min: 0, max: 0, run: cmdTestMigrationReconcile },
  'config show': { options: {}, min: 0, max: 1, run: cmdConfigShow },
  'config set': { options: { file: 'value' }, min: 0, max: 2, run: cmdConfigSet },
  'config preset': { options: { print: 'flag' }, min: 1, max: 1, run: cmdConfigPreset },
  'lessons add': { options: {}, min: 1, max: Infinity, run: cmdLessonsAdd },
  'lessons set': { options: { file: 'value' }, min: 0, max: 0, run: cmdLessonsSet },
  'review list': { options: { limit: 'value' }, min: 0, max: 0, run: cmdReviewList },
  'review ack': { options: { all: 'flag', commit: 'value', evidence: 'value' }, min: 0, max: Infinity, run: cmdReviewAck },
  escalations: { options: { all: 'flag' }, min: 0, max: 1, run: cmdEscalations },
  decide: { options: { retry: 'flag', supersede: 'flag', apply: 'flag', scope: 'list' }, min: 1, max: Infinity, run: cmdDecide },
  'area list': { options: {}, min: 0, max: 0, run: cmdAreaList },
  'area show': { options: {}, min: 1, max: 1, run: cmdAreaShow },
  'area set': { options: { file: 'value' }, min: 0, max: 0, run: cmdAreaSet },
  'ruling list': { options: { state: 'value', 'for-task': 'value', role: 'value' }, min: 0, max: 0, run: cmdRulingList },
  'link list': { options: {}, min: 0, max: 0, run: cmdLinkList },
  'integration adopt': { options: {}, min: 1, max: 1, run: cmdIntegrationAdopt },
  'integration discard': { options: { delete: 'flag' }, min: 1, max: 1, run: cmdIntegrationDiscard },
  restore: { options: {}, min: 0, max: 0, run: cmdRestore },
  'link add': { options: { reason: 'value' }, min: 3, max: Infinity, run: cmdLinkAdd },
  'link drop': { options: {}, min: 1, max: 1, run: cmdLinkDrop },
  'ruling show': { options: {}, min: 1, max: 1, run: cmdRulingShow },
  'ruling add': { options: { reason: 'value', about: 'value', scope: 'list', replaces: 'list' }, min: 1, max: Infinity, run: cmdRulingAdd },
  'ruling adopt': { options: {}, min: 1, max: 1, run: cmdRulingSettle },
  'ruling reject': { options: {}, min: 1, max: 1, run: cmdRulingSettle },
  'flaky list': { options: { all: 'flag' }, min: 0, max: 0, run: cmdFlakyList },
  'flaky show': { options: {}, min: 1, max: 1, run: cmdFlakyShow },
  'flaky close': { options: {}, min: 2, max: Infinity, run: cmdFlakyClose },
  'flaky confirm': { options: {}, min: 2, max: Infinity, run: cmdFlakyConfirm },
  pause: { options: { for: 'value', reason: 'value' }, min: 0, max: 0, run: cmdPause },
  resume: { options: {}, min: 0, max: 0, run: cmdResume },
  halt: { options: {}, min: 0, max: Infinity, run: cmdHalt },
  unhalt: { options: {}, min: 0, max: 0, run: cmdUnhalt },
  canary: { options: {}, min: 0, max: 0, run: cmdCanary },
  sync: { options: {}, min: 0, max: 0, run: cmdSync },
  trust: { options: {}, min: 0, max: 0, run: cmdTrust },
  doctor: { options: {}, min: 0, max: 0, run: cmdDoctor },
  gc: { options: {}, min: 0, max: 0, run: cmdGc },
  'timer print': { options: { interval: 'value' }, min: 0, max: 0, run: cmdTimer },
  'timer install': { options: { interval: 'value' }, min: 0, max: 0, run: cmdTimer },
  'timer uninstall': { options: { interval: 'value' }, min: 0, max: 0, run: cmdTimer },
  'dsh setup': { options: { 'refresh-plugins': 'flag', 'from-profile': 'value', provider: 'value', model: 'value', 'with-plugin': 'list' }, min: 0, max: 0, run: cmdDshSetup },
  help: { options: {}, min: 0, max: Infinity, run: cmdHelp },
  version: { options: {}, min: 0, max: 0, run: cmdVersion },
})

// The command table is also the source of truth for which words require a subcommand.
const COMMAND_GROUPS = new Set(Object.keys(COMMANDS).filter((name) => name.includes(' ')).map((name) => name.split(' ')[0]))

/**
 * Run the command line and resolve to the exit code (section 11). Never rejects for an expected failure:
 * a refusal prints `ratchet: <message>` on stderr and resolves to its exit code.
 *
 * @param {readonly string[]} argv the arguments after `ratchet`
 * @param {object} [io] where the command reads and writes; the defaults are this process's
 * @param {Record<string, string | undefined>} [io.env]
 * @param {string} [io.cwd] what relative `--repo`, `--state` and file arguments are resolved against
 * @param {{ write(text: string): unknown }} [io.stdout]
 * @param {{ write(text: string): unknown }} [io.stderr]
 * @returns {Promise<number>} 0 success, 1 internal error, 2 halted or paused, 3 refused, 4 the answer
 *   is no, 5 interrupted, 6 request still pending
 */
export async function main(argv, { env = process.env, cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr, cycle = null } = {}) {
  // Exit code 5 for every command: one that holds nothing a signal could leave behind simply ends.
  const signals = []
  const interrupted = () => process.exit(EXIT.INTERRUPTED)
  // Section 11.7: SIGUSR2 is remembered (a lock-taking command that has not taken the lock gives up), and
  // otherwise ignored.
  const calloff = { requested: false, onRequest: null }
  const callOff = () => {
    calloff.requested = true
    calloff.onRequest?.()
  }
  // FLOW.md F1.4: a queued command applied inside the cycle leaves the cycle's signals to the cycle.
  if (cycle === null) process.on('SIGUSR2', callOff)
  const cli = {
    env,
    cwd,
    command: null,
    options: {},
    args: [],
    json: argv.includes('--json'),
    wait: null,
    repo: null,
    state: null,
    by: null,
    request: null,
    announceLock: false,
    // FLOW.md F2: milliseconds the command waited for the supervisor lock; null when it did not.
    waitedMs: null,
    // FLOW.md F1: `--no-wait`, and the cycle that applies this command when it was queued.
    noWait: false,
    cycle,
    // A waiting command can finish its own inbox request after a supervisor exits.
    applyRequest,
    calloff,
    log: createLog(env, stderr),
    /**
     * Called by a command that handles SIGINT, SIGTERM and SIGHUP itself (it has children to kill, a
     * lock to release or attempts to record): its `handlers` (`[name, handler]` pairs) listen, then the
     * default handler, which exits 5 at once, is removed. In that order (NX-20): with no listener left Node
     * closes its signal handle, and a signal caught a moment earlier but not yet delivered is lost with it.
     * @param {Array<[string, () => void]>} [handlers]
     */
    ownSignals(handlers = []) {
      for (const [name, handler] of handlers) process.on(name, handler)
      for (const name of signals.splice(0)) process.removeListener(name, interrupted)
    },
    /** Write text as it is: a queued command's output, given back as this command's (FLOW.md F1.2). */
    write(out, err) {
      if (out !== '') stdout.write(out)
      if (err !== '') stderr.write(err)
    },
    /** Print the command's output: the JSON document with `--json`, the lines otherwise. */
    print(value, lines) {
      if (cli.json) {
        if (value !== null) stdout.write(`${JSON.stringify(value, null, 2)}\n`)
      } else if (lines.length > 0) stdout.write(`${lines.join('\n')}\n`)
    },
    /** With `--json`, print exactly this document, `null` included (section 11.3); else the lines. */
    printDocument(value, lines) {
      if (cli.json) stdout.write(`${JSON.stringify(value, null, 2)}\n`)
      else if (lines.length > 0) stdout.write(`${lines.join('\n')}\n`)
    },
    /** Report a failure and return its exit code. */
    fail(error) {
      const expected = isRatchetError(error)
      stderr.write(expected ? `ratchet: ${error.message}\n` : `ratchet: internal error: ${error?.stack ?? error}\n`)
      if (expected && error.code === 'E_USAGE') stderr.write('Run "ratchet help" for the commands and their options.\n')
      if (cli.json) {
        const details = expected ? printableDetails(error.details) : undefined
        stdout.write(`${JSON.stringify({ error: { code: expected ? error.code : 'E_INTERNAL', message: String(error?.message ?? error), ...(details === undefined ? {} : { details }) } }, null, 2)}\n`)
      }
      if (!expected) return EXIT.INTERNAL
      return error.code === 'E_ABORTED' ? EXIT.INTERRUPTED : exitCodeFor(error)
    },
  }
  try {
    const parsed = parseArgs(argv)
    cli.json = parsed.globals.json
    cli.repo = parsed.globals.repo
    cli.state = parsed.globals.state
    cli.command = parsed.command
    cli.options = parsed.options
    cli.args = parsed.args
    if (parsed.command === null) {
      if (parsed.globals.help) return cmdHelp(cli)
      stderr.write(USAGE)
      return cli.fail(usage('no command given'))
    }
    if (parsed.globals.help) return cmdHelp(cli)
    // Section 11.2: who acts, and for which request; checked before anything happens.
    const by = parsed.globals.by ?? (typeof env.RATCHET_ACTOR === 'string' && env.RATCHET_ACTOR !== '' ? env.RATCHET_ACTOR : null)
    if (by !== null && !ACTOR_NAME.test(by)) {
      throw new RatchetError('E_USAGE_ACTOR', `--by (or RATCHET_ACTOR) must be 1 to 64 characters of letters, digits, space and . _ @ : -, got ${JSON.stringify(by)}`, {})
    }
    if (parsed.globals.request !== null && !REQUEST_ID.test(parsed.globals.request)) {
      throw new RatchetError('E_USAGE_REQUEST', `--request must be 1 to 64 characters of letters, digits and . _ -, got ${JSON.stringify(parsed.globals.request)}`, {})
    }
    cli.by = by
    cli.request = parsed.globals.request
    cli.announceLock = parsed.globals['announce-lock']
    cli.noWait = parsed.globals['no-wait']
    if (parsed.globals.wait !== null) {
      const wait = parsed.globals.wait.trim() === '' ? Number.NaN : Number(parsed.globals.wait)
      if (!Number.isFinite(wait) || wait < 0) throw new RatchetError('E_USAGE_WAIT', `--wait must be a non-negative number of seconds, got ${JSON.stringify(parsed.globals.wait)}`, {})
      cli.wait = wait
    }
    const spec = COMMANDS[parsed.command]
    if (parsed.args.length < spec.min) throw usage(`"${parsed.command}" needs ${spec.min === 1 ? 'an argument' : `${spec.min} arguments`}`)
    if (parsed.args.length > spec.max) throw usage(`"${parsed.command}" takes ${spec.max === 0 ? 'no arguments' : `at most ${spec.max} argument(s)`}; got ${JSON.stringify(parsed.args[spec.max])}`)
    if (cycle === null) {
      for (const name of TICK_SIGNALS) {
        process.on(name, interrupted)
        signals.push(name)
      }
    }
    return await spec.run(cli)
  } catch (error) {
    return cli.fail(error)
  } finally {
    cli.ownSignals()
    process.removeListener('SIGUSR2', callOff)
  }
}
