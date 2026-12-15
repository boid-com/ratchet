# Proof of improvement: profiles, code health, protection, focus, converging review

## Project authorization (26 November 2026)

In project mode, initiation delegates routine work on the approved goal. New `ratchet init` projects record `authorization.mode: "project"`; `--authorization human` explicitly selects human checkpoints. The unattended preset selects project authorization and reviewer test repair. Existing configurations without the new field retain their prior behavior; migrate through `ratchet config set authorization.mode project` or the unattended preset. Re-running init is idempotent and does not change an existing policy.

An authorized operator agent may use decision commands without another human permission step. Ratchet's implementation/review roles still cannot self-approve. Decisions use sealed writes and retain actor identity in `authorization.used` journal entries. Project mode admits planner and auditor proposals through the contract gate, reviews test repairs independently against the original goal and decisions, and rejects weakened repairs. An unavailable reviewer remains due for technical recovery, without opening a human approval question. Existing pending repair questions are transferred to review on the next tick.

Discovery proposals are validated and approved under this authority; every element requires registered checks. Preserved previews are accepted by those checks, never by invented client confirmation. Failed checks, missing artifacts, budgets, pause/halt, integrity, scope, and evidence freshness still apply. Project authorization does not promise a failed technical task will succeed, or authorize a different project.

The historical human-only policies below apply to explicit human mode. Historical trial results remain evidence of what those exact earlier versions did.


This document extends `DESIGN.md` (section 18 points here). It is normative in the same way: **MUST** and
**MUST NOT** mark requirements that have a test. Everything here is off until its option is set; a project written by an
earlier release opens unchanged, and a record without the new fields loads.

The principles of `DESIGN.md` section 1 hold without exception. This document adds one:

11. **Every kind of work lands on a proof for its kind.** A feature lands when a check that failed now
    passes. A refactoring lands when a health check that failed now passes *and* the whole suite still
    passes on the same tree. A test lands when it catches a planted bug that nothing caught before. A
    rewritten test lands when it still catches every planted bug the old one caught. No kind of work
    lands on an agent's description of it.

