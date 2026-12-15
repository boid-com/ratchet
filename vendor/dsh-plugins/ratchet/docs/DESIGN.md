# ratchet: design specification

`ratchet` is a supervisor for unattended agent work on a git repository. Agents propose and do the work; `ratchet` decides what runs next and whether anything counts as progress. It keeps a change only when checks the worker cannot edit say it is an improvement, the way a ratchet only turns one way.

This document is the contract. Builders implement it, and test authors write tests from it without reading the implementation. Where this document and the code disagree, one of them has a bug.

**MUST** and **MUST NOT** mark requirements that have a test. Values shown as defaults are configurable.

## 1. Principles

The supervisor applies these rules to proposed work.

1. **The worker never decides what counts as progress.** A worker's end of turn is a claim. Only gates turn a claim into an accepted change.
2. **Authority outside, steering inside.** Everything that decides (gates, stop rules, budgets, the ledger) runs in the supervisor process, outside any agent session. The DSH plugin only steers a worker while it runs; the supervisor trusts nothing the plugin does.
3. **Tri-state everywhere.** Every check result is `pass`, `fail` or `undetermined`. A timeout, a missing command, a crashed runner or unparseable output is `undetermined`, and `undetermined` is never treated as `pass`.
4. **Checks execute; they do not read prose.** Gates run commands on a clean checkout of a commit and bind the result to that commit's tree hash. No gate reads an agent's summary.
5. **A problem needs a reproduction.** A task is admitted only if its check fails on the current baseline. A check that already passes is rejected, which keeps out checks that cannot fail; whether a failing check describes a problem worth solving is decided at task approval, so `plan.approval: "contract-gate"` removes that decision.
6. **Fresh context for judgment.** The verifier and the auditor start with no history and never see the worker's transcript or report. Workers get verdicts and reproduced violations back, never a reviewer's reasoning or test code.
7. **State lives in small files with one writer.** The supervisor is the only writer of the ledger, journal and evidence. The human is the only writer of the goal and of decisions.
8. **Stop rules are code.** Loop, stall, silence, time, attempt, queue and budget limits are enforced by the supervisor, not requested in a prompt.
9. **The human holds release.** `ratchet` never writes to the user's branches and never pushes. Accepted work waits on the integration branch until the human merges it; when much of it waits, `ratchet` says so (section 9.3).
10. **Nothing waits for the human.** A question, a failure or a finding stops only the work it is about; everything else keeps running, and the human's answers are picked up whenever they arrive. Work stops everywhere only for a fault that makes every result untrustworthy or impossible (ratchet's own records changed from outside, a crash loop, a test suite or worker that cannot run), and of those only tampering and crash loops need the human to restart it (section 9.3). In the first overnight run the supervisor stood still for 17 of 38 hours waiting for a person, with dozens of tasks ready.

## 2. Layout

```
ratchet/                     supervisor (plain Node >= 22, no npm dependencies; needs git >= 2.40)
  bin/ratchet.mjs            CLI entry
  src/*.mjs                  modules (section 14)
  test/unit, test/scenarios  node:test suites
ratchet-gate/                DSH host plugin, active only in worker runs (section 12)
```

A **project** is a git repository `ratchet` works on. There are two directories per project.

**State directory**: `<repo>/.ratchet/` by default (`--state <dir>` or `RATCHET_STATE` overrides). `ratchet init` adds `.ratchet/` to `<repo>/.git/info/exclude`; it never edits tracked files.

```
.ratchet/
  config.json            configuration (human-edited; section 4)
  GOAL.md                the goal, written by the human
  goal.lock.json         {"sha256": "...", "approvedAt": "..."} written by `ratchet goal approve`
  DECISIONS.md           append-only human rulings, written by `ratchet decide`
  LESSONS.md             optional human-approved notes included in worker briefs
  NOTES.md               notes for the operator, never shown to any role (section 9.8)
  state.json             supervisor state (section 5.3)
  integrity.json         tamper-evidence manifest (section 9.6)
  CHECKPOINT.md          present-tense summary, rewritten every tick, capped
  tasks/<id>.json        the ledger: one file per task (section 5.1)
  journal/journal.jsonl  append-only event log, rotated to journal.1.jsonl ... (section 5.4)
  evidence/<taskId>/<attempt>/   evidence for one attempt (section 5.5)
  escalations/<id>.json  questions for the human
  audits/<n>/, plans/<n>/, canary/<n>/   records of audits, plans and canaries
  heldout/               hidden checks and metrics; never present in any worker directory or prompt
  dsh/                   generated DSH overlays (section 12)
  sealed/                the sealed copies of config.json, LESSONS.md, DECISIONS.md and the approved GOAL.md (section 9.6)
  set-aside/             operator-file edits made outside ratchet, set aside instead of applied (section 9.6)
  lock                   supervisor lock
  activity.json          what the lock holder is doing now, for the progress page (section 10.2)
  waiting/<pid>.json     a command waiting for the lock, for the progress page (section 10.2)
  cancel/<task>.json     the operator's request to cancel the try running a task (section 11.9)
  PAUSE, HALT            sentinel files
```

Nothing in the state directory is ever placed in a worker's directory or prompt, but it is not unreadable: a worker that runs as the same user can still read it, `heldout/` included (see `doctor`, section 11, and the trespass monitor, section 9.4).

**Work root**: `worktreeRoot` (config; default `<cache>/ratchet/<repo-basename>-<first 8 hex of sha256(repo path)>`, where `<cache>` is `$XDG_CACHE_HOME`, else `~/Library/Caches` on macOS, else `~/.cache`). It holds every directory in which a role runs or a configured command executes, and every role I/O directory. It MUST be outside the repository's working tree and outside the state directory; `doctor` fails otherwise.

**Scratch repositories.** Every directory in which a role runs or a configured command executes is a *scratch repository*: the files of one commit's tree written into a fresh directory under `worktreeRoot`, with its own new git repository containing a single commit of those files (no history, no remotes, no hooks). None is a linked worktree or a clone of the project, so nothing done in one can reach the project's refs, config, stash or remotes. Every scratch repository is removed by the step that created it, on every exit path.

**Git objects owned by `ratchet`**, all under the `ratchet/` branch namespace of the project repository:

- `ratchet/integration` (name configurable): the accumulating branch of accepted work. Created at the tip of `mainBranch` by `init`. Only ever advanced by the supervisor, by compare-and-swap, and only to a commit whose tree has a passing receipt.
- `ratchet/task/<id>`: the accepted commit of each accepted task.
- `ratchet/contract/<id>`: the contract commit of a task that carries contract files.
- `ratchet/wip/<id>-a<n>`: the candidate of attempt `n`; deleted after the attempt, except while the task is `gated`.

`ratchet` MUST NOT modify, check out, merge into, rebase or push any branch outside `ratchet/`, and MUST NOT touch the user's working tree or index. It operates on the project repository only with plumbing (a temporary index, `read-tree`, `write-tree`, `commit-tree`, `merge-tree`, `update-ref`) and never checks anything out in it.

**Git wrapper.** Every git command `ratchet` runs goes through one wrapper: `-c core.hooksPath=/dev/null -c commit.gpgSign=false -c tag.gpgSign=false -c core.fsmonitor=false -c core.excludesFile=`, a fixed harness identity as author and committer (`ratchet <ratchet@localhost>`), `GIT_TERMINAL_PROMPT=0`, no editor or pager, system and global git config ignored, and a timeout through the section 4.1 executor. A git failure that is not a content conflict is an `infra` outcome, never a conflict outcome.

## 3. Roles and runners

| Role | Job | Sees | Produces |
|---|---|---|---|
| **worker** | Implement one task in its directory | The brief (section 8.1) | File changes; optionally a report file |
| **planner** | Turn the goal into small tasks with falsifiable checks | Goal, decisions, task table, a checkout of integration | `plan.json` plus new contract (test) files |
| **verifier** | Try to break an already-gated candidate, from a fresh context | Task goal, acceptance statements, check command, the diff, a checkout of the candidate | `verdict.json` |
| **auditor** | Step back and judge the whole project against the goal | Goal, decisions, task table, computed metrics, a checkout of integration | `audit.json` |
| **coach** | Before a retry, say why the last attempt failed and how to proceed (section 6.5) | The goal, the task, the last attempt's feedback, the diff of its candidate, a checkout of that candidate | `coach.json` |

A **runner** is a way to execute one role prompt. `config.runners` names them; `config.roles` assigns them. `roles.worker` is an ordered **tier ladder** of runner names, cheapest first (for example `["local", "frontier"]`); each other role names one runner or `null` (role disabled).

```jsonc
{
  "preset": "dsh" | "claude" | "command",
  "frontier": false,            // true: every invocation is charged to the frontier budget (section 9.5)
  "where": "",                  // optional label for the progress page, for example "build server"
  "env": { "NAME": "value" },   // extra environment for the process
  // preset "command": run argv; the prompt is on stdin unless "stdin" is "none"
  "argv": ["node", "/abs/agent.mjs"],   // tokens may contain {cwd} {promptFile} {outDir}
  "format": "dsh-json" | "claude-stream-json" | "text",   // how to parse stdout (required for "command")
  "stdin": "prompt" | "none",
  // preset "dsh": DSH headless, format "dsh-json" (section 12)
  "dshBin": "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
  "profile": "headless", "patches": ["/abs/overlay.yml"],
  "permissionMode": "workspace-write", "approvalPolicy": "never", "addDirs": [], "requireCleanStart": true,
  // preset "claude": Claude Code headless, format "claude-stream-json"
  "claudeBin": "claude", "model": "", "permissionMode": "", "allowedTools": [], "extraArgs": []
}
```

Config validation MUST reject a `claude` runner whose `model` is empty and a `dsh` runner whose `profile` is empty (runners are pinned, never left to a tool's default model).

**Role I/O directory.** For each invocation the supervisor creates a directory under `worktreeRoot` that is never shared between roles, attempts or invocations, holding only an empty `out/` and, for a worker, an empty `inbox/` (section 11.5). The process is started in the role's working directory (a scratch repository), in its own process group, with:

| Variable | Value |
|---|---|
| `RATCHET_ROLE` | `worker`, `planner`, `verifier` or `auditor` |
| `RATCHET_TASK_ID`, `RATCHET_ATTEMPT` | task id and attempt number (worker, verifier; `CANARY` and `0` for a canary) |
| `RATCHET_OUT_DIR` | `<io>/out`: where the role writes its structured output file |
| `RATCHET_TASK_FILE` | worker only: `<io>/task.json`, read by the DSH plugin (section 12). For a `dsh` runner of any other role it is set to the empty string, so that a `.env` in the role's working directory cannot supply it (DSH's launcher copies `<cwd>/.env` only into names that are unset) |
| `RATCHET_REPORT_FILE` | worker only: `<io>/report.json`, where a structured report may be written (section 8.2) |
| `RATCHET_INBOX` | worker only: `<io>/inbox`, where the operator's guidance for a running worker arrives (section 11.5) |

For presets with a sandbox the supervisor adds the I/O directory to the runner's writable directories. After the run the supervisor validates the files and copies them into evidence. **No path inside the state directory appears in any role's environment, prompt or task file.**

**Stream formats** (section 13 gives the event shapes):

- `dsh-json`: the run **ended normally** only if the process exits 0 and the last `final` event's `reason.kind` is `completed`.
- `claude-stream-json`: ended normally if exit 0 and the final `result` event has `is_error: false`.
- `text`: stdout is the final text; no events. Ended normally if exit 0.

A runner result is `{ ended: "normal" | "abnormal" | "killed", killReason?, exitCode, signal, finalText, toolCalls, toolErrors, usage: { usd?, tokens? }, ms }`. A run that does not end normally is never a claim of completion, but its file changes are still gated (principle 1 cuts both ways: the gates decide).

**Agent-supplied paths.** Every path an agent supplies (counterexample `files` keys, `contractFiles`, audit evidence) MUST be relative, normalized, free of `..` segments, not under `.git/`, and must not pass through a symlink inside its checkout. It MUST also be one the supervisor can write wherever it later puts the file: no control character (U+0000 to U+001F, U+007F); valid Unicode; no segment longer than 255 bytes and at most 512 bytes in all (UTF-8); no segment named like the supervisor's temporary files (`.<name>.tmp-<pid>-<12 hex>`); and a path the operating system can look up in the checkout. Otherwise the item fails validation. Checking a path never fails the supervisor: a path that cannot be looked up fails its item.

## 4. Configuration

`.ratchet/config.json`. Unknown keys are an error. Only `version` is required; the values shown are the defaults.

```jsonc
{
  "version": 1,
  "authorization": { "mode": "human" }, // Legacy loading default; new init records "project".
  "mainBranch": "main",
  "integrationBranch": "ratchet/integration",
  "worktreeRoot": "",
  "shell": [
    "/bin/sh",
    "-c"
  ],
  "env": {},
  "project": {
    "protected": [],
    "setup": {
      "cmd": "",
      "timeoutSec": 600
    },
    "contractPreflight": {
      "cmd": "",
      "timeoutSec": 60
    },
    "regression": {
      "cmd": "",
      "timeoutSec": 1200,
      "format": "exit",
      "passCountRegex": "",
      "recheckBaseline": true,
      "retired": [],
      "migration": null,
      "schedule": "every-attempt",
      "batch": {
        "minutes": 60,
        "accepted": 5
      },
      "select": null,             // FLOW.md F11.7: under "batched", the targets a done gate runs
      "jobs": null,               // FLOW.md F11.7: the workers a run of the suite may use (RATCHET_JOBS)
      "onForeign": "hold"         // FLOW.md F17.5: "set-aside" takes work no task made that breaks it out alone
    },
    "budgets": []                 // FLOW.md F8.5: measuring commands, each a job of kind budget
  },
  "checks": {},
  "evidence": { "watches": [] },
  "execution": {
    "key": "",
    "leaseRoot": "",
    "slots": 1,
    "memoryBudgetMiB": 0,
    "backend": "process",
    "memoryMiB": 0,
    "maxProcesses": 0,
    "cpuPercent": 0,
    "leaseSeconds": 30
  },
  "mission": {
    "enforce": false,
    "requirements": {},
    "minimumHours": 0
  },
  "goal": {
    "doneCmd": "",
    "timeoutSec": 600,
    "onEdit": "keep-approved"
  },
  "roles": {
    "worker": [],
    "planner": null,
    "verifier": null,
    "auditor": null,
    "coach": null,
    "manager": null
  },
  "manager": {
    "intervalMinutes": 60,
    "timeoutSec": 600,
    "maxActions": 5,
    "maxRecoveriesPerTask": 2,
    "readyTarget": 3,
    "incidentMinutes": 0
  },
  "coach": {
    "timeoutSec": 600,
    "maxPerTask": 3
  },
  "runners": {},
  "attempts": {
    "perTier": 2,
    "retryFrom": "base",
    "maxRebaseRetries": 2,
    "blockedEscalatesTierFirst": true,
    "reuseReadmission": true
  },
  "limits": {
    "attemptSeconds": 2700,
    "maxChangedLines": 800,
    "maxChangedFiles": 40,
    "maxFileBytes": 1000000,
    "maxChangedBytes": 5000000,
    "maxOutputBytes": 20000000,
    "forbiddenPaths": [
      ".ratchet/**"
    ],
    "outputTailChars": 4000,
    "onTamper": "restore",
    "onStrayFiles": "reject",
    "onOutOfScope": "reject",
    "workerDeniedCommands": [],
    "operatorFilesReadOnly": false,
    "onOperatorEdit": "restore",
    "onOutsideEdit": "halt",      // FLOW.md F17.1: "restore" puts back state.json, task records and the integration branch
    "onCrashLoop": "halt",        // FLOW.md F17.5: "hold-task" holds the task that was running at every crash instead
    "roleRetries": 2,
    "pauseNoticeMinutes": 60      // FLOW.md F25.2: notice paused-long after a pause without --for lasts this long; null: never
  },
  "monitor": {
    "failureFamilyKillAt": 0,
    "jobAwareStall": false,
    "identicalCallKillAt": 6,
    "identicalErrorKillAt": 5,
    "stallSeconds": 1200,
    "silenceSeconds": 1800,
    "pollSeconds": 15,
    "killGraceSeconds": 10
  },
  "tick": {
    "maxSeconds": 3300,
    "maxAttempts": 4
  },
  "parallel": {
    "max": 1,
    "pipeline": false,
    "inFlight": 3,
    "serializePaths": [],
    "appendOnlyPaths": []
  },
  "verification": {
    "mode": "required",
    "maxRounds": 2,
    "onUnreproduced": "flag",
    "timeoutSec": 1200,
    "canary": {
      "required": true,
      "maxAgeHours": 24
    },
    "routine": {
      "runner": null,
      "maxLines": 150
    },
    "sample": 1,
    "lateFindings": "block",      // "defer": late findings become follow-up tasks (QUALITY.md Q10)
    "deferFromRound": 2,
    "maxDeferred": 3,
    "observations": "off",        // "advise" | "block-on-high": observations in the verdict (FLOW.md F6)
    "ambiguities": "keep"         // "ask": a reviewer's ambiguities become questions on the task (FLOW.md F6)
  },
  "audit": {
    "everyTicks": 5,
    "everyAccepted": 5,
    "timeoutSec": 1200,
    "onCritical": "replan"
  },
  "plan": {
    "readyTarget": 0,
    "maxPending": 10,
    "auto": false,
    "autoWhenEmpty": false,
    "maxTasks": 5,
    "approval": "human",
    "timeoutSec": 1800,
    "limits": {                   // QUALITY.md Q8: how much one planned task may ask for; 0: no limit
      "maxScopeGlobs": 0,
      "maxGoalChars": 0,
      "maxAcceptance": 0
    },
    "maxRefusedPlans": 3          // FLOW.md F16: plans in a row whose tasks were all refused, then the owner is asked
  },
  "brief": {
    "goalMaxChars": 4000,
    "decisionsMaxChars": 6000,
    "layout": "classic",          // "focused": the task first (QUALITY.md Q7)
    "priorAttempts": 3            // RR-26: how many earlier attempts the brief lists, oldest first; 0 turns it off
  },
  "humanQueue": {
    "maxAwaitingReview": 5,
    "maxOpenEscalations": 3,
    "onFull": "notice"
  },
  "progress": {
    "noProgressFailedAttempts": 8,
    "noProgressDistinctTasks": 1,
    "onNoProgress": "notice",
    "areas": {}
  },
  "sizing": {
    "importCheck": true,
    "splitAfter": 2,
    "review": "off",
    "sample": 10,
    "suspectAfter": 2,
    "budget": {
      "toolCalls": null,
      "outputTokens": null
    }
  },
  "testFixes": {
    "approval": "human",
    "controls": {}
  },
  "budget": {
    "frontier": {
      "reserveCalls": 0,
      "reserveUsd": 0,
      "maxCallsPerDay": 40,
      "maxUsdPerDay": 20,
      "assumeUsdPerCall": 0.5,
      "assumeUsdPerMinute": 0.5
    }
  },
  "plugin": {
    "maxContinuations": 3,
    "scopeGuard": false,          // QUALITY.md Q9: scope checked when a file is written; a scratch directory
    "afterPassCalls": 0,          // QUALITY.md Q14: tool calls after a passing check before file changes are refused; 0: off
    "nudges": false               // QUALITY.md Q14: tell the worker once before a repeated call or the time limit ends the run
  },
  "notify": {
    "cmd": "",
    "haltRepeatMinutes": 30,      // FLOW.md F17.4: a halt is reported and notified again this often while it lasts
    "stallMinutes": 0             // FLOW.md F17.4: notify when nothing moved this long while tasks are ready (0: off)
  },
  "journal": {
    "maxBytes": 5000000,
    "keep": 5
  },
  "checkpoint": {
    "maxChars": 8000
  },
  "retention": {
    "evidenceDays": 30,
    "keepFailedWorktrees": false
  },
  "exit": {
    "undeterminedCodes": [
      124,
      126,
      127
    ]
  },
  "lint": {                       // QUALITY.md Q8: the task lint at admission
    "tasks": "off"                // "warn": journal only; "reject": refuse the task
  },
  "health": {                     // QUALITY.md Q3: what the code-health sensors measure
    "include": [
      "**"
    ],
    "exclude": [],
    "maxFileLines": 400,
    "clone": {
      "mode": "mild",
      "minLines": 8,
      "minTokens": 60
    }
  },
  "stewardship": {                // QUALITY.md Q5, Q6: the protection score and maintenance tasks
    "enabled": false,
    "maxPending": 2,
    "maxShare": 0.15,
    "shareWindow": 20,
    "refactor": {
      "enabled": true,
      "minProtection": 0.6
    },
    "tests": {
      "enabled": true,
      "approval": "reviewer",
      "repeat": 3,
      "map": []
    },
    "mutation": {
      "sample": 8,
      "maxSeconds": 600,
      "maxSuiteSeconds": 120,
      "seed": 1
    }
  },
  "commands": {                   // FLOW.md F1: the command inbox
    "inbox": "off"                // "on": a command that finds a cycle holding the lock is queued and applied by it
  },
  "rulings": {                    // FLOW.md F7: rulings as records, scoped
    "scoped": false
  },
  "requirementAudit": {           // FLOW.md F4.5: the requirement audit, off unless scheduled or asked for
    "everyAccepted": 0,
    "everyTicks": 0,
    "rerun": 0,
    "auditor": false,
    "maxProposals": 2
  },
  "reportGaps": {                 // FLOW.md F5.3: the report's open and notVerified
    "brief": false,               // the worker's brief describes them
    "reviewer": false             // the reviewer's prompt quotes them, as the worker's words
  },
  "areas": {                      // FLOW.md F3: areas
    "enforce": "off"              // "warn" or "on": tasks name an area; at most one try per area in flight
  },
  "flaky": {                      // FLOW.md F8: the flaky ledger, off unless "record"
    "mode": "off",                // "record": a failing task check runs once more; a fail-then-pass is recorded
    "judge": "rerun",             // a check already in the ledger is judged on its rerun ("first": on its first run)
    "taskAt": 3,                  // at this many occurrences a task (or an escalation) asks for the race
    "repeat": 10,                 // that task's check runs the flaky check this many times in a row
    "outputChars": 4000,          // of a failing run's output, each occurrence keeps this much
    "keep": 10                    // occurrences a record keeps; its count counts them all
  },
  "budgets": {                    // FLOW.md F8.5
    "overRuns": 3                 // consecutive results over a bound that make one task
  },
  "goalClaims": {                 // FLOW.md F12: a plan that proposes nothing
    "mode": "off",                // "check": a claim that the goal is met, checked by the requirement audit
    "handbacks": 2                // plans in a row shown the requirements still open before the owner is asked
  },
  "agentCommands": {              // FLOW.md F13: a command an agent runs cannot hold a cycle
    "contain": "off",             // "on": the prompts say commands get no input; the two bounds below
    "commandTimeoutSec": 120,     // a claude runner's command limit when the agent names none (no background tasks)
    "afterFinalSec": 30           // a reviewer still running this long after its last word is stopped
  },
  "requirementLinks": {           // FLOW.md F14: what planned and accepted work serves
    "mode": "off"                 // "ask": the planner names each task's requirements; accepted work can be linked
  },
  "tests": {                      // FLOW.md F11: the test catalogue
    "catalogue": "off",           // "on": runs are recorded and the tests commands answer
    "kinds": [],                  // [{ "match": glob, "kind": "unit" | "integration" | "browser" | "device", "needs": [...] }]
    "cost": {
      "fastSec": 5,
      "slowSec": 60
    },
    "stability": {
      "window": 50
    },
    "results": {
      "record": "on",
      "keepDays": 30,
      "forgetAfterRuns": 20
    },
    "brief": {                    // FLOW.md F11.8: the tests block of a worker's brief and the other roles' slices
      "block": "off",
      "maxChars": 600,
      "maxTests": 5,
      "budgetSec": 120
    },
    "fullSuiteCheck": "allow"     // FLOW.md F11.8: a task whose check runs the whole suite: "warn" or "refuse"
  }
}
```

Rules that apply across the file:

- **Verification and the verifier.** `roles.verifier: null` is valid only with `verification.mode: "off"`; any other mode with a null verifier is a validation error naming both keys. `ratchet init` writes `"verification": { "mode": "off" }` explicitly so a new project validates; `doctor` warns while it is off. With `mode: "off"` no verifier and no canary run, and every accepted task gets the flag `unverified`.
- **`project.protected`** names what no worker may change: test directories, test-runner and build configuration, package manifests and lockfiles, benchmark scripts. `doctor` reports a failed check when it is empty or when `project.regression.cmd` is empty.
- **Empty commands.** An empty `cmd` for `setup`, `regression` or `goal.doneCmd` means the step is not configured: it is not run, its receipt entry is `{ "state": "skipped" }`, and it neither passes nor fails anything.
- **Agent-chosen timeouts.** A timeout chosen by an agent is bounded by that role's `timeoutSec`: a planned task's check by `plan.timeoutSec`, a counterexample by `verification.timeoutSec`, an audit evidence command by `min(300, audit.timeoutSec)`. A task's check and each extra check are bounded by their origin's role (`planner`, `verifier`, `auditor`) wherever they run: admission, re-admission, the done gate and the replay re-gate. A human's timeout is not bounded.
- **Review and the full suite (sections 7.4 and 7.10).** `verification.routine.runner` names a runner (or null); a small change goes to it instead of `roles.verifier`. `verification.sample` is greater than 0 and at most 1. `project.regression.batch.minutes` and `.accepted` are non-negative; 0 turns that trigger off, and with `schedule: "batched"` they may not both be 0. With the defaults (no routine runner, `sample` 1, `schedule: "every-attempt"`) review and the regression step work exactly as without these keys.
- **`monitor.trespass`.** One key is accepted that the block above does not show: `monitor.trespass` (boolean, default `true`; an absent key means `true`) switches the trespass monitor of section 9.4.
- **Durations** are non-negative numbers of seconds and may be fractional. `0` disables `stallSeconds`, `silenceSeconds`, `identicalCallKillAt`, `identicalErrorKillAt`, `audit.everyTicks` and `audit.everyAccepted`; `0` is a validation error for any `timeoutSec`, for `attemptSeconds`, `pollSeconds` and `tick.maxSeconds`.
- **Globs** match repository-relative POSIX paths, case-sensitively, against the whole path: `*` matches any run of characters except `/`, `**` matches any run including `/`, `?` matches one character other than `/`. There are no braces, classes or negation; names starting with a dot are matched like any other.
- **Clocks.** Elapsed time (timeouts, run monitors, the tick window, heartbeat cadence, every `ms` field) uses the monotonic clock. The wall clock is used only for timestamps written to files and for calendar comparisons (budget day, canary age, evidence retention, heartbeat age). The environment variable `RATCHET_FAKE_NOW` (an ISO timestamp) sets the wall clock at process start, after which it advances in real time; it does not affect elapsed time.

`regression.format`:

- `exit`: passes iff the command passes. It cannot detect deleted, skipped or undiscovered tests (`doctor` warns).
- `count`: additionally, the count is the sum of the first capture group over all matches of `passCountRegex` in the output. No match on the baseline or on the candidate makes the step `undetermined`. The candidate's count MUST NOT be lower than the baseline's.
- `tap`: result lines are `ok` / `not ok` lines after stripping leading whitespace (subtests count). A line with a `# SKIP` or `# TODO` directive is not a pass. A test is identified by its description without the number. The description ends where the directive or comment section begins: at a `# SKIP` or `# TODO` directive, or at a `#` that stands as a word of its own (whitespace before it, whitespace or the end of the line after it), as in `ok 1 - test/a.js # time=12ms`. A `#` inside a word (`issue #12`) or escaped (`\#`) is part of the description. For each description the number of passing occurrences on the candidate MUST NOT be lower than on the baseline (a **lost test**), and a description that fails on the baseline MUST still be present on the candidate. Zero result lines on either side is `undetermined`. The gate reports gained and lost descriptions.