**What a client can detect** (NX-12). `ratchet version --json` (`DESIGN.md` 11.1) lists one capability per part
of this document: `quality.measures` (the suite's time, Q4, and the step record and attention measures, Q12),
`quality.profiles` (task profiles and test rewrites, Q2, Q11), `quality.steward` (the steward, protection and
teeth, Q5, Q6, Q13), `brief.focused` (Q7), `tasks.lint` (Q8), `plugin.focus` (the plugin's scope guard, its budget
after a pass and its notices, Q9, Q14) and `review.defer` (Q10). A capability says the release has the part; its
option says whether a project uses it. Before NX-12 none was listed, so no client could tell such a release.

**Journal events** of this document (`journal.mjs` `QUALITY_EVENT_FIELDS`), checked on every append as section 5.4's
table is: `suite.measured { commit, state, ms, passCount }`, `health.measured { commit, files, lines,
duplicatedLines, oversize, clones }`, `protection.measured { path, commit, state, score, … }`, `steward.task { taskId,
kind, key, profile, admitted, result }`, `steward.result { commit, findings, minted, skipped, … }`, `task.deferred {
taskId, followUp, … }`, `task.teeth { taskId, state, score, … }`.

## Q1. Terms

- **Source file**: a tracked text file that matches `health.include` and no glob of `health.exclude` or
  of the built-in exclusions (lock files, generated and vendored trees, data and asset formats).
- **Finding**: a measured problem with a stable **key**: an *oversize* file (more lines than
  `health.maxFileLines`), a *clone* (a block that occurs more than once), a *survivor* (a planted bug no
  check catches).
- **Profile**: what a worker is asked to be for one task. `builder` adds or changes behaviour (every task
  before this document). `refactorer` changes structure and no behaviour. `test-steward` writes, merges
  and speeds up tests and changes no product code.
- **Mutant**: one small deliberate change to one source file that a correct test of the changed
  behaviour would notice. The **null mutant** changes nothing a program can observe (one line break
  appended).
- **Protecting checks** of a file: the commands that are expected to notice a change in that file
  (section Q5).
- **Protection score** of a file: of the mutants sampled in it and run against its protecting checks,
  the share that were caught. A file with no protecting check, or with no mutant, has the score
  *unknown*, which is never treated as a number.

## Q2. Task profile

A task record MAY carry `profile`, one of `builder`, `refactorer`, `test-steward`. An absent `profile`
means `builder`, and a builder task is treated exactly as a task was before this document: same brief,
same gates, same receipt. `task add --profile`, `task import` and the steward (section Q6) set it; a
planner cannot: a plan has no such field, and one a planner writes anyway is ignored.

A task MAY carry `finding`, `{ kind, key, paths }`, naming the finding it was made for; and a
`test-steward` task MAY carry `rewrites`, the existing protected test files it may change.

Task origin gains the value `steward`: a task the supervisor made from a finding. It is admitted through
the contract gate like any other task, with one difference: it needs no contract file, because its check
is an assertion the supervisor wrote and no agent can edit (the command is part of the sealed record). It
becomes `ready` under the same rule as a planner's task (`plan.approval`).

What a profile changes, and nothing else:

| | `builder` | `refactorer` | `test-steward` |
|---|---|---|---|
| Rules in the brief | as `DESIGN.md` 8.1 | structure only; no behaviour, no test, no new feature | tests only; no product code |
| May change protected paths | none | none | the paths of `rewrites`, and new files inside its scope |
| Scope | as given | as given | MUST be non-empty |
| The full suite in the done gate | per `project.regression.schedule` | always, in the gate | always, in the gate |
| A regression command | optional | MUST be configured | MUST be configured |
| A proof beyond the suite, in the done gate | none | the code it touched is protected by tests (Q5, the licence at the change) | a rewrite still catches what the old tests caught (Q11) |

- A `refactorer` or `test-steward` task MUST be rejected at admission with `no-regression-command` when
  `project.regression.cmd` is empty: without the suite nothing shows that behaviour was kept.
- A `test-steward` task with an empty scope MUST be rejected at admission as `invalid`.
- For a `refactorer` or `test-steward` task the done gate MUST run the regression step on the candidate
  even when `project.regression.schedule` is `"batched"`. A candidate that fails it is a `gate-fail`.
- For a `test-steward` task the effective protected set is the usual one minus (a) the paths listed in
  `rewrites` and (b) every path that matches the task's scope and does not exist on the contract base.
  Every other protected path stays protected, and a change outside the scope is handled as for any task.
- A `test-steward` task changes test files only: a path that is not in its effective protected set and
  that its `rewrites` do not name is outside its scope, whatever its scope globs say (a change there is a
  `scope-violation`, or undone under `limits.onOutOfScope: "restore"`). A rewrite could otherwise change
  the product code its kill set (section Q11) is planted in.
  The plugin's write guard receives the same exemption (`writable` in the task file), so the worker is
  not refused the one thing it was asked to do.
- A profile never relaxes a gate that decides acceptance for a builder: the check, the extra checks, the
  size limits, the tamper rule for every path the profile does not name, verification and integration
  apply unchanged.

## Q3. Code-health sensors

The sensors are pure functions of the text of the source files (`src/health.mjs`). They use no parser and
no model, so they work on any language and give the same answer for the same tree.

```jsonc
"health": {
  "include": ["**"],            // globs of the files that are measured
  "exclude": [],                // further globs to leave out, beside the built-in exclusions
  "maxFileLines": 400,          // a source file with more lines is an oversize finding
  "clone": { "mode": "mild", "minLines": 8, "minTokens": 60 }
}
```

- **Lines.** The number of lines of a file; a final line break does not start a line.
- **Clones.** A clone is a maximal run of consecutive lines of code that occurs at two or more places,
  compared after normalization: `exact` folds white space; `mild` also replaces every number and string
  literal by a placeholder; `shape` also replaces every identifier that is not a common keyword. Blank
  lines and lines that hold only a comment (read by the file's dialect, as the mutants of section Q5 read
  it) are not part of a run: comments put into one copy of a block MUST NOT hide that it is a copy. A run
  shorter than `minLines` lines or `minTokens` tokens is not a clone. Places with the same content form
  one **cluster**; its `duplicatedLines` is its line count times the number of occurrences beyond the
  first. A cluster's `id` is a hash of its normalized text, so it does not change when the copies move.
- **Findings.** `oversize:<path>` for every source file above `maxFileLines`; `clone:<id>` for every
  cluster. A finding's key MUST be stable while the problem is the same problem: it does not contain a
  line number, a commit or a measurement.

`ratchet health [--json] [--commit <rev>]` measures the integration tip (or the named commit) and prints
the totals, the largest files, the largest clusters and the findings. It takes no lock, starts no agent
and changes no task. With `--json` it prints one document: `{ commit, totals: { files, lines,
duplicatedLines }, oversize, clones, findings }`.

`bin/health-check.mjs` turns a measurement into a check a task can carry (it needs no project state and
runs in any checkout):

```
health-check.mjs max-lines <limit> <path>...
health-check.mjs clones --max-duplicated-lines <n> [--mode M] [--min-lines L] [--min-tokens T] <path-or-glob>...
```

- It exits 0 when the condition holds and 1 when it does not, printing a `RATCHET-VIOLATION:` line with
  the input, the expected and the observed value.
- A usage error or a failure to read MUST exit 126, which the supervisor treats as `undetermined`
  (`exit.undeterminedCodes`): a broken invocation never looks like a failing check, so it can never be
  admitted as a task.
- `clones` defaults to `shape` mode with lower thresholds than the report, so that renaming a variable
  or changing a literal in one copy does not make the copy disappear.

## Q4. Suite duration

Every fresh measurement of the full suite (a baseline of a commit, in a gate or in a batched run) MUST
journal `suite.measured { commit, state, ms, passCount }`: the commit measured, the tri-state result, the
run time of the regression command in milliseconds and the pass count (`null` under the `exit` format). A
measurement the supervisor cut short journals nothing.

`ratchet metrics` gains `suiteTime` once one such event exists: `{ runs, lastMs, lastAt, lastPassCount,
firstMs, medianMs, growth }`, over the events whose result is not `undetermined` (a timeout measures the
limit, not the suite). `medianMs` is the median of the newest five; `growth` is `lastMs / firstMs`.
Nothing else in `metrics` changes, and a project that never ran the suite has no `suiteTime` key.

## Q5. Protection score

**Mutants** (`src/mutate.mjs`). A mutant swaps one operator or literal for another of the same kind:
a comparison (`<` for `<=`, `==` for `!=`), a logical operator, a binary arithmetic operator, a compound
assignment, a boolean, a number, `min` for `max`. No mutant is made inside a string or a comment, on an
import line, or where the token is probably not what it looks like (a generic bracket, a unary minus).
Comments are read by the file's dialect: `#` starts one except in Lua and in JavaScript and TypeScript
(where it names a private member), and a first line that starts with `#!` is a comment in every language.
Mutants keep the file parseable as far as a tool without a parser can tell: a mutant that only breaks the
syntax would be caught by any test and would inflate every score. A mutant's id is derived from its
operator, its line's text and its position among equal lines, so it does not change when unrelated lines
are added. The sample of a file is deterministic for a seed (`stewardship.mutation.seed`).

**Protecting checks** of a file, in this order of preference:

1. the commands of the `stewardship.tests.map` entries whose `sources` match the file
   (`{ sources: [globs], cmd, timeoutSec }`): the project says which command tests which code;
2. the checks of the accepted tasks whose accepted change touched the file, the newest five. Every
   accepted task carries a command written to prove the behaviour of the files it changed, so the ledger
   is a map from source files to the tests that watch them. A reviewer-added check is not used;
3. the regression command, when the suite's newest run took at most
   `stewardship.mutation.maxSuiteSeconds`.

A file none of these covers has the score *unknown*.

**Measurement** (`measureProtection`), in one scratch checkout of one commit after `project.setup`:

1. *Controls.* Every protecting check MUST pass on the unchanged file, and MUST pass again with the null
   mutant planted. If either fails the measurement is `undetermined` and carries no number: a check that
   fails for a reason of its own would report every mutant as caught.
2. *Mutants.* For each sampled mutant, at most `stewardship.mutation.sample` and for at most
   `stewardship.mutation.maxSeconds`: the file is rewritten, the checks run in order until one fails, and
   the file is put back. A determinate failure is **caught**. Every check passing is **survived**. A
   check that decides nothing while none fails is **undetermined** and counts neither way.
   *A planted bug that never ends.* A changed loop condition or step can make the code run forever.
   With a bug planted, a check may run ten times as long as it took in the controls, at least ten
   seconds and never longer than its own limit (`plantedTimeoutSec`). A check stopped at that limit
   did not pass, but a loaded machine stops it too. So, with the file put back, the same command runs
   once more on the unchanged code, within half the planted limit (`loadControlSeconds`): if it passes,
   the bug made the code run on and the mutant is **caught**; if not, the machine may have, and the
   mutant is **undetermined** (NX-15; the owner's answer to question I of the release plan, review finding QL6:
   load MUST NOT raise the protection that licenses a refactoring). This also settles a planted limit
   that the check's own limit capped close to the clean run, where load and a bug could not be told
   apart. The controls are what make this limit safe to draw; without them a timeout stays
   undetermined, as everywhere else.
3. *Score.* `caught / (caught + survived)`. A measurement with no decided mutant is `undetermined`.

The result is recorded in `state.protection[path]`, a sealed record bound to the blob id of the file,
and journaled as `protection.measured { path, commit, state, reason, score, sample, caught, survived,
undetermined, ms }`. A record of another version of the file MUST NOT be used for a decision.

**Licence.** A file may be refactored when its score, measured on its current version, is at or above
`stewardship.refactor.minProtection`. `unknown` and `undetermined` are not a licence.

**The licence at the change.** That score is a sample of a whole file, taken before anyone knows what a
refactoring will touch. In a trial a file with a score of 0.625 was split by moving out exactly its three
untested functions: every test passed, because no test ran what moved. So the proof is taken again in
the done gate of every `refactorer` candidate, after its check and the suite have passed, on what the
candidate did:

- For each source file the candidate changed or deleted (not a protected path; the three with the most
  removed lines), mutants are planted in exactly the lines the candidate removed from it, in the code as
  it was on the candidate's base, and run against the file's protecting checks as in a measurement.
- The share caught, over all those files, MUST be at least `stewardship.refactor.minProtection`.
  Otherwise the gate's result is `gate-fail` (step `licence`), and the feedback names each planted bug
  no test noticed by file, line and change, and says to move only code the tests cover.
- A changed file that no check is known to protect fails the same way: what cannot be shown to be
  protected is not refactored. Removed lines that offer nothing to plant pass. A measurement whose
  controls do not hold is `infra`, never a pass.
- A measurement that fails is recorded as the file's protection record (`protection.measured`), so that
  the steward asks for tests of exactly those lines before the refactoring is tried again.
- The receipt records `licence { state, minProtection, paths, sample, caught, survived, score }`.
  With `minProtection: 0` the step is skipped.

The rules of a refactorer's brief say so (rule 4), so a worker can choose what to move.

`ratchet protection <path> [--sample N] [--json]` measures a file at the integration tip, records the
result and prints it with the surviving mutants. It takes the supervisor lock.

`bin/protection-check.mjs caught --mutant <encoded> [--repeat N] -- <test command>` is the check of a task
that asks for a test catching one surviving mutant. It passes (exit 0) when the test command passes
`N` times on the unchanged code and then fails, or does not finish within the planted limit above, with
the mutant planted, while the unchanged code run again passes within half that limit (a stop it does not
clear exits 126: the machine may have made the tests run on); it fails (exit 1, with a
`RATCHET-VIOLATION:` line) when the tests fail on the unchanged code or pass with the mutant planted; a
usage error, a mutant that no longer applies or a test command that decides nothing exits 126. Between
the clean runs and the planted bug it plants the null mutant exactly as it plants a bug (its note
included, so the file's bytes, size and time stamp change as they do for a bug) and runs the command
once: the command MUST pass. Tests that fail with it notice that the file changed, not what it does,
and would report every planted bug as caught; that is a `RATCHET-VIOLATION`. The file is always put
back, byte for byte, also when the command is interrupted; a signal also stops the test run under way
with its whole process group, so that a planted bug that loops does not outlive the check. What the test
command prints is not passed through, because the command runs `N + 2` times and this output goes into a
worker's brief: only the last lines are shown of a run that failed where it had to pass, and of the run
that noticed the bug.

## Q6. The steward

The steward is supervisor code. It starts no agent. With `stewardship.enabled` it runs in the tick after
planning, when the integration tip has changed since it last ran or a maintenance task ended:

1. It measures the health of the integration tip (section Q3) and records the summary in
   `state.health`, journaling `health.measured { commit, files, lines, duplicatedLines, oversize, clones }`.
2. It ranks the findings: oversize files by how far they exceed the limit, then clone clusters by
   duplicated lines.
3. While fewer than `stewardship.maxPending` maintenance tasks are unfinished, it takes the next finding
   that has no unfinished or accepted task (`finding.key`) and was not given up on, and makes a task
   for it:
   - *A finding in protected test files* (every occurrence of a clone lies under `project.protected`):
     a `test-steward` task whose check is the clone assertion over those files, whose scope is the
     protected globs that hold them (never their directory: tests that sit beside their source would
     put the source in scope) and whose `rewrites` are the files, bound to a kill set (section Q11). An oversize test
     file is recorded as `skipped` (`oversize-test-file`): splitting one is not offered yet.
   - *A finding in source files*: the protection score of each file it names is looked up, and measured
     when there is none for the file's current version (within the tick's budget).
     - Licensed: a `refactorer` task whose check is the health assertion (`max-lines` for an oversize
       file, `clones` for a cluster).
     - Not licensed, with survivors: a `test-steward` task per file (one survivor each time) whose check
       is `protection-check caught` for that mutant; the refactoring waits until the file is licensed.
       The mutant's test is run by the `stewardship.tests.map` entry that covers the file, else by the
       regression suite, and by the suite only when its newest run (`suiteTime`, Q4) took at most
       `stewardship.mutation.maxSuiteSeconds`, as for a protection measurement (Q5). The check runs it
       `repeat` + 2 times, and the contract gate runs that check inside the cycle's steward step, under the
       lock: on a 744 s suite about an hour per admission. Otherwise the finding is recorded as `skipped`
       (`suite-too-slow`; a suite never timed is not known to be quick). `ratchet doctor` fails
       `stewardship-tests` when a source file has no map entry and the suite is slower (NX-7).
     - Score *unknown* or *undetermined*: the finding is recorded as `skipped` with the reason, and no
       task is made. The steward never refactors what it cannot show to be protected.
4. Every task it makes goes through the contract gate (the assertion fails on the tip: the problem
   exists) with origin `steward`, and is journaled as `steward.task { taskId, kind, key, profile }`. A
   finding whose task was rejected or failed twice is not taken again until the files it names change.

**A kill set the code moved away from.** Before a worker is chosen, a rewrite the steward made whose
kill set no longer fits the integration tip (more than half of its planted bugs no longer apply) is
withdrawn (`superseded`, reason `kill-set-stale`), so that no try is spent on a rewrite that could prove
nothing. The finding is free again and the steward makes the task anew on its next run, with a kill set
measured on the code as it is; such a withdrawal does not count towards giving the finding up.

**Worker time.** When no builder task is among the dispatch candidates, maintenance tasks (below) are
dispatched in their order: the slot would be empty. Otherwise the
share of maintenance among the newest `stewardship.shareWindow` worker attempts that ended decides: below
`stewardship.maxShare` the first maintenance candidate goes first, then the builders; at or above it the
maintenance candidates MUST NOT be dispatched. A share of 0 therefore means idle time only. The share is
the steward's: with `stewardship.enabled` false a profiled task is dispatched in its place like any other.

The steward is due only while fewer than `stewardship.maxPending` maintenance tasks are `proposed`,
`ready`, `running` or `gated`. A blocked maintenance task waits for a person and does not hold the queue.

**Tasks the supervisor makes for itself** (NX-7, `src/maintenance.mjs`). Five paths make tasks of origin
`steward`: the steward's own (above), a flaky check's race (`FLOW.md` F8.3), a budget's regression (F8.5) and
the test selector's repair (F11.7). One policy holds for all of them:

- *Maintenance.* A task of origin `steward`, or of profile `refactorer` or `test-steward` whoever made it, is
  maintenance. A race task and a budget task are builders of origin `steward`; before NX-7 they were not
  maintenance, so neither the share nor the cap held them.
- *One cap.* None is made while `stewardship.maxPending` maintenance tasks are `proposed`, `ready`,
  `running` or `gated`, whether stewardship is on or not. What could not be made waits: a due flaky record
  is neither asked for nor escalated, a budget's results stay counted, and the steward leaves the finding for
  a later run; a selector's repair becomes a note saying why.
- *One task per finding at a time.* None while a task for the same `finding.key` is unfinished. The
  selector's repair is keyed by the selector (before, by the miss count too, so a second repair could be
  made while the first was open).