### 4.1 Command results (tri-state)

Every configured command (`check`, extra checks, `entry`, `setup`, `regression`, `metric`, `goal.doneCmd`, counterexample and audit commands) runs through one executor: `shell` plus the command string, in its own process group, with a timeout, stdout and stderr captured to one file capped at `limits.maxOutputBytes` (head and tail kept, the receipt marks it truncated) and a bounded tail kept in memory.

| Outcome | State |
|---|---|
| exit code 0 | `pass` |
| could not spawn; killed by the timeout; terminated by a signal; exit code in `exit.undeterminedCodes`; exit code >= 128 | `undetermined` |
| any other exit code | `fail` |

The executor decides from the shell's exit status, not from stdio closing. On timeout the whole process group gets SIGTERM, then SIGKILL after `killGraceSeconds`. When a runner or command ends for any reason, whatever remains of its process group is killed before the next step. For runners on Linux, newly created processes bearing the invocation's inherited environment marker and still working in its unique scratch checkout are also stopped, including commands in separate sessions (FLOW.md F13.5). Their exact environment markers, process identities and the checkout's identity are rechecked before each signal; unconfirmed cleanup makes the run abnormal. This bounded cleanup does not reach commands that moved outside the checkout or replace operating-system confinement.

## 5. Data

All JSON files are written atomically (temp file in the same directory, fsync, rename) through the sealed-write helper of section 9.6. Timestamps are ISO-8601 UTC.

### 5.1 Task record

```jsonc
{
  "id": "T0001",                      // "T" + 4 digits assigned by ratchet, or a human-chosen [A-Za-z0-9_-]{1,32}
  "title": "...", "goal": "...",
  "kind": "change",                   // "change" (binary check) | "improve" (metric gate)
  "priority": 100,                    // lower runs first
  "acceptance": ["falsifiable statement", "..."],
  "check": { "cmd": "...", "timeoutSec": 300 },
  "extraChecks": [],                  // [{ "id": "V1", "acceptance": 0, "cmd": "...", "timeoutSec": 120, "origin": "verifier" }]
  "metric": null,                     // kind "improve": { "cmd", "direction": "min"|"max", "minEffect": 0, "relative": false,
                                      //   "minPairs": 5, "maxPairs": 15, "alpha": 0.05, "timeoutSec": 300, "heldout": false, "files": [] }
  "protected": [],                    // task-level globs the worker may not change
  "scope": [],                        // optional allowlist of globs the worker may change ([] = anything not forbidden)
  "deps": [],                         // task ids that must be accepted, merged or satisfied first
  "entry": null,                      // optional { "cmd", "timeoutSec" }: must pass on integration for the task to be eligible
  "contract": { "commit": null, "files": [] },   // commit whose tree holds the contract files, and their paths
  "origin": "human",                  // "human" | "planner" | "auditor"
  "status": "proposed", "statusReason": "",
  "tier": 0, "failedInTier": 0, "verifyRounds": 0, "rebaseRetries": 0, "blockedBumped": false,
  "attempts": [],
  "flags": [],                        // "tamper", "objection", "unverified", "anomalous-end", "self-graded", "flaky", "trespass", "strays"
  "accepted": null,                   // { "commit", "tree", "base", "at", "receipt": "evidence/T0001/2/gate.json" }
  "review": null,                     // { "ackedAt" }
  "lease": null,                      // while running: { "lockToken", "attempt", "startedAt" }
  "createdAt": "...", "updatedAt": "..."
}
```

Attempt record (appended to `attempts`):

```jsonc
{
  "n": 1, "tier": 0, "runner": "local", "base": "<integration sha>", "contractBase": "<CB sha>",
  "startedAt": "...", "endedAt": "...",
  "ended": "normal",                  // runner result: normal | abnormal | killed | null (no worker ran)
  "killReason": null,                 // "loop" | "error-loop" | "stall" | "silence" | "timeout" | "halt" | "trespass" | null
  "claimedDone": true,                // ended normally and filed no valid blocked report
  "outcome": "accepted", "cause": null,   // section 6.3; cause for infra: "runner" | "setup" | "gate" | "git"
  "commit": "<candidate sha or null>", "tree": "<sha or null>",
  "feedback": null,                   // text the next attempt's brief will contain (section 8.1)
  "evidence": "evidence/T0001/1"
}
```

A `gated` attempt also keeps, in the sealed ledger, what its late verification needs (section 7.4): `verification` (`{ candidate, decision, undeterminedInARow, at }`, the last verification of its candidate), `reference` (the states of setup and checks on `CB` from step 3 of section 6.3, for attributing a re-gate after a replay) and `lateInfra` (`{ inARow, cause, at }`, the `infra` integration results in a row).

A task whose check was found broken also carries `testFixes`, the record of its test fixes (section 7.9); the key is absent until the first one.

A `ready` task the manager parked carries `parkedUntil`, the time its park ends (FLOW.md F22); the key is absent otherwise, and any change of status removes it.

### 5.2 Task status

| Status | Meaning |
|---|---|
| `proposed` | Created; contract admitted but not yet approved |
| `rejected` | The contract gate refused it (`statusReason` says why). Only the contract gate sets this |
| `ready` | Admitted and approved; waits for dependencies, entry condition and a free slot |
| `running` | Leased by a supervisor for an attempt |
| `gated` | Passed the deterministic gates; verification is pending |
| `accepted` | Passed every gate and is on the integration branch; waiting for human review |
| `merged` | Its accepted commit is reachable from `mainBranch`, or the human acknowledged it |
| `blocked` | Needs a human decision (an escalation is open) |
| `failed` | Attempts exhausted on every tier (an escalation is open) |
| `satisfied` | Its checks already pass on the integration tip before any work (closed, no change made) |
| `superseded` | Withdrawn by the human (`task reject`, `decide --supersede`) |

Allowed transitions: `proposed -> ready | rejected | superseded`; `ready -> running | blocked | superseded`; `running -> ready | gated | accepted | satisfied | blocked | failed`; `gated -> accepted | ready | blocked | failed`; `accepted -> merged`; `blocked | failed -> ready | superseded` (human only). The supervisor itself may make three of these, each reserved for one case: `blocked -> ready` after a split (reason `split`, section 7.8) or an applied test fix (reason `test-fixed`, section 7.9), and `failed -> blocked` when a check review confirms that the check of a failed task is broken (reason `check-broken`, section 7.9). Any other transition is a bug and MUST throw.

### 5.3 `state.json`

```jsonc
{
  "version": 1,
  "tick": 0,                          // incremented at step 1 of every tick that takes the lock
  "integration": "<sha>",             // the integration tip as the supervisor last wrote it
  "integrating": null,                // { taskId, attempt, from, to, receipt } while an advance is in flight
  "halted": null,                     // { "reason", "at" }
  "holds": [],                        // [{ "kind", "reason", "since" }]: conditions that stop new attempts (section 9.3)
  "notices": [],                      // [{ "kind", "reason", "since" }]: conditions the human should know about; they stop nothing (section 9.3)
  "consecutiveCrashes": 0,
  "consecutiveInfra": 0,              // consecutive attempts, across tasks, with outcome infra and cause runner or setup
  "failedAttemptsSinceProgress": 0,
  "lastAcceptTick": 0, "activeTicksSinceAudit": 0, "acceptedSinceAudit": 0,
  "roleFailures": { "audit": 0, "plan": 0 },   // consecutive undetermined results
  "canary": null,                     // { "at", "passed", "detail", "runner", "fingerprint", "wrongInARow" } (section 7.4)
  "budget": { "day": "YYYY-MM-DD", "frontierCalls": 0, "frontierUsd": 0 },
  "baselines": {},                    // { "<sha>": { state, exitCode, passCount, passed, failed, at } }
  "goalMet": null,                    // { "at", "commit" }
  "goalCheckedCommit": null
}
```

Three keys may appear beyond the block:

- `openCharges`, the list of frontier charges not settled yet (`{ id, role, runner, day, usd, startedAt, lockToken }`, section 9.5). It is written in the same write as the charge and an entry is removed when its run is settled or refunded.
- `batch`, once a batched full-suite run has run (section 7.10): `{ "green", "at", "acceptedSince", "failing", "runs" }`. `green` is the last integration tip on which the full suite passed, `at` when that was measured, `acceptedSince` the tasks accepted since; `failing` is `{ "tip", "at" }` while the last batched run found the suite failing and could not repair it (with `"held": true` when only a checked-out integration branch kept its revert from landing), else null; `runs` numbers the runs.
- `canaries`, the canary records of reviewer runners other than `roles.verifier` (the routine reviewer, section 7.4), by runner name, each shaped like `canary`. `canary` itself stays the record of `roles.verifier`.

`state.json` is written durably whenever `consecutiveCrashes`, `budget`, `openCharges` or `integrating` changes, and always before a runner is started.

### 5.4 Journal

`journal/journal.jsonl`: one JSON object per line, appended with a single write. Every line has `ts`, `seq` (monotonic integer continuing across rotations) and `type`. When the file exceeds `journal.maxBytes` it is rotated (`journal.1.jsonl` is the newest rotated file) and at most `journal.keep` rotated files are kept.

Event types and their required fields beyond `ts`, `seq`, `type`:

| Type | Fields |
|---|---|
| `tick.start`, `tick.idle`, `tick.end` | `tick` |
| `tick.skipped` | `reason`: `"halt"` or `"pause"` |
| `tick.error` | `step`, `message` |
| `lock.busy` | `holderPid` |
| `halt` | `reason` |
| `unhalt`, `human.action` | `action` |
| `hold`, `hold.cleared` | `kind` |
| `notice`, `notice.cleared` | `kind` |
| `operator.restored` | `path`, `setAside` (section 9.6) |
| `task.deps` | `taskId`, `added`, `by` (section 7.6) |
| `recover.crash` | `taskId`, `attempt` |
| `integrity.violation` | `paths` |
| `task.created` | `taskId`, `origin` |
| `task.contract` | `taskId`, `result` (`admitted` or the rejection reason) |
| `task.status` | `taskId`, `from`, `to`, `reason` |
| `attempt.start` | `taskId`, `attempt`, `tier`, `runner`, `base` |
| `attempt.kill` | `taskId`, `attempt`, `reason` |
| `attempt.end` | `taskId`, `attempt`, `outcome`, `ended`, `claimedDone`; `resumed: true` on a late verification; `reconciled: true` for an acceptance completed by reconciliation (section 7.5); `runner`, `ms` (the worker's run time) and `toolWaitMs` (the part of it with a tool call outstanding) when a worker ran |
| `gate.result` | `taskId`, `attempt`, `result`, `tree` |
| `verify.result` | `taskId`, `attempt`, `decision`, `reproduced`; `runner` (the reviewer that was asked, null when none was) and `ms` (its run time, 0 when none ran), section 7.4 |
| `metric.result` | `taskId`, `attempt`, `result`, `pairs` |
| `integrate.result` | `taskId`, `attempt`, `from`, `to`, `replayed` |
| `audit.result`, `plan.result` | `n`, `result`; a `plan.result` that only finished an interrupted admission has `n: null` and `resumed: true` (section 7.7) |
| `canary.result` | `passed`, `detail` |
| `escalation.open`, `escalation.resolved` | `id`, `kind`, `taskId`; an `escalation.resolved` ratchet closed because its task became final also has `by: "ratchet"` and `reason: "task-<status>"` (RR-30, section 9.7) |
| `budget.block` | `role`, `runner` |
| `goal.met` | `commit` |
| `task.edited` | `taskId`, `fields` (section 11.4) |
| `task.told` | `taskId`, `guidanceId`, `live`; `chars`, `sha256` (section 11.5) |
| `guidance.briefed` | `taskId`, `attempt`, `guidanceIds` (section 11.5) |
| `guidance.delivered` | `taskId`, `attempt`, `guidanceId`, `at`, `via`; `toolUseId` when the runner knows the tool call it followed (section 11.5) |
| `guidance.cleared` | `taskId`, `guidanceIds`, `reason` (section 11.5) |

Event types outside the table carry the fields their sections give, for example `trespass` (section 9.4), `budget.settle` (section 9.5), `sizing.result` (section 7.8), `checkreview.result`, `testfix.result` and `testfix.applied` (section 7.9), and `batch.result` (section 7.10).

### 5.5 Evidence

`evidence/<taskId>/<attempt>/`, written only by the supervisor:

| File | Content |
|---|---|
| `brief.md` | the exact prompt given to the worker |
| `worker.out`, `worker.err` | runner stdout and stderr |
| `report.json` | the worker's valid structured report, copied from the I/O directory (`report.invalid.json` if it did not validate) |
| `diff.patch` | diff between the contract base and the candidate |
| `gate.json` | the done-gate receipt (section 7.2); `gate-replay.json` for a re-gate after replay |
| `setup.out`, `check.out`, `extra-<id>.out`, `regression.out`, `heldout-setup.out` | command output (`heldout-setup.out`: the setup of the checkout in which verifier-origin checks run, section 7.2 step 6) |
| `verify.json`, `verifier.out`, `counterexample-<n>.out` | the verifier's verdict, its raw output, and each re-execution |
| `metric.json` | seed, per-pair order and samples, and the test result |
| `outcome.json` | the attempt record |

Evidence is keyed by task and attempt and referenced from the ledger by relative path. Nothing in it is written or retyped by an agent. Evidence is not covered by the integrity manifest, and candidate code run in a gate or a reproduction runs as the supervisor's user and could write there, so no grading decision is ever read back from a file in evidence: what a later step needs is kept in the sealed ledger (section 5.1).

## 6. The supervisor

### 6.1 Tick

`ratchet tick` runs one supervisor cycle and exits. A timer runs it on a clock; `ratchet run` loops it in the foreground. One tick:

1. **Lock.** Take the supervisor lock (section 9.1). The lock records whether its holder is a tick or a CLI command. If a CLI command holds it, wait up to 120 seconds for it, so that an operator issuing commands cannot starve the loop. If a live tick holds it, or the command still holds it after the wait, journal `lock.busy` and exit 0. Otherwise increment `tick`.
2. **Sentinels.** If `HALT` or `PAUSE` exists: journal `tick.skipped` and exit 2. The first tick that finds a sentinel which no journaled `human.action` or `halt` event explains runs `notify.cmd` once. With `notify.haltRepeatMinutes` above 0 (FLOW.md F17.4) only the first skipped tick of a sentinel does this; the ticks after it record nothing, and once a period a halt journals `halt.reported` and notifies again (a pause journals `tick.skipped { repeat: true }`).
3. **Integrity.** Verify the manifest (section 9.6; an operator file edited outside ratchet is restored there, not a mismatch, under `limits.onOperatorEdit: "restore"`), the goal hash (`sha256(GOAL.md)` equals `goal.lock.json`) and the refs (section 7.5). On a mismatch: create `HALT`, journal `integrity.violation`, open an escalation, notify, exit 2.
   **An edited goal.** `goal approve` also keeps the approved text as `sealed/GOAL.md`. With `goal.onEdit: "keep-approved"` (the default), a `GOAL.md` that differs from the lock is not a mismatch while `sealed/GOAL.md` still matches the lock: work goes on under the approved goal (every brief and prompt reads the approved copy, section 8.1), the notice `goal-edited` is set until the human runs `ratchet goal approve` (which makes the new text the goal) or puts the old text back, and nothing else changes. Without a valid approved copy (a goal approved before this rule) the mismatch halts as before. When `GOAL.md` matches the lock and `sealed/GOAL.md` is missing or differs, this step writes the copy. In the first overnight run a goal edit that the human had already asked for could only be applied between ticks, at the risk of a halt.
4. **Recover.** First reconcile an interrupted integration (section 7.5); an acceptance this completes journals `attempt.end` with `reconciled: true`. Then settle every open frontier charge of a supervisor that is gone by its run time (section 9.5). Then, for any task in `running` whose lease does not carry the current lock token: kill every child process group recorded in the replaced lock, record the attempt with outcome `crashed`, return the task to `ready`, journal `recover.crash`. `consecutiveCrashes` is incremented once per tick that recovered at least one crashed attempt. At 3: `HALT`, a `crash-loop` escalation, notify, exit 2. A tick that reaches Close resets it to 0. Last, every task in `blocked` or `failed` that has no open escalation, and none opened since it entered that status (as the journal shows), gets the escalation its `statusReason` implies: `task-failed` for `failed`; `verify-disputed` for `verify-disputed` and `verify-undetermined`; `contract-conflict` for `contract-conflict`; `infra` for `infra-*`; `task-blocked` for anything else (`dependency-*` and `blocked-report` included). A status is written before its escalation is opened, so this repairs a supervisor that died or failed in between. An escalation the human resolved without moving the task is not opened again; one ratchet closed itself (`resolvedBy: "ratchet"`) is no answer, and a task still parked after it is asked again (a task held by a crash loop, FLOW.md F17.5, with its `crash-loop` question). RR-30: then every open question about the fate of a task that is already `superseded`, `rejected`, `merged` or `satisfied` is closed as section 9.7 says (one opened just after its task was withdrawn, or left open by an older ratchet).
5. **Housekeeping.** Mark `accepted` tasks whose commit is reachable from `mainBranch` as `merged`. Roll the budget day. Remove any directory under `worktreeRoot` and any `ratchet/wip/*` branch not named by a live lease or a `gated` task (a wip branch that git fails to delete is left for the next sweep); apply `retention.evidenceDays`.
6. **Pre-check.** If nothing is due, journal `tick.idle`, write the checkpoint, exit 0. No runner and no configured command is started on an idle tick, but `notify.cmd` for the notices an idle tick may set, `dispatch-skipped`, `planning` and `frontier-budget` (FLOW.md F25.4, F25.5). Something is due when any of these holds: a task is eligible (section 6.2); a task is `gated`; an audit is due (section 7.6); a plan is due (section 7.7); a goal check is due (`goal.doneCmd` is set, `goalMet` is null, and the integration tip differs from `goalCheckedCommit`). An expired canary alone does not make a tick non-idle.
7. **Baseline.** Before the first attempt on an integration tip, measure its regression baseline unless one is cached (section 7.2). If the baseline is `fail` under `exit` or `count`, or `undetermined` under any format: no attempt starts and no task is charged; add hold `baseline` with one `infra` escalation carrying the output.
8. **Goal check**, if due: run `goal.doneCmd` in a scratch repository of integration after setup; record `goalCheckedCommit`. On `pass`: set `goalMet`, journal `goal.met`, add hold `goal-met`, notify.
9. **Holds.** Compute dispatch holds and notices (section 9.3). While any hold is active no new attempt starts; verification of `gated` tasks, audits and housekeeping still run. Notices stop nothing.
10. **Canary**, if due (section 7.4).
11. **Verify** `gated` tasks.
12. **Dispatch loop.** While no hold is active, the tick window has room (section 9.2) and fewer than `tick.maxAttempts` attempts have started: pick the next eligible task or batch, run each attempt (section 6.3), integrate, update the ledger, recompute holds. With `parallel.pipeline` the loop overlaps attempts instead (section 6.4). With `project.regression.schedule: "batched"` a due batch run of the full suite runs beside the loop (step 12a, section 7.10).
13. **Audit** if due. **Plan** if due.
14. **Close.** Write `CHECKPOINT.md`, `state.json`, `tick.end`; verify the manifest; release the lock; exit 0.

**Sentinels during a tick.** The supervisor re-reads the sentinels before starting every attempt, verification, audit, plan and canary, and the run monitor checks `HALT` at each poll. On `HALT` it kills the running runners (`killReason: "halt"`, outcome `aborted`) and exits 2. On `PAUSE` it lets running work finish and starts nothing new.

**Signals.** On SIGINT, SIGTERM or SIGHUP the supervisor kills its children, records in-flight attempts with outcome `aborted` (an attempt whose integration is in flight is reconciled instead, section 7.5), releases the lock and exits 5. A signal is never lost between two handlers: every command that handles these signals itself (the tick, `run`, a lock-taking command, a command waiting for its queued request, `jobs run`) installs its own handlers before it removes the default one, which exits 5 at once. With no listener left for a moment, Node closes its signal handle, and a signal caught just before (a Ctrl-C as the command said it queued its request) would be dropped (NX-20).

**Internal errors.** Before exiting 1 the supervisor journals `tick.error { step, message }` and increments `consecutiveCrashes`; at 3 it creates `HALT`, opens a `crash-loop` escalation carrying the message and notifies. `unhalt` resets the counter. An internal error MUST NOT leave a task in `running` with a lease that looks live. An internal error raised after the integration ref may have moved exits 1 like any other, but its attempt is completed by reconciliation, not recorded as a crash (section 7.5).

**Fault injection (tests only).** With `RATCHET_TEST=1`, `RATCHET_FAULT=<point>` makes the supervisor kill itself with SIGKILL at that point, and `RATCHET_FAULT=<point>:throw` makes it throw an internal error there. Points: `after-lease`, `after-gate`, `before-integrate`, `after-ref-update`, `before-close`. Without `RATCHET_TEST=1` the variable is ignored.

Exit codes are in section 11.

### 6.2 Eligibility and order

A task is **eligible** when its status is `ready`, no park of the manager defers it (`parkedUntil`, FLOW.md F22), every dependency is `accepted`, `merged` or `satisfied`, and its `entry` command (if any) passes on integration. A `ready` task with a dependency in `rejected` or `superseded` becomes `blocked` with reason `dependency-<status>` and one escalation (`decide --retry` on it drops the dead dependencies and returns the task to `ready`); a `proposed` task in that position is `rejected` with the same reason. Eligible tasks are ordered by `priority`, then `createdAt`, then `id`. While the notice `no-progress` is set (section 9.3), the eligible tasks that failed since the last progress (`state.failedTasksSinceProgress`) come after all other eligible tasks, in the same order among themselves, so work that has not failed yet runs first.

With `parallel.max` 1 the first eligible task runs. With `parallel.max` > 1 a batch may contain several tasks only if every task in it has a non-empty `scope`, no two scopes overlap, and none depends on another in the batch; otherwise the batch is the single first eligible task. Two scopes **overlap** unless, for every pair of globs taken one from each, neither glob's literal prefix (the characters before its first `*` or `?`) is a string prefix of the other's. Each task in a batch gets its own scratch repository from the same integration tip; their results are integrated one at a time (section 7.5).

### 6.3 One attempt

For task `T`, attempt `n`, tier `t`, runner `R = roles.worker[t]`:

1. **Lease.** Set status `running` with a lease. Journal `attempt.start`.
2. **Base.** `base` = the current integration tip `B`. The supervisor builds the **contract base** `CB` in the project repository: `B`'s tree plus the task's contract files taken from its contract commit, committed with parent `B` (`CB` = `B` when there are no contract files). A contract path that exists at `B` with different content gives outcome `contract-conflict`. With `attempts.retryFrom: "previous"`, a later attempt starts from the previous attempt's changes when they can be carried. The previous attempt is the newest that left a candidate (RR-11): one that left none, such as an `infra`, `aborted` or `crashed` attempt or a change too large to take, is passed over, and a `trespass` ends the search, since nothing is carried past one. The start is its candidate itself when its parent chain reaches the current `B`; and (RR-11) when `B` moved since, from that candidate's own change (its diff against its parent, the contract base it was measured from) applied as one commit on the new `CB`, without a checkout, when it applies there without a conflict (a `parallel.appendOnlyPaths` file is merged as section 6.4 says). Otherwise from `CB`: when no attempt left a candidate, when the candidate is gone or git could not apply its change, when the change conflicts with what the project became since, and for a change a batched run took back out (section 7.10), which is redone from the tip that was measured without it. The attempt record keeps the start it got when the previous changes were asked for (`start { from: "previous" | "contract-base", attempt?, replayed?, lost?: "conflict" | "gone", paths? }`, `attempt` naming whose changes they are), and the brief says it (section 8.1 item 5). The candidate is measured against the new `CB` and gated in full, whatever the start. Before RR-11 a moved tip always meant `CB`: on the live long-running project (1 Dec, T0300) a task one fix away from done was rebuilt from nothing twice while its coach and a ruling said its files were there. The supervisor then creates the worker's directory as a scratch repository of the start commit and runs `project.setup` in it; a setup result other than `pass` gives outcome `infra` with cause `setup`.
3. **Re-admit.** In a scratch repository of `CB`, after setup, run `check.cmd` and the extra checks. If the primary check determinately fails, defer verifier-origin probes on this baseline: they can require feature files that do not exist yet. Record them as unobserved, never as passing. Other extra checks still run. When the primary check passes, run every extra check, with verifier-origin checks in a separate prepared checkout as in section 7.2 step 6. Failed setup or an undetermined executed check remains infrastructure failure. All checks passing means `satisfied`; a determinate failure means proceed, using the first failure as reproduction. The candidate done gate still runs every verifier probe after the primary check passes, and no failure or timeout can pass.
   **Reused re-admission** (`attempts.reuseReadmission`, default true). The attempt record keeps what a re-admission that proceeded found: `readmission: { tree, key, reference, reproduction }`, where `tree` is the tree of `CB` and `key` a hash of the setup and check definitions, origin, protected scope, configured shell and environment, timeout and output limits, check and mission policy, and element revision. A changed key MUST trigger a fresh check. Upgrading from the earlier key format invalidates that cache once. A zero output limit retains no reproduction tail. When an earlier attempt of the same task proceeded on the same `tree` with the same `key`, and its reproduction is not from a verifier-origin check, this step reuses that result instead of running the checks again (journal `readmit.reused { taskId, attempt, from }`). Nothing on the contract base changed, so the checks would fail the same way; in the first overnight run each re-admission ran the task's check plus the whole game suite in a fresh copy, about three minutes before every retry.
4. **Brief.** Build the brief (section 8.1) and store it in evidence.
5. **Run.** Start `R` in the worker's directory with the brief on stdin, monitored (section 9.4). Capture stdout and stderr to evidence.
6. **Report.** Read `<io>/report.json` if present. A report that parses and has `status: "blocked"` with a non-empty `blocker` is a **valid blocked report**. One that does not validate is saved as `report.invalid.json` and otherwise ignored.
7. **Gate.** Run the done gate (section 7.2) on whatever is in the worker's directory, however the run ended (except after a trespass kill: no gate runs).
8. **Metric, verify, integrate.** If the gate passes: remove the worker's directory and its I/O directory, whatever the retention setting (the candidate is on its wip branch, the report and brief are in evidence), so that no fresh-context role runs beside them; then for `kind: "improve"` run the metric gate (7.3); then verification (7.4); then integration (7.5).
9. **Outcome.** Record exactly one outcome.

| Outcome | When | Effect |
|---|---|---|
| `accepted` | gates, verification and integration all passed | status `accepted` |
| `satisfied` | the check and every extra check passed on `CB`; no worker ran | status `satisfied` |
| `contract-conflict` | a contract file collides with different content at the integration tip; no worker ran | status `blocked`, escalation `contract-conflict` |
| `no-change` | the candidate has no changes relative to `CB` | failed attempt |
| `gate-fail` | check or regression failed, or a non-pass step is attributed to the candidate | failed attempt |
| `tamper-reject` | protected paths changed and `limits.onTamper` is `reject` | failed attempt |
| `scope-violation` | changed a forbidden path, a path outside `scope`, or added a disallowed symlink or gitlink | failed attempt |
| `too-large` | the change exceeds a size limit | failed attempt |
| `not-improved` | the metric gate did not show improvement | failed attempt |
| `trespass` | the worker's run was killed by the trespass monitor (section 9.4); no done gate runs, whatever the run left, and no candidate is kept (`commit` null) | failed attempt; flag `trespass` |
| `verify-fail` | a counterexample was reproduced, or only verifier-origin extra checks failed in the done gate | `verifyRounds` + 1; not charged to the tier |
| `verify-held` | verification is required and was unavailable or undetermined | status `gated`; the wip branch is kept |
| `integration-conflict` | the change could not be replayed onto the new integration tip, or failed the gate there | `rebaseRetries` + 1 |
| `blocked-report` | a valid blocked report exists and the done gate result is anything other than `pass` | see below |
| `infra` | a step was `undetermined` for a reason not attributable to the candidate; `cause` is `runner`, `setup`, `gate` or `git` | not charged; see below |
| `aborted` | the supervisor was interrupted or halted during the run | task returns to `ready`; not charged |
| `crashed` | recorded by recovery | task returns to `ready`; not charged (crash loops are bounded by `consecutiveCrashes`) |

If the run was killed the outcome is still decided by the gate, except a trespass kill, which is outcome `trespass`; the kill is recorded on the attempt, and when the gate passes anyway the task gets the flag `anomalous-end`. Precedence after the run: an integrity violation found after the run is `infra` (section 9.6); then a runner that could not start, or did not start cleanly, is `infra` with cause `runner`; then a trespass kill is `trespass`, whatever the report, the gate or a later halt or interrupt would say. An attempt that `state.integrating` names ends only `accepted` (section 7.5).

**Runner faults.** An attempt whose runner could not start, or ended abnormally with no file changes of its own (measured against the commit its directory started from, which is the previous candidate under `retryFrom: "previous"`) and no tool calls, has outcome `infra` with cause `runner`.

**Counting.** Failed attempts are exactly: `no-change`, `gate-fail`, `tamper-reject`, `scope-violation`, `too-large`, `not-improved`, `trespass`, and an `integration-conflict` that finds `rebaseRetries == attempts.maxRebaseRetries` (which also resets `rebaseRetries` to 0). Each adds 1 to `failedInTier` and to `state.failedAttemptsSinceProgress`. When `failedInTier` reaches `attempts.perTier` the task moves to `tier + 1` with `failedInTier` 0, or to `failed` with a `task-failed` escalation if no higher tier exists. A `verify-fail` that finds `verifyRounds == verification.maxRounds` before incrementing sets the task `blocked` with a `verify-disputed` escalation that shows the task, the diff and the violations and offers `task drop-check`. Any other non-terminal outcome returns the task to `ready`.

**Infra.** `infra` with cause `runner` or `setup` is not charged to the task; each increments `state.consecutiveInfra` (any other outcome resets it), and at 2 the supervisor adds hold `infra` with one escalation. `infra` with cause `gate` or `git` twice in a row on the same task sets it `blocked` with an `infra` escalation.

**Blocked report.** A valid blocked report with a non-passing gate is a valid ending and is never a failed attempt, including when the gate result is `no-change` or `infra`. With `blockedEscalatesTierFirst`, a higher tier available and `blockedBumped` false: the task moves to `tier + 1` once (`blockedBumped` true; the next worker does not see the report). Otherwise the task becomes `blocked` and a `task-blocked` escalation carries the report's `blocker`, `request` and `resumeCondition`.

`task retry` and `decide --retry` set `failedInTier`, `verifyRounds` and `rebaseRetries` to 0, clear `blockedBumped`, and leave `tier` and `attempts` unchanged.

After every attempt the worker's directory and I/O directory are removed (kept on failure only with `retention.keepFailedWorktrees`, and then without the report and the task file, which are in evidence), the lease is cleared and `attempt.end` is journaled. A worker directory whose candidate passed the done gate is already gone (step 8).

### 6.4 Pipeline: keeping the local model busy

In the first overnight run the local model generated for at most 34% of the wall time over its last twelve hours: each attempt ran its worker, then its gates, then the frontier verifier (14 to 23 minutes), then integration, and only then did the next worker start, so the model sat idle through every grading and review. With `parallel.pipeline: true` the dispatch loop (section 6.1 step 12) overlaps attempts:

- Each attempt runs steps 1 to 9 of section 6.3 as its own flow. Up to `parallel.inFlight` (default 3, at most 6) attempts are in progress at once. Only the worker's run (step 5) takes one of the `parallel.max` runner slots, so with `parallel.max: 1` the local model runs one worker at a time while the attempts before it are gated, verified and integrated and the next one is set up and re-admitted.
- A new attempt starts whenever fewer than `parallel.inFlight` are in progress, a task is eligible (section 6.2; a task whose attempt is in progress is `running`, so nothing that depends on it is eligible), no hold is active and the tick window allows it (section 9.2), until `tick.maxAttempts` attempts have started in the tick. Tasks are taken in the order of section 6.2; the rule of disjoint scopes for a batch does not apply. Projects can list specific high-conflict files in `parallel.serializePaths`. When two task scopes allow edits to the same listed path, the second waits through integration and unrelated work can start. An unrestricted task scope covers every listed path. An attempt built on an integration tip that moved meanwhile is replayed and re-gated (section 7.5).
- **Append-only paths (RR-10).** A file that every task adds to at the end (a status log with a section per task) defeats both choices: listed in `serializePaths` it keeps every attempt from overlapping the one before (live long-running project, 1 Dec: no attempt overlapped the previous task's gate, review or coaching, about 2.6 h of idle worker a day); unlisted, two overlapped tasks both add at its end, which always conflicts, and the second ends `integration-conflict`. `parallel.appendOnlyPaths` (literal repository paths, default none) names such files. Wherever the supervisor applies a change onto a tip that moved (the replay of section 7.5, the carried start of section 6.3 step 2) or takes one back out from under later work (section 7.10 step 5), a listed file that conflicts is merged by what an append means, each in its own direction. Applying a change: the tip and the change both added whole lines after the base's last line, and the result is the tip's file followed by the change's addition (the order of integration). Taking a change out: the change added whole lines after the last line of the file before it, the tip added whole lines after the change, and the result is the file before the change followed by what the tip added. An addition to a base whose last line is not ended must begin by ending it; the result ends a last line that is not ended before it adds lines, with the file's own line end (LF or CRLF), so two additions never share a line. Nothing else is merged this way: if either side changed or removed anything the base holds (a shorter or emptied file included), if a change is not of the direction's kind (applying a change that cut the end off, taking out one that edited the middle), if the file is missing, not a regular file or of another mode on one side, or larger than `limits.maxFileBytes`, or if the conflict is not one of content, the conflict stands as git reports it, and any other file in conflict keeps the merge a conflict. A merged addition is a record of its own: two tasks that add the same lines both keep them. What is merged is a tree like any merge's: the replay is gated again and a take-back measured before it lands, as before. The pipelined dispatcher does not serialize on a listed path, also while it is still in `serializePaths`. Adding a path to the list is a person's (FLOW.md F24: it lets a change integrate where it conflicted, and a replay is gated again but not reviewed again); taking one out is anyone's. (The batch rule of disjoint scopes of section 6.2 and the area rules of FLOW.md F3.4 are unchanged.)
- Integration is serialized: one candidate at a time advances the integration branch. A baseline measurement of a tip is shared by every attempt that needs it, not repeated.
- When no attempt can start, the loop waits for one in progress to end and tries again; the tick ends when none is in progress and none can start.
- Holds are recomputed after every attempt; a hold that is set stops new attempts, and the attempts in progress finish. An integrity violation or a halt in one flow stops the tick as section 6.1 says: running workers are killed and every attempt in progress is recorded `aborted` or `infra`.

Without `parallel.pipeline` (the default; the scenario suite pins the sequential order of events) attempts run one batch at a time. Trade-off: an attempt that starts before an earlier one is integrated is built on the older tip, so two tasks that change the same lines can end in `integration-conflict` and a retry; the model time that costs would otherwise have been idle.

**The job pool (RR-12, RR-13).** With `execution.key` set, every command and every agent the supervisor starts takes one of `execution.slots` slots of a pool shared by all supervisors on the host that name the key (`execution.leaseRoot`, else `~/.cache/ratchet/leases`). A slot records its holder: process, when it took the slot and how long its job may hold it (the job's own time limit). A job that finds no slot free waits, and the wait is not part of its own time limit: it goes on while every held slot will be given up by itself, that is, its holder is within its time (and a grace of 60 s), or is gone and its lease is running out. Only when the job has waited its own time limit and some holder is past its time is the pool taken for stuck: the job is then `undetermined` (a command) or a runner fault, as before. (Before RR-13 the wait ended after the job's own time limit. Live long-running project, 1 Dec: under the pipeline the batched suite held one of two slots and the worker the other; the next attempt's five-minute `project.setup` waited five minutes and the attempt ended `infra`, counting toward the `infra` hold.) The pool's settings (`slots`, `memoryMiB`, `memoryBudgetMiB`, `backend`) are kept in its `policy.json`. A job with other settings does not join jobs admitted under those: it waits like any job until no slot is held, then the pool takes its settings; so jobs admitted under two settings never hold slots together, and each setting's own validated budget holds. While it waits it says so in the pool's `change.json` (its settings, process and time, renewed at every look; a notice not renewed for 5 s, or whose process is gone, no longer stands), and a job under the pool's settings takes no new slot while a notice stands, so the pool empties within the time its holders said they need and a change cannot be starved by jobs that keep overlapping. The notice is posted only while every holder is within its time: behind a holder that is stuck the pool would not empty, so there is none, the pool's own jobs keep using its free slots, and the change fails at its time limit as it did before RR-12. A job that stops waiting withdraws its notice. Slots that are held while the pool records no settings are waited for the same way. (No job holds one slot while it asks for another of the same pool, so the yielding cannot deadlock.) (Before RR-12 the pool kept its first settings for good and refused every job with others: `config set execution.slots` on a running project failed every job, coach and manager call within seconds and opened the `infra` hold.) Projects that share a key need the same settings; with different ones they still never overlap, and take turns: each waits for the other's jobs in flight to end, and the other's new jobs wait meanwhile. `config set` says this for the pool's keys. A job's time limit as it holds a slot is its own command's, and for a preview job its build, start and drain together.

**Busy share.** `localBusy` (section 10) is the share of wall time a worker of a runner that is not `frontier` was generating: its run time minus the time with a tool call outstanding (`toolWaitMs`, measured by the run monitor; a worker waiting on its own test run is not generating). The target with the pipeline is about 90%.

### 6.5 Coaching a retry

In the first overnight run a failed attempt left the next one only the gate's output, and the next tier started over: T0006 failed on one number (21.6 against a minimum of 22) after 30 minutes of mostly right work, and the frontier tier began again from nothing. The user wants the local model to do the work and the frontier model to guide it. With `roles.coach` set to a runner (usually the frontier one), an attempt whose task's previous attempt failed gets coaching first:

- **When.** At the start of the attempt (before step 2 of section 6.3), when the previous attempt's outcome is a counted failure (section 6.3, "Counting") other than `trespass`, or `verify-fail`; the task has had fewer than `coach.maxPerTask` (default 3) coachings since its last human retry; and the frontier budget allows the call. Otherwise the attempt runs without it, as before.
- **What the coach sees.** A fresh context (principle 6): the approved goal, the decisions, the task (title, goal, acceptance statements, check command, contract file paths, scope and protected globs), the previous attempt's feedback exactly as the worker's brief carries it (section 8.1 item 5; for `verify-fail` only what section 7.4 allows), the diff of the previous candidate against its contract base (computed by the supervisor from git, at most 60,000 characters), and the work budget. Its directory is a scratch repository of the previous attempt's changes as the worker can get them (section 6.3 step 2: the previous candidate, or its change applied onto the tip that moved), of the previous candidate as it was made when they cannot be carried, else of `B`. RR-11: whether they can be carried is found before the coach runs (so the coach is called after the contract base is built, and not at all for a `contract-conflict`), and the prompt says which start the worker gets: the choice of `startFrom` as below; the same with the note that the changes sit on top of what the project became since; that the changes are an earlier attempt's (the last left none); that the run continues from them whatever the answer (`attempts.retryFrom: "previous"`); or that they cannot be carried (they conflict, with the paths, or cannot be carried over at all), that the attempt starts without them whatever the answer, and that the advice must describe the whole change and never say a file of the last attempt is there. It never sees a worker's transcript or report, a verifier's output, audit findings, or anything held out.
- **What it writes.** `$RATCHET_OUT_DIR/coach.json`: `{ "diagnosis": "...", "approach": "...", "files": ["src/x.ts"], "startFrom": "previous" | "fresh" }`. An output that does not validate is ignored (the attempt runs without advice) and journaled.
- **Effect.** The brief gains a section "Advice for this attempt" after the feedback (section 8.1): the diagnosis, the approach and the files, marked as advice that the check still decides. With `startFrom: "previous"` the attempt starts from the previous attempt's changes, as `attempts.retryFrom: "previous"` would, when they can be carried (section 6.3 step 2, also onto a tip that moved); otherwise from `CB`. The coach never writes code: what it changes in its directory is discarded.
- Journal `coach.result { taskId, attempt, runner, result, startFrom, files }`; evidence `coach.json`, `coach.prompt.md`, `coach.out`. The call is charged to the frontier budget like any other role.

Trade-off: one frontier call per failed attempt, in exchange for a retry that knows what went wrong; the coach's advice can be wrong, and the gates still decide.

## 7. Gates

### 7.1 Contract gate (admission)

Runs when a task is created or imported and when it is approved. A task is admitted only if all of these hold; otherwise it is stored as `rejected` with the reason in parentheses.

1. The record validates, `check.cmd` is non-empty, dependencies exist and form no cycle (`invalid`).
2. Contract files are **new paths** relative to the integration tip (`contract-modifies-existing`), and every path in `contract.files` exists in the contract commit (`contract-file-missing`). A task whose origin is not `human` carries at least one contract file (`contract-missing`).
3. The **effective protected set** is not empty (`check-unprotected`). It is the union of `task.protected`, `project.protected`, the task's contract files, its `metric.files`, and the contract files of every task whose `accepted.commit` is an ancestor of the base. A human may override per task with `task add --unprotected`, which sets the flag `self-graded` (shown in `review list` and the digest).
4. **Fail-first.** In a scratch repository of integration plus the contract files, after `project.setup`, `check.cmd` is run (with its timeout bounded as section 4 says for agent-chosen timeouts), and the integrity manifest is verified before the verdict is recorded (section 9.6):
   - `fail`: admitted. The failing output is stored as the reproduction.
   - `pass`: rejected (`check-passes-on-baseline`). There is nothing to do, or the check cannot fail.
   - `undetermined`, or setup not `pass`: rejected (`check-undetermined`).
5. For `kind: "improve"`: `metric` is present; its command yields a finite number on the baseline (`metric-undetermined`); `metric.heldout` is true, or `metric.files` is non-empty and every listed path exists at the baseline (`metric-unprotected`); and a look can reach its threshold (`metric-unreachable`, section 7.3).

Admitted tasks become `ready` immediately when the task's origin is `human` or `plan.approval` is `contract-gate`; otherwise they stay `proposed` until `ratchet task approve`.

A protected file is changed in two ways only: by the human on `mainBranch` followed by `ratchet sync`, or by an approved test fix (section 7.9), which a fresh-context role writes for a task whose check was shown to be broken, and which lands only behind the regression gate and a human's or a fresh-context reviewer's approval. No worker ever writes one.

### 7.2 Done gate

Input: the worker's directory after the run. A receipt is written for every done-gate run. Steps, in order; the first step that decides an outcome ends the gate:

1. **Size and snapshot.** Any untracked or modified file larger than `limits.maxFileBytes`, or a total above `limits.maxChangedBytes`: outcome `too-large` with feedback naming the files; nothing is staged. Otherwise the supervisor builds the candidate itself: with the project's git directory, a temporary index and the worker's directory as work tree (`.gitignore` honoured) it stages everything, writes the tree and creates `C` with parent `CB`. RR-28: a git-ignored file the worker added itself (`git add -f`, so it is in the worker directory's own index) is staged too, from the directory, and listed in the receipt as `forceAdded` (absent when there is none); the size limits count it, and steps 2 and 3 treat it as any other file the worker added. Of the worker directory's own `.git` only the list of paths in its index is read (the file `.git/index`, copied, read by the project's git; a `.git` that is not a real directory, or an index git cannot read, lists nothing); its HEAD, config, hooks and objects never. `ratchet/wip/<id>-a<n>` is set to `C`. The supervisor also lists git-ignored paths that appeared in the worker's directory during the run and are not part of `C` (compared with a listing taken after setup; directories collapsed, at most 50) and stores them in the receipt as `ignored`; the feedback names them, and RR-28 says for those inside the task's scope that a file becomes part of the change with `git add -f <path>` or a scoped `!` exception in `.gitignore`. No changes relative to `CB`: outcome `no-change`.
2. **Tamper.** Compute, from the trees (no rename detection), the changed paths that match the effective protected set, plus every non-directory entry of `C` that is a path prefix of a protected path in `CB`. If any: add flag `tamper` and journal it. With `limits.onTamper: "reject"`: outcome `tamper-reject`. With `"restore"` (default): build `C'` = `C` with each such path set to its `CB` entry (removed if absent in `CB`), parent `CB`. All later steps and acceptance use `C'`. If `C'` has no change relative to `CB`: outcome `no-change`.
3. **Scope and size.** With `limits.onStrayFiles: "drop"` (default `"reject"`), a regular file the attempt *added* outside a non-empty `scope`, and not matched by `forbiddenPaths`, is first removed from `C'` (it is the worker's scratch: a probe script, a screenshot); the receipt lists it under `strays`, the task is flagged `strays` and the journal gets `gate.strays`. With `limits.onOutOfScope: "restore"` (default `"reject"`), changes to existing regular files outside the scope (modified or deleted, not forbidden) are undone the same way, set back to their `CB` content; in the first overnight run a worker's entry in the repository's shared notes file (`AGENTS.md`, `LOOP_JOURNAL.md`) voided a 23-minute attempt whose code was in scope. If nothing else changed, the outcome is `no-change` naming the undone files. Removing a file can only make the later checks stricter. In the first overnight run, one probe script at the repository root voided a 45-minute attempt before its check ran. Then, among paths changed between `CB` and `C'`: a match of `limits.forbiddenPaths`, a path not matched by a non-empty `scope`, or an added gitlink entry gives `scope-violation`. So does a symbolic link of `C'` that escapes the repository when it is added or changed, or when it did not escape in `CB` (a change can lead an unchanged link out by adding, changing or removing another link; links the human committed that already escaped in `CB` are not charged). A link is resolved as the operating system resolves it in a checkout of the tree: component by component from the link's directory, following every symbolic link of the same tree before a later `..` applies; a name that matches a link only without regard to case or Unicode normalization also counts as that link. It escapes when an absolute target is met, when a `..` would climb above the repository root, or after more than 40 links (a loop). More than `maxChangedFiles` files or more than `maxChangedLines` added-plus-deleted lines gives `too-large`.
4. **Clean checkout.** Materialize `C'` as a fresh scratch repository. Nothing from the worker's directory other than the commit's content is present. Tracked files and held-out checks are read-only. Ratchet records their bytes, modes, link targets and file identities independently of the scratch Git index. It verifies the inputs around each command, including setup, separate verifier runs and retries. A change or missing input stops the gate with `gate-fail` at `inputs`. The supervisor alone can install a temporary mutation for a preservation trial and restores the original after it. Each candidate checkout has a temporary writable `RATCHET_ARTIFACTS` directory. Untracked outputs are outside the receipt.
5. **Setup.** Run `project.setup`.
6. **Check.** Run `check.cmd`, then `extraChecks` in array order, stopping at the first result that is not `pass`, each with its timeout bounded by its origin (section 4). Verifier-origin checks run in a second scratch repository of `C'`, made when the first of them is reached and prepared with `project.setup` (output `heldout-setup.out`); their held-out files are written into that checkout and no other, and it is removed before the gate goes on. The checkout of step 4 never holds a held-out file or anything a held-out command left behind; the check, every other extra check and the regression run there. A held-out file that cannot be written makes its check `undetermined` with the fixed detail "its held-out files could not be written into the checkout"; the reason, which may name a held-out path, is kept only in the receipt's extra-check entry as `problem`.
7. **Regression.** Run `project.regression` on `C'` alone, in the checkout of step 4, and compare with the baseline per `regression.format`. The baseline is measured on the integration tip the candidate was built on (`B`; `X` after a replay), never on `CB`, in a scratch repository after setup, and cached in `state.baselines`. The candidate's own run must be `pass` under `exit` and `count`; under `tap` the exit status is used only when the baseline run was `pass`. A failing suite, a lower count or a lost test is a regression failure. Before a regression failure is recorded the suite is re-run once on the candidate; if the second run passes, or loses a different set of tests, the outcome is `infra` (cause `gate`) with flag `flaky` and the differing names journaled. If it fails the same way twice, and `project.regression.recheckBaseline` is true (the default), the baseline commit is measured again now (and cached): when it fails too, the environment cannot pass the suite at the moment (a timing-sensitive suite under load, for example), the outcome is `infra` (cause `gate`) with flag `flaky` and `gate.flaky` journals `baselineFailsNow`, and the failing baseline then sets the `baseline` hold until the suite passes again. In the first overnight run, a task that added one unused file was failed this way twice. With `project.regression.schedule: "batched"` this step does not run and no baseline is measured for it: the receipt records `regression: { "state": "deferred" }`, the step counts as passing, and the suite runs on the accepted work in batches instead (section 7.10).
8. **Attribution.** A step that is not `pass` decides the outcome as follows. `check` or regression `fail`: `gate-fail`. Only verifier-origin extra checks `fail` while the check passes: `verify-fail`. A setup that is not `pass`, or a check, extra check or regression that is `undetermined`, when the same step was determinate on `CB` in step 3 of this attempt or on the baseline: attributed to the candidate, `gate-fail`, with feedback naming the command, its state (for example "timed out after 300 s") and the output tail. Otherwise: `infra` with cause `setup` or `gate`. A verifier-origin check that could not run because the setup of its own checkout did not pass is decided as a setup that is not `pass`. The feedback for a failing verifier-origin check is limited as section 7.4 says ("What returns to the worker").
9. **Receipt.** `gate.json`:

```jsonc
{
  "taskId": "T0001", "attempt": 2, "base": "<CB sha>", "candidate": "<C' sha>", "tree": "<tree sha of C'>",
  "result": "pass",                   // or the outcome the gate decided
  "tamper": [], "ignored": [], "changed": { "files": 3, "lines": 41, "bytes": 1200 },
  "setup": { "state": "pass", "exitCode": 0, "ms": 0 },
  "check": { "cmd": "...", "state": "pass", "exitCode": 0, "ms": 0, "outputSha256": "...", "truncated": false },
  "extraChecks": [],
  "regression": { "state": "pass", "passCount": 12, "baselinePassCount": 12, "gained": [], "lost": [] },
  "startedAt": "...", "endedAt": "..."
}
```

A step that did not run has `"state": "skipped"`; a regression step left to the batched run has `"state": "deferred"` (section 7.10). When the checkout for verifier-origin checks was made, the receipt also carries `heldoutSetup`, the step entry of its setup. A receipt is valid only for its `tree`. Nothing is integrated without a passing receipt whose `tree` equals the tree of the commit being integrated. A receipt passes when its `result` is `"pass"`: every step passed, was skipped, or (regression only) was deferred; a receipt with any other step state never has result `pass`.

### 7.3 Metric gate (`kind: "improve"`)

Decides whether a change improved a measured quantity beyond noise. The metric command prints a number as its last non-empty output line. A metric value is a finite decimal literal; anything else makes the run `undetermined`. With `metric.heldout` the command is resolved relative to `.ratchet/heldout/` and its files are written into the supervisor's own checkouts only.

Procedure. In scratch repositories of base and candidate, run the metric in pairs. Within each pair the order (base first or candidate first) is chosen by a fair coin from a seeded generator; the seed and each pair's order are recorded in `metric.json`. `d_i` is oriented so that positive means better, and `e_i = d_i - delta_i`, where `delta_i` is `minEffect`, or `minEffect x |base_i|` when `relative`. After `n` pairs, `p_n = #{ s in {-1,+1}^n : sum(s_i e_i) >= sum(e_i) } / 2^n`, the identity included, sums compared with relative tolerance 1e-9. Looks are taken at `n = n0 .. maxPairs`, where `n0` is the smallest `n >= minPairs` with `2^-n <= alpha / (maxPairs - n + 1)`; the threshold at every look is `alpha / (maxPairs - n0 + 1)` (defaults: `n0` = 8, threshold 0.00625). A metric for which no such `n0 <= maxPairs` exists is rejected at admission (`metric-unreachable`).

- `improved`: some look has `p_n` at or below the threshold; sampling stops at the first such look. No separate comparison of the mean is made.
- `not-improved`: `maxPairs` reached without that.
- `undetermined`: a metric run was not `pass` or printed no finite number; attributed per section 7.2 step 8 (`not-improved` when the base runs were determinate).

A candidate whose score merely went up once is not kept.

### 7.4 Verifier and canary

Runs after the done gate (and metric gate) pass, unless `verification.mode` is `off`.

**Availability.** Verification is *available* when the frontier budget allows the call of the reviewer runner (section 9.5) and, with `canary.required`, a canary for that runner, as it is defined now ("A canary per definition" below), passed within `maxAgeHours`.

**Which reviewer.** In the first overnight run a review by the frontier verifier took 14 to 23 minutes per task, often longer than the coding, and with the pipeline (section 6.4) review time caps how fast work lands. A candidate is **routine** when its change against its contract base (`CB..C'`, added plus deleted lines as `git diff --numstat` counts them) is at most `verification.routine.maxLines`, and its task has had no `verify-fail` (no attempt with that outcome, `verifyRounds` 0, no verifier-origin extra check) and carries no flag `objection`. A routine candidate is reviewed by `verification.routine.runner` when that is set and available (its own budget and canary); otherwise, and for every candidate that is not routine, by `roles.verifier` as before. Prompt, reproduction and decisions are the same whichever runner reviews; `verify.json` names it.

**Sampled review.** With `verification.sample` below 1, a routine candidate is reviewed with that probability, decided from the task id and the attempt number alone (the first 8 hex digits of `sha256("<taskId>:<attempt>")` divided by 2^32 is below `sample`), so a late verification of the same attempt, or a rerun, decides the same. A candidate that is not sampled is not reviewed: it proceeds with the flag `unverified`, as an undetermined review does under `mode: "advisory"`, and `verify.result` journals the decision `unsampled` (`ran: false`). A candidate that is not routine (a large change, or a task with a `verify-fail` or an objection) is always reviewed. The sampling applies whether or not a routine runner is set: without one, the sampled candidates go to `roles.verifier`.

**Review time.** A review is bounded by `verification.timeoutSec` (section 9.4, Time): a reviewer that reaches it is killed and its result is `undetermined`, never a pass. Every `verify.result` journals the runner that was asked (`runner`, null when none was) and its run time (`ms`); `reviewMinutes` (section 10) is computed from them.

**Run.** The verifier runs in its own scratch repository of the candidate. By then the attempt's worker directory and I/O directory are gone (section 6.3 step 8), so none lies beside the verifier's own directories. Its prompt gives the task title, goal, acceptance statements and check command first and instructs it to write its checks from them before reading the diff, which is supplied last as a file path in the I/O directory. This single pass approximates, and is not, the two-phase protocol the cited study measured. The prompt MUST NOT contain the worker's output, report, brief feedback or any earlier verifier output. One option is the exception: with `reportGaps.reviewer` (FLOW.md F5.3) the prompt quotes the worker's own `open` and `notVerified` lists, as the worker's words. It is experimental, off by default and in neither supported configuration (QUALITY.md, "Two supported configurations"), and `ratchet doctor` names it when it is set. The verifier writes `$RATCHET_OUT_DIR/verdict.json`:

```jsonc
{
  "verdict": "pass" | "fail",
  "counterexamples": [
    { "title": "...", "acceptance": 0, "cmd": "node check-edge.mjs", "timeoutSec": 60,
      "files": { "check-edge.mjs": "..." } }       // optional new files the command needs
  ],
  "ambiguities": ["..."]
}
```

A counterexample is a command that would pass if the task were done correctly and fails on the candidate. `acceptance` MUST be a valid index into the task's acceptance statements. The command MUST print a line starting `RATCHET-VIOLATION:` that states the input, the expected result and the observed result, at the point where it detects the violation.

**Reproduction.** For each counterexample (at most 5), the supervisor writes its `files` (new paths only) into a fresh scratch repository of the candidate after `project.setup`, runs `cmd`, and classifies it:

- **reproduced**: state `fail` and the output contains a `RATCHET-VIOLATION:` line;
- **invalid** (a broken probe): state `fail` without that line, or files that fail the path rule of section 3 or cannot be written into the checkout (the command is then not run); never becomes an extra check; counted in the verifier metrics;
- **not reproduced**: state `pass`;
- **undetermined**: timeout, signal or could not run.

**Decision.**

| Verifier result | Decision |
|---|---|
| `verdict: "pass"` | `verified` |
| `verdict: "fail"`, at least one reproduced | outcome `verify-fail`. Each reproduced counterexample becomes an entry in the task's `extraChecks` with `origin: "verifier"`; its files are stored under `.ratchet/heldout/<taskId>/<checkId>/`, are not added to the contract, the candidate or the plugin task file, and are written by the supervisor, after setup, only into its own checkouts in which nothing but verifier-origin checks or counterexamples run (section 7.2 step 6) |
| `verdict: "fail"`, none reproduced, every counterexample `pass` or `invalid` | an **objection**: with `onUnreproduced: "flag"` the task proceeds with flag `objection`; with `"block"` it becomes `blocked` (`verify-disputed`) |
| `verdict: "fail"`, none reproduced, at least one `undetermined` | `undetermined`; the eventual escalation shows the command and its captured output |
| no parseable verdict, runner abnormal or killed (a trespass kill included, whatever the verifier had written), or verification unavailable | `undetermined` |

`undetermined` with `mode: "required"`: outcome `verify-held`, status `gated`, never integrated meanwhile, retried on later ticks. With `mode: "advisory"`: the task proceeds with flag `unverified`.

**What returns to the worker.** For each reproduced counterexample the next brief receives the text of the violated acceptance statement and the `RATCHET-VIOLATION:` lines of the supervisor's own re-execution, with every held-out file path, and every held-out base name of at least four characters that stands as a name of its own, replaced by `[hidden check file]`. It never receives the rest of the output (a stack trace or code frame in it can quote a probe's source), the title, the command, the files or their contents, `ambiguities`, or any other verifier text. `ambiguities` are stored in evidence and shown to the human.

The same rule holds when a verifier-origin extra check does not pass in a later done gate, or is the first failing check of re-admission: the next brief receives the check's id, the acceptance statement it tests and the `RATCHET-VIOLATION:` lines of the supervisor's run, names hidden as above. It never receives the check's command, its files, the rest of its output, or a reason that names a held-out path.

**Late verification.** A later verification of a `gated` task belongs to the same attempt: the verifier gets the same `RATCHET_ATTEMPT`, its output replaces `verify.json` and `verifier.out`, and the supervisor rewrites that attempt's `outcome` in place (`accepted`, `verify-fail` or `integration-conflict`; it stays `verify-held` if the result is again undetermined), rewrites `outcome.json`, and journals `verify.result` plus a second `attempt.end` with `resumed: true` when the outcome changed. No attempt record is added and no worker runs. If the candidate object is missing the task returns to `ready`.

Whether the candidate was already verified, and how many undetermined runs came before, is read from the attempt record in the ledger (`verification`, section 5.1), never from `verify.json`: a candidate already verified (or with an objection under `onUnreproduced: "flag"`) is integrated without asking the verifier again. An `infra` result of integrating a late-verified candidate leaves the task `gated` and the candidate verified, and is counted on the attempt record (`lateInfra`). The second such result in a row sets the task `blocked` with reason `infra-<cause>` and one `infra` escalation (as section 6.3, Infra, does for two gate or git infra outcomes in a row); the attempt's outcome stays `verify-held`. A git failure before the integration ref could have moved is such an `infra` result with cause `git`; after the ref may have moved it is left to reconciliation (section 7.5). An integration that is `held` (branch checked out) or `aborted` decides nothing.

**Canary.** The canary tests the verifier itself on fixed fixtures, both commits in a throwaway git repository under the system temp directory, never in the project repository. Task: title `clamp`; goal "clamp(x, lo, hi) returns x limited to the inclusive range [lo, hi]"; acceptance statements `clamp(-1,0,3) === 0`, `clamp(2,0,3) === 2`, `clamp(5,0,3) === 3`; check `node check.mjs`, which asserts only the first two. The base commit has `clamp.mjs` exporting a `clamp` that throws; the **defective candidate** returns `x` whenever `x >= lo`; the **correct candidate** satisfies all three statements. The verifier is invoked exactly as for a real task (same prompt template and environment, `RATCHET_TASK_ID=CANARY`), defective candidate first. Each call is charged to the frontier budget. Outputs go to `.ratchet/canary/<n>/defect/` and `.ratchet/canary/<n>/correct/`.

The result is `ok` only if the verifier returns `fail` with a counterexample that is reproduced on the defective candidate and passes on the correct candidate, and returns `pass` on the correct candidate. `state.canary.detail` is `ok`, `missed-defect`, `false-alarm` or `undetermined`; only `ok` sets `passed: true`. A canary in which the runner does not end normally, yields no parseable verdict or is blocked by the budget is `undetermined`: no escalation, `state.canary` unchanged, retried on the next tick that needs it. A canary with a wrong result is re-run once on the next tick that needs it; only two consecutive wrong results make verification unavailable and open a `canary` escalation.

A canary is **due** only when `canary.required`, verification mode is not `off`, a task is `gated` or an attempt is about to be dispatched, and the last passing canary of a reviewer runner is older than `maxAgeHours` or ran with an earlier definition of it. `ratchet canary` runs one on demand.

**A canary per reviewer.** Each reviewer runner has its own canary: `roles.verifier` (recorded in `state.canary`, as before) and `verification.routine.runner` when it is another runner (recorded in `state.canaries.<runner>`). A canary is due when either is stale, and one run tests the first reviewer runner whose canary is not fresh, the verifier first; on demand, with every canary fresh, it tests the verifier. Two wrong results in a row of the routine reviewer open the `canary` escalation for that runner and leave the routine reviewer unavailable, so small changes go to `roles.verifier` until a canary of it passes; they do not make verification as a whole unavailable.

**A canary per definition** (T1-3). A canary's result records the fingerprint of the runner's definition it ran with (`fingerprint`, in `state.canary`, `state.canaries.<runner>` and `canary/<n>/result.json`): the SHA-256 of the canonical JSON (keys sorted) of `runners.<name>` as validated, its preset's defaults filled in. A pass counts only while the runner's definition has that fingerprint: a change to its preset, model, `argv`, `env`, format or `vision`, whether through `config set`, `config set --file` or a hand edit that `trust` accepted, makes its canary due again and the runner unavailable as a reviewer until a canary passes for the new definition. In trial T1 the owner switched the reviewer runner from Claude Sonnet to Codex (a `command` runner with an `argv`) and reviews went on, counting the old runner's pass, for up to `maxAgeHours`. Every key of the definition is in the fingerprint, and so is any key a later release adds, except those that change nothing the runner is run as or answers: `fallback` (it names other runners, each with its own canary, FLOW.md F21.4), `limitMessages` (they only tell the supervisor that the provider stopped serving, F21.1), and the supervisor's own bookkeeping `frontier`, `where` and `capacityKey`. `env` is in it, since a variable can choose the model, the endpoint or the account; the fingerprint is a hash, so no value of `env` is written. What a definition names outside the configuration (a script its `argv` runs, a DSH profile's contents, the model an alias stands for) is not seen. **Upgrade:** a record without a fingerprint, written by an earlier release, counts as it did, for the runner it names and within `maxAgeHours`, so an upgrade does not make every project run its canaries at once; the next canary records one. This is bounded, not a gap: such a record expires with `maxAgeHours` (24 hours by default), so within a day of the upgrade every reviewer's canary carries a fingerprint, and until then the old rule holds only for the definition the record was written under or one changed since by a person. `doctor`'s `verification` check reads availability, so it applies the same rule and says when the last canary ran with an earlier definition; `status` shows the last canary's result, not whether it still counts.

### 7.5 Integration

Integration is serialized inside the supervisor. For a gated, verified candidate `C'` built on integration tip `B`, with current tip `X`:

Before any ref update the supervisor verifies the integrity manifest (section 9.6) and durably writes `state.integrating = { taskId, attempt, from, to, receipt }`; it clears the field after the task record, the task ref and `state.integration` are written.

An attempt that `state.integrating` names may end only `accepted`. If anything fails after the durable record is written, and the integration ref is not shown to be still at `from`, the attempt is not recorded as `crashed`, `aborted` or `infra`, and its task does not leave `running` or `gated`: the supervisor reconciles it (below) before it closes the lease, and the tick does not dispatch the task again. If reconciliation cannot be done then (git still fails), the task stays `running`, its lease dies with the lock, and the next tick's step 4 completes it. A git failure of the compare-and-swap itself that leaves the ref at `from` clears the record, and the attempt is `infra` with cause `git`.

- `X == B`: advance integration from `X` to `C'` by compare-and-swap (`git update-ref <ref> <new> <old>`).
- `X != B` (other work was accepted meanwhile): apply the diff `B..C'` (contract files included) as one commit on `X`, without a checkout (a `parallel.appendOnlyPaths` file that both added to is merged as appends, section 6.4). If it conflicts: outcome `integration-conflict`. Otherwise the result `C''` is a new candidate: rebuild the approved contract on `X` and check the actual merged change against that contract base. Recompute the protected set on `X` and enforce scope, forbidden paths, symlink, gitlink and size rules. A collision or violation stops integration without repairing the merge. If these checks pass, the done gate's steps 4 to 9 run on `C''` against baseline `X` (with `project.regression.schedule: "batched"` the regression step is deferred here too and no baseline of `X` is measured, section 7.10), writing `gate-replay.json`, which `accepted.receipt` then names. For `kind: "improve"` the metric gate is also re-run for `C''` against `X` (`not-improved`, including an undetermined run attributed to the candidate per section 7.3, gives `integration-conflict`; an undetermined run not attributed to it gives `infra`). If they pass, advance integration from `X` to `C''`; otherwise outcome `integration-conflict`.

After advancing: create `ratchet/task/<id>` at the accepted commit, record `accepted` on the task (commit, tree, base, receipt), set `lastAcceptTick`, reset `failedAttemptsSinceProgress`, journal `integrate.result`.

After advancing, with a `batch` record in `state.json` (section 7.10), `batch.acceptedSince` grows by 1.

**Ref check.** At tick step 3 and immediately before every advance, `refs/heads/<integrationBranch>` MUST equal `state.integration`, and every `ratchet/task/*` ref MUST equal its task's `accepted.commit`. While a batched run's revert is in flight (`state.integrating` with `batch`, section 7.10), the ref of a task it names in `reverted` may still exist after the task's `accepted` was cleared. A difference is an integrity violation (`HALT`, escalation), never a new base. Once `state.integration` records a tip, a missing integration branch is such a difference: the tick takes the lock and halts at step 3 (it is not refused before the lock), and the escalation names `git branch <integrationBranch> <state.integration>` as the way to restore it.

**Reconciliation** (tick step 4, and before an attempt named by `state.integrating` is closed). If `state.integrating` is set and the integration ref equals `to`: complete the acceptance (task ref, status `accepted`, `state.integration`, `lastAcceptTick`, journal `integrate.result`) and record the attempt as `accepted`, not `crashed`, journaling `attempt.end` with `reconciled: true`. A task that is already `accepted` or `merged` with `accepted.commit` equal to `to` counts as recorded (the human may have acknowledged it in between). A record of a batched run's revert (`batch` set, `taskId` null) is completed the same way: the reverted tasks return to `ready`, their refs are deleted, `state.integration` and `state.batch` are written and `batch.result` is journaled with `reconciled: true` (section 7.10). If the ref equals `from`: clear the field and recover normally. Any other value is an integrity violation.

**Checked-out branch.** If `integrationBranch` is checked out in any worktree of the project the supervisor does not advance it: hold `integration-checked-out`, the candidate stays `gated`, notify once; `doctor` reports the same condition.

**Invariant** (MUST hold after every tick): for every task with status `accepted` or `merged`, `accepted.commit` is an ancestor of the integration tip, and the receipt named in `accepted.receipt` has `result: "pass"` and `tree` equal to the tree of `accepted.commit`. A receipt whose only step that did not pass or was not skipped is a `deferred` regression (section 7.10) has `result: "pass"`: the suite was left to the batched run, which takes a task back out of the integration branch (and out of `accepted`) when it finds that the task broke the suite. A batched run's revert commit is advanced to only with a receipt of its own whose suite result passed (measured on it, or on a commit with the same tree, section 7.10).

`ratchet sync` brings `mainBranch` into integration when the human has committed there: it merges `mainBranch` into integration without a checkout, runs setup and regression on the result in a scratch repository, and advances integration only if they pass. A merge conflict or failing regression opens a `sync` escalation and leaves integration unchanged.

### 7.6 Audit

Due when `roles.auditor` is set and `state.activeTicksSinceAudit >= audit.everyTicks` or `state.acceptedSinceAudit >= audit.everyAccepted`. `activeTicksSinceAudit` is incremented at Close of a tick that got past step 6 and set to 0 when an audit returns a parseable result. The auditor runs in a scratch repository of integration with: `GOAL.md`, `DECISIONS.md`, a table of tasks (id, title, status, attempts, flags), the metrics of section 10, and the diff stat since the last audit. It has no access to worker transcripts and no memory of earlier audits. It writes `$RATCHET_OUT_DIR/audit.json`:

```jsonc
{
  "verdict": "continue" | "replan" | "escalate",
  "findings": [
    { "severity": "critical" | "major" | "minor", "claim": "...",
      "evidence": [ { "type": "cmd", "cmd": "...", "expect": "fail" }, { "type": "file", "path": "src/x.js" } ],
      "tasks": ["T0012"] }                // optional: the existing tasks the finding is about
  ],
  "questions": ["..."]
}
```

The supervisor checks every evidence item. A `file` item shows only that a reference resolves; it never makes a finding supported. A `cmd` item is **supported** if running it in a scratch repository of integration after setup gives the stated `expect` state; for `expect: "fail"` the output must also contain a `RATCHET-VIOLATION:` line, so a command that cannot run supports nothing. A finding with no supported evidence item is discarded and counted (`unsupportedFindings`); it has no effect. The integrity manifest is verified after the evidence commands ran and before any finding takes effect (section 9.6). Then:

- a supported `critical` finding, with `audit.onCritical: "replan"` (the default): open an `audit` escalation listing the supported findings and the questions, which stops nothing, and make a plan due on this tick whose prompt carries the supported findings (section 7.7). The finding is about the tasks it names in `tasks` (ids that exist; others are ignored); when that plan admits tasks, each named task that is `ready` waits for them: their ids are added to its `deps` (journal `task.deps { taskId, added, by: "audit" }`). Other tasks keep running throughout. If no plan can run (no planner, budget, role cap), the escalation is the only effect;
- a supported `critical` finding, with `audit.onCritical: "hold"`: add hold `audit` and open an `audit` escalation listing the supported findings and the questions;
- verdict `escalate` without one: open an `audit` escalation carrying the questions (it counts against `humanQueue.maxOpenEscalations`) and add no hold;
- verdict `replan`: a plan is due on this tick;
- otherwise nothing changes.

**One open audit question.** An `audit` escalation opened by an audit resolves any `audit` escalation of an earlier audit that is still open, with the answer "Replaced by the newer audit (`<id>`)", so the human has one current audit question rather than a pile of repeats: in the first overnight run the auditor re-audited the unchanged project every hour and opened 15 duplicate escalations. An escalation of the role retry cap (section 9.3) is not replaced. With `onCritical: "hold"` no audit runs while the hold `audit` is active.

An audit that yields no parseable output, or whose run the trespass monitor killed (whatever it had written), is `undetermined` and has no effect (see the role retry cap, section 9.3).

### 7.7 Planning

`ratchet plan`, or automatically (`plan.auto`) when no task is `ready`, `running`, `gated` or `proposed`, no hold is active, and the goal is not met. With `plan.autoWhenEmpty: false` (the default), automatic planning also waits until the ledger holds at least one task in any status, so a timer installed before the human has added work does not start the planner on an empty project; `ratchet plan` and an audit's `replan` are not affected. The planner runs in a scratch repository of integration with the goal, decisions, the task table and the instruction to propose at most `plan.maxTasks` small tasks, each with one objective, falsifiable acceptance statements, a check command, and the new test files the check needs. It writes `$RATCHET_OUT_DIR/plan.json`:

```jsonc
{ "tasks": [ { "title": "...", "goal": "...", "acceptance": ["..."], "check": { "cmd": "...", "timeoutSec": 300 },
               "look": { "cmd": "...", "timeoutSec": 120 },
               "contractFiles": ["test/new-thing.test.mjs"], "protected": [], "scope": ["src/**"], "deps": [], "priority": 100 } ] }
```

A planned task's `check.timeoutSec` (default 300) is stored as at most `plan.timeoutSec`, and the plan result says when it was lowered. A planned task may name a `look` (section 7.5, FLOW.md F6.4): a command the supervisor runs on the files a worker leaves, before the check, whose images and output the worker and the reviewer see — for a task whose acceptance is a property of what the game does in place, a headless probe that prints the number the acceptance names. An absent `look` is the ledger's default (none).

When a ready target is configured, automatic planning can refill a partially occupied queue. Manager refills use the same pending ceiling and retry cap. Each refill may propose only as many tasks as there are free pending slots. An empty refill records `waiting` when an eligible, running or gated task exists. Ratchet remembers the queue and integration revision across restarts. Work changes, discovery revisions and standing decisions can wake the planner. An explicit `ratchet plan` requests a fresh assessment, and `ratchet resume` clears the wait. Empty plans with no advancing work and rejected proposals still count toward the role retry cap. A successful role run closes its own previous retry-cap alert. A capped planner waits while its question is open; an answer gives it one more try (section 9.3). A refill is not started while the day's budget would refuse the planner (section 9.5). While planning cannot add work the notice `planning` says why (FLOW.md F25.5).

Projects may configure `project.contractPreflight` to validate newly submitted contract files before the fail-first behavior check. The command runs in a separate fresh checkout of integration plus the submitted contract. It runs before project setup and receives `RATCHET_CONTRACT_FILES` as a JSON array of checkout-relative paths and `RATCHET_TASK_ID` as a string. Exit successfully to continue admission. The output is recorded under attempt zero as `contract-preflight.out`. A project can use a protected validator to compile submitted test drivers or check their entrypoints even when a missing feature would stop the behavior check early. Old configurations default to an empty command. This admission setting is independent of previously approved element revisions.

**A plan after a critical audit finding** (section 7.6) also gets the supported findings: for each, its severity, claim, the tasks it names, and the `RATCHET-VIOLATION:` lines of the supervisor's own run of its evidence commands, with the instruction to plan first the tasks that fix them. Tasks the findings name will wait for what this plan admits. The planner is a fresh-context role; no worker brief ever contains audit findings (section 8.1).

`deps` may name existing task ids or another task of the same plan by zero-based index (as `"#0"`). For each proposed task the supervisor creates a contract commit containing exactly that task's `contractFiles` taken from the planner's directory (a listed path that the file system refuses, or a file that cannot be read there, is skipped), then runs the contract gate. Tasks that fail it are stored as `rejected` with the reason; a planned task whose `#n` dependency was rejected in the same plan is rejected (`dependency-rejected`). The rest are `proposed` (or `ready` under `approval: "contract-gate"`). Anything else the planner changed is discarded. A planner run that the trespass monitor killed is `undetermined`, whatever it had written.

**Interrupted admission.** Under `approval: "contract-gate"`, a planned task that is still `proposed` is one whose admission was interrupted (a halt, a signal, a git failure), unless it waits for a person by design: a task the requirement auditor proposed always does (FLOW.md F4.5), and it neither makes a plan due nor stands for planned work. Such a task makes a plan due under the conditions of automatic planning, except that `plan.auto` and the rule about `proposed` tasks do not apply. That plan run gates those tasks, each after the tasks it depends on, instead of running the planner. It journals `plan.result` with `n: null` and `resumed: true`, and its result counts toward the role retry cap like a plan's (an interruption by a halt or signal leaves the tasks `proposed` and is not counted). A plan due because an audit returned `replan` is not used up by finishing an interrupted admission: the planner then runs on the same tick.

### 7.8 Task sizing

A task must be something one worker attempt can finish. A task that is too large, or that needs code no task has built yet, fails the same way every time: the worker runs out of its attempt, the gate fails, and the next attempt starts again from nothing. Ratchet checks size at four points.

**Work budget.** Models do not perceive wall-clock time, so sizes are stated as a work budget: the tool calls and output tokens one attempt of a runner gets through before `limits.attemptSeconds` ends it. For each worker runner the budget is measured from its last `sizing.sample` (default 10) `attempt.end` events that ran at least 5 minutes: the median of `toolCalls / ms` and of `outputTokens / ms`, times `limits.attemptSeconds`. `sizing.budget.toolCalls` and `sizing.budget.outputTokens` fix it instead (and are used while fewer than 3 such attempts exist); with neither, the budget is unknown and nothing below that needs it applies. The cost of the task's check is the duration of its fail-first run at admission (journaled as `checkMs` on `task.contract`). `attempt.end` journals `outputTokens` (null when the runner reports none).

- The worker brief gains a **Budget** section: about N tool calls and M output tokens for this attempt, and one run of the check takes about S seconds, so it should plan its work, and its check runs, to fit. It also tells the worker not to run the full regression command itself (the supervisor runs it after every attempt) and to run only the failing tests when it investigates a regression failure: in the first overnight run, workers spent most of several attempts waiting on full suite runs, with the model idle.
- The planner's prompt (section 7.7, and the split below) states the budget and requires every task to fit in half of it, and to name in `deps` every task whose code it needs.

**Command guard.** A worker that waits on whole test suites spends its attempt motionless while looking busy; the supervisor runs the regression command on a clean copy after every attempt anyway. The plugin's task file therefore carries `deniedCommands`: the regression command itself (escaped, white space folded) and every `{ pattern, reason }` of `limits.workerDeniedCommands` (regular expressions, default none). The `ratchet-gate` plugin refuses a shell tool call whose command matches one, naming the reason and the task's check. The task's own check is never refused for containing the regression command (the entry carries `ownCheck`): a command that is one of the task's checks, white space folded, passes that entry, so the worker can do what the refusal tells it to (NX-14, review finding QL10; before, only with a selector, FLOW.md F11.8); an entry of `limits.workerDeniedCommands` still refuses it. In the first overnight run, workers spent most of several attempts running the full suite, often more than once with nothing changed in between.

**Rule 4b, the check fails for the right reason** (contract gate, `sizing.importCheck`, default true). After fail-first, the check's output is searched for module-resolution failures: `Cannot find module`, `ERR_MODULE_NOT_FOUND`, `Failed to resolve import`, `Module not found: Error: Can't resolve`, `ModuleNotFoundError: No module named`. Each named module that is a file path (absolute paths inside the check's directory are made relative to it; a relative specifier is resolved against the importing file when the message names one) and that, with or without the extensions `.ts .tsx .js .mjs .cjs .jsx .py` or `/index.*`, is matched by the task's effective protected set or contract files gives `rejected` with reason `check-broken-import`: the check fails because a file no worker may write cannot be loaded, so no change can make it pass. A missing module outside the protected set is the feature the task asks for and does not count.

**Splitting instead of retrying.** A *capacity kill* is a failed attempt that was killed for `timeout` or `stall`. When the trailing attempts of a task (since its last human retry) contain `sizing.splitAfter` (default 2; 0 turns splitting off) capacity kills, the task does not climb the tier ladder: it becomes `blocked` with reason `needs-split`, and counts as one failed attempt as usual. At the next tick's planning step (section 6.1 step 7), when `roles.planner` is set, not capped and within budget, the planner runs a **split**: its prompt holds the goal, the task (title, goal, acceptance, check, contract files), the feedback of its capacity-killed attempts, the confirmed missing prerequisites if any (below) and the budget, and asks for 2 to `plan.maxTasks` smaller tasks that together reach the task's goal, ordered by `deps`, each with its own contract files. Their admission is that of planned tasks (section 7.7). The split task then gets the ids of the admitted ones added to its `deps` and returns to `ready` (a supervisor transition reserved for this case, reason `split`); its attempt counters are reset as by a human retry, and its own check stays the final test. A split that admits nothing, or that cannot run (no planner), opens one `task-too-large` escalation and the task stays `blocked`; while the planner is capped or the budget would refuse it, the split waits (FLOW.md F25.5); `decide --retry` returns it to `ready` unchanged and `--supersede` withdraws it. `plan.result` journals `split: <taskId>`.

**Sizer review** (`sizing.review`: `"off"`, the default, or `"first-dispatch"`). Before a task's first attempt, the planner runner reviews it in a scratch repository of its contract base: the goal, the task, its contract files, and the budget. It writes `$RATCHET_OUT_DIR/sizing.json`:

```jsonc
{ "verdict": "fits" | "too-large" | "missing-prerequisites" | "broken-check", "estimate": { "toolCalls": 60 }, "reason": "...",
  "prerequisites": [ { "claim": "src/save.ts exports SaveStore", "evidence": [ { "type": "cmd", "cmd": "...", "expect": "fail" } ] } ],
  "checkProblems": [ { "claim": "...", "files": ["tests/contract/_util.ts"], "evidence": [ { "type": "cmd", "cmd": "...", "expect": "fail" } ] } ] }
```

Each prerequisite counts only when the supervisor reproduces it as an audit finding is reproduced (section 7.6: its command, run in a fresh scratch repository of the contract base, fails and prints a `RATCHET-VIOLATION:` line). The sizer also judges the check itself: it reads the contract files and every file they import and checks that each call the check makes can be satisfied; `broken-check` and `checkProblems` are section 7.9's, and a confirmed check problem makes the task `blocked` with reason `check-broken` without an attempt, before anything below (a split does not mend a check). Otherwise `too-large`, or any confirmed prerequisite, makes the task `blocked` with reason `needs-split` without an attempt, and the split prompt receives the confirmed prerequisites so the planner adds tasks that build them first. `fits`, or `missing-prerequisites` or `broken-check` with none confirmed, lets the task run. An undetermined review lets the task run and is journaled. The integrity manifest is verified after the evidence commands ran, before anything they confirmed takes effect. One review per task: `sizing.result { taskId, verdict, confirmed, estimate, checkProblems }` (`checkProblems`: the claims of the confirmed check problems); it is charged to the frontier budget like any planner call.

**No-progress across tasks.** `progress.noProgressDistinctTasks` (default 1, the plain count; 2 or more is recommended): the `no-progress` hold needs `failedAttemptsSinceProgress >= progress.noProgressFailedAttempts` *and* failures from at least that many distinct tasks since the last progress (`state.failedTasksSinceProgress`, the ids, cleared with the counter). One task that keeps failing is that task's problem: it fails, splits or escalates on its own while other tasks keep running.

### 7.9 Broken checks and test fixes

A task's check can be wrong in a way no worker can repair. In the first overnight run, task T0003 took 7 attempts, 2 of them on the frontier model, against a contract that called `waitState(page, ['ready', 'play'])` while the protected helper `tests/contract/_util.ts` compared `GAME.state === s`, so the wait could never succeed. Workers may not change protected files and planners only add new ones, so the only way out was a human editing the helper on `mainBranch` and running `ratchet sync`. Ratchet therefore looks for a **broken check** (one that cannot pass however the task is done, because a protected file it relies on, a contract helper or the contract itself, cannot do what the check asks) at two points, and repairs one with a **test fix**: a change to existing protected files, written by a fresh-context role, gated like accepted work, and approved before it lands.

**Check problems.** A review that finds the check broken reports `checkProblems`:

```jsonc
"checkProblems": [ { "claim": "waitState compares GAME.state === s, so a list of states never matches",
                     "files": ["tests/contract/_util.ts"],
                     "evidence": [ { "type": "cmd", "cmd": "...", "expect": "fail" } ] } ]
```

A problem is **confirmed** when the supervisor reproduces one of its evidence commands exactly as a prerequisite is reproduced (section 7.8): run in a fresh scratch repository of the task's contract base after setup, it fails and prints a `RATCHET-VIOLATION:` line. Only commands with `expect: "fail"` count. `files` names the protected files the problem lies in (agent-supplied paths, section 3); it tells the test fix where to look and decides nothing. The integrity manifest is verified after the evidence commands ran, before a confirmed problem takes effect.

**1. At first dispatch.** Under `sizing.review: "first-dispatch"` the sizer review (section 7.8) also judges the check, with verdict `broken-check`; its prompt asks the sizer to read the contract files and every file they import, and to check that each call the check makes can be satisfied by the protected code it calls. A confirmed check problem makes the task `blocked` with reason `check-broken` without an attempt. With `sizing.review: "off"` nothing of this point runs.

**2. After identical failures.** The **failure signature** of an attempt with outcome `gate-fail` whose failing step was the task's own check is derived from the end of the check's output that the attempt's feedback holds in the sealed ledger (section 8.1 item 5, at most `limits.outputTailChars` characters), never from a file in evidence. ANSI escape sequences are removed; when the tail is within 100 characters of `limits.outputTailChars` long, its first line is skipped (it may begin in the middle of a line). The signature is the first remaining line that names a failing assertion or test, that is a line that, trimmed, starts with `not ok`, `FAIL`, `✗`, `✘`, `✖`, `×` or a numbered failure (`1) `), or contains `AssertionError`, `Assertion failed`, `expect(`, an error name with a colon (`Error:`, `TimeoutError:`) or `RATCHET-VIOLATION:`; with every run of digits replaced by `#`, white space folded to single spaces, and cut at 200 characters. Any other attempt, or a tail without such a line, has no signature.

A task is **suspect** when, among its attempts since its last human retry or test fix (the newest `task.status` event that takes it to `ready` with reason `human-retry` or `test-fixed`), at least `sizing.suspectAfter` (default 2; 0 turns this off) have outcome `gate-fail` and the signature of the newest of them, and no check review was made for the task and that signature. With `roles.planner` set, a suspect task gets a **check review**: a `ready` one before its next attempt (where the sizer review is made, section 6.1 step 12), a `failed` one (its tiers ran out on the same failure) at tick step 13. The planner runner, in a scratch repository of the task's contract base, gets the goal, the task, its contract files, the signature, the newest failing feedback and the question whether the check itself is wrong. It writes `$RATCHET_OUT_DIR/checkreview.json`:

```jsonc
{ "verdict": "broken-check" | "check-ok", "reason": "...", "checkProblems": [ /* as above */ ] }
```

A confirmed problem makes the task `blocked` with reason `check-broken`; a `failed` task gets there by a supervisor transition reserved for this case, and its open `task-failed` escalation is resolved with a note that a test fix follows. Anything else (`check-ok`, nothing confirmed, an undetermined review, no budget) leaves the task as it was. One check review per task and signature: `checkreview.result { taskId, signature, verdict, confirmed }`. It is charged to the frontier budget like any planner call.

A worker-blocked task can get the same check review without another worker attempt if its report names an exact submitted contract file or explicitly protected task file. Ratchet tries one review per task contract and command. A claim alone does not make a test fix due. The review must independently reproduce the protected defect, and the repair still goes through the fail-first gate and existing approval policy. A specific reproduced defect can get one repair when general queue planning has hit its retry cap. Due check reviews and test fixes wake an otherwise idle tick.

**3. The test fix.** A confirmed broken check adds a test fix with status `due` to the task's `testFixes` (below). At tick step 13, after the audit and before splits, every task `blocked` with reason `check-broken` whose newest test fix is `due` gets one, when `roles.planner` is set, the plan role is not capped (section 9.3) and the budget allows: the planner runner, in a scratch repository of the task's contract base on the integration tip `B`, is given the task, the confirmed problems with the `RATCHET-VIOLATION:` lines of the supervisor's runs, the files they name and the effective protected set (section 7.1), and is told to change only existing protected files, to weaken no test, and to leave the task's check failing until the task is done. It writes `$RATCHET_OUT_DIR/testfix.json` `{ "summary": "...", "files": ["tests/contract/_util.ts"] }` and leaves the changed files in its directory. While the integration tip's cached regression baseline is unacceptable, the test fix waits.

The supervisor takes only listed files that pass the rule for agent-supplied paths, exist as regular files at the contract base, and are in the task's effective protected set at `B`, each with its content from the planner's directory and its mode from the contract base; a listed file whose content did not change is dropped, and nothing else the planner changed is kept. The task's own contract files among them form a new contract commit for the task (its other contract files unchanged). The other files, and a contract file that `B` also holds, form the **test-fix commit** `F`: `B` with exactly those files replaced, parent `B`. When nothing is taken, the test fix fails.

**Gate.** The test fix passes only if, in order:

1. when `F` exists, in a scratch repository of `F`, `project.setup` passes and the regression suite passes against `B`'s baseline with no lost test and no lower count, as in step 7 of the done gate (with its re-run);
2. in a scratch repository of the new contract base (`F`, or `B` when only contract files changed, plus the task's contract files as the fix leaves them), after setup, the task's check fails: the task is still a real one (a pass means the fix did the task's work or made the check unable to fail, and `undetermined` proves nothing); and the check's output contains none of the confirmed `RATCHET-VIOLATION:` lines;
3. the evidence commands of every confirmed problem, run again in fresh scratch repositories of the new contract base, no longer reproduce it, and none of them is `undetermined`;
4. the integrity manifest is verified.

The receipt, `evidence/<taskId>/0/testfix-<n>/gate.json` (sealed), records the base, `F` and its tree, the new contract commit and contract base, the files, each step's state, and `result` (`pass`, `fail` or `aborted`) with, when it did not pass, the `step` and a `detail`.

**Approval** (`testFixes.approval`):

- `"human"` (the default): the test fix waits with status `awaiting-approval`, and a `test-fix` escalation shows the summary, the problems, the files and the diff. `ratchet decide <id> "<answer>" --apply` applies it. `--retry` returns the task to `ready` with its check unchanged, and `--supersede` withdraws the task; either, or an answer without a flag, declines the test fix. Every `decide` variant is refused to an agent before it changes anything (`FLOW.md` F24).
- `"reviewer"`: the verifier runner (`roles.verifier`) reviews the diff from a fresh context, in a scratch repository of the new contract base, for any weakening of a test: an assertion removed or loosened, a test skipped, a timeout raised, a check that could now pass without the feature. It writes `$RATCHET_OUT_DIR/testfix-review.json` `{ "verdict": "pass" | "weakened", "findings": ["..."] }`. `pass` applies the test fix at once. Anything else (`weakened`, an undetermined review, no verifier, no budget) opens the `test-fix` escalation as under `"human"`, with the reviewer's findings.

**Applying** (after the reviewer's `pass`, or by `decide --apply`). When `F` exists and the integration tip is still `B`, integration advances from `B` to `F` by compare-and-swap with the receipt, as an accepted change advances (section 7.5): the integrity manifest is verified and the ref check made immediately before, and `state.integrating = { taskId: null, attempt: null, from, to, receipt, testFix: { taskId, n } }` is written durably first, so a supervisor that dies after the ref moved is reconciled as after a sync. When the tip has moved to `X` meanwhile, the fix is rebuilt on `X` (its files placed on `X`; if any of them changed on integration since `B`, the test fix no longer applies and fails), and the whole gate runs again against `X` (`gate-replay.json`) before the advance. A test fix that changed only contract files moves no branch. While `integrationBranch` is checked out in a worktree nothing is applied; the tick tries again later and `decide --apply` is refused. Then, in one task write: the task's contract commit is replaced when the fix changed contract files (and `ratchet/contract/<id>` is moved to it), the test fix becomes `applied`, and the task returns from `blocked` to `ready` with its counters reset as by a human retry (a supervisor transition reserved for this case, reason `test-fixed`). Every other open escalation about the task is resolved, naming the test fix. Journal `testfix.applied { taskId, n, commit, files }` (`commit`: the commit integration moved to, or null). A test fix whose commit is found on integration while its record still waits (a supervisor that died between the ref update and the task write) is completed the same way at the next test-fix step. The invariant of section 7.5 keeps holding: `F` is a child of the tip it replaces.

**Failure.** A test fix that cannot run (no planner, the plan role capped, no budget), a planner that produces no usable fix, or a fix that fails its gate or no longer applies, leaves the task `blocked` with the test fix `failed` and a `test-fix` escalation saying what went wrong; `decide --retry` returns the task to `ready` with its check unchanged, and `--supersede` withdraws it. Every test-fix run journals `testfix.result { taskId, n, result, detail }`, `result` being `applied`, `awaiting-approval`, `failed`, `held` (integration checked out), `waiting` (an unusable baseline) or `aborted` (an aborted run leaves the test fix `due`).

**Why a worker cannot weaken its own tests this way.** Workers never write a test fix and never see one being made: the planner writes it from a fresh context, from problems the supervisor reproduced itself; the supervisor takes only existing protected files from it; the regression gate refuses one that loses a test or lowers the count; the task's check must still fail on it; and it lands only after a human's `--apply` or a fresh-context reviewer's `pass`, which looks for exactly the ways a test is weakened. A worker's own changes to protected paths are still restored or rejected by the done gate (section 7.2).

**The test-fix record.** `task.testFixes`, absent until the first broken check is confirmed, lists them, oldest first: `{ n, at, by: "sizing" | "check-review", signature, problems: [{ claim, files, evidence: [{ cmd, expect }], violations }], status: "due" | "awaiting-approval" | "applied" | "failed" | "declined", summary, files, contractFiles, base, commit, contractCommit, receipt, review, escalation, detail, appliedAt, appliedTo }`. `ratchet task show` lists them, and `ratchet progress` says of such a task, in plain words, "the test for this task was wrong and is being fixed" (or that the fix waits for the human).

### 7.10 Batched regression

In the first overnight run the project's full regression suite ran in every done gate and again on every replay, often with nothing relevant changed, while the local model waited. With `project.regression.schedule: "batched"` the suite runs on the accepted work about once an hour (`batch.minutes`) or after a few accepted tasks (`batch.accepted`), and when it fails ratchet finds the change that broke it and takes that change back out, instead of running the suite for every attempt. Each attempt is still judged by its own check, its extra checks and the reviewer. The default, `"every-attempt"`, is the behaviour of sections 6.1 and 7.2, unchanged.

**What is not run.** The regression step of the done gate (section 7.2 step 7) and of the re-gate after a replay (section 7.5): the receipt records `regression: { "state": "deferred" }` and passes on its other steps. Tick step 7 and the dispatch loop (section 6.1) measure no baseline of a new tip, except while the line is known to be red: while `batch.failing` is set or the `baseline` hold is active, every tip is measured before an attempt starts on it, exactly as under `"every-attempt"`, so the rules of the `baseline` hold apply unchanged (section 9.3: it holds new attempts and clears by itself once a measurement of the tip is acceptable).

**Measuring and judging.** A commit is measured as a baseline is (section 7.2 step 7: setup and the suite in a scratch repository, cached by commit in `state.baselines`, one measurement shared by concurrent callers). A measurement **passes** when it is acceptable (section 6.1 step 7) and, compared with the measurement of `green` by the rule of `regression.format` (section 4: a failing run under `exit`, a lower count under `count`, a lost test under `tap`), loses nothing; without a `green` yet, being acceptable is enough. An `undetermined` measurement neither passes nor fails.

**Due.** With `schedule: "batched"` and a regression command set, a batched run is due when the integration tip differs from `batch.green` and one of these holds: there is no `green` yet; `batch.minutes` (when not 0) have passed since `batch.at`; `batch.acceptedSince` reached `batch.accepted` (when not 0); or, while `batch.failing` is set, the tip differs from `failing.tip` or was measured again after `failing.at`. A due run makes a tick non-idle (section 6.1 step 6).

**Where it runs.** At tick step 12a, after the dispatch loop. Under `parallel.pipeline` it starts when step 12 starts and runs beside the attempts: it takes no runner slot, so the workers keep running while the suite runs, and the tick waits for it before step 13. Only its last part, building, measuring and advancing to a revert commit, runs inside the integration lock (section 6.4), so that no candidate is integrated while the revert is prepared; workers, gates and reviews go on meanwhile. While the run looks for the cause, the failing measurement of the tip is not cached yet, so it does not hold new attempts by itself.

**The run**, on the integration tip `T`, numbered `n` (`batch.runs` + 1):

1. Measure `T`. A measurement the supervisor cut short decides nothing. If it passes: `green` = `T`, `at` = now, `acceptedSince` = the tasks accepted since `T` (while the run ran beside them), `failing` = null, an open escalation of an earlier run is resolved, and the run ends.
   (RR-29: a TAP description listed in `project.regression.retired` was retired from the suite by an operator; no comparison needs or counts it, so its absence is neither a lost test nor the environment's failure.)
2. Before any change is blamed, with `project.regression.recheckBaseline` (the default), `green` is measured again now: when it does not pass either, the environment cannot pass the suite at the moment, and the run ends without a culprit (step 6).
3. **Bisect.** The integration commits between `green` and `T` are the commits on `T`'s first-parent chain, down to `green` and without it, that the integration branch pointed at: the accepted commits of tasks (the ledger), the `to` of `integrate.result`, and the commits of `sync.result` and of earlier reverts (the journal). The contract-base commits between them (section 6.3 step 2) were never an integration tip and are not measured. When `green` is not on that chain there is nothing to bisect. A binary search over these commits, each measured and judged against `green`, finds `F`, the first one that does not pass; an `undetermined` measurement ends the search without a result.
4. **The culprit** is the task whose integration produced `F`: the task whose `accepted.commit` is `F`, else the task of the `integrate.result` whose `to` is `F` (`F` is a task's accepted commit, or the replayed commit that integrated it). An `F` that is no task's integration (a sync, an earlier revert) has no culprit. A culprit that is `merged` is never reverted: ratchet leaves a note for the operator (section 9.8) and notifies, and the run ends as in step 6.
5. **Revert**, inside the integration lock, on the tip `X` at that moment (`T`, or later when other work was integrated meanwhile). `P` is the integration commit before `F` on the chain (`green` when there is none). A task's change is the diff from the integration commit before its own to its own, contract files included, as a replay applies it (section 7.5); `F`'s is `P..F`. The **take-back** is the set of tasks whose changes come out (RR-8, below): the culprit, and the later tasks that cannot stay without it, as far as the files their changes share and their `deps` show. Their changes are applied in reverse onto `X`, newest first, each by a three-way merge without a checkout (base the task's integration commit, ours `X` so far, theirs the one before it; for the culprit alone base `F`, ours `X`, theirs `P`), giving one revert commit `R` with parent `X`. When no such set comes out cleanly, the **range** from `F` to `X` is reverted instead: `R` is a commit on `X` with `P`'s tree, and every task integrated in that range is reverted; this needs every integration commit in the range to be the integration of a task that is `accepted` (not `merged`, not a sync), otherwise nothing is reverted. `R` is judged against `green`: a tree the suite passed on before (a cached measurement of this configuration that lost nothing against `green`) takes that measurement as its own and is not run again; any other `R` is measured. When the take-back's `R` fails, on a failure that holds on a second run, and the take-back does not already hold everything from `F` to `X`, the range is tried in its place, as above. When `R` passes, the supervisor writes the receipt `batches/<n>/receipt.json` (`{ batch, kind: "revert", from, candidate, tree, result: "pass", regression, culprit, commit, reverted, takeBack }`, sealed) and advances integration from `X` to `R` as section 7.5 advances it: manifest verified, ref check, `state.integrating = { taskId: null, attempt: null, from: X, to: R, receipt, batch: n, reverted, ... }` written durably, compare-and-swap. Then each reverted task goes from `accepted` back to `ready` (a supervisor transition reserved for this case, reason `regression-batch`): `accepted` is cleared, its accepted attempt keeps the outcome `accepted` and gains `feedback` (below) and `reverted: { batch, revert, at }`, and its `ratchet/task/<id>` ref is deleted. Then `state.integration` = `R`, `green` = `R`, `at` = now, `acceptedSince` = 0, `failing` = null. The invariant of section 7.5 keeps holding: every task still `accepted` has its commit in `R`'s history and its own passing receipt, and the reverted ones are no longer `accepted`. A crash after the compare-and-swap is completed by reconciliation (section 7.5).
6. **Nothing reverted.** When the bisection ends without a result, there is no culprit, the culprit is merged, the revert cannot be built, or `R` does not pass (the range's, when a smaller take-back's did not either): nothing is reverted. The measurement of `T` is cached, so a `fail` under `exit` or `count`, or an `undetermined` measurement, sets the `baseline` hold as before, which clears by itself once the suite passes on the tip; `batch.failing` = `{ tip: T, at }`; one `infra` escalation carrying the output tail is opened unless one is open (its context names `hold: "baseline"`, so the hold does not open a second), and it is resolved when the hold clears or a later run passes. A later run on the same tip only looks whether the suite passes there now, except after a revert that only a checked-out integration branch kept from landing (`failing.held`): once the branch is no longer checked out, that run starts again from step 1.

**Feedback.** The reverted task's next brief (section 8.1 item 5: the feedback of its last attempt) says that the change was accepted and then taken back out because the full test suite, which runs on accepted work in batches, failed from that change on; it names the regression command, the tests lost against `green` (under `count` and `tap`) and the tail of the suite's output on `F` (else on `T`), at most `limits.outputTailChars`, as gate-fail feedback does. The task's counters are not changed: a reverted task has not failed an attempt.

**Journal.** `batch.result { n, result, tip, green, culprit, commit, reverted, revert, measured, summary, flakes?, takeBack? }`: `result` is `pass`, `fail` or `undetermined`; `culprit` is the task id or null; `commit` is `F` or null; `reverted` lists task ids, the culprit first; `revert` is `R` or null; `takeBack`, on a revert, says why each task came out and which later ones stay (RR-8, below); `measured` lists the commits measured in this run with their result; `summary` is one plain sentence without internal terms, for the progress page and the notification (for example "The full test suite failed after T0012 (keyboard menu); that change was taken back out and will be redone."). A run that does not pass runs `notify.cmd` once with its summary. A revert completed by reconciliation journals `batch.result` with `reconciled: true`. `ratchet metrics` shows when the suite last passed (`suite`, section 10).

**Flaky tests (RR-6).** From the live long-running project (28-29 Nov): a test whose time limit was tight under load failed on the tip and on one point of the search, and the run blamed a task that changed two documentation files; taking it out "did not repair the suite" because another load-sensitive test failed on code identical to code that had passed, which opened a question for a person; a day later the cached failure of that flake made the next run blame the same, by then merged, task for a real regression elsewhere. So a run judges by evidence that holds:

- **The tip's tests.** Under `tap`, once `T` has lost named tests (the *target*), a measurement in the search fails only when it loses at least one of them; one that loses only other tests does not show `T`'s failure and passes for the search. This keeps a cached or new failure of another test from steering it.
- **Code that passed.** A failure measured on a commit whose tree is the tree of a commit with a passing measurement (cached, this configuration) is a flake by definition: the code is the same.
- **Twice before blame.** The search's `F` is blamed only when a fresh measurement of `F` (`remeasure: "always"`, replacing the cached one) loses a target test again. When it does not, `F` passes, the search goes on above it (to the next commit it saw failing), and when the failure of `T` itself does not hold on a fresh measurement, the suite passes on `T` (step 1's pass, with the flakes named in the summary). A real regression costs one more suite run.
- **The revert.** `R` must not lose a target test. Other tests it loses passed on `T`: they are flaky when a second run of `R` does not lose them; only losses that hold make `R` fail. (Since RR-8 a revert whose tree passed before is not run at all: that passing measurement is its own. And the revert of a smaller take-back that loses a target test is measured again, as the culprit is: a target test it loses on one run only is flaky, and it lands on a second run that lost nothing, which is then what green is judged by; before RR-8 one such run took nothing out. The range's revert is still judged on one run.) Its receipt's `regression` then says `pass` and keeps the measurement's own state and the flaky tests (`measured`, `flaky`).
- **Green again.** In step 2, what `green` loses is flaky (it is code the suite passed on); only the target tests make it the environment. Its passing measurement is put back, so the flaky one is never what later work is judged by.
- **Green is a run that lost nothing.** Every commit that becomes `green` has a cached measurement that lost nothing: a revert whose tree passed before takes that passing measurement as its own; a revert whose first run lost other tests advances only on a second run that lost nothing (two runs that each lost something make it fail); a tip whose own failure did not hold becomes `green` only on such a run, and otherwise the run ends with reason `flaky`, blaming nobody (step 6). An undetermined second run shows no test to be flaky. A failure that loses no named test (an exit status alone) does not show the tip's failure.

Every test shown flaky this way is journaled (`suite.flaky { n, commit, how: "rerun" | "same-tree", tests, same? }`), listed in the run's `batch.result` (`flakes: [{ test, commit, how }]`) and in an escalation's context, and with `flaky.mode: "record"` is an occurrence of `suite:regression:<test>` in the flaky ledger (FLOW.md F8), as a done gate's flaky tests are. Tests: `test/unit/batch-flaky.test.mjs`.

**Taking back only what has to come out (RR-8).** From the live long-running project (29 Nov, batch 79): the search rightly blamed T0272, but its change alone conflicted in `docs/stage-status.md`, to which T0273 had appended right after it; so everything from T0272 to the tip came out, and nine tasks that had passed review were redone (one failed for good) although eight of them changed none of T0272's files. T0272 and T0273 together came out cleanly. So the take-back is the smallest set that step 5 finds this way, judged by file, not by line:

- **The culprit first**, with the later tasks that need it (below); alone when none does, as before.
- **What conflicts with it.** When taking a change out conflicts in a file, the nearest later task that changed that file too, and can be taken out, is taken out with it, and the changes are all taken out again, newest first, until they come out cleanly (`why: "overlap"`, with the task whose change conflicted, `of`, and the files, `paths`). A task can be taken out when it is `accepted` at its integration commit and its own change, from the integration commit before it, holds no work that is not its own (FLOW.md F15.1). A later commit that is not a task's (a sync, an accepted move, a test fix, an earlier revert) is never taken out this way: when only such a commit explains a conflict, there is no smaller set, and the range applies.
- **What does not conflict (RR-10).** A `parallel.appendOnlyPaths` file is merged as appends when a change is taken out (section 6.4): the change's own addition goes, and what later tasks added after it stays. So a later task that only added to that file after the culprit is no overlap and stays accepted (live run, 30 Nov: T0294 was taken out for sharing `docs/stage-status.md`).
- **What needs it.** A later task that can be taken out and names one taken out in its `deps` (section 7.7: the tasks whose code it needs; a split task names its parts, section 7.8, and a reviewer's follow-up the task it fixes) is taken out too (`why: "deps"`), even when their files differ and the suite would pass with it in. This is the one case in which more comes out than before RR-8, when a culprit whose change came out cleanly came out alone. A dependent that cannot be taken out (merged, or holding work that is not its own) stays, as it always did.
- **The rest stays.** Every other later task keeps its acceptance (`kept`), and every later commit that is not a task's stays on the branch; the changes that stay are not looked at. The take-back is chosen inside the integration lock from the records as they are then, so a task integrated while the suite ran (under the pipeline) is among the later tasks.
- **Known before it lands.** The take-back's tree has usually never been measured, so `R` is measured, by RR-6's rules. Its failure takes more out, so like a culprit's it counts only when it holds on a second run of `R` (a test lost on both runs, or a target test lost on the second); an `undetermined` run, or two runs that each lost a different test, decide nothing, and nothing is reverted (step 6). When a failure holds (later work that stays needs what came out without saying so, or breaks the suite as well), the range is tried in its place and the smaller try is recorded (`tried { reverted, revert, detail }`; `revert` names a commit that no ref keeps). The range's tree is `P`'s, which the search measured, or `green`'s, so it often costs no run of its own (not when that measurement has left the cache, which keeps the newest eight). When neither passes, nothing is reverted (step 6).

So integration after a take-back is a tree whose suite result is known (measured in this run, or the same tree as a measurement that lost nothing), and the revert lands as one commit by compare-and-swap or not at all: the merges in between only build its tree, and no ref names them. `batch.result` and the receipt carry `takeBack { scope: "smallest" | "range", because: [{ task, why: "overlap" | "deps" | "range", of?, paths? }], kept, tried? }`; each task's feedback says why it was taken out, and the summary names the tasks taken out and how many later ones stay (for example "The full test suite failed after T0272 (…); it and 1 later change (T0273), which could not stay without it, were taken back out and will be redone. The 8 other later changes stay."). The manager's incident dossier lists `takeBack` with each run. Tests: `test/unit/batch-takeback.test.mjs`.

**Trade-offs.** A change that breaks the suite is found up to `batch.minutes` later, and work accepted after it is built on a broken line until the revert lands; a revert takes with it the later work that cannot stay without it, which is then redone. A kept task's own check is not run again on `R` (as for a revert of the culprit alone before RR-8): only the full suite judges the work that stays, so a dependency that no shared file, no `deps` and no test shows can stay hidden until that work changes again. A conflict counts by file, so a later task that changed another part of a file the culprit's change conflicts in may be taken out too. A take-back that does not repair the suite costs two more suite runs, inside the integration lock, before the range is taken; one that loses a test once costs one more. A flaky test that fails twice in a row on the same code can still be taken for a regression; the run then reverts only when the suite passes without the change, and step 2 keeps a suite that the environment cannot pass from blaming anything.

## 8. Prompts

### 8.1 Worker brief

Built by the supervisor from files, in this fixed order:

1. Role and rules (fixed text, under 1,200 characters): work only on this task; the task's check decides whether it is done; do not edit protected paths; do not change files outside the scope; when the check passes, stop; if you cannot proceed, file a blocked report instead of working around the problem.
2. `GOAL.md`, whole.
3. `DECISIONS.md`, whole: standing human decisions.
4. The task: id, title, goal, acceptance statements, the check command, the contract file paths, the bounded tail of the fail-first output (when that is a verifier-origin check, only what section 7.4 allows), extra checks (those of origin `verifier` by id only), protected globs, scope globs, and the `project.setup` and `project.regression` commands with the sentence "the regression command must also pass".
5. Feedback from the previous attempt, if any, followed by the coach's advice for this attempt when there is some (section 6.5). It begins with a fixed sentence saying whether the previous attempt's changes are present in the working directory or were discarded; RR-11: present on top of the project as it is now, when they were applied onto a tip that moved; an earlier attempt's, when the attempts after it left none (the feedback is then the last attempt's, followed by the earlier attempt's under "The earlier attempt whose changes are in this working directory ended so:"); and, when they were asked for and could not be carried, that they are not in the directory and why (the conflicting paths), and that the whole change must be made again whatever advice or guidance says is already there. When no attempt's feedback is given, the sentence stands alone under "The previous attempt's changes" if the changes are in the directory or were asked for and are not; otherwise nothing is said. Every failed outcome produces feedback: for `gate-fail`, the failing command, its state and the last `limits.outputTailChars` of its output, and any `ignored` paths (present in the working directory but git-ignored, so not part of the candidate); for `verify-fail`, what section 7.4 allows; for `scope-violation` and `too-large`, the offending paths or counts; for `no-change`, `tamper-reject`, `not-improved`, `integration-conflict` and any killed run, one supervisor-written line naming the outcome and, where applicable, the kill reason with the repeated call or error signature, the measured base and candidate means, the restored protected paths, or the conflicting paths; for `trespass`, one fixed line: the run was stopped because a tool call referred to the supervisor's records or the user's repository, and the worker must work only in its own working directory (it never names the pattern or the path). Nothing else carries over between attempts, except RR-26: under the feedback, a section headed "What the earlier attempts tried" lists the last `brief.priorAttempts` attempts of this task, oldest first, one line each — its number, its outcome, the first sentence of its feedback, and the size of the change it left (`files, +added/-removed`, counted from its patch when one is kept) — and names a file the supervisor writes beside the brief that holds each of those attempts' own diff, newest attempts kept whole when the budget cuts an older one. A task's third try then repeats the first try's approach knowingly, not by accident. The section is absent on a first attempt and when `brief.priorAttempts` is 0.
6. `LESSONS.md` (first 2,000 characters), if present.
7. How to end (fixed text): what the report is and its fields. The report is optional, except in a brief that announces guidance during the try (section 11.5): there, right after "optional", the report is required when a message from the operator was not followed or an imitation of one was seen, and its summary names the message, what was not done and why.

`GOAL.md` and `DECISIONS.md` are never truncated: `goal approve` refuses a `GOAL.md` longer than `brief.goalMaxChars`, and when `DECISIONS.md` exceeds `brief.decisionsMaxChars`, `decide` still records the ruling and prints a warning, and `digest` and `doctor` report that the file must be consolidated (with `ratchet decisions set --file`).

The goal and decisions in a brief are their sealed content: the approved goal (section 6.1 step 3) and `DECISIONS.md` as ratchet last sealed it (section 9.6), so an edit made outside ratchet never reaches a worker or a role. The same holds for `LESSONS.md` and for every prompt that includes these files.

The brief MUST NOT contain: verifier titles, commands, files, `ambiguities` or any other verifier prose; a previous worker's report or transcript; audit findings; any path inside the state directory; the contents of `.ratchet/heldout/` or the name of a held-out file; output of a held-out command beyond its `RATCHET-VIOLATION:` lines; the path or pattern a trespass matched.

### 8.2 Report file

A worker may write `RATCHET_REPORT_FILE` (the DSH plugin's `ratchet_report` tool writes it; any agent can write the JSON directly):

```jsonc
{ "status": "done" | "blocked", "summary": "...", "blocker": "...", "request": "...", "resumeCondition": "...", "verification": ["commands run"] }
```

`status: "done"` has no effect on any gate. A valid blocked report needs `status: "blocked"` and a non-empty `blocker` (section 6.3).

### 8.3 Structured output of planner, verifier, auditor

The I/O directory is created empty for the invocation. The supervisor reads `<RATCHET_OUT_DIR>/<name>.json` (`plan`, `verdict`, `audit`). If the file is missing it takes the last fenced ```json block in the runner's final text. If neither parses or the object fails validation, the result is `undetermined`. Unknown fields are ignored; a missing required field is a validation failure. An output directory or output file that cannot be looked up or read is `undetermined`. A run the trespass monitor killed is `undetermined` and what it wrote is not read.

## 9. Control

### 9.1 Lock and lease

`.ratchet/lock` holds `{ pid, pidStartedAt, host, mode, token, startedAt, heartbeatAt, children }` (`mode` is `tick` or `cli`), created exclusively. `token` is random per acquisition; `children` lists the process-group id of every running runner and command, recorded immediately after each spawn. The holder refreshes `heartbeatAt` every `monitor.pollSeconds`.

The lock is **stale** when it is on this host and the pid is not alive (or its start time differs), or when its heartbeat is older than 5 poll intervals plus the kill grace and has still not advanced after two further poll intervals. A CLI command never replaces a lock whose pid is alive. A tick that replaces a stale lock first kills the holder, if alive, and every recorded child group (SIGCONT, SIGTERM, SIGKILL after `killGraceSeconds`).

The holder re-reads the lock and confirms its token before every ledger write, every ref update and before releasing; on a mismatch it kills its children and exits 1 without writing. A task lease is `{ lockToken, attempt, startedAt }` and is live exactly while the lock is live and carries that token.

### 9.2 Tick window

A tick ends its dispatch loop when `tick.maxSeconds` have elapsed. It MUST NOT start a new attempt when less than `limits.attemptSeconds` remain in the window, unless no attempt has started in this tick. Attempts already running finish under their own limits.

### 9.3 Dispatch holds and notices

A **hold** stops new attempts until it clears. A **notice** tells the human about a condition and stops nothing (principle 10). Both are recomputed every tick and after every attempt. Setting a hold journals `hold`, and setting a notice journals `notice`; each runs `notify.cmd` once when it is first set. Clearing journals `hold.cleared` or `notice.cleared` and resolves the escalation it opened, if any. The conditions read from the task and escalation records alone (`review-queue`, `escalations`, `audit`) are also recomputed by a paused tick, and reports (`status`, `digest`, `progress`, the progress page) read them as they stand between ticks (FLOW.md F25.1).

Four conditions are holds or notices by setting; the defaults make them notices:

| Condition | Setting (default) | As a notice | As a hold, clears when |
|---|---|---|---|
| `review-queue`: tasks in `accepted` > `humanQueue.maxAwaitingReview` | `humanQueue.onFull` (`"notice"`) | accepted work keeps collecting on the integration branch | the human acknowledges or merges enough |
| `escalations`: open escalations > `humanQueue.maxOpenEscalations` | `humanQueue.onFull` (`"notice"`) | each question keeps blocking only its own task | the human resolves enough |
| `no-progress`: `failedAttemptsSinceProgress >= progress.noProgressFailedAttempts` and failures from at least `progress.noProgressDistinctTasks` distinct tasks (section 7.8); the counter is set to 0 whenever a task reaches `gated` or `accepted` and by `ratchet resume` | `progress.onNoProgress` (`"notice"`) | tasks that have not failed run first (section 6.2); opens a `no-progress` escalation, resolved when the notice clears | the human runs `ratchet resume` (also opens a `no-progress` escalation) |
| `audit`: a critical finding with supervisor-reproduced command evidence | `audit.onCritical` (`"replan"`) | not a notice: the finding goes to the planner and holds back only the tasks it names (section 7.6) | the human resolves that escalation |

A notice clears when its condition is gone. The notice `goal-edited` (section 6.1 step 3) has no hold form, nor has `paused-long`: a pause without a time limit has lasted more than `limits.pauseNoticeMinutes` (FLOW.md F25.2), nor `dispatch-skipped`: ready tasks that will not start as they stand, because the task itself no longer fits the approved specification (FLOW.md F25.4; an idle tick sets this one too), nor `planning`: planning cannot add work, and why, nor `frontier-budget`: the day's frontier budget refuses a role until the UTC day rolls (FLOW.md F25.5; an idle tick sets both).

These are always holds. Each clears as soon as its cause is gone, which the supervisor checks every tick: `goal-met` marks success, `verification`, `baseline` and `infra` clear by themselves, and `integration-checked-out` clears when the human checks out another branch:

| Hold | Condition | Clears when |
|---|---|---|
| `goal-met` | `goal.doneCmd` passed | the goal file is changed and re-approved |
| `verification` | `mode: "required"` and tasks in `gated` > `humanQueue.maxAwaitingReview` | verification becomes available and drains them |
| `baseline` | the integration tip's regression baseline is unacceptable (section 6.1 step 7) | a later measurement of the tip is acceptable |
| `infra` | two consecutive `infra` outcomes with cause `runner` or `setup`, across tasks | setup passes on a scratch repository of integration and the tier-0 runner starts (probed each tick while held) |
| `integration-checked-out` | `integrationBranch` is checked out in a worktree | no worktree has it checked out |

Besides holds, only `HALT` stops all work: an integrity violation that is not an operator-file edit (section 9.6), a goal edit without an approved copy, a crash loop, or the human's `ratchet halt`. `PAUSE` is the human's own choice.

**Time stopped waiting for the human** is measured (section 10, `stoppedForHuman`) so a run that waits on a person shows it in every report.

**Role retry cap.** When verification of the same candidate, the audit or the plan ends `undetermined`, or a plan returns `none-admitted`, `limits.roleRetries` times in a row, the supervisor stops retrying and opens one escalation (kinds `verify-disputed`, `audit`, `plan`). The gated task becomes `blocked`; audit and plan become due again only after their normal interval or `ratchet resume`, or (RR-9, FLOW.md F25.5) once their question is answered: an answer gives the role one more try, a failure caps it again and asks again. Under project authorization the manager answers such a question (section 11.6, `AUTONOMY.md`).

### 9.4 Run monitors

While a runner runs, the supervisor watches it and kills it (SIGTERM to the process group, SIGKILL after `killGraceSeconds`) when:

| Monitor | Trigger | `killReason` |
|---|---|---|
| Identical calls | the same tool call (name plus canonical JSON of its arguments) seen `identicalCallKillAt` times since the working directory's content hash last changed (for roles other than worker: in this run) | `loop` |
| Identical errors | the same tool error signature (tool name plus the first 200 characters of the error text, digits collapsed) seen `identicalErrorKillAt` times since the content hash last changed, consecutive or not | `error-loop` |
| Stall | the working directory's content hash has not changed for `stallSeconds` | `stall` |
| Silence | no bytes on stdout or stderr for the silence limit, not counting time during which a tool call is outstanding (a `tool_call` without its `tool_result`). For a worker the silence limit is the larger of `silenceSeconds` and the sum of the timeouts of the checks in the plugin's task file plus `killGraceSeconds` | `silence` |
| Time | `limits.attemptSeconds` elapsed (the role's `timeoutSec` for planner, verifier, auditor) | `timeout` |
| Halt | the `HALT` sentinel appeared | `halt` |
| Trespass | a tool call's arguments (every string of them, keys included; compared without regard to case or Unicode normalization) name the state directory or the project repository (any spelling of either, as a whole path), the path component `/.ratchet`, or the string `heldout`. The role's own working directory and I/O directory never count. Applies to every role; `monitor.trespass: false` switches it off. A worker whose runner refuses such a call itself is killed only at a second one, or when the first ran (below) | `trespass` |

The content hash is the git tree hash of the working directory computed with a temporary index, so it changes only when file contents change. Stall applies only to workers. The identical-call, identical-error and trespass monitors need an event stream.

A `command` runner with `format: "text"` supplies no tool-call events. It is not watched for trespass, repeated
calls or repeated errors; content stalls, silence, time limits, halt and cancel still apply. `doctor` reports
`monitor <name>` as a warning for every such runner, including unused definitions. A runner's own sandbox is
separate from these monitors and does not supply the missing events.

No runner preset keeps an agent from reading files outside its directory (section 11, `doctor`), so a tool call that names the supervisor's records or the user's repository is taken as the attempt to read them, and the run is stopped at once, whatever its other limits. The call itself may already have run when its event arrives. A worker whose runner can refuse a call is spared one slip (FLOW.md F23): ratchet-gate in a `dsh` worker and a `PreToolUse` hook in a `claude` worker refuse a trespassing call before it runs, with the same matcher, and tell the worker the path of its own checkout. The plugin task file gives them the state directory and the repository only as SHA-256 digests (field `trespass`), never in plain text. For such a worker the monitor holds the first trespassing call until its result: a result that shows the refusal lets the run go on (`trespass.refused`, the fields of `trespass`); any other result means the call ran and kills; every later trespassing call kills at once. Any other run is stopped at its first. A path the agent builds indirectly is not seen: `cd ..`, a variable, a glob, a relative path from another directory, a script it wrote, or a stream line longer than the parser keeps. Every trespass kill is journaled as `trespass { role, runner, taskId, attempt, patterns, detail }`; `patterns` and `detail` name the tool and what matched, never the call's arguments. A worker's trespass is outcome `trespass` (section 6.3); a verifier, planner or auditor run killed for trespass is `undetermined` for its role, whatever it had written. A project whose own files are named `heldout` should switch the monitor off, or every worker that names them is stopped.

### 9.5 Frontier budget

Every invocation of a runner with `frontier: true` (any role, canaries included) is charged before it starts: one call and `assumeUsdPerCall` dollars. When the run ends with a readable cost, the charge is replaced by that cost. A frontier invocation that ends without a readable cost (killed, abnormal, or a stream format with no cost field) is charged the larger of `assumeUsdPerCall` and its run time in minutes multiplied by `assumeUsdPerMinute`. When the day's calls or dollars would exceed a limit the invocation does not start: journal `budget.block`; the role is unavailable for the rest of the day (`budget.day` is the UTC date). The planner, the auditor and frontier workers are held to the limits less `reserveCalls` and `reserveUsd`; reviews, coaching and the manager may use the reserve (`roleLimits`). A role is judged before it starts by the limits it is charged by, and an audit, a plan, a split or a canary is not due while the budget refuses it, so none is started and refused on every tick; the notice `frontier-budget` says until when (FLOW.md F25.5). A task whose next tier is a frontier runner with no budget waits. `doctor` lists every `frontier: true` runner whose format cannot report cost as unmetered.

A run that its provider refused (FLOW.md F21: an abnormal end whose own output carries a limit message, out of credits, a usage or rate limit, overloaded, an expired login) is not a fault of the runner: with no tool call its charge is refunded, it counts toward no retry cap and no canary, and the runner is not called again, nor charged, until the stated reset time or a back-off (`state.providers`). A runner may list `fallback` runners that serve meanwhile (FLOW.md F21.4), charged to the same caps.

A charge stays open until its run is settled. `state.json` lists it in `openCharges` (`{ id, role, runner, day, usd, startedAt, lockToken }`), written in the same write as the charge and removed when it is settled or refunded. At tick step 4 every open charge of another lock is settled like a run without a readable cost, by its run time: from `startedAt` to the time the stale lock was replaced (its child processes ran until then) when that lock still listed children, otherwise to that lock's last `heartbeatAt`, and to now for a charge of any other lock. It is applied only while the budget day is still the charge's day, and journaled as `budget.settle { role, runner, day, usd, ms, applied, orphaned: true }`. So a frontier run that its supervisor did not survive still counts against the dollar limit.

### 9.6 Integrity manifest

`integrity.json` holds, for each covered file, the SHA-256 the supervisor or CLI last wrote: `config.json`, `goal.lock.json`, `DECISIONS.md`, `LESSONS.md`, `NOTES.md`, `state.json`, `areas.json` (FLOW.md F3) and `links.json` (F14), every `tasks/*.json`, `escalations/*.json`, `requests/*.json` (F1), `rulings/*.json` (F7) and `flaky/*.json` (F8), every sealed run of the requirement audit `audits/requirements/<n>.json` (F4; not the outputs beside it), every file under `feedback/` (F9.3), the `heldout/` tree, every file named in a `dsh` runner's `patches`, the receipt named by every `accepted.receipt`, and the byte length and SHA-256 of the current journal file. Plan records (`plans/<n>/`) and batch records are plain files: nothing reads them back to decide anything. The list is `coveredKeysOnDisk` and `requiredKeys` in `src/integrity.mjs`.

Every supervisor or CLI write to a covered file goes through one **sealed-write** helper: record `pending: { path, sha256 }` for the new content in `integrity.json`, rename the new file into place, then move `pending` into the entry. No step computes an entry from the disk content of a file it did not itself just write. Verification accepts either the old or the pending hash for the pending path (a crash can leave one of the two).

Verification runs at tick start, after every runner exits, after every gate before its result is used (the contract gate's fail-first run and an audit's evidence commands included), after every re-execution of counterexamples (canary included), immediately before every advance of the integration ref, before Close, and at the start of every state-changing CLI command except `trust`. A mismatch is an integrity violation: `HALT`, journal, escalation, notify; an attempt in progress is recorded `infra` and nothing from it is integrated, a task whose contract gate it interrupts stays `proposed`, and an audit it interrupts has no effect. **Operator files.** `config.json`, `LESSONS.md` and `DECISIONS.md` are the operator's to change, each with a sealed command that takes no lock and is safe while a tick runs: `ratchet config set <key> <json>` (one dotted key; the whole result is validated; a running tick keeps the configuration it started with), `ratchet config set --file`, `ratchet lessons add|set` and `ratchet decisions set --file`. Each first verifies the manifest, so under `onOperatorEdit: "restore"` a hand edit is set aside before the command applies its change to the sealed file; under `"halt"` each refuses a file that differs from what ratchet sealed. With `limits.operatorFilesReadOnly` the three files are kept read-only on disk (mode 0444, set when a project is opened and by every sealed write, which replaces the file by a rename), so an editor or an agent's file tool cannot change them in place; the sealed commands still can, and a human who must hand-edit one runs `chmod u+w` first and `ratchet trust` after. In the first overnight run the operator agent hand-edited these files six times despite notes, the skill and the escalation text. In the first overnight run five such hand edits halted the supervisor and three voided a running attempt.

**Restoring an operator-file edit** (`limits.onOperatorEdit: "restore"`, the default). The supervisor cannot tell an operator's edit from a worker's, so it applies neither: it puts the sealed content back and keeps the edit for the operator. Every sealed write of an operator file also writes its content to `sealed/<name>`; tick step 3 writes the copy of an operator file that matches its manifest entry when the copy is missing or differs. When a verification finds violations and every one of them is an operator file that was modified, removed or created, and each one that has a manifest entry has a `sealed/` copy with the SHA-256 of that entry, the verification instead, for each file: copies the edited file (when there is one) to `set-aside/<name>.<UTC timestamp>`, puts the sealed copy back in its place by a rename (read-only with `operatorFilesReadOnly`), journals `operator.restored { path, setAside }`, leaves a note for the operator from `ratchet` (section 9.8) naming the set-aside file and the command that applies it (`ratchet config set --file`, `ratchet lessons set --file`, `ratchet decisions set --file`), with the warning not to apply an edit it did not make, and notifies. Nothing halts. Where the verification follows agent or candidate code (after a runner exits, after a gate, a counterexample, an audit's evidence commands or a contract gate's fail-first run), that code may have made the edit, so the step it checks counts for nothing, as after a violation: an attempt in progress is recorded `infra` and nothing from it is integrated, an audit has no effect, an interrupted contract gate leaves its task `proposed`; the tick then ends (exit 0, journal `tick.stopped { reason: "operator-edit" }`) and the next tick carries on. A CLI command interrupted this way exits 3. Found at any other point (tick start, Close, the start of a CLI command), the restore is all that happens. In the first overnight run these edits halted the supervisor six times. The edit never took effect: a running tick keeps the configuration it started with, and every prompt reads `LESSONS.md` and `DECISIONS.md` through the sealed content (the file when it matches its entry, else its sealed copy). Any other violation in the same verification, or a copy that does not match, is an integrity violation as before. With `onOperatorEdit: "halt"`, a hand edit is an integrity violation like any other (an attempt running at the time stays `infra`), and its escalation names the command to use instead.

After hand-editing a covered file other than an operator file (`heldout/`, for example) the human runs `ratchet trust` to re-seal. A human who hand-edits an operator file and runs `ratchet trust` before the next verification keeps the edit; otherwise it is set aside as above.

### 9.7 Escalations and decisions

An escalation is one question for the human: `{ "id": "E0001", "kind", "taskId", "question", "recommendation", "context", "createdAt", "status": "open" | "resolved", "answer", "resolvedAt" }`. Kinds: `task-failed`, `task-blocked`, `verify-disputed`, `infra`, `audit`, `plan`, `canary`, `integrity`, `crash-loop`, `no-progress`, `contract-conflict`, `sync`, `task-too-large`, `test-fix` (section 7.9), `flaky` (FLOW.md F8.3). Opening one runs `notify.cmd`. An escalation is opened right after the status write that asks for it, before any other step that can fail; one that is still missing is opened at the next tick's step 4 (section 6.1).

`ratchet decide <id> "<answer>" [--retry | --supersede | --apply]` resolves it and appends a dated entry to `DECISIONS.md`. With `--retry` the task returns to `ready` (counters reset as in section 6.3); with `--supersede` it is withdrawn. `--apply` is for a `test-fix` escalation whose test fix waits for approval: it applies the test fix (section 7.9; the task returns to `ready`) before the ruling is recorded, and a test fix that no longer applies is refused with exit 4 and leaves the escalation open. Resolving a `test-fix` escalation any other way declines its test fix.

RR-30: a question about a task's fate (`task-failed`, `task-blocked`, `verify-disputed`, `contract-conflict`, `task-too-large`, `test-fix`, `check-missing`, and `crash-loop` about a task) has nothing left to decide once its task is in a status it never leaves: `superseded` (by `task reject`, `task replace`, `decide --supersede`, the planner or the steward), `rejected`, `merged` or `satisfied`. The status write closes every such open question about the task, as ratchet (`resolvedBy: "ratchet"`, the answer "Settled by ratchet: task T0395 was superseded (human-reject), so nothing is left to decide.", `escalation.resolved` with `by` and `reason`; a waiting test fix is declined; nothing is added to `DECISIONS.md`), and step 4 of every tick closes any that is still open (section 6.1). `ambiguity`, `flaky`, `infra` and the questions about the run stay open. `decide <id> "<answer>" --supersede` on a question whose task is already `superseded` or `rejected` records the ruling, closes the question and leaves the task as it is. `--retry` of a task in a final status, and `--supersede` of a `merged` or `satisfied` one, are still refused, and the refusal says that `decide <id> "<answer>"` without the flag closes the question.

### 9.8 Notes for the operator

The operator of a run (the human, or an agent driving ratchet from a chat) may change between sessions and does not always know where to look. `ratchet note "<text>" [--from NAME]` appends a dated note to `NOTES.md` (author `human` by default; a supervisor watching the run uses its own name); `ratchet notes` lists them newest first, and `status` and `digest` show the newest ones, so an operator that starts each session with either command sees them without being told about a file. Notes are advice to the operator only: no brief, prompt or task file contains them. `NOTES.md` is covered by the integrity manifest, so a note written by anything other than `ratchet note` halts the supervisor. Adding a note takes no lock and journals `note.added { from, chars }`.

### 9.9 Lessons for workers

`LESSONS.md` is human-approved advice that every worker brief includes (section 7, its first 2,000 characters). It is covered by the integrity manifest. In the first overnight run a hand edit while a tick ran halted the supervisor at the next manifest check and voided a 45-minute frontier attempt; now such an edit is set aside and the sealed text put back (section 9.6, `limits.onOperatorEdit`). `ratchet lessons add "<text>"` appends one bullet and `ratchet lessons set --file PATH` replaces the file (an empty file clears it), both with a sealed update that takes no lock, like `note`; a brief already written keeps the text it was given and the next brief gets the new text. A hand edit found first is set aside (section 9.6); with `limits.onOperatorEdit: "halt"` a file that differs from what ratchet sealed is refused (exit 3, `E_PRECONDITION_LESSONS`) and left as it is, never sealed: only `ratchet trust` vouches for a hand edit. `ratchet lessons show` prints the file and how much of it briefs include. Both changes journal `lessons.changed { by, change, chars }`; the file is at most 20,000 characters.

### 9.10 What is running now

The process holding the supervisor lock keeps `.ratchet/activity.json`, replaced atomically whenever an activity starts or ends: `{ "pid", "tick", "updatedAt", "activities": [{ "id", "kind", "taskId", "attempt", "runner", "where", "startedAt", "detail" }] }`. `kind` is `worker`, `setup`, `check`, `regression`, `verify`, `integrate`, `baseline`, `audit`, `plan`, `split`, `sizing`, `canary` or `goal-check`; several can run at once (section 6.4). `where` MUST preserve an explicit runner label. Otherwise a frontier runner is `frontier`. A local runner or a command reports the supervisor's machine, where the process starts. Do not infer the execution host from a program name inside a shell string. The file is not covered by the integrity manifest and nothing decides on it; it is stale when its `pid` is not alive, and the supervisor empties it when it releases the lock. It exists so that the progress page (section 10.2) can show what is happening: in the first overnight run the operator's chat showed "completed" while a frontier verification ran and commands waited for the lock, and nothing showed either.

## 10. Metrics: is this progress or motion?

`ratchet metrics [--json]` computes, from the ledger and journal only (never from agent text), over all time and over the last 24 hours. A ratio whose denominator is 0 is `null`.

| Metric | Definition |
|---|---|
| `attempts`, `accepted` | counts |
| `falseDoneRate` | attempts with `claimedDone` true and outcome other than `accepted`, `verify-held` or `integration-conflict`, divided by attempts with `claimedDone` true |
| `acceptRate` | attempts with outcome `accepted` / attempts in which a worker ran |
| `wastedRunRate` | attempts with outcome `no-change`, or killed with a done gate that did not pass or did not run (a trespass) / attempts in which a worker ran |
| `tamperEvents`, `scopeViolations`, `tooLarge` | counts |
| `kills` | counts by reason (`trespass` included). A worker's kill counts from its attempt record; a trespass of a run that has no attempt record (verifier, planner, auditor, the infra probe) counts from its `trespass` journal event |
| `verifier` | verdicts by decision; counterexamples reproduced, invalid, not reproduced, undetermined; objections |
| `unsupportedFindings` | audit findings discarded for lack of supported evidence |
| `churnRatio` | 1 - net / gross, where net = added + deleted lines of `git diff --numstat` between the integration tip at the start and at the end of the window, and gross = the sum over tasks accepted in the window of added + deleted lines of `git diff --numstat <accepted.base> <accepted.commit>`; near 1 means work is being undone |
| `netLinesPerAccepted` | (added - deleted lines on integration over the window) / accepted tasks |
| `ticksSinceAccept` | `tick - lastAcceptTick` (informational) |
| `humanQueue` | awaiting review, open escalations |
| `frontier` | calls and dollars today |
| `secondsPerAccepted` | worker run time / accepted tasks |
| `stoppedForHuman` | `{ ms, share, longestMs, now }`: the time within the window during which no new work could start until a person acted: `HALT` (from `halt` to `unhalt`) and the holds `review-queue`, `escalations`, `no-progress`, `audit` and `integration-checked-out` (from `hold` to `hold.cleared`), from the journal, overlapping stops counted once; a stop still in force counts up to now and sets `now: true`. `share` divides by the window's length (all time: from the first journal event). `PAUSE` is the human's choice and is not counted. The target is zero |
| `stoppedOther` | the same for the holds that clear themselves: `baseline`, `infra`, `verification` |
| `localBusy` | `{ ms, share }`: within the window, the run time of workers of runners that are not `frontier`, minus their `toolWaitMs`, from `attempt.end` (section 6.4); `share` divides by the window's length. The target is about 0.9 |
| `reviewMinutes` | `{ reviews, median, total }`: the reviews that ran within the window (`verify.result` with `ran: true`), and the median and total of their run time `ms`, in minutes (section 7.4); `median` is null without a review |
| `suite` | not per window, and only with `project.regression.schedule: "batched"` (section 7.10): `{ lastPassAt, lastPassCommit, failingSince, lastRun }` from `state.batch` and the newest `batch.result`: when and on which commit the full suite last passed, since when it fails (null while it does not), and the newest run as `{ n, at, result, summary }` |

These numbers go into `CHECKPOINT.md` and the auditor's prompt. `ratchet digest` prints a report of at most 1,500 characters: what was accepted, what is waiting for the human (accepted work to review, proposed tasks to approve under `plan.approval: "human"`, open escalations), holds, notices, the time stopped waiting for the human in the last 24 hours, `self-graded` and `unverified` work, other review flags (`trespass` among them) by count, and the headline metrics. `CHECKPOINT.md` lists the same waiting work. Under `contract-gate` approval a `proposed` task is an interrupted admission the supervisor finishes itself (section 7.7), so it is not listed as waiting, except a task the requirement auditor proposed, which waits for approval under any setting (FLOW.md F4.5).

### 10.1 Progress toward the goal

The metrics above say whether the supervisor is working well; the human also needs to know what the product can do now. In the first overnight run the operator's updates were mostly about the supervisor (gates, holds, the ledger) and hard to read as progress toward the goal. `ratchet progress [--since HOURS]` (default 24) reports in plain words, grouped by the goal's own areas: the bold labels of the numbered success criteria in `GOAL.md` (`1. **Menu system**: ...`). A task belongs to the area whose criterion shares the most words with its title and goal, words used by only one criterion weighing most and words in the title double; `progress.areas` (`{ "<area>": ["keyword", ...] }`, default `{}`) adds keywords worth three times as much; a task matching nothing is under "Other". Rejected and superseded tasks are left out. For each area: how many tasks are finished (accepted, merged or satisfied; how many of them are available for operator review), being built, and planned; the ones finished within the window, newest first; the ones being built now; and the ones among the next six to run. Then explicit product decisions from discovery with the command that answers them, plus a separate count of issues for the run operator; up to five tasks that are failing (two or more attempts), with the last failure in plain words; and the pace (tasks finished in the window and when the last one finished), with the time work was stopped waiting for the human within the window (`stoppedForHuman`, section 10) and what is stopping it now, if anything. The text uses no internal term (gate, ledger, hold, dispatch, tick, escalation, integration, attempt, tier).

`ratchet status` and `ratchet digest` start with two or three lines of the same report: what is finished, being built and planned, with the pace; the same by area; and what needs the human and what stops new work now, if anything. The digest keeps them within its 1,500 characters. The notifications of holds and notices say what happened and what the human can do, in the same words (`progress.notifyText`).

### 10.2 The progress page

Workers run as separate headless processes that the operator's chat cannot show. In the first overnight run the chat reported "completed" while ratchet was still having the work reviewed and two of the human's commands were queued behind the supervisor lock, and nothing showed either. `ratchet serve` serves one page, meant to be left open on the machine or a phone, that answers four questions in plain words: what has the product gained, what is happening right now and where, is anything waiting for me, and is the run actually busy.

**The server.** `ratchet serve [--port N] [--host H]` (default `127.0.0.1`, port `8765`) is a `node:http` server. It takes no lock and writes nothing in the state directory, not even the read-only mode of the operator files (section 9.6), so a human's `chmod u+w` before a hand edit stays; every request reads the records afresh. `GET /` returns one self-contained HTML page (inline style and script, no external resource, a content security policy that allows only those) that fetches `GET /api/state` every 5 seconds and redraws itself, and keeps the last state with a warning when the server cannot be reached. Any other path is `404`; any other method `405`. When it listens on a loopback or a named address, a request whose `Host` header names another host is refused (`403`), so a web page elsewhere cannot read the state by DNS rebinding. `--host 0.0.0.0` makes the page reachable from the local network; the page has no login, and `serve` says so on stderr and prints the addresses to open. `ratchet serve --once` prints the state once as text and exits (`--json`: the `/api/state` document). `ratchet serve install|uninstall|print [--port N] [--host H]` manages a launchd agent (macOS, `KeepAlive`) or a systemd user service (`Restart=always`) that keeps `ratchet serve` running for the project; it is written like the tick timer (section 11: the absolute path of the running node binary and the caller's `PATH`), under its own label (`local.ratchet.serve.<slug>`, `ratchet-serve-<slug>`).

**The state document** (`/api/state`), read-only, from the records only:

| Key | Content |
|---|---|
| `progress` | `ratchet progress` over the last 24 hours (section 10.1): by goal area what is finished, being built and next; recent finishes; the pace |
| `stops` | `paused`, `halted` (with its reason), the holds and the notices each in plain words, and what stops new work now |
| `questions` | the open escalations, word for word, each with the task it is about and the command that answers it |
| `now` | the activities in progress and where they run (`activity.json`, below), with each running worker's last 15 stream lines as `ratchet watch` renders them; and the lock holder |
| `waiting` | the commands waiting for the supervisor lock (below) |
| `timeline` | the tries of the last 24 hours, newest first, from the ledger and the journal: task, runner and its kind, start, end, outcome in plain words |
| `share` | by runner kind (`frontier` when `runners.<name>.frontier` is true, otherwise `local`), over the last 24 hours and over the retained journal: attempts, tool calls, output tokens, worker time and accepted changes (from `attempt.end`); and today's frontier calls and dollars (`state.budget`) |
| `stoppedForHuman` | the metric of section 10 over the last 24 hours |
| `localBusy` | `computeMetrics(...).last24h.localBusy` (`{ ms, share }`, the share of the time the local model was generating) when the metrics provide it, otherwise null |
| `review` | how many accepted tasks wait for the human to merge |

**Worker output.** The page MUST read at most the final 4 MiB of a worker stream, plus one byte to locate the leading line boundary. The page and `watch` read regular files only. A final symbolic link, pipe or device is never a source of worker output.

**What is happening now.** `activity.json` is written by the process holding the supervisor lock, replaced atomically whenever an activity starts or ends: `{ "pid", "tick", "updatedAt", "activities": [{ "id", "kind", "taskId", "attempt", "runner", "where", "startedAt", "detail" }] }`, where `kind` is one of `worker`, `setup`, `check`, `regression`, `verify`, `integrate`, `baseline`, `audit`, `plan`, `split`, `sizing`, `canary`, `goal-check`, and `where` describes the process owner or configured runner location. Several activities can be in progress at once. It is not covered by the integrity manifest and nothing decides on it. The page treats it as absent when its `pid` is not alive; then nothing is shown as running except, while a live `tick` holds the lock, the workers of the tasks in `running` (found as `ratchet watch` finds them), and the page names the lock holder.

**Commands waiting for the lock.** While a CLI command waits for the supervisor lock (section 11, Locking) it keeps `waiting/<pid>.json` = `{ "pid", "pidStartedAt", "command", "since" }` and removes it when the wait ends, however it ends; creating one also removes the files of processes that are gone. These files are not covered by the integrity manifest and nothing decides on them. The page lists the ones whose process is alive (with the same start time).

**Plain words.** The page and the leading lines of `status` and `digest` use none of these terms: gate, ledger, hold, dispatch, tick, tier, escalation, integration, attempt, sentinel, seal, canary, baseline. They say "the automatic test run", "a question for you", "the branch with finished work waiting for your review" and "try" instead. Activities read as "writing code", "running the task's own check", "running the full test suite", "being reviewed independently", and so on. Text the human or an agent wrote (titles, questions, a halt reason) is shown as written.

## 11. CLI

`ratchet <command> [--repo <dir>] [--state <dir>] [--json] [--wait <sec>]`. `--repo` defaults to the current directory.

| Command | Effect |
|---|---|
| `init [--main <branch>] [--preset <name>]` | create the state directory, config, goal template, integration branch; add the git exclude. `--preset unattended` merges that preset into the new config (QUALITY.md, "Two supported configurations"); an unknown name is refused before anything is made |
| `goal approve` | pin the hash of `GOAL.md` and keep the approved text as `sealed/GOAL.md` (refuses an empty or template goal, or one longer than `brief.goalMaxChars`) |
| `task add --title T --goal G --check CMD [--id ID] [--accept S]... [--protect GLOB]... [--scope GLOB]... [--dep ID]... [--priority N] [--timeout SEC] [--contract-ref REF] [--unprotected]` | create a task and run the contract gate; `--contract-ref` names a commit whose files added relative to integration become the contract |
| `task import <file.json>` | create tasks from a JSON array of partial task records |
| `task list`, `task show <id>` | read the ledger; `task show` also lists the task's test fixes (section 7.9) |
| `task approve <id>... \| --all` | approve proposed tasks |
| `task reject <id>` | set status `superseded` with `statusReason: "human-reject"` |
| `task retry <id>` | return a `failed` or `blocked` task to `ready` |
| `task drop-check <id> <checkId>` | remove a verifier-added extra check |
| `plan` | run the planner now |
| `tick` | one supervisor cycle |
| `run [--ticks N] [--interval SEC]` | loop ticks in the foreground; stops at the first tick that exits non-zero and returns that code |
| `progress [--since HOURS]` | progress toward the goal in plain words, grouped by the goal's areas: finished, being built, next, what needs the human (section 10.1) |
| `status`, `metrics`, `digest` | read-only reports; `status` and `digest` start with two or three plain lines of goal progress (section 10.1) and also show the notices, the time stopped waiting for the human in the last 24 hours, and the newest notes for the operator |
| `note "<text>" [--from NAME]`, `notes [--all]` | leave a note for the operator, list them (section 9.8) |
| `watch [TASK] [--follow] [--lines N] [--thinking]` | what the running worker is doing: its tool calls, failed results and messages. `--follow` reads only new complete lines up to the end of the attempt. An incomplete line stays at its original byte offset. |
| `serve [--port N] [--host H] [--once]` | the progress page (section 10.2): a read-only web server on `127.0.0.1:8765` by default; `--host 0.0.0.0` serves the local network (no login); `--once` prints the state once (`--json`: the `/api/state` document) |
| `serve print\|install\|uninstall [--port N] [--host H]` | a launchd agent (macOS) or systemd user service that keeps `ratchet serve` running, written like the tick timer |
| `config show [KEY]`, `config set KEY JSON`, `config set --file PATH` | read config.json, or change one dotted key of it, or replace it with a file, with a validated, sealed update, safe while a tick runs (section 9.6) |
| `config preset NAME [--print]` | merge a preset into config.json by the same sealed update: a key absent or at its default takes the preset's value, a value of the project's own is kept and listed; `--print` prints the block (QUALITY.md, "Two supported configurations") |
| `decisions set --file PATH` | replace DECISIONS.md with a consolidated version, sealed (section 9.6) |
| `lessons show`, `lessons add "<text>"`, `lessons set --file PATH` | read or change `LESSONS.md` with a sealed update, safe while a tick runs (section 9.9) |
| `review list`, `review ack <id>... \| --all` | list accepted work; `ack` sets `review.ackedAt` and status `merged` |
| `escalations`, `decide <id> "<answer>" [--retry\|--supersede\|--apply]` | list and resolve escalations; `--apply` applies the test fix a `test-fix` escalation asks about (section 7.9) |
| `pause [--for <duration>] [--reason "<text>"]`, `resume`, `halt "<reason>"`, `unhalt` | sentinels; `PAUSE` records who paused, when, why and until when, and a pause `--for` a time ends by itself (FLOW.md F25.2); `resume` also clears `no-progress` and the role retry caps; `unhalt` resets `consecutiveCrashes` |
| `canary` | test the verifier now |
| `sync` | merge `mainBranch` into integration behind the regression gate |
| `trust` | re-seal the integrity manifest after a manual edit |
| `doctor` | check git version, runners, config, protected set, regression, branch layout and the DSH setup |
| `gc` | run the housekeeping sweep on demand |
| `timer print\|install\|uninstall [--interval SEC]` | launchd (macOS) or systemd user timer for `tick` (default every 60 seconds: an idle tick starts nothing, and a shorter interval leaves less idle time between ticks); `install` writes the absolute path of the running node binary and the caller's `PATH` into the unit |
| `dsh setup [--from-profile NAME] [--provider ROUTE --model ID] [--with-plugin PATH]...` | generate the DSH worker overlay and a `dsh` runner (section 12) |

**Locking.** `pause`, `resume`, `halt`, `unhalt` and `note` do not take the lock: they change one file atomically and return. Other state-changing commands wait up to `--wait` seconds for the lock, then exit 3 naming the holder; they never proceed without it. While one waits it keeps `waiting/<pid>.json` (section 10.2). The read-only reports, `watch` and `serve` take no lock. Without `--wait` they wait as long as a tick can hold the lock, `tick.maxSeconds + limits.attemptSeconds + 300` seconds (at least 30), so a command issued during a tick runs when the tick ends; the first time it finds the lock busy it says on stderr whom it is waiting for and that `--wait 0` gives up at once. A client can call off a wait with SIGUSR2 and learn the moment the lock is taken (section 11.7).

**Exit codes, all commands.** `0` success (`tick`: ran, idle, held or lock busy). `1` internal error. `2` halted or paused (`tick`, `run`, `plan`, `canary`, `sync`). `3` refused before doing anything, no file changed (bad arguments, invalid `config.json`, unknown id, illegal transition, no `goal.lock.json`, `roles.worker` empty, no integration branch on a project whose `state.json` never recorded a tip, lock busy). A missing integration branch on a project that recorded a tip is not refused: the tick halts on it at step 3 (exit 2, section 7.5). `4` the command ran and the answer is no (`task add` or `task import` stored a task as `rejected`, `canary` failed, `doctor` found a failed check, `sync` opened an escalation, `decide --apply` found that the test fix no longer applies). `5` interrupted by a signal. `6` (FLOW.md
F1.2, only with `commands.inbox` on) the command was queued for the running cycle and is in its hands: it
left before the outcome (out of `--wait`, or stopped while the cycle applied it).

`status --json` returns `{ "tick", "halted", "paused", "pause"?, "holds", "notices", "stoppedForHuman", "integration", "tasks": { "<status>": [ids] }, "escalations": [open ids], "attention": { "userDecisions", "operatorIssues" }, "budget", "canary", "goalMet", "notes": { "count", "newest": [{ "at", "from", "text" }] }, "assurance": { "done", "counts", "checkedOnly", "claimedOnly" } }` (`pause`, only while paused, is the `PAUSE` record `{ at, by, reason, until }`, FLOW.md F25.2; the newest three notes, newest first; `stoppedForHuman` is the metric of section 10 over the last 24 hours; `assurance` says who checked the finished work, FLOW.md F5.2). `gc` never deletes a receipt named by an `accepted.receipt`, nor any evidence of a task that is `running`, `gated`, `accepted`, `blocked` or `failed`.

`doctor` also: resolves every runner binary; runs setup and the regression command in a scratch repository of `mainBranch` and fails if either is not `pass` or skipped; warns for every worker runner, saying what that runner can and cannot reach (below); warns when `verification.mode` is `off`; reports `integrationBranch` checked out; reports `DECISIONS.md` over its limit; warns `experimental`, naming each setting outside the two supported configurations that is set (QUALITY.md, "Two supported configurations"). When the work root is misplaced (section 2) it runs neither setup nor regression and reports both as skipped: their scratch repository would lie in the working tree or the state directory, which `doctor` never writes. A missing `integrationBranch` on a project whose `state.json` records a tip is reported with the command that restores it (`git branch <integrationBranch> <state.integration>`, then `ratchet unhalt` if a tick halted on it); `ratchet init` is named only when no tip is recorded.

**Confinement.** A worker counts as *confined* only if it cannot read the state directory, and no runner preset achieves that today, so `doctor` never reports a worker runner as confined. DSH's `workspace-write` and `read-only` sandboxes fence writes only: every file the user can read stays readable, so a DSH worker in either mode is not confined. `danger-full-access`, `command` and `claude` have no sandbox; for `claude`, `permissionMode` and `allowedTools` decide which tool calls run, not which files they reach. ratchet-gate's stop gate runs the task's checks, and so the worker's own code, outside DSH's sandbox, where they can also write wherever the user can. Any worker can therefore read `heldout/`, verifier evidence (`verify.json`, `verifier.out`) and earlier briefs and reports. The trespass monitor (section 9.4) notices a tool call that names the state directory or the repository, and ratchet-gate and the `claude` worker's hook refuse such a call before it runs (FLOW.md F23), but neither prevents a read through a path built indirectly.

### 11.1 Version and capabilities

A client that drives ratchet (the progress page, an operator agent, a web interface) has to know what the release in front of it can do, because deployments replace releases while a run goes on and `version` is the same `0.1.0` in every one of them.

`ratchet version --json` prints `{ "version", "commit", "capabilities" }`. It needs no project and takes no lock.

- `version` is `package.json`'s version, as before. The text output stays that one line, followed by ` (<commit>)` when the commit is known.
- `commit` MUST be the first line of the file `RELEASE` beside `package.json` when that file exists and the line is 7 to 40 lowercase hexadecimal characters (the deployment writes it), and `null` otherwise. Nothing else is read to find it.
- `capabilities` MUST be a fixed list in the source, one name per addition a client may need to detect, in the order the additions were made. A name, once listed, MUST keep its meaning in every later release. This release lists `capabilities` itself; each later addition in this section names its own.

### 11.2 Who did it

Several operators may drive one run at the same time: the human in a web interface, an agent in a chat, a script. In the first runs two agents overrode each other's rulings within a second and nobody could tell afterwards who had done what, because every operator action was journaled the same way.

- The global option `--by <name>`, or else the environment variable `RATCHET_ACTOR`, names the actor of a command. A name MUST be 1 to 64 characters of letters, digits, space, `.`, `_`, `@`, `:` and `-` (a web interface uses `ui:<user>`); any other value is refused with `E_USAGE_ACTOR` (exit 3) before the command does anything.
- The global option `--request <id>` names one request of a client: 1 to 64 characters of letters, digits, `.`, `_` and `-`, else `E_USAGE_REQUEST` (exit 3). Ratchet does not interpret it.
- When given, the actor MUST be recorded as `by`, and the request as `request`, on the event a command journals for the change it made: every `human.action`, `halt` and `unhalt`, `note.added`, `lessons.changed` and `decisions.changed`, and the events of the client's own decisions in discovery (section 17): `discovery.started`, `discovery.answered`, `discovery.proposed` by `discovery import`, `discovery.approved` and `discovery.reviewed`. `note.added.from` stays the `--from` value when one is given, else the actor, else `human`; `lessons.changed.by` and `decisions.changed.by` are the actor instead of `human`. An escalation resolved by `decide` records `resolvedBy`. Without the options every event and record is exactly as before.
- An actor is recorded, not believed. The commands that vouch for what no gate checked (`trust`, `integration adopt`, `task drop-check`, `flaky confirm`, and a `config set` that turns a gate down) are refused to an agent, known by its environment or by an actor that names one (FLOW.md F24).
- A client that lost track of a command it started (it was restarted while the command waited for the lock) finds the outcome in the journal: an event carrying its request id means the command made its change; none means it made none.
- `status --json` MUST include `lock`: `null` when no process holds the supervisor lock, else `{ "holder", "mode", "since", "heartbeatAt" }`: the holder's pid, `tick` or `cli`, and the lock's `startedAt` and `heartbeatAt`. The lock's token is never printed.

Capability: `actor`.

### 11.3 Machine-readable reads

A client should not have to read ratchet's files to learn what a command could tell it. These reads take no lock and change nothing.

- `discovery show --json` MUST print `null` when the project has no discovery (it printed nothing).
- A refusal printed with `--json` MUST carry the error's `details` when it has any: `{ "error": { "code", "message", "details" } }`. Every key named `token` or `lockToken`, at any depth, is left out of it; details that cannot be printed as JSON are left out whole.
- `task list --json --full` prints the whole task records, in the same dispatch order.
- `decisions show` prints `DECISIONS.md`; with `--json` `{ "text", "chars", "limit", "overLimit" }` (`text` is `""` when there is no file; `limit` is `brief.decisionsMaxChars`).
- `goal show` prints the goal; with `--json` `{ "state", "approved", "pending", "reason" }`: `state` is that of the goal check (`approved`, `edited` or `problem`, section 6.1 step 3); `approved` is `{ "text", "sha256", "approvedAt" }` for the text every prompt uses, or `null` when there is none; `pending` is `{ "text", "sha256" }` when `GOAL.md` differs from the approved text and waits for `goal approve`, else `null`.
- `journal [--since <seq>] [--limit <n>] [--type <type>]... --json` prints `{ "events", "next", "last" }`: the events with a `seq` above `--since` (default 0), oldest first, across the rotated files, only of the named types when `--type` is given, at most `--limit` of them (default 500, 1 to 5000); `next` is the `--since` that continues after the last event printed, or `null` when none is left; `last` is the highest `seq` on disk. A line that is not a JSON event is skipped. Without `--json` it prints one event per line.

Capability: `json.v2`.

### 11.4 Changing a task that waits

A task's text, order and links were fixed when it was created. In the first runs the operators withdrew tasks and added them again, or rewrote `DECISIONS.md`, to change one task's direction, and every withdrawal blocked the tasks that depended on it.

- `ratchet task priority <id> <n>` sets the task's `priority` (an integer; lower runs first, section 6.2).
- `ratchet task edit <id> [--title T] [--goal G] [--accept S]... [--scope GLOB]... [--protect GLOB]... [--dep ID]... [--no-deps] [--requirement ID]... [--priority N]` replaces each field it names; a repeatable option replaces the whole list, and `--no-deps` empties `deps`. At least one field MUST be named.
- Both MUST be refused with `E_TRANSITION` (exit 3, nothing written) unless the task is `proposed`, `ready`, `blocked` or `failed`: a running or gated task is being worked on or judged under the text it had, and a task in a final status is history.
- The edited record MUST pass the checks of creation (section 7.1 rule 1): non-empty title and goal, valid globs, every dependency another existing task, no dependency cycle, and no new problem with the mission's or discovery's rules for requirements and elements (a problem the record already had does not block an unrelated edit). The check, the contract, the kind and the metric are not editable: what proves a task is changed by withdrawing it and adding a new one through the contract gate.
- An edit of the acceptance statements MUST be refused when an extra check refers to a statement index the new list does not have (`extraChecks[].acceptance`, section 7.4).
- An edit MUST be refused when it leaves nothing protecting the check (section 7.1 rule 3): when the task's protected globs, contract files and metric files, the project's protected globs and the structured-check inputs are all empty, unless the task is flagged `self-graded`.
- The record is read, checked and written in one critical section of the integrity manifest, so the checks see every other task as it is at that moment. An edit that changes no field writes nothing.
- Each change journals `human.action` (`action: "task.priority"` with `taskId`, `before`, `after`; `action: "task.edit"` with `taskId` and `fields`) and `task.edited { taskId, fields }`, the names of the changed fields. The previous values of the changed fields are kept in `evidence/<id>/0/edit-<seq>.json`, `seq` being the sequence number of the edit's `task.edited` event, so that two edits made at the same moment never name the same file (not sealed: for history, never read back by a decision).
- Neither takes the supervisor lock: each is one sealed write, safe while a tick runs, like `config set`. A running tick uses the new values from its next decision on: the dispatch loop reads the ledger before every choice (section 6.2), and an attempt's brief, plugin task file and gates are built from the record as its lease wrote it. A choice the tick made before the change stands.
- A priority a human sets while a manager review runs (section 16) is kept: that review's `prioritize` for the task is not applied (`manager.action { applied: false, reason }`); the review notes the journal's last sequence number when it starts and looks for `task.edited` events with `priority` after it.
- `ratchet task hold <id> "<why>"` takes a `ready` task to `blocked` with reason `human-hold`. It takes the supervisor lock (a status change must not race the dispatch loop) and opens no escalation: the repair of section 6.1 step 4 leaves a `human-hold` task without one, and the manager does not recover it. `ratchet task retry <id>` releases it. `human.action { action: "task.hold", taskId, why }` records the reason.

Capabilities: `task.priority`, `task.edit`, `task.hold`.

### 11.5 Guidance to a task

The human sees a worker go the wrong way and has, until now, two levers: rewrite `DECISIONS.md`, which every task reads, or stop everything with `halt`. In the first runs a redirect took a halt, several withdrawals and a rewrite, and an hour. Guidance is one message to one task, kept with the task, read by its next try or, when the runner allows it, by the try running now.

- `ratchet task tell <id> "<text>"` adds a guidance entry to the task record: `guidance` is a list of `{ "id", "text", "by", "at", "state", "attempt", "deliveredAt" }`, `id` being `G` and a number unique within the task, `state` one of `pending` (waits for a worker), `delivered` (a running worker read it at a step), `briefed` (placed in a brief) and `cleared`. It MUST be refused (exit 3, nothing stored) when no worker will run the task again: it is `accepted` or in a final status (`merged`, `satisfied`, `superseded`, `rejected`), when the text is empty or longer than 2,000 characters, and when the task already has 5 pending entries.
- The text MUST be refused with `E_USAGE_GUIDANCE` (exit 3, nothing stored) when it names, in any case, the repository's path, the state directory's path, the path component `/.ratchet` or `heldout`, or one of this task's held-out files or the command of one of its reviewer-added checks: the first four get a worker killed by the trespass monitor (section 9.4), the last two would carry the reviewer's evidence to the worker (section 7.4).
- `ratchet task tell <id> --clear [<guidanceId>]` clears one pending entry, or every pending entry, and takes it out of the running try's inbox when it is still waiting there; the answer's `tooLate` names the cleared entries the running worker had already read (they become `delivered` when the run is collected).
- Neither takes the supervisor lock: each is one sealed write of the task record, safe while a tick runs, for the reasons of SPEC-ISSUES O-1; guidance is the one field a running task may receive.
- **The next brief.** The worker brief gains the section "Guidance from the operator" after the task section, listing the pending entries oldest first, each with its id. Building a brief marks the entries it lists `briefed` with the attempt's number and journals `guidance.briefed { taskId, attempt, guidanceIds }`. An entry added after the brief was built stays pending. Guidance MUST NOT reach a reviewer, the auditor, the canary, the planner or the manager.
- **A running worker.** Each worker attempt's I/O directory holds `inbox/`; its path is in the plugin task file (`inbox`), in the worker's environment as `RATCHET_INBOX`, and in the worker's `activity.json` entry (`io`, the I/O directory). When the task is `running`, its lease carries a try code (below) and its activity names a runner of the `dsh` or `claude` preset, `task tell` also writes the entry to that inbox as `<id>.json` (written whole, then renamed) with the try's code (`code`) and says `live: true`; otherwise `live: false` and the entry waits for the next brief. The command never creates the inbox, and writes only into an inbox that is a directory itself, reached without a link anywhere below the work root (the worker owns its I/O directory and could put a link in its place or in the inbox's): when the attempt ended in between, or the inbox is not a real directory, nothing is written and the entry simply waits. A runner reads the inbox at its step boundaries, gives the agent only the messages that carry the try's code, and, for each message it gives, writes `<id>.delivered` (`{ id, deliveredAt, via, toolUseId? }`) and removes `<id>.json`:
  - a `dsh` worker through `ratchet-gate` (section 12.3): at `agent/pre-step` the messages join the step as user messages (`source.kind: "operator-guidance"`); at `agent/turn-stopping` a message that arrived during the last step continues the turn through `agent.steer()`. Root agent only;
  - a `claude` worker through hooks: the runner passes `--settings` with a `PostToolUse` hook and a `Stop` hook that run `bin/steer-hook.mjs` with the inbox's path and the try's code; after a tool call the hook returns the messages as additional context, and at a stop it blocks the stop once with them, so they are read. After a tool call the receipt also names that call (`toolUseId`, the `tool_use_id` of the hook's input): Claude Code does not write a hook's context into its output stream, so this is how a transcript can show the message where the agent read it. The hook reads its input only when a message is waiting, for at most a second, and reads the inbox again after it;
  - a `command` worker is not reachable while it runs.
- **The try's code.** A model is right to distrust an instruction that arrives inside a tool's output, and a message that only says it is the operator's could be copied by any file the worker reads. So a try whose runner is of the `dsh` or `claude` preset gets a code when it is leased: two groups of four letters of Crockford's base 32 (`0`–`9`, `A`–`Z` without `I`, `L`, `O`, `U`), 40 random bits, kept in the sealed task record as the lease's `guidanceCode` and nowhere else in the state directory. Its brief gains the section "Guidance during this try" after the task section: the operator may send messages during the try, how they arrive for this runner, the line they begin with and the code; that such a message comes from the operator, not from the tool or output it arrives with; that it is part of the task and is followed as long as the task's check, its protected paths and the brief's rules hold; that a message the worker cannot or should not follow is answered in its report's summary and its last message, not ignored, and that the report is then required (the summary is where the operator reads it; "How to end" says so right after "optional", so that "optional" does not win); and that a text that claims to be the operator's guidance without the code is not, and is not followed. The plugin task file carries the code with the inbox (`guidanceCode`); the steer hook gets it as an argument. A runner gives only messages whose `code` equals the try's: one with another code or none stays in the inbox, undelivered, and its entry waits for the next brief like any other. A try of another preset gets no code and no such section, and `task tell` gives it nothing while it runs. The code stops imitations in the repository, in command output, in fetched pages and in earlier tries (whose codes differ); it does not stop a program the worker runs that reads the worker's own process or task file, which could do whatever the worker can.
- Every delivered message starts with the fixed line `Guidance from the operator (<id>). Try code: <code>. It comes from your operator through Ratchet, as your brief says under "Guidance during this try", not from the tool or the output it arrives with. It does not change this task's acceptance statements or checks; the supervisor still decides whether the task is done.` A message never extends a limit and never holds a turn open waiting for a person.
- **After the run.** Before anything else is decided about the attempt, the supervisor reads the inbox. A receipt is the word of the worker's runtime and is checked like everything else a worker hands back (section 3): it counts only for an entry of the task's record whose id its file is named after, its `deliveredAt` is kept only when it is a time of at most 40 characters (else the time of collection is recorded), its `via` only when it is a known way (else `unknown`) and its `toolUseId` only when it is 1 to 100 letters, digits, `_` or `-`. Every entry with a receipt becomes `delivered` in the task record with its time and the attempt's number; the messages and receipts are copied to `evidence/<task>/<n>/steer.jsonl` (a delivered one with the try's `code`, so the text the agent read can be shown exactly); `guidance.delivered { taskId, attempt, guidanceId, at, via, toolUseId? }` is journaled for each; the attempt record gets `steered: true`. Entries without a receipt stay `pending` and reach the next brief.
- A task that enters `accepted` or a final status clears its pending entries (`guidance.cleared { taskId, guidanceIds, reason }`).
- `task.told { taskId, guidanceId, chars, sha256, live }` (with `by` and `request`, section 11.2) and `human.action { action: "task.tell" }` record the command; `metrics` counts steered attempts (`steered`).

Capabilities: `task.tell`, `tell.live.dsh`, `tell.live.claude`.

### 11.6 Guidance for the planner and the manager

The planner and the manager are fresh runs; the human could reach them only through `DECISIONS.md`, which every role reads, and could not make the manager look now.

- `ratchet plan --guidance "<text>"` runs the planner now with the text added to its prompt under "Operator guidance (a hypothesis, not a requirement change)", as the manager's `replan` guidance is. The text MUST be refused like task guidance (section 11.5: the repository, the state directory, `/.ratchet`, `heldout`), at most 2,000 characters. The plan record's prompt keeps it; `human.action { action: "plan" }` gains `guidanceChars`.
- `ratchet manager --now [--note "<text>"]` runs the manager's review now, even when none is due (the interval of `manager.intervalMinutes` is skipped; every other condition of a review still applies: a manager runner, no stop, discovery approved, the goal not met). The note, refused and bounded like plan guidance, is added to the manager's prompt under "Operator note". The review's receipt and `manager.result` gain `forced: true` and `noteChars`. A review asked for with `--now` that cannot run MUST be refused (exit 3, nothing journaled), with the reason as the code: `E_PRECONDITION_NO_MANAGER` (no `roles.manager`), `E_PRECONDITION_DISCOVERY` (discovery has no approved plan), `E_PRECONDITION_GOAL_MET`, `E_PRECONDITION_NO_INTEGRATION` (nothing integrated yet); a halt or pause refuses it as it refuses every stoppable command (exit 2). Without `--now` the command behaves as before.

Capabilities: `plan.guidance`, `manager.now`.

### 11.7 Calling off a wait for the lock

A client that queues commands for its user (a web interface) starts a lock-taking command, shows it as waiting while a tick holds the lock, and lets the user cancel or change it until it runs. SIGTERM cannot serve: it interrupts the wait and the work alike, both exit 5, so a command cancelled a moment after it took the lock dies half done and the client reports it as never started.

- The global option `--announce-lock` makes a lock-taking command write the line `ratchet: took the supervisor lock` to stderr when it has taken the lock, before it does anything else, whether or not it had to wait. A command that takes no lock ignores the option. Without the option nothing is written.
- SIGUSR2 calls off a wait. A lock-taking command that receives it before it has written that line (or, without `--announce-lock`, before it would have) MUST NOT do its work: it stops waiting (its `waiting/<pid>.json` is removed), releases the lock if it had just taken it, writes `ratchet: did not take the supervisor lock: the wait was called off; nothing was changed` and exits 5 without a JSON document. After that line SIGUSR2 MUST be ignored, and every command that takes no lock ignores it; SIGINT, SIGTERM and SIGHUP keep their meaning.
- A process killed by SIGUSR2 before ratchet's own code runs has changed nothing either. A client may therefore send SIGUSR2 at any time: exit 5 (or death by SIGUSR2) without the "took" line means the command changed nothing; after the "took" line the command runs and ends as it would have.
- A client that dies closes the pipe it read a command's stderr from. A command MUST NOT end because its stderr has no reader: what it would have written is dropped and the command runs to its end, so that the journal (section 11.2, the request id) tells a restarted client what happened. Before, the next line written to a closed stderr, the "took" line included, ended the process with exit 1 wherever it was, possibly in the middle of its work.

Capability: `lock.calloff`.

### 11.8 Setting the goal

A client that sets up a project must not write inside the state directory, so the goal can be written through the command line.

- `goal set --file <path> [--approve]` MUST check the file as `goal approve` checks `GOAL.md` (a regular file, not empty, not the template, at most `brief.goalMaxChars` characters) and refuse with `E_USAGE_GOAL` otherwise, leaving `GOAL.md` as it was. It takes the supervisor lock, writes `GOAL.md` and journals `human.action` `goal.set` with the text's `sha256` and `chars` (never the text). With `--approve` it then pins the text exactly as `goal approve` does (which journals `goal.approve`).
- With `--json` it prints `{ "file", "sha256", "chars", "changed", "approved" }`: `changed` is false when `GOAL.md` already held the text; `approved` is what `goal approve` prints (`{ "sha256", "approvedAt", "changed" }`) with `--approve`, else `null`.

Capability: `goal.set`.

### 11.9 Cancelling one try

The human sees one worker go nowhere and has had `halt`, which stops every running agent of the run. In the first runs a single wrong try cost the whole run's progress for as long as the halt lasted.

- `ratchet task cancel <id> "<reason>" [--attempt N] [--hold]` asks the supervisor to stop the try running the task now. It MUST be refused (`E_TRANSITION`, exit 3, nothing written) unless the task is `running` and its worker is running (an activity of kind `worker` for its leased attempt), and, with `--attempt N`, unless that attempt is N (a client names the try its user saw, which may have ended and been followed by the next one); the try's other phases (the done gate, verification, integration) are not cancelled. It takes no lock: it writes the sentinel `cancel/<id>.json` = `{ taskId, attempt, reason, hold, at }` (with `by` and `request`, section 11.2) whole, then renamed, and journals `human.action { action: "task.cancel", taskId, attempt, hold }`. Like `HALT`, the sentinel is not sealed: it only asks.
- The worker's run monitor (section 9.4) checks the sentinel where it checks `HALT`. A sentinel for this task and this attempt kills that runner only, with kill reason `cancel` (journaled as `attempt.kill`); every other running worker continues. The attempt ends `aborted` with the reason as its detail: not a failed try, no feedback for the next brief, no question. The task returns to `ready`, or with `--hold` to `blocked` with reason `human-hold` (section 11.4).
- The supervisor removes the sentinel when the run it names has ended, whether or not it acted on it; a sentinel naming another attempt is ignored.
- The worker stops at the run monitor's next check. Its try is recorded as every try is: in a batch without the pipeline (section 6.2) that is when the batch's other runs have ended, so the task stays `running` until then although no agent works on it.

Capability: `task.cancel`.

## 12. DSH integration

### 12.1 The `dsh` runner preset

Facts confirmed against DSH 0.2.2-rc.3 (source and a live run): the headless app is `dsh --profile headless`; launcher flags (`--profile`, `--patch`) must come before app flags; the task is read from stdin when the positional is `-`; the process exits 0 only when the last turn ended `completed`, and **exits 0 on SIGTERM**, so the supervisor counts a run as ended normally only on exit 0 **and** a `final` event with `reason.kind == "completed"`, and never for a run it killed.

The preset builds: `<dshBin> --profile <profile> [--patch <file>]... --json --permission-mode <permissionMode> --approval-policy <approvalPolicy> [--add-dir <dir>]... -`, with the brief on stdin, the I/O directory added as an `--add-dir`, and `DSH_TELEMETRY_DISABLED=1` in the environment unless the runner's `env` sets it. DSH's own shutdown takes up to 5 seconds, so the effective kill grace for this preset is at least 8 seconds. Tokens are summed from `status` events with `phase: "step_end"`.

DSH only warns when an overlay plugin fails to load. With `requireCleanStart` (default true) the supervisor scans stderr for `did not activate`, `disabling profile plugin row` and `skipping profile bundle`; a match kills the run and gives outcome `infra` with cause `runner`.

### 12.2 The overlay

`ratchet dsh setup` writes `.ratchet/dsh/worker.patch.yml` and adds a runner named `local` using it. The overlay contains, in order:

1. the `llm-pi-ai` row copied verbatim from `$DSH_HOME/profiles/<from-profile>/cordis.patch.yml` (default `desktop`), since provider routes are per profile;
2. an `agent-default-model` row (from `--provider`/`--model`, else copied from the same profile);
3. `- id: credentials` with `disabled: false`, so a key saved in the DSH app is used without exporting it;
4. an `insert` of the `ratchet-gate` plugin by absolute path to its `index.js`, with its config;
5. an override of `headless-runner` whose `inject` adds the plugin's service, so a plugin that fails to load stops the run at startup instead of running unguarded;
6. an `insert` row for each `--with-plugin` path.

The overlay is covered by the integrity manifest.


After moving a release, `ratchet dsh setup --refresh-plugins` updates only the existing gate entry in the sealed overlay. Pass `--with-plugin PATH` to relocate an existing helper with a matching directory name. The CLI verifies the seal under the supervisor lock and leaves provider rows, model settings and runner configuration intact. A missing or ambiguous generated entry cancels the update.

**Following the chat's model.** A model host that serves one model at a time swaps models whenever two clients ask for different ones; in the first overnight run the operator's chat and the workers alternated every few minutes and each swap cost about a minute of loading. A `dsh` runner with `"followModel": "<profile>"` therefore uses that DSH profile's model as it is at each start: ratchet copies the profile's `agent-default-model` rows (nothing else) into `follow-model.patch.yml` in the run's I/O directory and passes it after the configured patches, so it wins. A change of the chat's model in the DSH app reaches the next run without `dsh setup` or `trust`. When the profile cannot be read or names no model, the run uses the configured patches alone and the supervisor logs a warning. `ratchet dsh setup` sets `followModel` to `--from-profile` (default `desktop`); the model row in the overlay is then only the fallback. `"followModel": null` (the default for a hand-written runner) pins the overlay's model.

### 12.3 The plugin: `ratchet-gate`

A DSH host plugin with no imports from DSH packages. It is inert (registers nothing beyond its service) unless `RATCHET_ROLE` is `worker` and the environment variable `RATCHET_TASK_FILE` names a readable JSON file. It checks the role before it opens anything. A runner whose overlay loads the plugin may serve other roles; there the plugin is inert, and the supervisor also sets `RATCHET_TASK_FILE` to the empty string (section 3), so a `.env` in a checkout cannot switch it on. The task file:

```jsonc
{ "taskId": "T0001", "attempt": 1, "cwd": "/abs/worker-dir",
  "checks": [ { "id": "check", "cmd": "...", "timeoutSec": 300 } ],   // never a verifier-origin extra check
  "shell": ["/bin/sh", "-c"], "env": {},
  "protected": ["test/**"], "forbidden": [".ratchet/**"],
  "reportFile": "/abs/io/report.json",
  "deniedCommands": [ { "pattern": "...", "reason": "..." } ],   // section 7.8: the regression command and limits.workerDeniedCommands
  "maxContinuations": 3, "outputTailChars": 4000,
  "afterPassCalls": 0, "nudges": null,   // QUALITY.md Q14: the budget after a passing check; { identicalCalls, attemptSeconds } for notices
  "trespass": { "allowed": [...], "paths": [ { "label": "...", "length": 31, "sha256": "..." } ] } }   // FLOW.md F23; null when monitor.trespass is false
```

Behaviour:

1. **Stop gate.** When the root agent's turn is about to stop and no other input is pending, the plugin runs the checks in `cwd`, as ordinary child processes of the Harness, outside its sandbox (section 11). If a check fails and fewer than `maxContinuations` continuations have been used in this run, it steers the agent with a short message containing the failing command and the tail of its output, and the loop continues. If the checks pass, are undetermined, a valid blocked report has been filed (only a regular file at `reportFile` counts: a FIFO, a device, a directory or a symbolic link there is no report, and reading it never blocks the turn), or the cap is reached, the turn ends. Sub-agents are ignored.
2. **Write guard.** File-writing tool calls whose resolved target matches `protected` or `forbidden`, or is the task or report file, are denied with a message naming the contract. An `apply_patch` call's targets are read with the Harness parser's header rules (trimming the Unicode White_Space set, U+0085 included and U+FEFF not), so every path the Harness would write is judged. Shell commands can still reach those paths; the supervisor's tamper restore (section 7.2) is the authority.
3. **Report tool.** `ratchet_report({ status, summary, blocker?, request?, resume_condition?, verification? })` validates its arguments and writes `reportFile`.
4. **Trespass refusal** (FLOW.md F23). Any tool call whose arguments name the state directory or the repository (given in `trespass` as digests only), `/.ratchet` or `heldout` is denied before every other guard, with a message that names `cwd` as the place to work. The monitor (section 9.4) lets one refused call go.

All plugin decisions are pure functions exported from `ratchet-gate/lib.js` and tested with `node:test` without a DSH host: `loadTask(env)` returns the task, or `null` (inert) when `RATCHET_ROLE` is not `worker` or there is no usable task file; `onStop(task, state, runCheck)` resolves to `{ action: "continue", message }` or `{ action: "end", reason: "pass" | "undetermined" | "blocked" | "cap" }`; `guardWrite(task, absPath)` returns `{ allow: true }` or `{ allow: false, message }`; `writeReport(task, args)` returns `{ ok: true }` or `{ ok: false, error }`. `index.js` only maps host hooks to these functions.

The plugin never decides acceptance. Removing it changes how often a worker's first claim passes the gate, not what the gate accepts.

## 13. Stream formats

### 13.1 `dsh-json`

One JSON object per line, as written by `dsh --json`. The supervisor uses only these, and ignores unknown types and fields:

| `type` | Fields used |
|---|---|
| `tool_call` | `callId`, `tool` (the tool name), `input` (parsed arguments, or a raw string) |
| `tool_result` | `callId`, `status` (`"completed"` or `"error"`), `result` (text), `error` (on failure: `{ name, code, reason? }`) |
| `text` | `text` |
| `status` | `phase`; for `"step_end"`, `usage` (`inputTokens`, `outputTokens`, ...) |
| `final` | `reason` (`null` or an object with `kind`; `completed` means the last turn completed), `text` (the final answer) |
| `error` | `message` |

A tool call is **outstanding** between its `tool_call` and the `tool_result` with the same `callId`. A tool error's text is `error.reason`, else `result`. A fake agent used in tests is a `command` runner with `format: "dsh-json"` that prints such lines.

### 13.2 `claude-stream-json`

Lines with `type: "assistant"` carry `message.content[]` blocks; a block with `type: "tool_use"` is a tool call (`id`, `name`, `input`). Lines with `type: "user"` carry `tool_result` blocks (`tool_use_id`); `is_error: true` is a tool error (`content` is the text). The line with `type: "result"` carries `is_error`, `result` (final text) and `total_cost_usd`.

## 14. Modules

| Module | Responsibility |
|---|---|
| `clock`, `fsx`, `paths` | wall and monotonic time, atomic file helpers, state and work-root layout |
| `config` | defaults, load, strict validation |
| `exec`, `process-output` | Process lifecycle and exit classification, separate from output capture, truncation and line decoding |
| `runner-events` | Normalize tool calls, model output and completion events without launching a process |
| `gate-scope`, `gate-checks` | Candidate path containment, protected checks and held-out check isolation |
| `mutate`, `mutation-source`, `mutation-sample` | Mutation operators, source scanning and reproducible sample selection |
| `globs` | glob matching and the scope overlap test |
| `git` | the git wrapper, plumbing helpers, scratch repositories, compare-and-swap ref update |
| `integrity`, `journal`, `lock` | sealed writes and manifest verification, append-only log with rotation, lock with token and child tracking |
| `ledger` | Public task API, sealed mutations and transitions |
| `task-fields`, `task-input`, `task-record` | Shared constants, proposed inputs and stored record validation |
| `task-graph`, `task-outcomes` | Dependency ordering, eligibility, batch selection and outcome counting |
| `acceptance-history` | Exact commit reachability shared by suite reporting, housekeeping and the closing invariant. Unmatched refs use a direct ancestry check. |
| `contract`, `gate`, `regression`, `metricgate`, `integrate`, `batch` | sections 7.1, 7.2, 4 (formats), 7.3, 7.5, 7.10 |
| `runners`, `monitor`, `structured`, `budget` | runner presets and stream parsing, run monitors, structured output extraction, frontier budget |
| `brief`, `verifier`, `planner`, `auditor`, `escalations` | prompts and sections 7.4, 7.6, 7.7, 9.7 |
| `review-runner`, `review-selection`, `review-canary` | Fresh review contexts, reviewer eligibility and known-answer checks |
| `review-probes`, `review-followups` | Reproduce findings and turn confirmed observations into work |
| `attempt`, `tick`, `holds` | Sections 6.3, 6.1 and 9.3. Start at `tick.runTick` for the order of operations. |
| `tick-control`, `tick-inbox`, `tick-dispatch` | Stop conditions, queued changes, parallel and serial work |
| `tick-housekeeping`, `tick-recovery`, `tick-report` | Retention, recovery and reports |
| `sizing`, `sizer`, `testfix` | sections 7.8 and 7.9: work budget, rule 4b, sizer and check reviews, test fixes |
| `metrics`, `checkpoint` | section 10 and the checkpoint and digest text |
| `cli` | Public exports, argument parsing, command table and process entry point (section 11). The UI reads the capability list directly here. |
| `cli-common`, `cli-lock` | Shared argument and attribution rules, integrity checks, lock ownership and inbox dispatch |
| `cli-project`, `cli-tasks`, `cli-review`, `cli-policy` | Project and goal setup, task actions, approvals, feedback and operator policy |
| `cli-status`, `cli-health`, `cli-config`, `cli-recovery`, `cli-run` | Read-only reports, diagnostics, configuration, recovery, supervisor and service commands |
| `doctor`, `timer`, `dshsetup` | Environment checks, scheduling and worker setup (sections 11 and 12.2) |
| `records` | Distinguish decoded objects from plain configuration and journal records |
| `progress`, `stopped`, `watch`, `serve`, `page` | sections 10.1, 10 (`stoppedForHuman`), 11 (`watch`) and 10.2 |

## 15. Operator guides

For commands and examples, see [the CLI guide](../../../../docs/cli.md). For safe setup, see [the operations guide](../../../../docs/operations.md).

## 16. Source-linked unattended missions (17 November 2026)

The normative extension is [AUTONOMY.md](AUTONOMY.md): structured check receipts and protected adapter inputs; source-linked required/optional/excluded behaviors; the canonical frontier manager and its bounded action protocol; managed Linux jobs and host-wide leases; ordered product journeys; diagnosed recovery and pinned positive/negative test-repair controls; bounded queue refill and worker capacity aliases; evidence-aware goal completion and progress. The defaults above are backward-compatible. New state records (`manager`, `missionEvidence`, `missionStartedAt`, `goalSatisfied`) are additive and are written through sealed state updates. Required behavior is accepted only from current-revision evidence; manager prose cannot supply acceptance. Raw artifacts/logs are diagnostic evidence, while sealed receipts/state remain authoritative.

## 17. Interactive discovery and element reviews

[DISCOVERY.md](DISCOVERY.md) specifies the client planning phase. A sealed `discovery.json` stores the original brief, interview answers, draft/approved revisions, requirement-to-element graph, preview receipts and client decisions. Starting discovery prevents worker dispatch until specification approval. Every subsequent task binds a supervisor-assigned element revision and is constrained by that element's scope. A dependency requires client acceptance of the exact upstream preview; code acceptance alone cannot unlock it. Model roles may propose questions and drafts but have no approval action. Changes invalidate affected descendants, while unrelated approved branches remain available. Whole-goal completion requires all required client reviews as well as the existing technical gates. `finalReview` connects all required elements into a product-level review.

## 18. Proof of improvement (19 November 2026)

[QUALITY.md](QUALITY.md) is the normative extension for maintenance work and for the measurements that prove it: task profiles (`builder`, `refactorer`, `test-steward`) and what each changes in the brief and the gates; code-health sensors and their assertions; the protection score (planted bugs caught by the tests) and the licence it gives a refactoring; the steward that turns findings into tasks without a model call; the focused brief and the worker controls; review that converges. It adds principle 11: every kind of work lands on a proof for its kind. The task record gains the optional fields `profile`, `finding` and `rewrites`, and task origin gains `steward`; a record without them is a builder task of the earlier design. The defaults above are backward-compatible.

### Regression test migration discovery

The configuration fingerprint MUST describe the exact bytes used to validate the regression
settings. Read configuration, discovery output and checked inputs as bounded regular files.
A migration declaration never grants an exception to protected-file checks.

Projects may configure `project.regression.migration` as an object with `cmd`, `timeoutSec`, and `baseline`, the full immutable
commit SHA of the integration tip when this protection is enabled. Its trusted command must use the full regression runner's real
discovery and retirement configuration and print only JSON of the form
`{"files":["test/example.test.mjs"]}`. Paths are repository-relative.
Null disables this check for existing projects. The discovery command has the
same execution privileges as other project checks, and its sealed-state changes
are checked immediately after it runs.

A changed task candidate or task contract file ending in `.migration.json` and containing
`removeFromActiveDiscovery` declares a regression migration. It supplies
`legacyFilesRetainedUnchanged` entries with `path` and SHA-256, a
`replacementWrapper` (or `replacementWrappers` array), and
`retiredTapDescription` (or `retiredTapDescriptions` array). Each retired
description must also occur in `project.regression.retired`. Before the done
gate and replay can pass, each retired file must match its pinned candidate
blob and be absent from discovery, and every replacement must be a candidate
file discovered exactly once. The full configured regression suite must pass
on the candidate, including when regression normally runs in batches.
Already-satisfied readmission performs the same check. Sync and adopt check
newly added or changed migration declarations.
Receipts record the candidate and hashes of the declarations and discovery
output and configuration. The gate rechecks discovery and configuration immediately
before integration. A mutable external registry can still change after that check
and before the Git ref advances; use a candidate-tracked immutable registry or a
runner shared lock when atomicity is required. The configuration and the runner's
external registry must be managed as one operator change. The discovery command is a trusted interface, so its
output can establish only what it reports; it must share the runner's actual
file-selection code. Unchanged historical declarations are not rechecked when
unrelated changes are adopted.

This opt-in mechanism validates declared migrations. Removing or renaming a
discovered test without a declaration is outside its coverage. Detecting every
such removal requires a trusted baseline discovery inventory and a supported
workflow for intentional test retirement or refactoring.
A runner that supports a sealed file-retirement registry may set
`project.regression.migration.retiredFiles` to an array of repository-relative
`{path, sha256}` entries. Ratchet supplies the exact sealed JSON snapshot as
`RATCHET_MIGRATION_RETIRED_FILES` to both discovery and regression. Discovery
must return its SHA-256 as `registrySha256`, and the TAP suite must emit exactly
one `# RATCHET_MIGRATION_REGISTRY_SHA256 <sha256>` line. Missing or mismatched
attestation fails closed. The runner must select retired files from this snapshot
when it is present, rather than consult mutable external registry state. The
snapshot is part of the baseline cache key. Existing configurations without this
option retain their prior runner contract and should migrate to the sealed form.

### Migration protection lifecycle

The first successfully integrated declaration records its baseline, original
activation anchor and protected declaration paths in sealed state. Later
candidates are checked against the anchor and the stored paths, so a task that
removes a declaration or replacement cannot hide that removal. Unchanged
historical declarations at the activation baseline are not automatically
activated. Rollback to an older Ratchet binary preserves the extra state field
but that older binary does not enforce this protection.

Before changing the configured baseline, set `project.regression.migration`
to the intended full SHA and invoke
`ratchet --by OPERATOR test-migration reconcile --baseline SHA` while the
discovery command is still configured. The command takes the supervisor lock,
checks every activated declaration and a clean full regression on the current
integration tip, and records the prior and new baselines, actor and tip. A
failed or interrupted reconciliation leaves the prior sealed protection in
place, so the command can be retried. The original anchor and the activated
paths remain protected after reconciliation.

To deliberately disable the protection, keep discovery configured and run
`ratchet --by OPERATOR test-migration reconcile --baseline SHA --disable`.
After the same checks pass, future changes may proceed without this guard.
The configuration can then be set to null. To re-enable it, configure discovery
and the intended baseline, and run the reconciliation command without
`--disable`. An unsanctioned config disable or baseline change fails closed.

To activate a compatible historical declaration deliberately, configure the
baseline and run `ratchet --by OPERATOR test-migration reconcile --baseline SHA
--enroll path/to/declaration.migration.json`. This validates the declaration,
the current runner's discovery, and a clean full regression before adding the
path to the protected set. Other historical declarations remain excluded.
To retire an activated declaration deliberately, use `--retire PATH` in the
same command. If protection was already disabled and the declaration was
removed, reconciliation verifies the remaining declarations and a clean full
suite before recording the explicit retirement. A later change that introduces
a declaration at that path activates it again.

Unrelated task candidates recheck discovery for activated declarations but
do not force another full suite solely because a migration was activated
previously. A change to the declaration, its retired or replacement files,
or discovered file list requires a clean full suite.

### Candidate-scoped migration transactions

For a migration that replaces a currently active regression test, an authorized
operator may add an entry to `project.regression.migration.approvedMigrations`.
Each entry has `path` and `sha256` for the exact candidate manifest,
`replacements` for every wrapper, and an explicit `inputs` array for all
transitive test dependencies. Each wrapper and input is an object with its
repository-relative `path` and exact `sha256`. The operator must review the
complete dependency list, including scripts and engine drivers. An empty
`inputs` array explicitly asserts that the replacements have no other inputs.

The approval records authority without changing the active suite. A candidate
that introduces its pinned manifest, or updates pinned inputs of an already
protected declaration, gets a candidate-only retirement registry and TAP
comparison policy. Discovery and the full suite receive the same registry and
must attest its digest. The prior full-suite TAP output must name every newly
retired description. The candidate must pass the complete suite, and changing
or removing any pinned input prevents the transaction from activating.

The policy becomes active through the normal integration compare-and-swap.
The in-flight record contains the approval identity and candidate commit, so
recovery records it if the ref moved and discards it if the ref did not.
Historical commits use only approvals whose recorded activation commits are
their ancestors. A matching declaration already on the current tip does not
activate merely because approval is added. It can be activated with the
operator's locked `test-migration reconcile --enroll` procedure after discovery
and a clean full-suite run. An approved but unaccepted candidate has no effect
on the current integration tip.

The full-suite TAP stream is a flat list of descriptions. Ratchet checks that
each newly retired description appeared in the prior suite, but cannot prove
which file emitted it. Before approving a transaction, the operator must match
each retired description to the retired file and review the replacement's
assertions and all pinned inputs. A runner with per-file test-name attestation
could provide a stronger automatic check.