- *One give-up rule.* A finding whose tasks were rejected, failed or withdrawn twice since one last settled
  it is not taken again (a rewrite withdrawn as `kill-set-stale` does not count). A budget given up is
  journaled as a refused task (`budget.task { refused: "given-up" }`) and said once in `NOTES.md`; before,
  a budget task that failed was made again from the same stale results without end. A selector given up
  gets a note.
- *Not planned work.* Planning does not take maintenance for planned work: a queued maintenance task
  neither stops automatic planning under `plan.readyTarget` 0 (the empty-queue rule) nor fills
  `plan.readyTarget` (`planner.mjs` `plannedWork`). It still counts toward `plan.maxPending`. Before, one
  ready maintenance task stopped automatic planning.

The steward's findings name the code as it is, so a settled finding is not taken again; a budget over its
bound after a fix, or a selector that misses again after its repair, is new work and may be.
A review's follow-ups (origin `verifier`, capped per parent by `verification.maxDeferred`) are the planned work
they follow, and an auditor's proposal waits for a person (`FLOW.md` F4.5): neither is made under this policy.

**Reviewer.** A task that rewrites existing tests is made only under `stewardship.tests.approval:
"reviewer"` (the default) with a verifier configured and `verification.mode` not `"off"` (section Q11).
With `"human"` the steward makes no such task and records the finding as `skipped`
(`test-rewrite-needs-a-person`): a person can add the task with `task add --profile test-steward
--rewrite`, and admission binds it to a kill set made the same way (section Q11).

## Q7. The focused brief

`brief.layout: "focused"` changes the order and the content of the worker brief of `DESIGN.md` 8.1.
`"classic"`, the default, is that section unchanged, byte for byte.

A real brief of the earlier layout was 84 KB of which 78% was the same text in every attempt, and the
task began at byte 71,633. The focused brief puts the task first and carries, of the project, only what
binds this task. Nothing is summarized by a model: a part of the project's text is either copied
verbatim or named.

Order:

1. The rules (section 8.1 item 1, or the profile's rules).
2. **Your task**: the task section of 8.1 item 4, unchanged.
3. Feedback from the previous attempt; the manager's observation; the coach's advice; the work budget.
4. **What the project requires of this task**:
   - of the approved `GOAL.md`: the opening (the text up to the second heading, cut after 800
     characters) and, whole and verbatim, every section whose heading names something that binds every
     task (constraints, non-goals, out of scope, exclusions, must not, never, rules, principles,
     definition of done, quality bar), with its subsections. The headings of the sections left out are
     listed;
   - of the requirement index: the requirements the task cites and **every** excluded requirement;
   - of the approved product plan: the element the task belongs to, the requirements that element names
     and every excluded one. Other elements are named by id and title.
5. Standing decisions, whole.
6. Lessons (the first 2,000 characters), then how to end.
7. The task once more, in one line: its id, its title and its check command.

- Every exclusion and every binding section of the goal MUST be in a focused brief. What may be left
  out is what belongs to other tasks.
- The whole project brief, exactly as the classic layout carries it, MUST be written to a file beside
  the brief (`project-brief.md` in the attempt's I/O directory), and the focused brief MUST name that
  path and say when to read it. The file is outside the state directory and is removed with the I/O
  directory.
- What a brief must never contain (section 8.1) holds for both layouts and for the file.

## Q8. The task lint

A task can be defective in ways the supervisor sees without running anything and without a model. In
the long-running project 27 of 154 attempts (18%) died on such defects. The lint (`src/lint.mjs`) looks for
them in the contract gate, on a checkout of the contract base, before setup and the check run.

`lint.tasks` is `"off"` (default), `"warn"` or `"reject"`. With `"warn"` the problems are journaled as
`task.lint { taskId, mode, problems: [{ code, message }] }` and the gate goes on. With `"reject"` the
task is also refused with reason `lint` and the problems as the detail.

| Code | The defect | From the run |
|---|---|---|
| `names-forbidden-path` | The title, goal, an acceptance statement or a check command contains the repository path, the state directory or `.ratchet`. A worker that repeats it is stopped by the trespass monitor. | six attempts killed |
| `missing-protected-file` | A contract file names, in a string literal, a repository path that does not exist on the contract base and that no worker of this task may write. | the wrapper that names a test driver nobody committed, six tasks |
| `artifact-outside-scope` | The title, goal or an acceptance statement names a path that does not exist and that the worker cannot create: it is protected, or the task has a scope and no glob of it matches. | a handoff below a directory the scope glob did not reach |
| `artifact-ignored` | Such a path is ignored by git: it would never be part of the change. | three tasks |
| `too-broad` | A planned task exceeds `plan.limits`: `maxScopeGlobs`, `maxGoalChars`, `maxAcceptance` (0, the default, turns a limit off). A person's task is never refused for size. | first-try acceptance 0.62 with four or fewer scope globs, 0.35 with nine or more |

- A path is recognised by its shape only: repository-relative, with at least one directory and a file
  extension, in backticks or as a word of its own in prose, or as a whole string literal in a contract
  file (`./` and `res://` are dropped). A path that exists is something to read and is never a problem.
- For a `test-steward` task the paths it may write (section Q2) are not protected for this purpose.
- A reviewer-added check is never read.
- The lint is a filter for certain defects, not a judgement of the task: it MUST NOT refuse a task for
  anything outside the table.

**The planner hears why.** Every planner prompt lists the planned tasks the contract gate refused most
recently, newest first, each with the gate's reason and detail, whatever the reason was, and states
`plan.limits` where one is set. The list takes at most 3,000 characters; the oldest are cut first and the cut
is said (FLOW.md F16.2, which replaced the first rule of at most six). A task held because its check names a
file that exists nowhere is listed the same way (NX-11). In the run the same contract defect was planned three times in a row.

## Q9. Scope when a file is written, and a scratch directory

Without this section a change outside a task's scope is found by the done gate, after the attempt: it
is undone (`limits.onOutOfScope: "restore"`, `onStrayFiles: "drop"`) or it voids the attempt. In the
long-running project ten attempts were voided this way, nineteen had stray files dropped, and forty-three
worker sessions wrote ninety-one probe scripts into their checkout because there was nowhere else.

With `plugin.scopeGuard: true`:

- The plugin's task file carries the task's `scope` and the write guard (`DESIGN.md` 12.3) MUST refuse
  a `write`, `edit` or `apply_patch` whose target lies in the working directory, outside every scope
  glob and outside what the task may write under section Q2. The refusal names the scope and the
  scratch directory. A task without a scope is not restricted. The order of refusals is: the task and
  report files, forbidden paths, protected paths, scope.
- Every worker run gets a **scratch directory**, `scratch/` in its I/O directory: outside the checkout,
  so nothing in it can become part of the candidate, and removed with the I/O directory. Its path is in
  the worker's environment as `RATCHET_SCRATCH` and in the task file as `scratchDir`. The brief's task
  section says so in one fixed line after the scope. The line adds that a write outside the scope is
  refused when it is made only for a worker whose runner loads the plugin (preset `dsh`): a brief MUST
  NOT promise a refusal nothing will make.
- As for every guard of the plugin, this steers and decides nothing: a shell command can still write
  anywhere in the checkout, and the done gate's scope and stray-file rules apply unchanged to whatever is
  left there.

With the default `false` the task file carries an empty `scope`, no scratch directory is made, the
environment has no `RATCHET_SCRATCH`, and the brief is unchanged.

## Q10. Review that converges

Under `DESIGN.md` 7.4 every verification is a fresh reviewer that may add up to five permanent hidden
checks, and a task is held back until a candidate survives all of them or a person is asked. In the
long-running project a worker that fixed the reported case was rejected on a new one 18 times out of 32;
acceptance fell to 0.17 once a task carried two hidden checks; one task took twelve attempts and nine
hidden checks. Each finding was real. What was wrong is that every one of them held the same change back.

```jsonc
"verification": { "lateFindings": "block", "deferFromRound": 2, "maxDeferred": 3 }
```

With `lateFindings: "block"` (default) nothing changes. With `"defer"`, `deferFromRound` MUST be at most
`maxRounds + 1`, the last round reviewed (its failure blocks the task): a later one would defer nothing, and the
configuration is refused, naming both keys (NX-12; before, each value was checked alone):

- A **round** of a task is one `verify-fail` (section 6.3). The verification being decided is round
  `verifyRounds + 1`.
- In a round below `deferFromRound` a reproduced counterexample is handled as in section 7.4: it becomes
  a hidden check of the task and the candidate is held back.
- From round `deferFromRound` on, a verdict of `fail` with a reproduced counterexample MUST NOT hold the
  candidate back. The candidate has passed the task's check and every check reviewers added in earlier
  rounds (the done gate ran them). The decision is `deferred`: the candidate proceeds to integration, the
  task gets the flag `deferred`, and each reproduced counterexample becomes a **follow-up task**:
  - origin `verifier`; it depends on the task and is ordered 50 after it;
  - the task's acceptance statements, check, scope, protected globs, element and requirements, and what
    the task is: its profile, the files it rewrites with their kill set, and its look (NX-10: a test
    steward's follow-up must touch the tests it fixes, and a refactorer's faces the whole suite and the
    licence, section Q2; before, every follow-up was a builder). The follow-up of an observation (`FLOW.md`
    F6.3) takes the same;
  - the counterexample as its one reviewer-added check, stored held out as in section 7.4;
  - a goal that names the violated statement and the supervisor's own `RATCHET-VIOLATION:` lines, with
    the names of the counterexample's files hidden, as in a `verify-fail` feedback;
  - `finding: { kind: "deferred", key: "deferred:<task>:<hash of the counterexample>" }`.
  It is `ready` at once and does not pass the contract gate: the supervisor has just reproduced its
  counterexample, which is the proof of a problem admission asks for. When its turn comes, re-admission
  closes it as `satisfied` without a worker if the counterexample passes by then.
- **One follow-up per statement while nobody has started it.** When the task already has a follow-up
  that carries a reviewer-added check on the same acceptance statement and that no worker has started
  (`ready`, no attempt), the counterexample joins that follow-up as a further reviewer-added check
  instead of becoming a task of its own. This is the case when one verdict gives several cases of one
  statement, and when the reviewer of the next candidate finds a split-off defect again (below): a fresh
  reviewer describes the same defect in other words, and two tasks for it would be two workers and two
  questions. A joined counterexample does not count against `maxDeferred`. Journal:
  `task.deferred { taskId, followUp, acceptance, joined: true }`.
- **Bounds.** At most `maxDeferred` follow-ups are made per task; a counterexample that already has an
  unfinished follow-up stays with it and gets no second; and a follow-up never has follow-ups of its own.
- **A finding that cannot become a follow-up holds the candidate back** (the owner's decision on review
  finding QM5: "Hold it back"). A reproduced counterexample is never dropped. Before anything is deferred, every
  reproduced counterexample of the verdict (and every holding observation, FLOW.md F6.3) is checked:
  each MUST be able to join an unstarted follow-up on its statement, stay with its unfinished follow-up,
  or become a new follow-up within `maxDeferred`. If one cannot (beyond `maxDeferred`, any late finding
  of a follow-up itself, or a finding whose follow-up is finished), nothing is deferred and the verdict
  is decided as under `"block"`: `verify-fail`, the counterexamples become hidden checks of the task, the
  round counts. A follow-up found invalid only as it is made (`not-made`, which the check before cannot
  foresee) holds the candidate back the same way, but the follow-ups made and the findings joined before
  it stay: each such follow-up depends on the task, so none starts before the task is accepted, and none
  of their findings is lost. `verify.result` and `verify.json` carry `heldBack`, one of `max-deferred`,
  `follow-up`, `finished`, `not-made`. The review of a task still
  terminates: at most `deferFromRound - 1` rounds that hold it back, then follow-ups within
  `maxDeferred`, each with the same bound and no descendants, and where none can be made the rounds of
  `"block"` up to `maxRounds`.
- Journal: `verify.result` has `decision: "deferred"`, `followUps` (task ids) and `dropped` (always 0
  since the decision above; a record made before it may count dropped findings);
  `task.deferred { taskId, followUp, acceptance }` per follow-up. A candidate whose verification was
  `deferred` is not verified again (as for `verified`).
- Nothing here makes a failing change pass: the candidate passed every check it was bound to when the
  attempt started. A known violation of an acceptance statement is integrated together with a task that
  reproduces it. Whether that is acceptable is the owner's choice of `lateFindings`.

**A hidden check that keeps failing.** A check adopted in an early round stays with the task, and the
worker cannot see it. When candidates keep failing it at the done gate, section 6.3 counts each failure
as a round and, at `verification.maxRounds`, blocks the task and asks a person whether the check or the
change is right. In an unattended run that question waits, and the task with it. With
`lateFindings: "defer"` the question is taken out of the task instead:

- When a candidate fails a reviewer-added check at the done gate and that failure would block the task
  as `verify-disputed` (`verifyRounds == maxRounds`), the check is **split off**: a follow-up task is
  made exactly as for a late finding (same fields, same key, the check and its held-out files moved to
  it), the check is removed from the task, and the task gets the flag `deferred`.
- The attempt is still a `verify-fail`: the candidate did fail a check it was bound to, and it is not
  integrated. The task stays `ready` and its next attempt is gated without the check. Its round count
  is left as it is, so the review of the next candidate is a late one: what it finds is deferred or
  dropped, not adopted, and another adopted check that fails is split off at once. The next brief says
  in one fixed sentence that a hidden check was moved to a task of its own.
- The same bounds hold: no split for a task that is itself a follow-up, none beyond `maxDeferred`
  follow-ups per task. Where a bound stops the split, the task is blocked and the person is asked, as
  before.
- Journal: `task.deferred { taskId, followUp, acceptance, checkId, disputed: true }`.

**A worker that reports a block.** A real worker rarely fails a hidden check again and again. Told of a
violation it cannot repair without breaking the task's check, it files a blocked report, as rule 6 of the
brief asks (in the second trial with real agents: every time). Under section 6.3 that report blocks the
task and asks a person: the same wait by another door. A ruling does not end it either, because a ruling
is prose in the next brief and the hidden check is a command the gate runs. With `lateFindings: "defer"`:

- When an attempt ends as `blocked-report`, that outcome would block the task (no higher tier takes it
  first), the task carries reviewer-added checks, the report is about one of them, and findings are
  deferred in this round (`verification.deferFromRound`, as for a reviewer's finding), **every** such check
  is split off as above: one follow-up per check, the check and its held-out files moved to it, the flag
  `deferred` on the task.
  - *About a hidden check*: the report (its summary, blocker, request, resume condition or verification
    lines) names one by its id (`V1`) or by what the supervisor calls it ("hidden check", "extra check"),
    the only names a worker was ever shown. A block about anything else (a tool, a permission, a missing
    file) leaves the checks with the task and asks a person, as section 6.3 says.
  - *From `deferFromRound` on*: before it, a reviewer's finding holds the candidate back and is the task's
    own work, so a report about it asks a person too. (NX-9: before, every report moved every hidden check,
    at any round and whatever the block was about.)
  The goal of a follow-up shows the `RATCHET-VIOLATION:` lines the supervisor last showed a worker for
  that check: those of this attempt's done gate when the check failed there, else those of the round
  that adopted it. They are read from the feedback in the sealed attempt records, never from evidence.
- The attempt stays a `blocked-report`. The task stays `ready`, none of its counters changes and no
  escalation is opened. The next brief gets one fixed sentence (the hidden checks were moved to tasks of
  their own); nothing of the report is carried over.
- All of the checks or none: a task that kept one hidden check would stop its next worker the same way.
  Where the bounds (no split for a follow-up, at most `maxDeferred` follow-ups per task) do not allow a
  follow-up for every reviewer-added check, nothing is split and the task is blocked as before.
- The report decides nothing about a check. Each check still has to pass, in its follow-up; if that
  cannot be done together with the task's check, the follow-up's worker reports the block and the person
  is asked about that one small task. A blocked report on a task without reviewer-added checks is handled
  as in section 6.3, and so is the next blocked report of a task whose checks were moved.
- Journal: `task.deferred { taskId, followUp, acceptance, checkId, disputed: true, reported: true }`.

**What the person is told.** A `task-blocked` escalation of a task that carries reviewer-added checks
names them, says that a ruling does not change them, and gives the command that removes one
(`ratchet task drop-check <task> <checkId>`). Its context lists them as `checks` (`id`, `acceptance`,
`statement`, `cmd`). This holds under either value of `lateFindings`.

No opinion decides here. Nothing is dropped: the check a reviewer reproduced still has to pass, in a
task that can fail, escalate and be ruled on by itself, while the work it held back goes on. If the
check asks for more than its statement, that is now the question of one small task and not of the
feature it was found on.

## Q11. Tests rewritten under proof and review

Under `DESIGN.md` 7.1 no worker ever writes a protected file, so a test suite can only grow: in the
long-running project the same three helper functions were written out in 41 to 43 of 48 test drivers and the
suite went from 6 s to 744 s in 27 hours. A `test-steward` task with `rewrites` (section Q2) is the one
case in which a worker changes existing tests. It is accepted on four things, each of which can refuse it:

1. **The task's check**: the duplication (or whatever the finding measured) is gone.
2. **The whole suite, in the gate** (section Q2), with the lost-test rule of the regression format
   unchanged: under `count` or `tap` a rewrite that makes a test disappear is refused as for any worker.
3. **Preservation.** The task record carries `preserve`: the planted bugs the tests it rewrites catch
   now, each with the command that catches it (the **kill set**). In the done gate, after the suite:
   - each of those commands runs `stewardship.tests.repeat` times on the candidate as it is, and every
     run MUST pass (tests that pass only sometimes prove nothing about a planted bug);
   - each preserved bug is planted in its source file, its command runs once, and the file is put back.
     The command MUST fail, or not finish within the planted limit of section Q5 while the unchanged code,
     run again, passes within half of it (a stop it does not clear decides nothing, NX-15). One that passes is a
     bug the rewritten tests no longer notice: the gate's result is `gate-fail`, and the feedback names
     each such bug by file, line and change.
   - Before anything runs, a bug whose line no longer exists cannot be checked and is counted as
     `stale`. A stale bug on a file the candidate changed is a `gate-fail`: a test rewrite changes no
     product code, and changing the line a planted bug sits on is how a rewrite would hide what its tests
     no longer catch. When more than half of the kill set is stale (the source changed since the task was
     made), the step is undetermined (`infra`): what is left proves too little.
   - After the clean runs, the null mutant (section Q5) is planted in each source file of the kill set
     and each command that watches the file runs once: it MUST pass. Tests that fail with it notice that
     the file changed, not what it does; they would keep every planted bug "caught", and the gate's
     result is `gate-fail`.
   - A command that decides nothing is `infra`, never a pass. A task with `rewrites` and no kill set is
     undetermined, never skipped.
   The receipt records `preservation { state, checked, lost, stale, repeat }`.
4. **Review.** The candidate goes to the verifier runner with a prompt of its own (what did the old
   tests prove that the new ones do not?) and the structured answer `{ verdict: "pass" | "weakened",
   findings }`. `pass` is `verified`. `weakened` is a `verify-fail` and counts as a round. Anything else
   is undetermined, with the consequence `verification.mode` gives it. A rewrite is never routed to the
   routine reviewer and never left unsampled: under `verification.mode: "off"` a rewrite admitted
   earlier waits for a person (`verify-undetermined`) instead of passing unreviewed. The worker gets a fixed sentence back, never the reviewer's
   findings (principle 6); the findings are kept in `verify.json`. A rewrite review adds no hidden check
   and is never deferred (section Q10).

**Admission.** A task with `rewrites` is refused as `no-reviewer` without `roles.verifier` or with
`verification.mode: "off"`, and as `no-kill-set` when no kill set can bind it. A person's rewrite
(`task add --rewrite`, `task import` without `preserve`) is given its kill set at admission, made as the
steward makes its own, on the contract base; the journal's `task.contract` event carries `preserved`, the
number of its entries.

These rules (the reviewer and the kill set at admission, the preservation step without a kill set, the
wait under `"off"`) hold for a rewrite of tests. A task whose `rewrites` name only the selector's script
(`project.regression.select.script`, FLOW.md F11.7), as the selector's repair does, rewrites no test: the
script catches no planted bug, and what proves the repair is the cases its own check runs and the
batched suite that found the misses. It still goes to the verifier, as a rewrite, when there is one.

**The kill set** is made by the steward when it makes the task (or at admission, above), from a
**preservation plan**: which commands run the tests to be rewritten, and which source files those
commands protect.

- A `stewardship.tests.map` entry whose `tests` globs match one of the files: its `cmd`, and the source
  files its `sources` match.
- An accepted task that has one of the files among its contract files: its check, and the source files
  its accepted change touched.

At most three commands with three source files each. For each pair the protection of the source file is
measured with that one command (section Q5, controls included), within `stewardship.mutation.maxSeconds`
in total, and the mutants it caught become `preserve` entries (at most 40). When the plan is empty the
finding is `skipped` (`no-test-map`): the steward MUST NOT make a rewrite task it cannot bind. When a
command does not pass on the unchanged code the finding is `skipped` with that reason, and when the tests
catch none of the planted bugs it is `skipped` as `preservation-nothing-caught`: nothing would show what
a rewrite keeps.

A kill set is a sample. It shows that the rewritten tests still catch the bugs that were tried, not that
they catch every bug the old ones would have; the review is the second line, and the suite the third.

## Q12. The step record and the attention measures

A worker's run reaches the supervisor as normalized events (`DESIGN.md` 13). They fed the monitors and
were then gone: what a worker spent its calls on could only be reconstructed from one runner's raw
stream. With this section every worker run leaves a small, runner-neutral record and a few numbers.

- **`steps.jsonl`** in the attempt's evidence: one line per event, `{ t, k, ... }` with `t` in
  milliseconds since the run started. A tool call is `{ k: "call", id, name, kind, target }`: `kind` is
  `read`, `write`, `run`, `check`, `report` or `other`; `target` is the path, the search pattern, the
  check id or the first 200 characters of the command (a command that opens a here-document is kept as
  its commands without the bodies: a body is the content of a file). A tool is named in lower case, an MCP tool
  without its `mcp__<server>__` prefix. A result is `{ k: "result", id, ok, check }`, where `check` is
  the state of a check and `ok` is null when the stream never delivered the result. Text is
  `{ k: "text", chars }`. The record MUST NOT contain the content of a file, the arguments of a write,
  the output of a command or the model's text.
- **A shell call** is sorted by its whole command, split into the commands the shell runs one after
  another (the body of a here-document is content, not commands). It is a `write` when one of them
  changes a file: output redirected to a file (not to a device, `/tmp` or the scratch directory), an
  in-place edit, a move, a copy, a removal, a patch. It is a `report` when it only writes the report
  file (named by `$RATCHET_REPORT_FILE` or by its path), as is a write tool aimed at the report file.
  It is a `read` when every command only looks, and a `run` otherwise. A file changed through an
  interpreter (`python3 - <<'EOF'`) is not seen: such a line is a `run`.
- **A check run in the shell.** Where the runner has no check tool the worker runs its check as a shell
  command. A shell call that has the command of the task's check or of a visible extra check among its
  commands (with its output joined, dropped or sent to a file: `2>&1`, `>/dev/null`, `> out.txt`) is a
  call of kind `check` whose target is the check's id, with `wrote: true` when the other commands of
  the line change a file. Its result carries the check's state only when the line shows it:
  - the worker echoed the exit status right after the check (`<check>; echo "exit: $?"`, or behind a
    pipe `<check> | tail -5; echo "exit: ${PIPESTATUS[0]}"`; the forms real Claude workers use): the
    one line of the output that is that echo gives the status, in any stream. The output is read for
    this line and not kept;
  - the check is the last command, or only `&&` follows it, and the runner's stream reports a failed
    command as a tool error (`claude-stream-json`): a line that succeeds is a pass.

  A failure is recorded as `fail` only when it can only be the check's: the check certainly ran (it
  starts the line, or follows `;` or a `cd … &&`). After `||`, through a pipe without `PIPESTATUS`, or
  followed by other commands without an echo of the status, the call is counted as a check and its
  state is left open. The command of a hidden check is never compared and never recorded.
- **Attention measures** per attempt, computed from the record and stored as `attention` on the attempt
  record and in the `attempt.end` event: `calls`, `reads`, `writes` (calls of kind `write`, and check
  calls with `wrote`), `runs`, `checks`, `errors`; `callsBeforeFirstWrite` (null when nothing was
  written); `firstPassAtCall`, `callsAfterFirstPass`, `writesAfterFirstPass`, `msToFirstPass`,
  `msAfterFirstPass` (a check first reported `pass`; calls of kind `report` are not counted after it);
  `repeatedCalls` (the same tool on the same target as an earlier call); `longestReadRun`;
  `readsOutsideScope` (file reads of the checkout that no scope glob matches).
- **`ratchet metrics`** gains `attention` once one attempt carries the measures: medians per run, the
  number of runs that reached a passing check and of those that wrote afterwards, and `afterPassShare`,
  the share of all calls made after a first passing check (0.27 in the long-running project).

The measures are computed by the supervisor from events it parsed itself. They count calls by tool and
target; they do not read agent text for meaning, and no gate reads them. They exist so that a limit, a
nudge or a brief can be judged by what workers then do.

## Q13. Teeth at acceptance

Fail-first (`DESIGN.md` 7.1) proves that a task's check fails before the work. It does not prove that
the check would fail on *wrong* work: a check can pass on the accepted change and on almost any other.
Published measurements put the share of planted bugs that agent-written suites catch below 60%.

With `stewardship.enabled` and `stewardship.tests.enabled`, when the steward runs, no task is waiting
for the worker and the run has made no other protection measurement, it takes the newest accepted
`builder` task that has not been measured and asks whether its own check has teeth:

- the source files its accepted change touched (not protected ones; at most two), at the accepted
  commit;
- mutants on the lines that change added, at most `stewardship.mutation.sample` in all;
- against the task's check and its extra checks, except reviewer-added ones;
- with the controls of section Q5.

The result is recorded once per task in `state.teeth[taskId]`, `{ at, commit, state, score, caught,
survived, sample }`, and journaled as `task.teeth { taskId, state, score, caught, survived, sample }`. A
task whose change touched no source file, or whose lines offer no mutant, is recorded as `unknown`.

Each surviving mutant that still exists on the integration tip is a finding like a survivor of section
Q6: the steward makes a `test-steward` task for one of them, within `stewardship.maxPending`.

`ratchet metrics` gains `teeth` once a task was measured: `{ tasks, median, withoutTeeth }`, the number
of measured tasks, their median score and how many scored 0.

Teeth are measured in idle time only and decide nothing about the task they are measured on: it was
accepted by its gates. They say how much those gates were worth.

## Q14. After the check passes, and a notice before a limit

The brief tells a worker to stop when its check passes. In the long-running project a third of all worker
time, and 27% of all tool calls, came after a worker's check had first passed; and a worker that kept
changing files after a pass is how a passing change became a failing candidate. A sentence in a brief
does not hold a model to it. Two controls in the plugin do, for runners that load it (`dsh-json`
workers). Both are off by default, and neither decides acceptance: the done gate judges the files as
they are when the run ends.

**The budget after a pass** (`plugin.afterPassCalls`, 0: off).

- The budget is 0 in the task file of a task whose own check passing does not finish its work: one that
  carries a reviewer's hidden check (Q10), which the plugin never sees, so no check the worker runs could fail
  and lift the limit; and the follow-up of a reviewer's observation (`FLOW.md` F6.3), which no check proves.
  The notices stay.
- The plugin knows the last state of every check it ran, through the check tool or at a stop. The task
  *stands passed* while the task's own check last passed and no check it ran last failed.
- While the task stands passed, the plugin counts the worker's tool calls. The check tool and the
  report tool are not counted.
- Once more than `afterPassCalls` calls were counted, a call that changes a file through a file tool
  (`write`, `edit`, `apply_patch`) MUST be refused, with a reason that says how to go on: file the
  report and stop, or, if something is still wrong, run a check; a check that fails lifts the limit.
- A check that fails ends the standing and the count. The next pass starts a new count.
- Guidance from the operator (`DESIGN.md` 11.5) ends the standing as well, at the moment it is given to
  the worker: it may ask for more work, so a pass from before it arrived no longer settles the task.
- The result of the check tool says so when the task stands passed: that the worker should report and
  stop, and how many further calls it has before changes are refused.

**A notice before a limit** (`plugin.nudges`, false: off). A run monitor ends a run without a word
(`DESIGN.md` 9.4). With nudges the worker hears once, in time to do something else:

- *Repeated call.* The plugin counts calls with the same tool and the same arguments. A file tool that
  writes, or a shell command with other arguments, starts the counts again. At half of
  `monitor.identicalCallKillAt` (rounded up, at least 2) the worker is told once per call that it made
  the same call that often, that nothing it did in between can have changed the result, and at how
  many the run ends.
- *Time.* At the first tool call after 80% of `limits.attemptSeconds` the worker is told once how
  much time is left and that unfinished work is judged as it stands.

A notice is queued as context for the worker's next step (`agent.inject`); it does not start a turn and
is not counted as a continuation. A notice that cannot be delivered is dropped: a nudge MUST NOT fail or
delay a tool call.

The supervisor's own record (Q12) shows whether the controls work: `callsAfterFirstPass` and
`writesAfterFirstPass` per attempt, and `afterPassShare` in `ratchet metrics`.

## Recommended settings for an unattended run

Everything above is off by default. This is the set the long-running project's numbers argue for, to merge
with `ratchet config set` over the unattended configuration of `AUTONOMY.md`. The preset `unattended` (next
section) combines this set, `AUTONOMY.md`'s and `FLOW.md`'s supported controls, matching the code; it is the
supported way to turn them on.

```json
{
  "brief": { "layout": "focused" },
  "plugin": { "scopeGuard": true, "afterPassCalls": 10, "nudges": true },
  "limits": { "onStrayFiles": "drop", "onOutOfScope": "restore" },
  "lint": { "tasks": "reject" },
  "plan": { "limits": { "maxScopeGlobs": 6, "maxGoalChars": 1300, "maxAcceptance": 5 } },
  "verification": { "lateFindings": "defer", "deferFromRound": 2, "maxDeferred": 3 },
  "stewardship": {
    "enabled": true,
    "maxShare": 0.15,
    "tests": { "map": [ { "sources": ["game/**"], "tests": ["test/**"], "cmd": "COMMAND THAT RUNS THOSE TESTS", "timeoutSec": 300 } ] }
  }
}
```

- `stewardship.tests.map` is the one entry that needs thought: a command that runs the tests of a part
  of the code, and is quick. Protection is measured by running it once per planted bug. Without a map
  the steward falls back to the checks of the accepted tasks that changed a file, and to the whole
  suite only while it takes at most `stewardship.mutation.maxSuiteSeconds`.
- The command of a `stewardship.tests.map` entry MUST find test files that are added later (a glob or a
  directory, not a list of files): a test task adds a new file, and a command that names files would
  never run it.
- `stewardship.refactor.minProtection` (0.6) is asked twice: of a sample of the whole file before a
  refactoring task is made, and of the lines the refactoring really touched, in its gate. Raise it to
  0.8 where a refactoring must only ever touch well tested code.
- The steward's tasks become `ready` as a planner's do (`plan.approval`). Under `"human"` they wait as
  `proposed` for `ratchet task approve`.
- `plugin.afterPassCalls` and `plugin.nudges` act only in runs that load the plugin (`dsh-json` workers).
  Ten calls leave room to run the other checks and to read once more; what is refused afterwards is a
  change to a file, and a failing check lifts the limit. Compare `afterPassShare` in `ratchet metrics`
  before and after.
- `health.exclude` should name generated code and anything a refactoring must not touch.
  `health.maxFileLines` (400) is the size above which a file is a finding.
- `verification.lateFindings: "defer"` accepts a change with a known, reproduced, tracked shortfall. Leave
  it at `"block"` where every acceptance statement must hold before anything is integrated.
- Start with `lint.tasks: "warn"` on an existing project and read `task.lint` in the journal before
  switching to `"reject"`.

## Two supported configurations

Ratchet has about thirty independent switches. Two combinations of them are supported: designed together,
checked by `ratchet doctor`, and run in trials as a whole (NX-23).

1. **The defaults**, as `ratchet init` writes them: every block with its default, and `verification.mode:
   "off"` until the project names a verifier. Nothing new acts by itself but the fixes and the measures.
2. **The preset `unattended`**, one block merged over the defaults (`PRESETS.unattended` in
   `src/presets.mjs`, the one source of truth). It is `AUTONOMY.md`'s recommended unattended configuration,
   this document's recommended settings, and `FLOW.md`'s supported controls, matching the code. Trial T1
   exercised the preset in two two-hour runs; its protected-check finding requires human test-fix approval.
   The release note records subsequent fixes and validation.

Any other combination is experimental, and so is each setting of the last table of this section, whatever
else is set. Capability `config.presets`.

**Getting the preset.**

- `ratchet init --preset unattended`: a new project's `config.json` is the defaults with the preset merged
  over them. On a project that already has a `config.json` init changes nothing there and says that `config
  preset` merges it. An unknown name is refused (exit 3, `E_USAGE_PRESET`) before anything is made. Without
  `--preset` init writes the file it always wrote.
- `ratchet config preset unattended`: merges the block into an existing project's `config.json` through the
  sealed path of `config set`: no lock, the whole result validated, safe while a tick runs. Key by key, a key
  that is absent or still has its default takes the preset's value; a key the project gave a value of its own
  keeps it and is listed as kept (`--json`: `set` with `before`, `kept` with the preset's value, `unchanged`).
  A key set back to its default by hand counts as not chosen. With nothing to set nothing is written or
  journaled; otherwise `human.action { action: "config", preset, set, kept }` names the keys. `config set
  --file` replaces the whole file, so it is no way to merge. It sets every key in one step, and names the
  one-way keys it set (`verification.lateFindings`, `flaky.mode`; `--json`: `oneWay`): they leave records that
  turning them back does not remove. On a project with work on record, apply the preset one
  key at a time with `config set`, a green batch between them, the one-way keys last. A preset that turns a gate
  down is a person's to merge (FLOW.md F24).
- `ratchet config preset unattended --print` prints the block, and needs no project.

**The preset, key by key.** It holds only values that differ from the defaults, so `--print` shows exactly
what it changes.

| Key | Value | Why |
|---|---|---|
| `limits.onOutsideEdit` | `"restore"` | `FLOW.md` F17.1, question 23: `state.json`, a task record or the integration branch changed outside ratchet is put back from the sealed record instead of halting the run. The same file put back again and again in a short window still halts. |
| `limits.onCrashLoop` | `"hold-task"` | F17.5, question 25: when the supervisor is killed tick after tick while the same task runs, that task is held with a question instead of the whole run halting (NX-6 keeps the question open). |
| `project.regression.onForeign` | `"set-aside"` | F17.5, question 24: under the batched schedule, work no task made that breaks the suite is taken out alone, with a question, instead of holding dispatch (NX-1 keeps ratchet's own test fixes out of it). It does nothing under `every-attempt`. |
| `notify.stallMinutes` | `30` | F17.4, question 23: nothing moved for 30 minutes while tasks are ready is journaled `run.stalled` and shown by `status`, and sent through the project's `notify.cmd` when it has one. |
| `commands.inbox` | `"on"` | F1: a command that finds a cycle holding the lock is queued and applied by that cycle instead of waiting for it. |
| `monitor.failureFamilyKillAt` | `3` | `AUTONOMY.md`: a worker that meets the same recognisable failure three times is stopped, however it spells the command. |
| `monitor.jobAwareStall` | `true` | `AUTONOMY.md`: a bounded tool still running is no stall merely because the tree did not change; the try's deadline still holds. |
| `plan.auto`, `plan.autoWhenEmpty` | `true` | `AUTONOMY.md`: the planner plans when no planned work is left, on an empty ledger too. Nothing plans without `roles.planner`. |
| `plan.approval` | `"contract-gate"` | `AUTONOMY.md`: a planned task that passes the contract gate is ready without a person. The requirement auditor's proposals still wait for one (NX-2). |
| `plan.readyTarget` | `3` | `AUTONOMY.md`: the planner refills while fewer than three tasks are ready. |
| `plan.limits` | `{ "maxScopeGlobs": 6, "maxGoalChars": 1300, "maxAcceptance": 5 }` | Q8: the planner is told the limits; under `lint.tasks: "warn"` a planned task over one is journaled (`too-broad`), under `"reject"` refused. In the long-running project first-try acceptance was 0.62 with four scope globs or fewer, 0.35 with nine or more. |
| `sizing.review` | `"first-dispatch"` | `AUTONOMY.md`, `DESIGN.md` 7.8: the planner runner sizes a task, and judges its check, before its first try. Nothing happens without `roles.planner`. |
| `brief.layout` | `"focused"` | Q7: the task first, and only the parts of the project that bind it. |
| `lint.tasks` | `"warn"` | Q8: the defects a task carries are journaled (`task.lint`). Switch to `"reject"` after reading them. |
| `goalClaims.mode` | `"check"` | F12, question 14: a plan of no task is a claim that the goal is met, checked against the requirement audit or, with no requirements, put to the owner as one question, instead of counting as a failed plan. |
| `requirementLinks.mode` | `"ask"` | F14: planned tasks name the requirements they serve, and accepted work can be linked to them. With no requirements on record no prompt changes. |
| `verification.lateFindings` | `"defer"` | Q10, question H: from round `deferFromRound` (2, the default) a reproduced finding becomes a follow-up task, at most `maxDeferred` (3, the default) of them; a finding that cannot holds the candidate back (FL-18). S1, S5 and S12 were fixed first (NX-4, NX-5, NX-9). |
| `verification.observations` | `"advise"` | F6: a reviewer may report what it saw beside its counterexamples; an observation never fails a try. |
| `parallel.pipeline` | `true` | `AUTONOMY.md`, question 15: a try starts as soon as a slot is free. `parallel.max` stays 1 until areas are on. |
| `areas.enforce` | `"warn"` | F3: dispatch goes by area for the tasks that have one, and the planner proposes areas while there is no record; a task outside its area is admitted and journaled. `"on"` without `areas.json` would refuse every task, so a preset cannot assume it. |
| `agentCommands.contain` | `"on"` | F13, question 15: the commands an agent runs get no input and a time limit, and a review that has said its last word ends. |
| `plugin.scopeGuard` | `true` | Q9: every worker gets a scratch directory outside its change, and a DSH worker's write outside its scope is refused when it is made. |
| `plugin.nudges` | `true` | Q14: a DSH worker hears once before a repeated call or the time limit ends its run. |
| `plugin.afterPassCalls` | `10` | Q14: ten calls after a DSH worker's own check passes, then a change to a file is refused; a failing check lifts the limit. |
| `limits.onStrayFiles` | `"drop"` | `DESIGN.md` 7.2: a file a try added outside its scope (a probe script) is removed before the checks, instead of voiding the try. |
| `limits.onOutOfScope` | `"restore"` | `DESIGN.md` 7.2: an existing file changed outside the scope is set back before the checks, instead of voiding the try. |
| `flaky.mode` | `"record"` | F8: a check that fails and then passes on the supervisor's rerun is recorded, never a pass; only a check a person confirmed (`ratchet flaky confirm`) is judged on its rerun. |
| `tests.fullSuiteCheck` | `"warn"` | F11.8: a task whose check is the whole suite is journaled. Use `"refuse"` once tasks name narrow checks. |

Recommended by a source and already the default, so not repeated: `verification.deferFromRound` 2 and
`maxDeferred` 3, every `manager` value of `AUTONOMY.md`, `plan.maxPending` 10, `parallel.max` 1 and
`verification.canary`. Protected test fixes keep `testFixes.approval: "human"`: a proposed fix waits for
the owner, with its diff, before integration changes. A trial showed that a reviewer alone can approve a
changed expectation that contradicts the goal. Reviewer approval is experimental until the sizer can
distinguish that conflict from a broken helper and the test-fix review checks the goal's requirements.
Applying the preset to an existing project preserves its explicit `"reviewer"` choice; to recover the
supported policy, set `testFixes.approval` to `"human"` separately.

**Left out, because only the project can give it.**

| Setting | Why it is not in the preset |
|---|---|
| `roles`, `runners`, `verification.mode: "required"` | The project's agents. Validation refuses `"required"` without a verifier, and init writes `"off"`. |
| `runners.<name>.fallback` | Per runner, and only runners the owner lists (below). |
| `budget.frontier` | Its caps and its reserve (`AUTONOMY.md`'s `reserveCalls` and `reserveUsd`) are sized together for the project's spending: `reserveCalls` is taken out of `maxCallsPerDay` for every other role. |
| `project.regression.schedule: "batched"`, `batch` | It needs a regression command, and whether the suite runs in every done gate or in batches depends on how long it takes. |
| `notify.cmd` | The project's own command. Without one a stall is still journaled and shown. |
| `areas.enforce: "on"` | It needs an `areas.json`. |
| `stewardship` | It needs a `stewardship.tests.map` only the project can write; `doctor`'s `stewardship-tests` check holds it to that (NX-7). |
| `requirementAudit`, `mission.enforce` | They need requirements on record. |
| `lint.tasks: "reject"` | It comes after reading `task.lint` under `"warn"`. |

**Turning on what the preset leaves off.**

- *Areas*: write the areas and apply them with `ratchet area set --file`, or let the planner propose them
  (F3.5); then `ratchet config set areas.enforce on`, and only then raise `parallel.max`.
- *Stewardship*: give `stewardship.tests.map` an entry per source area whose quick command finds test files
  added later (a glob or a directory), then `ratchet config set stewardship.enabled true`, and run `ratchet
  doctor`: `stewardship-tests` fails while a source file has no entry beside a suite slower than
  `stewardship.mutation.maxSuiteSeconds`.
- *The requirement audit*: put requirements on record (`mission.requirements`, or an approved discovery plan),
  then set `requirementAudit.everyAccepted` or `everyTicks` (with both 0 only `ratchet audit requirements` runs it).
- *Strict lint*: `ratchet config set lint.tasks reject`. A later `config preset` keeps it, as the project's own.

**Runner fallbacks** are in no preset. A runner serves for another only where the owner lists it in
`runners.<name>.fallback`, and only by `FLOW.md` F21.4's rules:

- a fallback serves only while the configured runner's provider is out, never for a bad answer, a failed
  check or a refused review;
- the checks still decide, and every try and review records the runner that ran;
- a fallback reviewer is never the runner, nor the model, that made the change under review; with no
  independent one left the review waits (the owner's requirement for independent review);
- under `verification.canary.required` a fallback reviewer's own canary must pass first;
- a frontier fallback is charged to the same daily caps;
- a DSH worker's fallback that is not a DSH runner loads no plugin, so it has no live scope guard, after-pass
  budget or deny list (the done gate still checks scope afterwards), and `doctor` warns of it;
- the configured runner is tried again after its back-off, at least 15 minutes after the switch.

**Experimental settings.** Off by default, in no preset, and named by `ratchet doctor`'s check `experimental`,
which warns with the key and the reason for each one that is set, and passes when none is:

| Setting | Experimental when | Why |
|---|---|---|
| `testFixes.approval` | `"reviewer"` | A reviewer approved a protected expectation that contradicted the goal. Keep `"human"` until conflict handling is proven. |
| `reportGaps.reviewer` | `true` | It puts a worker's own words in the reviewer's prompt, which otherwise carries nothing a worker wrote (`DESIGN.md` 7.4). |
| `jobs` | a job is defined | A job runs code from the integration tip, and its confinement protects writes only: it can read the user's files and reach the network (`FLOW.md` F9). |
| `tests.brief.block` | not `"off"` | Its live trial showed no gain from adding a tests block to the brief. |
| `verification.observations` | `"block-on-high"` | It is not proven by the supported preset trial; `"advise"` is in the preset. |
| `project.budgets` | a budget is defined | Budgets are not covered by the supported preset trial. |
