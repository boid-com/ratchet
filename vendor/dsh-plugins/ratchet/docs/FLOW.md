# Flow: commands that never wait, width, audits, assurance, rulings, flakiness, standing work

## Project authorization (26 November 2026)

In project mode, initiation delegates routine work on the approved goal. New `ratchet init` projects record `authorization.mode: "project"`; `--authorization human` explicitly selects human checkpoints. The unattended preset selects project authorization and reviewer test repair. Existing configurations without the new field retain their prior behavior; migrate through `ratchet config set authorization.mode project` or the unattended preset. Re-running init is idempotent and does not change an existing policy.

An authorized operator agent may use decision commands without another human permission step. Ratchet's implementation/review roles still cannot self-approve. Decisions use sealed writes and retain actor identity in `authorization.used` journal entries. Project mode admits planner and auditor proposals through the contract gate, reviews test repairs independently against the original goal and decisions, and rejects weakened repairs. An unavailable reviewer remains due for technical recovery, without opening a human approval question. Existing pending repair questions are transferred to review on the next tick.

Discovery proposals are validated and approved under this authority; every element requires registered checks. Preserved previews are accepted by those checks, never by invented client confirmation. Failed checks, missing artifacts, budgets, pause/halt, integrity, scope, and evidence freshness still apply. Project authorization does not promise a failed technical task will succeed, or authorize a different project.

The historical human-only policies below apply to explicit human mode. Historical trial results remain evidence of what those exact earlier versions did.


Specifications of the flow packages (FL-1 to FL-17). Each section is written for the developers of a
client, the Ratchet UI first: what a capability means, its commands and their JSON, its options, its
journal events, and the rules a client may rely on. See [the operator guide](../../../../docs/operations.md) for deployment guidance.

MUST and MAY are used as in `DESIGN.md`. Everything here is additive within configuration and state
version 1; a project that sets none of the options behaves as before.

A client decides what to offer from `ratchet version --json` `capabilities`, never from a version number.

---

## F1. Operator commands never wait for a cycle

Capability **`commands.inbox`**. Option `commands.inbox: "off" | "on"` (default `"off"`: as before).

A cycle holds the supervisor lock for its whole length, worker runs included (94% of a running project's time).
A command that needs the lock used to be a process sleeping until the cycle ended: a median of minutes,
an hour at worst. With the inbox on, such a command is queued and the cycle applies it at its next safe
point, through the command's own code, within seconds while a worker runs. The cycle stays the only
writer of the ledger: a request is applied only by the process that holds the lock.

### F1.1 Which commands

The *inbox commands*: `task add`, `task approve`, `task reject`, `task hold`, `task retry`,
`task drop-check`, `decide`, `review ack`, `ruling add`, `ruling adopt`, `ruling reject` (F7), `plan`,
`manager`. Every other lock-taking command (`sync`,
`gc`, `canary`, `trust`, `task import`, `task replace`, `goal …`, `discovery …`, `dsh setup`, `init`,
`tick`, `run`) waits for the lock as before: they are rare, slow, or read files from the caller's
directory, and they are never queued or half-applied. The lock-free commands (`pause`, `resume`, `halt`,
`unhalt`, `note`, `lessons …`, `decisions set`, `config set`, `task priority|edit|tell|cancel`) are
unchanged.

### F1.2 Queueing, waiting, answering

An inbox command that finds the lock held by a live **cycle** (`lock.mode: "tick"`) writes a request
record, sealed, to `requests/<id>.json`, journals `command.queued`, and then:

- with the global flag **`--no-wait`**: prints a receipt and exits 0:
  `{ "request": "<id>", "state": "queued", "queuedAt": "ISO" }`;
- without it: says once on stderr `queued as request <id>: …`, waits, and when the request is settled
  prints **the command's own output** (its JSON document with `--json`) and exits with **the command's own
  exit code**. While it waits it keeps `waiting/<pid>.json` as before, so older clients still show it.

The id is the client's `--request` when it is a plain name (`[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}`), else a
generated `R<time>-<hex>`. A command started again with the same `--request` finds its record and waits
for (or returns) the same outcome instead of queueing again, whether the inbox is on or off now (the cycle
drains every record on disk, so taking the lock as well would apply it twice); the same id for a different
command is refused (`E_USAGE_REQUEST`, exit 3). A free lock, or a lock held by another CLI command, is
waited for as before. With the inbox off, `--no-wait` is ignored. A command run by an agent (its
environment has `RATCHET_ROLE`) is never queued, and never attaches to a record: it waits for the lock as
before. That is advice to agents, not a barrier: an agent that unsets the variable is queued like anyone,
and a record does not prove who queued it (`--by` is what the caller says), as an agent could already wait
for the lock and run the command.

When the cycle ends (or dies) without settling a request, the waiting command takes the lock itself and
settles it; it tries for at most 2 s at a time and looks at the record again in between, so a cycle that
took the lock meanwhile settles it instead.

Leaving before the outcome:

- **Out of `--wait`**: exit **6**, "in Ratchet's hands", with the receipt `{ request, state, queuedAt }`
  (as `--no-wait`; `state` is `queued`, `deferred` or `applying`). The request stays and is applied by the
  next holder of the lock; `command show` gives its outcome. Exit 3 `E_LOCK_BUSY` is only for a command
  that is not queued (the inbox off, a lock held by another CLI command).
- **Called off (SIGUSR2, section 11.7) or stopped by the person (SIGINT, a Ctrl-C)**: if nobody has started
  applying the request it is withdrawn (state `refused`, exit 5, `command.refused` with code 5), and
  nothing is changed. If the cycle is applying it: exit 6 with the receipt; the command is not stopped.
- **Stopped by the system (SIGTERM, SIGHUP: a shutdown, a closed terminal, a killed shell job)**: the request
  stays queued, a record of what the person asked, and the waiting command exits 6 with the receipt. The
  cycle applies it once, as any queued request (FLOW.md F17.2; before FL-17 these signals withdrew it, and a
  power-off lost the person's command). `ratchet command withdraw <request>` withdraws it. The receipt
  of a queued command says so: "Ctrl-C withdraws it; closing this terminal does not; "ratchet command
  withdraw R" does".
  If this process applies it itself (the cycle had ended), the signal stops the command through its own
  path, as it would stop the command run without the inbox; the lock is released and the outcome is the
  command's own (exit 5 and state `interrupted` when it was cut short).

Exit 6 is new with the inbox and only a queued command gives it.

### F1.3 When the cycle applies a request

The cycle looks at the inbox at every step boundary from `pre-check` on, between two late verifications,
every 500 ms while it dispatches, and at its end (`close`, and an idle or skipped cycle). Requests are taken
oldest first, one at a time. For each, the mid-cycle table decides:

| Command | While a worker runs (dispatch) | Its task's try in flight | Notes |
|---|---|---|---|
| `task add` | applied | — (a new task) | the contract gate runs as for the command; the new task may start in this cycle |
| `task approve` | applied | deferred until the try ends | |
| `task reject` | applied | deferred until the try ends | |
| `task hold` | applied (a ready task) | deferred until the try ends; then refused if the task is no longer ready, as the waiting command was | to stop a running try, `task cancel <id> --hold` (section 11.9) takes no lock |
| `task retry` | applied | deferred | a running task is never failed or blocked, so this is rare |
| `task drop-check` | applied | deferred until the try ends | the check stays while a candidate is judged |
| `decide` | applied | deferred until the try ends | `decide --apply` runs a test fix: deferred to the end |
| `review ack` | applied, except while the batched suite runs beside dispatch | — | the suite may revert accepted work; deferred until it has finished |
| `ruling add`, `ruling adopt`, `ruling reject` | applied | — (no task) | a try in flight keeps the brief it was given; the next brief carries the change |
| `plan`, `manager` | deferred to the end | — | they run the planner or the manager after the cycle's own work, as the waiting command did |

A queued `review ack` records the accepted task IDs and their exact acceptance records at submission.
`--all` covers that snapshot, and later acceptances stay in review. Before applying any acknowledgment,
the cycle checks every recorded acceptance and attempt count under the lock. A changed acceptance refuses
the whole request. Older queued acknowledgments without a snapshot are refused with an instruction to submit
them again; their outcome remains in the request record. Direct acknowledgments keep their existing syntax.

"In flight" means the task has an attempt between its lease and its end (the pipeline's flows, or the
batch of the serial dispatch), or it is the gated task whose late verification runs: while a reviewer
works, the cycle looks at the inbox every 500 ms as it does while a worker runs. Nothing is applied while
the dispatcher chooses what to start next or the holds are recomputed after a try: a drain does not start
then (the next look tries again), and they wait for a drain in progress to end, which stops after the
request it is applying so that a burst of commands does not hold dispatch back. Choosing can be long: it
includes the hourly manager's run, measuring the baseline of a new tip, a task's sizing review and its
entry command; queued commands wait that long, which "within seconds while a worker runs" does not cover.
A request left waiting
holds back later requests on the same tasks, so their order is kept. A deferred request is journaled
`command.deferred` once with its reason and applied at a later drain point, at the latest at the cycle's
end, where everything open is applied. Nothing is dropped. A request runs the command's own code, as the
command would have run it after the cycle; a command of several steps that is stopped midway (the cycle
stopped by a signal or a halt) may have done part of its work, exactly as the same command stopped by a
signal would have: its request ends `interrupted`, never `refused`, and is never run again (F1.4).

A command applied mid-cycle sees the ledger as it is at that moment, as it would have after the cycle; a
stoppable command (`plan`) is refused when the supervisor is paused or halted, as before. It runs under
the configuration the cycle loaded, as everything in that cycle does: a `config set` made mid-cycle applies
to queued commands from the next cycle (a task admitted meanwhile is re-admitted at its attempt's start, as
always).

### F1.4 Exactly once

A record moves `queued` → (`deferred`) → `applying` → `applied` | `refused` | `interrupted`; every move is
an atomic read-modify-write of the sealed record under the manifest's mutex, so one process claims a
request. Applying: claim (`applying`, `applyingAt`, and `applyingSeq`, the journal's sequence number at the
claim), run the command with its options and arguments as given, with `--request <id>` and the record's
actor (never the applier's own `RATCHET_ACTOR`), its output captured; journal `command.applied` (exit 0),
`command.interrupted` (exit 5: cut short) or `command.refused` (any other exit code) carrying the output;
then write the outcome into the record. The command's own `human.action` carries `request` and `waitedMs`
(from queued to applied; FLOW.md F2 counts it).

A record found `applying` (its applier died) is never applied again. It is settled from the events after
its `applyingSeq` (never from the clock): from `command.applied`/`command.refused`/`command.interrupted`
(same output), else from a `human.action` naming the request (applied; the output is lost), else it is
`interrupted`, journaled `command.interrupted`: "the supervisor stopped while applying it and nothing of it
is in the journal: it may be partly applied. Check the ledger before running the command again." Its
outcome code is 5.

### F1.5 Reading the inbox

- `ratchet status --json` carries `inbox: [{ request, command, args, state, queuedAt, by, reason }]`, the
  requests not yet settled, when the inbox is on or request records are on disk (the key is absent
  otherwise). The cycle drains requests that are open whatever the switch says now, so a request queued
  before the inbox was turned off is still applied.
- `ratchet command show <request> [--json]`: the record, with `outcome { code, stdout, stderr }`,
  `settledAt` and `waitedMs` once settled. Read-only, no lock. Unknown id: exit 3.
- `ratchet command withdraw <request> [--json]`: withdraws a request nobody has started to apply (state
  `queued` or `deferred`): it becomes `refused` with reason `withdrawn` (`withdrawn by <actor>` with `--by`),
  outcome code 5, journal `command.refused` with code 5; exit 0 with `{ request, state: "refused" }`. A
  command waiting for it then exits 5. A request `applying`, `applied`, `refused` or `interrupted`: exit 3
  `E_TRANSITION_REQUEST`, `details { request, state }`, nothing changed. Unknown id: exit 3
  `E_NOT_FOUND_REQUEST`. No lock (one atomic change of the sealed record), so a client can withdraw while
  nothing waits for the request (after its waiter ran out of `--wait`, or after the client restarted).
- Settled records are removed by the cycle seven days after they settled.

Record: `{ id, command, args, options, json, by, queuedAt, state, reason, applyingAt?, applyingSeq?,
settledAt?, waitedMs?, outcome? }`. Every `requests/*.json` is covered by the integrity manifest: a record
written or changed outside ratchet is an integrity violation (the supervisor halts at its next
verification). Such a record is never applied or given back to a client: the cycle leaves it alone with a
log line, and `command show` or a waiting command refuses it (`E_INTEGRITY_REQUEST`, exit 1).

### F1.6 Journal

| Event | Fields | When |
|---|---|---|
| `command.queued` | `request`, `command`, `by?` | a command was queued |
| `command.deferred` | `request`, `command`, `reason` | the cycle could not apply it yet (once per reason) |
| `command.applied` | `request`, `command`, `code` (0), `waitedMs`, `by?`, `stdout`, `stderr` | applied |
| `command.refused` | `request`, `command`, `code`, `reason`, `waitedMs?`, `by?`, `stdout?`, `stderr?` | the command refused (its exit code), or the request was withdrawn (code 5) |
| `command.interrupted` | `request`, `command`, `code`, `reason`, `waitedMs?`, `by?`, `stdout?`, `stderr?` | the command was cut short while applied (code 5), or its applier died leaving no trace of it; it may be partly applied |

---

## F2. Flow measures

Capability **`flow.measures`**.

How work moves through the supervisor, computed from the journal alone: how long cycles held the lock and
where their time went, how long operator commands waited, how many flows were in flight and how much of
the worker slots they used, how long a ready task waited for a slot, tries per accepted task, integration
conflicts and replays, the time from a worker's finished run to integration, and the batched suite's
reverts. Nothing here decides anything.

### F2.1 What the journal records for it

Three fields were added where the journal could not tell. They are measurements: they change no
decision, and a reader that does not know them ignores them.

| Event | Field | Meaning |
|---|---|---|
| `tick.end`, `tick.stopped`, `tick.error` | `phases` | `{ <step>: ms }`: how long the cycle spent in each of its steps (`lock`, `sentinels`, `integrity`, `recover`, `housekeeping`, `pre-check`, `baseline`, `goal-check`, `holds`, `canary`, `verify`, `dispatch`, `batch`, `audit`, `testfix`, `split`, `plan`, `steward`, `close`), the step it ended in included. A step entered twice is summed. The steps are the ones `tick.stopped.step` already names. `lock` starts once the lock is held: the wait for it is in no step, so the steps fit in the cycle. Idle and skipped cycles do not carry it. |
| `human.action` | `waitedMs` | Milliseconds the command waited for the supervisor lock, from its first try to having it. Absent when the lock was free at the first try, so an action taken outside a cycle is journaled exactly as before. |
| `attempt.end` | `ranAt`, `ranTo` | ISO times at which the worker's run started and ended (the slot was held). Absent when the attempt ended before a run. |

### F2.2 The measures

All over a window `[from, to]`: `to` is now, `from` is `--since` or the first event, never earlier than the
first event (the journal knows nothing before it).

- **Cycles.** A cycle is a `tick.start` and its closing event (`tick.end`, `tick.idle`, `tick.skipped`,
  `tick.stopped`, `tick.error`, matched by `tick`). A cycle without a closing event (the process died) ends
  at its last event before the next `tick.start`. The last cycle, when it has not closed, is **running**: it
  holds the lock until `to` and is left out of the cycle lengths (`cycles.running`). A cycle is *working*
  unless it closed with `tick.idle` or `tick.skipped`.
- **Lock share** = the time some cycle held the lock / the window. CLI commands also take the lock, for
  short times; they are not counted.
- **Cycle length** of working cycles that started in the window: median, 90th percentile, longest; and
  per step, the total, its share of all recorded step time, and the median (from `phases`, so only for
  cycles that recorded them: `cycles.phased`).
- **Operator commands**: every `human.action` in the window, overall and by `action`: count, how many
  waited (an action without `waitedMs` did not), and the median, 95th percentile and worst wait of those
  that waited (`null` when none did).
- **Flows in flight**: an attempt is in flight from `attempt.start` to `attempt.end`. The highest number at
  once, the mean over the window, and the time spent at each number (`msAt`).
- **Worker slots**: the time worker runs used slots, never more than `parallel.max` at once, against
  `parallel.max` × the window. A run is `[ranAt, ranTo]`; for an older journal, `[attempt.start, +ms]`
  (counted in `estimatedRuns`; such a run starts too early when the attempt waited for its slot, and the
  cap keeps it from being counted twice).
- **Ready wait**: from a task's `task.status` to `ready` to its next `attempt.start`; dropped when the task
  leaves `ready` for anything but `running` first.
- **Slot wait**: from an attempt's `attempt.start` to its run's `ranAt` (the attempt waited for a runner
  slot), for runs with measured times.
- An attempt's run and its outcome: a late verification journals a second `attempt.end` (`resumed: true`,
  no run); the outcome is the last end's, the run the first end's that is not resumed.
- **Tries per accepted task**: the attempt number of each accepted attempt (mean and median).
- **Integration**: `integrate.result` events, how many were `replayed` (the tip had moved), and attempts
  that ended `integration-conflict`; both also per accepted task.
- **Worker finished → integrated**: from the run's end to its `integrate.result`.
- **The batched suite**: runs, failures, and the tasks it reverted.
- **Hours**: the window hour by hour: lock share, attempts started, accepted, mean flows in flight.

Percentiles are nearest-rank. A ratio over nothing is `null`.

### F2.3 `ratchet flow [--since <ISO | 90m | 6h | 3d>] [--json]`

Read-only, no lock. Without `--json`, lines for a person. With `--json`, one document:

```json
{
  "version": 1,
  "window": { "from": "ISO", "to": "ISO", "ms": 0 },
  "lock": { "cycles": 0, "working": 0, "heldMs": 0, "share": 0.943 },
  "cycles": { "working": 0, "running": 0, "medianMs": 0, "p90Ms": 0, "longestMs": 0, "phased": 0,
              "phases": [{ "step": "dispatch", "totalMs": 0, "share": 0.8, "medianMs": 0 }] },
  "commands": { "count": 0, "waited": 0, "medianMs": 0, "p95Ms": 0, "worstMs": 0,
                "byAction": [{ "action": "decide", "count": 0, "waited": 0, "medianMs": 0, "p95Ms": 0, "worstMs": 0 }] },
  "flows": { "maxInFlight": 0, "meanInFlight": 0, "msAt": { "0": 0, "1": 0 } },
  "slots": { "available": 1, "usedMs": 0, "share": 0.6, "measuredRuns": 0, "estimatedRuns": 0 },
  "readyWait": { "count": 0, "medianMs": 0, "p95Ms": 0, "worstMs": 0 },
  "slotWait": { "count": 0, "medianMs": 0, "p95Ms": 0, "worstMs": 0 },
  "tries": { "attempts": 0, "accepted": 0, "perAccepted": 1.9, "medianPerAccepted": 1 },
  "integration": { "integrated": 0, "replayed": 0, "conflicts": 0, "replayedPerAccepted": 0, "conflictsPerAccepted": 0 },
  "toIntegrated": { "count": 0, "medianMs": 0, "p90Ms": 0, "worstMs": 0 },
  "suite": { "runs": 0, "failed": 0, "reverts": 0, "reverted": ["T0043"] },
  "hours": [{ "from": "ISO", "lockShare": 0.9, "started": 0, "accepted": 0, "meanInFlight": 1 }]
}
```

`version` is the shape's version: a field keeps its meaning while it is 1. Fields that cannot be computed
are `null`. `phases` and `byAction` are sorted by total and by worst wait, largest first. A `--since` that
is neither an ISO time with a date and a time (`2026-11-19T08:00Z`) nor a duration is refused (exit 3).

### F2.4 The digest

`ratchet digest` ends with one line over the last 24 hours (about 210 characters). It is last, and the first
thing left out when the digest would exceed its 1,500 characters, before any escalation or title is cut.
For example:
`Flow (last 24 h): cycles held the lock 94% of the time; 20 working, median 19.6 min, longest 1.1 h;
8 of 30 commands waited, median 2.7 min, worst 1.1 h; ready to started median 7 s; 1.9 tries per accepted
task`.

### F2.5 Cost

Linear in the events: 100,000 events take about half a second.

---

## F3. Areas: work planned so that it can run side by side

Ratchet can run several tries at once when nothing they edit collides, and the scheduler finds that out task
by task, from scopes the planner writes afresh each time: consecutive tasks overlap, so it usually finds
nothing it can start beside the running one. An **area** is a named part of the repository with one queue:
the planner cuts the repository into areas once, every task names the area it works in, and the scheduler
runs at most one try per area. Tasks in different areas are independent by construction. Capability
`areas`.

### F3.1 What others may rely on

**The record** `areas.json` (state directory; sealed like `tasks/*.json`: a file there that ratchet did not
write is an integrity violation). Absent: the project has no areas.

```json
{
  "areas": [
    { "name": "lib", "paths": ["src/**", "test/lib/**"], "note": "the library and its unit tests" },
    { "name": "cli", "paths": ["bin/**", "test/cli/**"], "note": "" },
    { "name": "site", "paths": ["site/**"], "note": "the docs site" }
  ],
  "shared": ["package.json", "package-lock.json", "README.md"],
  "revision": 3,
  "at": "2026-11-20T02:00:00.000Z",
  "by": "planner"
}
```

| Field | Meaning |
|---|---|
| `areas[].name` | `^[a-z0-9][a-z0-9._/-]{0,63}$`, unique; never `shared`. FL-7's scopes, FL-4's audit and FL-8's records use it. |
| `areas[].paths` | Globs (the syntax of a task's `scope`). No glob of one area overlaps a glob of another (the batching rule, `scopesOverlap`). |
| `areas[].note` | One line for people and for the planner's prompt; may be empty. |
| `shared` | Globs every area may need (a lockfile, a root manifest). A path in `shared` belongs to no area, even when an area's glob matches it. |
| `revision` | 1, 2, … one more at every change. |
| `at`, `by` | When and by whom it was last set (`planner`, `human`, `ui:<user>`). |

**The area of a path**: `shared` when a `shared` glob matches it; otherwise the area one of whose globs
matches it (at most one can); otherwise `shared` (the remainder: a path no area claims serializes).

**A task's area**: the optional task field `area` (a name in `areas.json`, or `shared`), absent on tasks made
before areas or with `areas.enforce: "off"` and no planner area. The task record carries it when set; with
areas on (`warn` or `on`), `task show --json` carries `area` (`null` when absent) and `wait`. A task in an area may also edit the `shared` paths its scope names
explicitly; a task whose area is `shared` may edit anything its scope allows.

**Exported for other packages** (`src/areas.mjs`): `loadAreas(ctx)` → the record or `null`;
`areaOfPath(record, path)` → a name, `"shared"`, or `null` when `record` is `null`; `areaOfTask(task)` →
`task.area ?? null`. A package that scopes by area (FL-4, FL-7, FL-8) checks the capability `areas` and
treats "no record" and "a task without `area`" as **unscoped**: matched by no area.

**Configuration** `areas.enforce`: `"off"` (default), `"warn"` or `"on"`.

| `enforce` | Admission (F3.3) | Dispatch (F3.4) |
|---|---|---|
| `off` | as before; `area` is kept when given and not checked | as before |
| `warn` | a task without an area, or whose scope leaves it, is admitted; `task.area` says what is wrong | by area for tasks that have one; others as before |
| `on` | such a task is refused at admission (`invalid`: `scope: <path> is outside area <name>`, `area: the task names no area`); `task edit` that would leave it outside is refused | by area; a task without an area is not dispatched until it gets one |

**Commands** (read commands take no lock):

- `ratchet area list [--json]` → `{ "revision": 3, "enforce": "on", "areas": [{ "name", "paths", "note", "running": "T0012" | null, "ready": 2, "open": 5 }], "shared": [...] }`
  (`running`: the task whose try is in flight in it; `ready`: eligible tasks waiting for it; `open`: tasks not
  yet merged, superseded or rejected). Without a record: `{ "revision": 0, "enforce": "off", "areas": [], "shared": [] }`.
- `ratchet area show <name> [--json]` → the area and its tasks `{ id, title, status, wait }`.
- `ratchet area set --file <areas.json> [--json]` (takes the lock): validates names, overlaps and globs (an invalid
  record is refused with `E_USAGE_AREA`, exit 3, listing every problem; nothing is written), writes the record
  sealed, journals `area.changed`. A change never moves
  a task: tasks whose scope now leaves their area are listed in the answer (`outside: [{ taskId, paths }]`) and,
  with `enforce: "on"`, are not dispatched until they are re-admitted (`task edit --area`, or a plan that
  moves them).
- `ratchet task add --area <name>` and `ratchet task edit <id> --area <name>` set a task's area (journal
  `task.area`).

**Why a ready task is not running**: `status --json` `waits: [{ "taskId", "reason", "area", "by", "detail" }]`
and `task show --json` `wait` (same object, or `null`), with `reason`:

| `reason` | Meaning |
|---|---|
| `area` | another try of its area is in flight (`by`: that task) |
| `shared` | a `shared` task runs (`by`), or a `shared` path its scope names is held by `by` |
| `no-area` | `enforce: "on"` and the task has no area, or its scope leaves it (`detail`: the paths) |
| `slot` | no worker slot or no room for another flow (`parallel.max`, `parallel.inFlight`, runner capacity) |
| `serialized` | a `parallel.serializePaths` path it may edit is held by `by` |
| `scope` | its scope overlaps the scope of `by`, a try in flight (two tries that may edit one path never run together) |

Other reasons a task is not ready (dependencies, holds, budget, the window) keep their existing fields; `waits`
lists only eligible tasks that did not start. `status` (text) says it in a line: `T0014 waits for area cli
(T0012 is in it)`.

**Journal** (`FLOW_EVENT_FIELDS`):

| Event | Fields | When |
|---|---|---|
| `area.changed` | `revision`, `names`, `by` | the record was set (`names`: its area names) |
| `task.area` | `taskId`, `area`, `by`, `problems?`, `scopeFrom?` | a task's area was set at admission or changed; `problems: [{ path, reason }]` when it was admitted under `warn` in spite of them; `scopeFrom: "area"` when an empty scope was given the area's paths (F3.3) |

Measure fields (they record what happened and decide nothing; only with areas on): `attempt.end` of an
`integration-conflict` and `integrate.result` with `replayed: true` gain `areas: { own, others }`, the try's
area and the areas of the work accepted since its try started (`null` for a task without an area). `ratchet
flow --json` gains, when the window has such events or a reverted task with an area, `areas: { pairs: [{
"areas": [a, b], "conflicts", "replays" }], reverts: { <area>: n } }` (a pair's names sorted; `none` for no
area; reverts counted per area of the reverted task), and its text a line `areas: cli × lib 1 conflicts, 0
replays`. Width itself is FL-2's `flows` (`maxInFlight`, `meanInFlight`); FL-3 adds no second measure of it.

### F3.2 The caps

`parallel.max` stays 1 to 3 and `parallel.inFlight` 1 to 6. Nothing in the code depends on those numbers
(`parallel.max` sizes one semaphore per runner or `capacityKey`; `inFlight` bounds the flows of the pipeline);
they are policy, and their recorded reasons are real: parallel agents cost 1.4 to 3.3 times the tokens and help
only on separable work (`DESIGN.md` 6.2, the research table), a local model server with one slot made three
workers starve each other, and every flow in flight runs its
checks and gates on this machine and builds on an older tip. Raising them is the owner's decision; FL-3 does not change them.

### F3.3 Admission

A task is admitted (`task add`, `task import`, the planner's tasks, a split) with its area checked against the
record of that moment, under `areas.enforce` as in F3.1:

1. It names an area that exists, or `shared`.
2. Every glob of its scope lies inside its area (its literal prefix is matched by one of the area's globs, or
   the glob is one of them), or is a `shared` glob named literally. A path outside is reported as
   `{ path, reason: "outside area <name>" }`.
3. An empty scope with an area other than `shared` is given the area's paths (`scopeFrom: "area"`) before the
   record is checked (so a profile that needs a scope has one): with areas, "anything" would collide with every
   other area. `task edit --area` does the same for a task whose scope is empty.
4. A task of the supervisor's own roles (`auditor`, `steward`, `verifier`) that names no area gets the one area
   its whole scope lies in, else `shared` (`task.area` with `inferred: true`). A person and the planner name
   theirs (the planner is shown the areas, F3.5).
5. Under `warn`, a task without an area is admitted and `task.area` (`area: null`) carries the problem.

### F3.4 Dispatch by area

With `areas.enforce` `warn` or `on`, in both dispatch loops:

- at most one try in flight per area. A try holds its own area **and every area its paths reach**: under `warn`
  a scope may leave its area, and the paths outside hold the areas they may touch (a glob without a literal
  prefix, `**/x`, reaches every area). A task without an area holds the areas its scope reaches; two tasks
  without an area are held, in a batch, to the disjoint-scope rule as before;
- a `shared` task, and any task whose scope is empty, starts only when no try is in flight, and nothing starts
  beside it;
- and, whatever the areas say, two tries whose scopes overlap never run together: the disjoint-scope rule is
  kept for every pair of a batch and against every try in flight (found in review: a shared glob spelled two
  ways, a path no area claims, areas that do not exist). Scopes that stay inside two areas never overlap, so it
  costs a well-cut plan nothing;
- a task that names `shared` paths in its scope waits while another try in flight names the same path;
- `parallel.max`, `parallel.inFlight`, runner slots, resource leases, holds and the window apply as before;
- without the pipeline, a batch is the first eligible task and further eligible tasks of other areas, up to
  `parallel.max` (areas take the place of the disjoint-scope rule; dependencies still split a batch);
- the order among eligible tasks is unchanged (section 6.2): an area's queue is its tasks in that order.

FL-1's `t.choosing` and `t.inFlight` keep their meaning in both loops.

### F3.5 The planner plans for width

With areas on and a record, the planner's prompt shows the areas (name, paths, note), each area's queue (open,
ready, running), how many tries can run at once (with the pipeline `min(parallel.inFlight, parallel.max)`,
without it `parallel.max`, and never more than the number of areas), and asks for tasks that keep that many
areas busy, each with `area`, with work that needs two areas split into two tasks linked by `deps`. Without a
record it is asked to propose areas in `plan.json` (`"areas": [{ name, paths, note }]`, `"shared": [...]`)
beside the tasks; the supervisor validates the proposal as `area set` does and writes it (`by: "planner"`,
journal `area.changed`) before the tasks are admitted. A proposal that does not validate is not written; the
plan's `result.json` says so (`areas: { written: false, problems }`), and its tasks are admitted or refused
under `enforce` as if none had been proposed. The plan's schema gains `area` per task and the optional `areas`
and `shared`.

### F3.6 The steward with width

QE-4's maintenance task takes "the worker slot that would be empty". With areas the eligible tasks are first
narrowed to those whose areas are free now; "the slot would be empty" then means that no builder task among them
could start, so a maintenance task in a free area starts beside the running tries while the builders' areas are
busy, even at its capped share. Below the share it goes first as before. The share (`stewardship.maxShare`) is
counted, as before, over the newest ended worker tries of the project, whatever slot they ran in.

## F4. The requirement audit

Capability **`audit.requirements`**.

A table of every requirement and each of its acceptance statements: which accepted tasks claim it, which
check proves it and whether that check passed (at acceptance, and on the current integration tip), who
checked it (F5), and a status per requirement. The supervisor builds the table from the ledger alone; the
auditor may add, for a requirement that is `partly`, one sentence saying what is missing and a proposed
task. The supervisor keeps such a sentence only when the ledger agrees that the proof it names is missing:
the auditor never changes a status. Each run is a sealed record, so a client can show the table over time.

Nothing here accepts, rejects or holds work. A failing proof is reported, not acted on.

### F4.1 What others may rely on

These names and shapes are fixed for version 1; later additions are new optional fields.

- **Capability** `audit.requirements` in `ratchet version --json` `capabilities`.
- **Records** `audits/requirements/<n>.json` in the state directory, `n` = 1, 2, …, each written once
  and sealed by the integrity manifest (section 9.6): a changed or removed run, or a run file ratchet did
  not write, halts the supervisor like any sealed file. The newest 30 runs are kept; an older one is
  removed (a sealed removal) with its outputs when a run is sealed. The shape is the `run` below.
- **Commands** (F4.4): `ratchet audit requirements [--no-auditor] [--json]` (takes the supervisor lock,
  makes a run) and `ratchet audit requirements --show [N | last] [--json]` (no lock, reads a run).
- **Journal**: `audit.requirements` once per run, and `audit.requirements.refused` once per auditor line
  the supervisor did not keep (F4.6). Fields in F4.7.
- **Configuration** `requirementAudit` (F4.5), off by default.

A run (`--json` prints the same object):

```json
{
  "version": 1,
  "n": 7,
  "at": "2026-11-20T09:00:00.000Z",
  "trigger": "schedule",
  "tip": "<integration commit the run judged>",
  "sources": { "mission": true, "discovery": 3 },
  "counts": { "works": 12, "partly": 5, "open": 2, "wrong": 0, "noTask": 1 },
  "requirements": [
    {
      "id": "R07",
      "from": "discovery",
      "disposition": "required",
      "source": "LEVEL REQUIREMENTS",
      "status": "partly",
      "tasks": { "accepted": ["T0066"], "open": ["T0081"] },
      "statements": [
        {
          "index": 7,
          "label": "R07-08",
          "text": "R07-08: Each level has a meaningful optional route and three optional relics",
          "status": "proven",
          "claimedBy": ["T0066"],
          "proofs": [
            {
              "test": "check:T0066:main",
              "kind": "task-check",
              "task": "T0066",
              "check": "check",
              "cmd": "node --test test/contracts/jungle-rejoining-loop.test.mjs",
              "atAcceptance": { "state": "pass", "commit": "<accepted candidate>", "attempt": 1 },
              "onTip": { "state": "pass", "commit": "<tip>", "at": "2026-11-20T08:59:41.000Z" },
              "flaky": null
            }
          ],
          "assurance": null
        }
      ],
      "missing": null,
      "proposed": null
    }
  ],
  "unlinked": { "count": 36, "tasks": [{ "id": "T0003", "status": "merged", "title": "…" }] },
  "flakiness": "not-recorded",
  "assurance": "not-recorded",
  "auditor": null,
  "changes": { "since": 6, "status": [{ "id": "R04", "from": "partly", "to": "works" }] },
  "acceptedTotal": 75,
  "proofResults": { "check:T0066:main": { "state": "pass", "commit": "<tip>", "at": "2026-11-20T08:59:41.000Z", "tail": "" } }
}
```

- `sources.mission`: whether `mission.requirements` has any requirement; `sources.discovery`: the revision
  of the approved discovery plan, or null.
- `requirements` is ordered as the sources list them, mission first. Excluded requirements are not rows.
- `statement.status` (F4.3): `proven`, `failing`, `flaky`, `unproven` or `unclaimed`.
- `proof.test`: the test id of the proof's check as the test catalogue names it
  (section F11): `check:<taskId>:main` for a task's `check`,
  `check:<taskId>:<checkId>` for an extra check, `mission:<requirementId>:<n>` for the requirement's mission
  check at position `n` (from 0) of `mission.requirements.<id>.checks`. F8's flaky ledger is keyed by it.
- `proof.kind`: `task-check` (a task's `check`), `extra-check` (one of its `extraChecks`, `check` is its
  id) or `mission-check` (`task` and `atAcceptance` are null, `check` is the structured check's command,
  and the proof also carries `requirement` and `index`).
- `proof.assurance`: the F5 level of the proof's task (null for a mission check, and without F5, where only
  `claimed` is known, from the task's `self-graded` flag).
- `proof.heldOut`: `true` for a reviewer's held-out check (an extra check of origin `verifier`): it runs
  only with its hidden files, so it is never re-run on the tip and never judged by a run there; its result
  at acceptance stands, and its command is never shown to the auditor.
- `proof.atAcceptance.state` and `proof.onTip.state`: `pass`, `fail` or `undetermined`; `atAcceptance` is
  null when the accepted try's gate receipt cannot be read (a `satisfied` task has none: its check passed
  before any change); `onTip` is null when the proof has not been run on the run's `tip`, and carries
  `tail` (the end of the re-run's output, at most 1,500 characters) when the run re-ran it.
- `proof.flaky`: `true` when F8's flaky record of that check is open (`openFlaky(ctx)` has its `test`),
  `false` when F8 is present and has none, `null` when F8 is not; the run's `flakiness` is then
  `"not-recorded"` once (`"recorded"` with F8), and so is `assurance` without F5.
- `statement.assurance`: the highest F5 assurance level (F5.4 `assuranceOf(task).level`, compared by its
  index in `ASSURANCE_LEVELS`: `none`, `claimed`, `checked`, `reviewed`, `seen`) among the accepted tasks
  whose proof makes the statement `proven`, or null when F5 is not present (capability `assurance` absent)
  or the statement is not proven.
- `missing`, `proposed`: the auditor's kept sentence and the id of the task proposed for this
  requirement (F4.6); null otherwise. Only a `partly` row carries them.
- `auditor`: null when no auditor ran, else `{ "runner", "result", "kept", "refused", "proposed": [ids] }`
  (`result`: `ok`, `undetermined`, `blocked`, `nothing-to-do`).
- `changes.status`: requirements whose status differs from run `since` (the previous run), with both
  statuses (`from` null for a requirement new since then); `since` is null for the first run.
- `acceptedTotal`: how many tasks were accepted when the run was made (the schedule counts from it);
  `proofResults`: the newest result of each task check the table names, on whatever tip, carried into the
  next run (a result counts as `onTip` only while its commit is the tip).

### F4.2 Requirements, statements and claims

Requirements come from two places, both sealed: `mission.requirements` in `config.json` (`from:
"mission"`) and the requirements of the approved discovery plan in `discovery.json` (`from:
"discovery"`). A requirement with disposition `excluded` is not a row. Each acceptance statement of a
requirement is a statement row; its `label` is the `ID:` it starts with, when it has one (`R07-08: …`), as
`requirementTrace` resolves labels: a label two requirements share, or that is itself a requirement id,
is no label.

A task **links** to a requirement when its `requirements` names the requirement's id or one of its
statements' labels (a discovery task also needs the requirement in its element's list, as today). A
linked task **claims** a statement when one of the task's acceptance statements is the statement's text
verbatim, or contains its label as a whole word (`R07-08 / M10-J-E slice: …` claims `R07-08`), or when
the task's `requirements` names the label itself.

Superseded and rejected tasks link and claim nothing. A task is **accepted** when its status is
`accepted`, `merged` or `satisfied`; **open** when it is any other status.

**Unlinked work**: every task that is neither superseded nor rejected and links to no requirement, in
`unlinked` with its id, status and title, and their count.

### F4.3 Proofs and statuses

A statement's **proofs** are:

- for each accepted task claiming it through its acceptance statement `j`: the task's `extraChecks` whose
  `acceptance` is `j`, or, when it has none, the task's `check` (the check that accepted the task's
  acceptance as a whole);
- for each accepted task claiming it only by label in `requirements`: the task's `check`;
- every structured check the requirement lists in `mission.requirements.<id>.checks`.

`atAcceptance` is the result in the gate receipt of the task's accepted try (`gate.json` of
`accepted.attempt`); a mission check has none. `onTip` is a result whose commit is the run's `tip`: for a
mission check, from `state.missionEvidence` when its commit is the tip; for a task's check, from the
run's own re-runs (F4.5 `rerun`), or carried from an earlier run with the same tip.

A proof **holds** when its newest known result is `pass` (on the tip if known, else at acceptance), its
flaky record, if F8 is present, is not open, and its task's F5 level is not `claimed`: a task accepted on a
check the worker could change (`self-graded`) proves nothing independently, however often its check
passes. F5's level is taken with the task's element acceptance and with FL-11's batched suite (a task whose
full suite has not passed yet is at most `checked`). A statement is:

| Status | When |
|---|---|
| `failing` | some proof's `onTip.state` is `fail` |
| `proven` | not `failing`, and some proof holds |
| `flaky` | not `failing`; it has proofs, every one passed but at least one is flaky and none holds |
| `unproven` | claimed by an accepted task, but no proof holds and it is not `flaky` |
| `unclaimed` | no accepted task claims it, and no mission check proves it |

A requirement is:

| Status | When |
|---|---|
| `wrong` | some statement is `failing` |
| `works` | every statement is `proven` (a requirement without statements: some linked task is accepted) |
| `partly` | some linked task is accepted, or some statement is `proven`, and the requirement is not `works` or `wrong` |
| `open` | no linked task is accepted and no statement is proven, but a linked task is open |
| `noTask` | no task links to it and no statement is proven |

A `flaky` statement makes its requirement `partly`, never `works`: a flaky check proves nothing.

### F4.4 Commands

`ratchet audit requirements [--no-auditor] [--json]` takes the supervisor lock (it waits as any locked
command does), builds the table, re-runs proofs on the tip (F4.5 `rerun`), asks the auditor when
configured and not `--no-auditor` (F4.6), seals the run, journals `audit.requirements` and `human.action`
(`action: "audit.requirements"`, `n`, with the actor's `by` and `request`) and prints the run:
in plain text one line per requirement (`R07 partly: 9 of 12 statements proven; R07-03 unclaimed; …`), the
unlinked count and what changed since the previous run. Exit 0.

`ratchet audit requirements --show [N | last] [--json]` takes no lock and prints a sealed run (default
`last`); exit 4 when there is none.

### F4.5 Configuration and schedule

```json
"requirementAudit": { "everyAccepted": 0, "everyTicks": 0, "rerun": 0, "auditor": false, "maxProposals": 2 }
```

- `everyAccepted`, `everyTicks`: a run is due in a cycle when that many tasks were accepted since the last
  run, or that many cycles started a try since it (0 switches a rule off; both 0, the default, means runs
  happen only on demand). Counted in `state.requirementAudit` (`{ activeTicks }`, optional: absent means
  0) and from the ledger (tasks accepted now against `acceptedTotal` in the last run).
- `rerun` (0 to 200): how many task-check proofs a run re-runs on the tip, each in a fresh scratch
  repository after `project.setup`, each for at most its check's timeout and all of them (setups
  included) within `audit.timeoutSec`; 0 (default) re-runs nothing. Held-out checks are never re-run. A
  run skips the proofs already run on this tip and chooses those that failed on a tip before, then those
  never run, then the oldest. The integrity manifest is verified after the re-runs, before the run is
  sealed. The lock is held, in the worst case, for `audit.timeoutSec` of re-runs, the auditor's call
  (bounded by its runner's limits) and the contract gate of at most `maxProposals` tasks.
- `auditor`: whether a run asks `roles.auditor` about the `partly` requirements (F4.6); it needs
  `roles.auditor`, and a frontier budget that allows the call.
- `maxProposals`: the most tasks one run may propose (0 to 5).
- A scheduled run happens in a cycle that does other work, after it; it never makes an otherwise idle
  cycle busy, and a cycle that only audited, planned or reviewed does not count toward `everyTicks`.
- A scheduled run that fails (an error, not an integrity violation or the supervisor being stopped) is
  logged and skipped; the cycle goes on with its other steps. It counts as a run for the schedule
  (`state.requirementAudit.failedAcceptedTotal`), so it is tried again at the schedule's next step, not
  in every cycle.

### F4.6 The auditor's part

When asked, the auditor (`roles.auditor`, run in a scratch repository of the tip, its record under
`audits/requirements/<n>/`) is given the `partly` requirements with their statements, the accepted tasks
that link to them and their checks, and writes `requirements.json` with at most one line per requirement:
`{ "lines": [{ "requirement": "R07", "statements": [3], "missing": "<one sentence>", "task": { …a task of a plan… } | null }] }`.
`statements` are indexes into the requirement's acceptance (from 0). An answer that cannot be read leaves
the run without the auditor's part (`auditor.result` `undetermined`); the table is sealed all the same.

The supervisor keeps a line only when every statement it names is, in the table, not `proven`
(`unproven`, `unclaimed` or `flaky`), and the requirement is `partly`. A kept sentence is one clean line
(control characters and runs of white space become one space), at most 400 characters. A line naming a proven statement,
an unknown requirement or a requirement that is not `partly` is refused: it is left out of the run and
journaled as `audit.requirements.refused` with the reason. The auditor's answer changes no status.

A kept line's task, when given, is submitted with origin `auditor` through the normal contract gate
(`submitTasks`), with its contract files (`contractFiles`, read from the auditor's directory as the
planner's are) and its check's timeout bounded by `audit.timeoutSec`. It must name the requirement in
`requirements`, carry the named statements verbatim in its `acceptance`, and, for a requirement of the
discovery plan, name an element that lists the requirement; otherwise only the task is refused (the
sentence is kept); so is a task that is malformed (it does not void the other lines). At most
`maxProposals` per run; a requirement that already has an open task proposed by an earlier run gets no
second one. An admitted task always waits as `proposed` for `ratchet task approve`, whatever
`plan.approval` says: the gate checks that its check fails now and passes later, not that it exercises the
statement, and the role that reported the gap does not close it unseen. Such a task waits for a person by
design: under `"contract-gate"` it is not an admission an interruption cut short (DESIGN.md 7.7), so no plan
run re-gates it in place of the planner; it does not stand for planned work that automatic planning waits for
(it still counts toward `plan.maxPending`); and the digest and `CHECKPOINT.md` list it as awaiting approval. On acceptance its check proves the
statements its acceptance carries, and the next run shows them `proven`.

### F4.7 Journal events

| Event | Fields |
|---|---|
| `audit.requirements` | `n`, `trigger` (`schedule`, `command`), `tip`, `counts` (as in the run), `unlinked` (count), `rerun` (proofs re-run), `kept`, `refused`, `proposed` (task ids) |
| `audit.requirements.refused` | `n`, `requirement`, `statements` (indexes), `reason` |

### F4.8 The digest

When a run exists, `ratchet digest` and `status` start with one line: `Requirements (audit 7, <age>): 12
works, 5 partly, 2 open, 0 wrong, 1 no task yet; since audit 6: R04 partly → works.`

---

## F5. Assurance: who checked it

Capability **`assurance`**.

One value per piece of finished work says who has checked it. It is **derived** from the sealed ledger every time
it is shown, never stored as a claim of its own, and never read from evidence files (which code run in a gate can
write). One function decides it (`assuranceOf` in `src/assurance.mjs`); its table test covers every combination
of what the ledger holds.

### F5.1 The levels

Ordered, lowest first; a piece of work has the highest level that holds.

| Level | Holds when |
|---|---|
| `none` | nobody has said the work is done |
| `claimed` | the worker's last try reported done, but the work is not accepted; or it was accepted on a check the worker could change (flag `self-graded`) and nothing above holds |
| `checked` | the task is `accepted` or `merged`: its own check and the done gate passed on the integrated work (its receipt), and its check is protected |
| `reviewed` | `checked`, and an independent review passed with nothing left open. The accepted try's own record decides (NX-10): its review decision is `verified` (or `deferred`), its look (FL-6) was looked at, and no follow-up of the task (`followUpsOf`: origin `verifier`, depending on it, from a counterexample or an observation) is unfinished; where the follow-ups are not at hand, the task's `deferred` flag stands for an open one. A try accepted before this package recorded no decision on its attempt: then the flags in `NOT_REVIEWED_FLAGS` (`unverified`, `objection`, `deferred`, and FL-6's `not-looked-at`) decide |
| `seen` | the task is accepted or merged and a person acknowledged it (`review ack`, one by one or `--all`: `review.ackedAt`), or the client accepted the product element it was made for (discovery; a discovery record that cannot be read counts as not accepted, and never makes a read command fail). A person's acknowledgement counts even where nothing below did: the levels say who looked, not that the lower ones were done |

A flag that stays on a task from an earlier try does not decide where the accepted try has its own record: a task's
flags are never removed, and before NX-10 one left by an earlier try (an objection to another candidate, or
`deferred` from a hidden check split off before the accepted try) kept cleanly reviewed work `checked` for ever, even
after its follow-up was done.

**The batched suite (FL-11).** Under `project.regression.schedule: "batched"` a task is accepted on its own tests and
the full suite runs on it later. Until the suite has passed on a commit that contains it (`suitePending` in
`src/batch.mjs`), its level is at most `checked`, and its first gap is "the full suite has not run on it yet".
`task show`, `status`, the digest, the progress report and the page all apply it.

### F5.2 Where a client reads it

- **`ratchet task show <id> --json`**: for a task with status `accepted` or `merged`, a top-level field
  `assurance: { level, basis, gaps }`: `level` as above; `basis`, sentences saying what holds, lowest first;
  `gaps`, sentences saying what the levels above would need (what nobody did). Absent for every other status, so
  the output of a task that is not finished is the stored record, as before. The text form gains one line
  `assurance: <level> (<basis joined>)`.
- **`ratchet status --json`**: `assurance: { done, counts: { none, claimed, checked, reviewed, seen },
  checkedOnly: [taskId…], claimedOnly: [taskId…] }` over the tasks that are `accepted` or `merged` (`done` is
  their number; `none` is always 0 there and is listed so that every level has a key).
- **`ratchet digest`**: a line `Who checked it: 69 done: 12 seen, 49 reviewed, 8 checked only; checked only: T1,
  T2 …`, naming what only the gate checked.
- **The progress report** (`ratchet progress --json`): `assurance`, the same shape as in `status`, and the line
  `Who checked the finished work: …`.

### F5.3 What the worker says it did not do: `open` and `notVerified`

Two optional fields of the worker's report (section 8.2 of DESIGN.md), lists of strings:

- `open`: what the worker left undone or is unsure of;
- `notVerified`: what it claims but did not run (a command it could not run, a case it did not try).

A single string counts as a list of one; any other value, and blank items, are dropped. **Neither field can make a
report invalid, and neither fails a try.** Kept: at most 20 items of each, each cut to 500 characters. They are
stored on the try's attempt record in the sealed ledger, as `attempts[n].open` and `attempts[n].notVerified`, and
only when non-empty, so `task show` shows them with the try.

Two options, in a configuration block of their own, both off by default:

| Option | Default | Effect |
|---|---|---|
| `reportGaps.brief` | `false` | the worker's brief describes the two fields and what they are for, and says who reads them first: the operator, and the reviewer only when `reportGaps.reviewer` is on; the plugin's `ratchet_report` tool shows them as `open` and `not_verified` |
| `reportGaps.reviewer` | `false` | the reviewer's prompt quotes them, as the worker's own words, each item on one line (a newline in it cannot start a heading of the prompt), under "What the worker says it did not do", to say where to look harder. Off by default because the reviewer's prompt otherwise carries nothing a worker wrote (DESIGN.md section 7.4) |

The outputs of F5.2 (the `assurance` fields and lines) are shown whatever these options say: they read only what
the ledger already holds and decide nothing.

### F5.4 For other packages

- `src/assurance.mjs` exports `ASSURANCE_LEVELS` (the five levels, lowest first), `assuranceOf(task, {
  elementAccepted, suitePending, followUps })` → `{ level, basis, gaps }` (`followUps` from `followUpsOf(tasks,
  id)`, NX-10), `assuranceCounts(tasks, elementAccepted?)`, and
  `NOT_REVIEWED_FLAGS` (flag → the sentence a gap shows). **A package that adds a reason why a review did not
  fully pass adds its flag there** (FL-6: a look that no reviewer looked at), and such a task stays `checked`.
- FL-4 (requirement audit) defines a requirement statement's assurance from the levels of the tasks that prove
  it (FLOW.md F4).
- The levels compare by their index in `ASSURANCE_LEVELS`.
- No journal events: assurance is derived, so nothing new is written when it changes.

---

## F6. Review that can say more than a command, and that looks

Three capabilities, each detectable on its own:

| Capability | What a client may rely on |
|---|---|
| **`verify.observations`** | the verdict's `observations`, their re-checked evidence in `verify.json`, the decision `observation`, follow-up tasks with `finding.kind: "observation"` |
| **`task.look`** | a task's `look` recipe, its images in the try's evidence and in the attempt record, the flag `not-looked-at` |
| **`verify.ambiguities`** | a reviewer's ambiguities as escalations of kind `ambiguity` on the task |

Built on the converging review of `QUALITY.md` Q10 (QE-15, QE-16): observations defer to follow-up tasks
by the same rounds and bounds as late counterexamples, and never become hidden checks.

### F6.1 Options

```jsonc
"verification": { "observations": "off", "ambiguities": "keep" }
"runners": { "<name>": { "vision": false } }
```

| Key | Values | Meaning |
|---|---|---|
| `verification.observations` | `"off"` (default), `"advise"`, `"block-on-high"` | `off`: the reviewer is not asked for observations and any it writes are ignored; the reviewer's prompt is unchanged. `advise`: observations are asked for, re-checked and recorded; none changes a decision. `block-on-high`: as `advise`, and a `high` observation whose evidence holds fails the try (F6.3). Whether a project may choose `block-on-high` is the owner's decision 4 of the brief; `advise` is the recommendation. |
| `verification.ambiguities` | `"keep"` (default), `"ask"` | `keep`: as before, ambiguities are stored in `verify.json` and reach nobody. `ask`: each becomes a question on the task (F6.5). |
| `runners.<name>.vision` | `false` (default), `true` | The runner can read image files it is pointed to (a Claude model through the `claude` preset can). Only a reviewer runner with `vision: true` is given a look's images. |

`verification.deferFromRound` and `verification.maxDeferred` (Q10) bound observations as well (F6.3).

### F6.2 Observations in the verdict

With observations on, the reviewer's prompt asks for a third list beside `counterexamples` and
`ambiguities`. A verdict without it parses exactly as before.

```jsonc
"observations": [
  { "title": "short name",
    "statement": "what is wrong, said so that a worker can act on it",
    "severity": "low" | "medium" | "high",
    "evidence":
        { "kind": "measurement", "cmd": "node bench.mjs", "timeoutSec": 60, "files": { "bench.mjs": "…" },
          "limit": 500, "worse": "above" | "below", "unit": "ms" }
      | { "kind": "reading", "path": "src/mask.mjs", "from": 10, "to": 24 }
      | { "kind": "look", "image": "narrow-dark.png", "region": "the counts beside each row" } }
]
```

- At most `MAX_OBSERVATIONS` (5) are examined; the rest are recorded as `ignored`.
- **Measurement.** The command prints a line `RATCHET-MEASURE: <number>[ <unit>]`. The supervisor runs it
  as it re-runs a counterexample: a fresh copy of the candidate, `project.setup` first, the `files` written
  first (new paths only, the rule of section 3). The last `RATCHET-MEASURE:` line of the supervisor's own
  run is the number (`measured`). With `limit` and `worse`, the observation is **reproduced** when the
  supervisor's number is worse than the limit (above it, or below it); without them it is recorded and
  never reproduced. A run that times out or cannot start is `undetermined`.
- **Reading.** `path` must be an acceptable agent path (section 3) of a file of the candidate, `from` and
  `to` line numbers (1-based, inclusive, at most 200 lines). The supervisor reads those lines from the
  candidate itself (`quote`); a path or range that does not exist makes the observation `invalid`.
- **Look.** `image` must name an image of this try's look (F6.4) that the reviewer was given; `region`
  says where to look. Any other name is `invalid`.
- An observation is never a hidden check, and its command and files are not held out: unlike a
  counterexample it gives nothing away.

`verify.json` gains `observations`, one entry per observation:

```jsonc
{ "index": 0, "title": "…", "statement": "…", "severity": "high",
  "evidence": { "kind": "measurement", "cmd": "…", "timeoutSec": 60, "files": {}, "limit": 500, "worse": "above", "unit": "ms" },
  "state": "reproduced" | "not-reproduced" | "recorded" | "quoted" | "seen" | "invalid" | "undetermined" | "ignored",
  "measured": 5012,          // measurement: the supervisor's number, or null
  "quote": "…",              // reading: the lines as the candidate has them
  "confirmed": true | false | null,   // block-on-high, high reading or look: the second reviewer's answer
  "consequence": "advice" | "failed" | "deferred",   // "dropped" only in a record made before FL-18
  "followUp": "T0042" }      // when it was deferred
```

`state`: a measurement is `reproduced`, `not-reproduced` (it ran; the number is not worse than the limit),
`recorded` (it ran without a limit) or `undetermined`; a reading is `quoted`; a look is `seen`; any of them
`invalid` when its evidence does not exist or breaks the path rule.

### F6.3 What an observation does

| `verification.observations` | Consequence |
|---|---|
| `off` | none; not asked for, not read |
| `advise` | none on the decision. Recorded in `verify.json`; told to the next worker when the try fails for another reason (a reproduced counterexample) |
| `block-on-high` | a `high` observation **holds** when its measurement is reproduced, or, for a reading or a look, when a second fresh reviewer agrees (below). If the review would otherwise let the candidate proceed (`verified`, or an `objection` under `onUnreproduced: "flag"`), a holding observation fails the try: decision **`observation`**, attempt outcome `verify-fail` (a round, as section 6.3 counts them). A reproduced counterexample keeps decision `verify-fail`; the observations go into its feedback |

**The second reviewer** (block-on-high, a high reading or look): a fresh run of the runner that reviewed,
shown only the observation's statement and its evidence (the quoted lines, or the image and region; never a
hidden check), writes
`confirm.json`: `{ "agrees": true | false, "reason": "…" }`. Only `agrees: true` confirms; a run that ends
undetermined does not. At most three are asked per verification, high observations first in their order.

**Rounds and bounds (Q10).** From round `verification.deferFromRound` on (the round being decided is
`verifyRounds + 1`), a holding observation no longer fails the try: it becomes a **follow-up task** and the
candidate is judged without it (decision `deferred`, flag `deferred`, as for a late counterexample, also
under `lateFindings: "block"`, so that a review with observations always converges). The follow-up: origin
`verifier`, depends on the task and is ordered 50 after it, the task's acceptance statements, check, scope,
protected globs, element and requirements, its profile, rewrites (with their kill set) and look (NX-10, as for a
counterexample's follow-up, `QUALITY.md` Q10), a goal that quotes the observation and its evidence, **no**
hidden check, `finding: { kind: "observation", key: "observation:<task>:<hash>" }`, `ready` at once. Its check
passes before any work (it is the parent's), and no check proves the observation, so re-admission never closes
it as `satisfied`: it proceeds to a worker, whose change the review judges (DESIGN.md 6.3 step 3). At most
`maxDeferred` follow-ups per task in all (counterexamples and observations together), none for a task that is
itself a follow-up; an observation whose follow-up exists and is unfinished stays with it. An observation
that cannot become a follow-up is never dropped (the owner's decision on review finding QM5, F18): nothing of the
verdict is deferred and the try is judged as under `"block"` (QUALITY.md Q10): with reproduced
counterexamples they fail it, without them the holding observation does (`consequence: "failed"`), and
`verify.result` carries `heldBack`.

**The next brief.** When a try fails `verify-fail` (by a counterexample or by an observation), its feedback
carries every valid observation in full: title, severity, statement, and the evidence as the supervisor
found it (the command and the number it printed, the path and lines, the image's name and the region),
under the heading "The reviewer observed". A deferred observation is in its follow-up's goal instead. Nothing
held out reaches either (principle 6): every name of a file of the task's hidden checks, and of the
counterexamples reproduced in the same review, is hidden in what is told, and a measurement whose command or
files use one of them (by name or by content) is told by its number only.

Journal: `verify.result` gains `observations` (how many were examined) and `held` (how many held) when
observations are on; `task.deferred` gains `observation: true` for a follow-up made from an observation
(F6.7).

### F6.4 Looks

A task MAY carry a `look`: `{ "cmd": "node look.mjs", "timeoutSec": 120 }`. It is set like the check:
`task add … --look CMD [--look-timeout S]`, `task edit <id> --look CMD [--look-timeout S] | --no-look`, a
planned or imported task's `look` field.

After the done gate (and the metric gate) passed and before the review, the supervisor runs `look.cmd` on a
fresh copy of the candidate, after `project.setup`, with the environment variable **`RATCHET_LOOK_DIR`**
naming an empty directory under the work root (outside the repository and the state directory, as the work
root always is). The command runs as a check runs, through the same executor. Every image (`.png`, `.jpg`,
`.jpeg`, `.webp`, `.gif`) and short clip (`.mp4`, `.webm`) the command leaves at the top of that directory,
at most 12 regular files of at most 8 MB each, is copied into the try's evidence under `look/`, each read
through one descriptor opened without following links; the rest (links, directories, other files, files over
the bounds) is left out and counted. `look/look.json` records
`{ cmd, state: "ok" | "failed" | "undetermined", exitCode, images: [{ name, bytes, sha256 }], skipped,
detail }`. A look that fails or makes no image never fails the try; the review goes on without it.

The review: a reviewer runner with `vision: true` gets copies of the images and is asked to judge them as
the owner would ("can he tell in ten seconds what he came for?"); its observations may cite them (F6.2).
A reviewer runner without vision is not given them, and a look that made no image has nothing to show: either
way the try is recorded **not looked at** and the task gets the flag **`not-looked-at`**. No failure follows from it, and a client MUST NOT count such a review as
having seen the product (FL-5: its assurance stays `checked`).

The attempt record gains `look`: `{ "images": [{ "name": "narrow-dark.png", "bytes": 48213, "sha256": "…" }],
"looked": true | false, "state": "ok" | "failed" | "undetermined" }`, sealed with the task, so `task show
--json` lists a try's images; the files are in the try's evidence at `look/<name>`.

Journal: `look.result` (F6.7).

### F6.5 Ambiguities reach a person

With `verification.ambiguities: "ask"`, each ambiguity of a verdict (at most three, each at most 2,000
characters, none whose text an open question of the task already asks) opens an escalation of kind
**`ambiguity`** about the task: the question is the reviewer's text, the recommendation says how to answer.
It holds nothing back: the task goes on as the review decided, and the question counts toward no queue
limit. It appears in `status` (`escalations`), `escalations`, and `task show`.

`ratchet decide <id> "<answer>"` answers it as any escalation: the answer is a ruling. With
`rulings.scoped: false` (FL-7's default) it is written to `DECISIONS.md` as today (its heading names the
task). With `rulings.scoped: true` it is an adopted ruling scoped to the task, `{ tasks: [<taskId>] }` (F7;
`--scope` overrides it): the task's briefs carry it in full, other briefs name it in one line.

### F6.6 Names a client meets

The new escalation kind, task flag and structured output are kept in lists of their own beside the ones
DESIGN.md enumerates (`FLOW_ESCALATION_KINDS`, `FLOW_TASK_FLAGS`, `FLOW_STRUCTURED_NAMES`), as the flow
packages' journal events are: a reader that knows only DESIGN.md's lists ignores them. While a look runs,
`activity.json` shows it as a `verify` activity whose detail starts with `look:`.

### F6.7 Journal events

| Event | Required fields | Meaning |
|---|---|---|
| `look.result` | `taskId`, `attempt`, `state`, `images` | a try's look ran: `state` `ok`, `failed` or `undetermined`; `images` how many were kept |

Fields added to events that already exist (old readers ignore them): `verify.result` `observations` and
`held` (counts, present only when observations are on); `task.deferred` `observation: true`.

## F7. Scoped rulings

Capability **`rulings.scoped`**. Option **`rulings.scoped`** (boolean, default `false`). With it off, nothing
here applies: `decide` appends to `DECISIONS.md`, every brief includes that file whole, and `ratchet ruling
add|adopt|reject` refuse with `E_USAGE_RULINGS` (exit 3) naming the option.

With it on, a ruling is a sealed record: numbered, short, with its reason, and a **scope** that says whom it
concerns. A brief includes in full the rulings that concern its task and role, and one line for each other.
`DECISIONS.md` becomes generated from the records, so that every reader of it keeps working.

### F7.1 What others may rely on

**The record** `rulings/<n>.json` (state directory; sealed like `tasks/*.json`: a file there that ratchet did
not write is an integrity violation):

```json
{
  "n": 7,
  "state": "adopted",
  "at": "2026-11-19T11:20:00.000Z",
  "by": "ui:owner",
  "text": "An interaction inside a page keeps the page: it never moves the window's scroll position.",
  "reason": "The owner was thrown back to the top when he chose a try.",
  "about": "interactions keep the page",
  "scope": { "areas": ["web"], "paths": [], "requirements": [], "tasks": [], "roles": ["worker"] },
  "replaces": [3],
  "source": { "escalation": "E0012", "kind": "ambiguity", "taskId": "T0031", "action": null },
  "verbatim": false,
  "decidedAt": "2026-11-19T11:20:00.000Z",
  "decidedBy": "ui:owner"
}
```

| Field | Meaning |
|---|---|
| `n` | 1, 2, … in the order made; never reused. `ratchet ruling show 7` and every message call it "ruling 7". |
| `state` | `proposed` (waits for a person), `adopted` (in force unless replaced), `rejected`. Only `adopted` rulings reach a brief. |
| `at`, `by` | When and by whom it was made or proposed (an actor: `human`, `ui:<user>`, `manager`, `feedback`). |
| `text` | The ruling, in one or two sentences. |
| `reason` | Why, in a sentence; `null` when none was given. |
| `about` | A few words naming what it is about, for the one-line mention and for `ruling list`; `null` when not given. A prompt's line then names no topic (the first words of the text could read as an instruction to an agent the ruling is not for); `ruling list` and the journal use the text's first words. |
| `scope` | Five lists, each of strings; all empty means everyone. See F7.2. |
| `replaces` | The numbers of the rulings it replaces (a replaced ruling is not in force); `[]` for none. |
| `source` | Where it came from: `{ escalation, kind, taskId, action }` from `decide`; `{ imported: "DECISIONS.md" }` for the text that was there when rulings became records; `{ set: true }` from `decisions set`; anything a caller gives, for example `{ feedback: "F0003" }`; `null` for `ruling add`. |
| `verbatim` | `true` for an imported or `decisions set` text: rendered as written, not as an entry. |
| `decidedAt`, `decidedBy` | When a person adopted or rejected it; `null` while proposed. A ruling made adopted carries `at`/`by` here too. |

**Commands** (all with `--json`):

| Command | Lock | Does |
|---|---|---|
| `ratchet ruling list [--state adopted\|proposed\|rejected\|all] [--for-task <id>] [--role <role>]` | none | The rulings, newest first; `--for-task`/`--role` mark each `inScope: true\|false` as a brief for that task and role would. JSON `{ rulings: [record + { inForce, replacedBy }] }`. A text of `DECISIONS.md` not yet recorded (F7.4) is listed with `pending: true`. |
| `ratchet ruling show <n>` | none | One ruling. JSON: the record with `inForce` and `replacedBy` (the number that replaced it, or `null`). |
| `ratchet ruling add "<text>" [--reason "…"] [--about "…"] [--scope <kind>:<value>]… [--replaces <n>]…` | supervisor lock | A person's ruling, adopted at once. Journals `ruling.adopted`. With an `area` scope while no task names an area (FL-3), the answer carries a `warning`: the ruling reaches no worker or coach yet. |
| `ratchet ruling adopt <n>` / `ratchet ruling reject <n>` | supervisor lock | Settles a proposed ruling. Journals `ruling.adopted` / `ruling.rejected`. |
| `ratchet decide <id> "<answer>" [--scope <kind>:<value>]…` | supervisor lock (as today) | As today, and the answer becomes an adopted ruling with `source.escalation` (JSON `ruling: <n>`; absent with the option off). Unscoped unless `--scope` is given, except an escalation of kind `ambiguity` (FL-6), whose ruling is scoped to its task (`tasks: [taskId]`) by default. `--scope` with the option off is refused before anything happens, `--apply`'s test fix included. |
| `ratchet decisions set --file <path>` | none with the option off (as today); the supervisor lock with it on | Consolidates: the text becomes one adopted, unscoped, verbatim ruling that replaces every unscoped ruling in force. `DECISIONS.md` then reads exactly as the given text, as today. Scoped rulings are left as they are. |

`<kind>` is `area`, `path`, `requirement`, `task` or `role`; repeat `--scope` for several values. A path value is
a glob, checked like a task's scope.

**For the lock holder** (`src/rulings.mjs`): `proposeRuling(ctx, { text, reason = null, about = null, scope = {},
replaces = [], source, by })` returns `{ n, state: 'proposed' }` and journals `ruling.proposed`. It never adopts:
a person does, with `ratchet ruling adopt <n>`. It throws `E_USAGE_RULINGS` when `rulings.scoped` is off, so a
caller that finds the capability but not the option falls back as it would without the capability.

**Journal events**

| Event | Required fields | Also |
|---|---|---|
| `ruling.proposed` | `n`, `by` | `about`, `scope`, `replaces`, `source` |
| `ruling.adopted` | `n`, `by` | `about`, `scope`, `replaces`, `source` |
| `ruling.rejected` | `n`, `by` | |

`decisions.changed` keeps its meaning (`DECISIONS.md` changed) with `change: "ruling"` when a ruling regenerated it.

### F7.2 Scope: which rulings a brief carries in full

A scope has five lists: `areas` (FL-3's area names), `paths` (globs), `requirements` (requirement ids), `tasks`
(task ids) and `roles` (`worker`, `coach`, `planner`, `manager`, `auditor`, `verifier`). A ruling **concerns** a
task and a role when every list it fills matches; within one list, any value matches:

- `areas` matches when the task's `area` (FL-3) is in it. A task with no area (FL-3 off) is matched by no area.
- `paths` matches when one of its globs overlaps the task's scope (`scopesOverlap`, the batching rule). A task
  with an empty scope is matched by every path glob, as an empty scope means "anything" there.
- `requirements` matches when the task names one of them; `tasks` when it is the task, or the task is a
  follow-up of a review (origin `verifier`, `QUALITY.md` Q10, F6.3) of it: the follow-up carries on its
  parent's work, and the answer to the parent's ambiguity (scoped to the parent by default, F6.5) holds for it
  as well (NX-10; before, it reached the parent alone).
- `roles` matches when the brief is for one of them.

An empty scope concerns everyone. The prompts with no task (`planner`, `manager`, `auditor`) are concerned by
every ruling whose `roles` list is empty or names them: they plan and review across the project.

Known limits: a path glob with no literal prefix (`**/*.css`) overlaps every scope, as in batching, so it concerns
every task; a ruling scoped to a task does not follow that task's replacement (`task replace`, `--supersede`);
and an `area` scope concerns no task until FL-3 gives tasks an area (the commands warn).

### F7.3 What a prompt carries

Every prompt that carried `DECISIONS.md` (the worker's brief, the coach, the planner, the manager, the auditor)
carries instead, under the same heading; and the reviewer's prompt (role `verifier`) carries the same under
`## Standing decisions`, after the task, saying that a behaviour a decision asks for is no violation (NX-10;
before, no decision reached the reviewer, so its hidden check could contradict the owner's answer to an
ambiguity). With rulings off the reviewer's prompt is what it was:

1. In full, newest first, every ruling in force that concerns it: `Ruling 7 (for area web, workers; replaces
   ruling 3): <text> Why: <reason>`. A verbatim ruling is reproduced as written.
2. Then one line for each other ruling in force, newest first: `Ruling 12, about the suite's schedule: for
   area api; it does not apply here.`, or without its topic when the ruling has no `about`.
3. All within `brief.decisionsMaxChars`. The rulings in full are never cut: when they alone exceed the limit, they
   are all included and `ratchet ruling list` and the digest say the limit is exceeded. The lines are dropped
   from the oldest until the section fits, and a last line says how many were left out.

A rejected, proposed or replaced ruling reaches no prompt.

### F7.4 `DECISIONS.md` while rulings are records

It is written by ratchet only (a sealed write, as today) from the rulings in force with an **empty scope**, in
number order: a verbatim ruling as written, any other as the entry `decide` writes today (`## <date> <escalation>
(<kind>, task <id>)` then the answer) or, for a ruling with no escalation, `## <date> ruling <n>` then its text and
`Why: <reason>`. With no verbatim ruling the file starts `# Decisions`. For a project whose rulings are all
unscoped and made by `decide`, the file is byte for byte what `decide` writes today.

The first time a ruling is recorded, a `DECISIONS.md` that is not empty becomes ruling 1 (`source: { imported:
"DECISIONS.md" }`, verbatim, unscoped), so nothing anyone was told is lost.

**No ruling is lost when the option goes off and on again.** `DECISIONS.md` can change while rulings are not
records: a `decide` with the option off appends to it, a `decisions set` with the option off replaces it, a hand
edit someone trusts replaces it. Before anything is rendered from the records or written to them, ratchet
compares the sealed `DECISIONS.md` with what the rulings generate. What was **appended** becomes one more adopted,
unscoped, verbatim ruling. A file **replaced** becomes one verbatim ruling that replaces every unscoped ruling in
force, like `decisions set`; scoped rulings stay. Either way it carries `source: { imported: "DECISIONS.md",
outside: true }`, is journaled `ruling.adopted` by `ratchet`, and the file reads afterwards as it did. Until the
next write under the lock records it, prompts and `ruling list` carry it as a pending ruling.

### F7.5 Options

| Key | Default | Meaning |
|---|---|---|
| `rulings.scoped` | `false` | Rulings are records, scoped, and prompts carry them as F7.3 says. Turned off again, prompts carry `DECISIONS.md`, which holds only the unscoped rulings: `config set rulings.scoped false` says how many scoped rulings stop reaching agents (`warning`); they are kept, and reach agents again when it is back on. |

---

## F8. Flaky checks and budgets

Capability **`flaky.ledger`**. Option **`flaky.mode`** (`off` by default). With it off, nothing here applies:
a task's own check runs once in the done gate, as today, and the suite's one rerun journals `gate.flaky` as
today without a record.

With `flaky.mode: "record"`, a check that fails and then passes on the supervisor's one rerun is **flaky**: not
a pass, not a failure, but a sealed record with an owner and a count that a pass never lowers. At its third
occurrence the steward asks for the race to be found. Budgets (F8.5, capability **`budgets`**) measure how fast
something is, never in the done gate.

### F8.1 What others may rely on

**The ledger, for the lock holder and for readers** (`src/flaky.mjs`):

- `openFlaky(ctx)` → `Map<id, { count, firstAt, lastAt, owner, confirmed, confirmedCmd }>` of the records that are not closed. A record
  is closed when the task made for it is accepted, or when a person closes it (`ratchet flaky close`); never
  by a pass. `owner` is `{ area, taskId }`: FL-3's area when known, else `null`; the task whose check it is,
  or that added it, else `null`.
- `recordFlaky(ctx, { id, taskId = null, attempt = null, output, load = null })` → `{ count, created }`, for a
  package that reruns a check of its own (FL-4's requirement checks): it adds one occurrence. Lock holder only.

**Ids** are the test catalogue's (section F11), opaque, split only on the first
two colons: `check:<taskId>:main` (a task's own check), `check:<taskId>:<extraCheckId>`,
`mission:<requirementId>:<n>`, `suite:<suiteId>:<target>` (`target` is a test name the suite's output gives,
or `*` when it names none).

**The record** `flaky/<sha256 of the id, 16 hex>.json` (state directory; sealed like `tasks/*.json`; a file
whose name is not the hash of the id it holds is not read):

```json
{
  "id": "check:T0031:main",
  "state": "open",
  "count": 3,
  "firstAt": "2026-11-19T11:20:00.000Z",
  "lastAt": "2026-11-19T14:02:10.000Z",
  "owner": { "area": null, "taskId": "T0031" },
  "occurrences": [
    { "at": "2026-11-19T11:20:00.000Z", "taskId": "T0031", "attempt": 2, "load": [3.1, 2.4, 2.0], "output": "…the first run's last 4,000 characters…" }
  ],
  "task": "T0040",
  "escalation": null,
  "closedAt": null,
  "closedBy": null,
  "reason": null
}
```

| Field | Meaning |
|---|---|
| `state` | `open` or `closed`. |
| `count` | Occurrences ever recorded. Never lowered; a pass does not touch the record. |
| `occurrences` | One per failure that passed on the rerun: when, in which try, the machine's load averages (1, 5, 15 minutes) at the failure, and the end of the failing run's output (`flaky.outputChars`, default 4,000, as the check printed it, like the try's evidence). The newest `flaky.keep` (default 10) are kept. |
| `occurrences[].rerunOutput` | The end of the rerun's output (it passed), beside the failing run's `output`. |
| `confirmedAt`, `confirmedBy`, `confirmReason`, `confirmedCmd` | A person's confirmation (F8.2): when, who, why, and the hash (SHA-256) of the check's command it was given for; all `null` until confirmed, and again when a closed record opens anew. |
| `task` | The task made at the `flaky.taskAt`-th occurrence (default 3), or `null`. |
| `escalation` | The escalation opened instead when that task could not be admitted (F8.3), or `null`. |
| `confirmAsk` | The escalation that asked a person to confirm at the record's first occurrence (F8.2), or `null`. |
| `closedAt`, `closedBy`, `reason` | When and how it was closed: `task:<id>` when the task made for it was accepted, an actor for `ratchet flaky close`. |

**Commands** (all with `--json`):

| Command | Lock | Does |
|---|---|---|
| `ratchet flaky list [--all]` | none | The open records (`--all`: closed too), highest count first. JSON `{ flaky: [record without occurrences' output] }`. |
| `ratchet flaky show <id>` | none | One record, whole. |
| `ratchet flaky close <id> "<reason>"` | supervisor lock | A person closes it (the test was removed, or the race is understood and fixed elsewhere). Journals `flaky.closed`. Settles the record's questions still open, `confirmAsk` and `escalation` (F8.2, F8.3), and names them (JSON: the record with `settled`, their ids). |
| `ratchet flaky confirm <id> "<reason>"` | supervisor lock | A person says a task's check is flaky through no fault of the work (F8.2), for its command as it reads now. Prints what is confirmed: the command, each occurrence with both runs' output, the tasks they came from, and a warning when they all come from the tries of the task whose check it is. Journals `flaky.confirmed`. Settles the record's `confirmAsk` question if still open, and names it; not its `escalation`, which asks for the race, still to be found. JSON: the record with `tasks`, `warning`, `cmd`, `settled`. |

**Journal events** (`FLOW_EVENT_FIELDS`)

| Event | Required fields | Also |
|---|---|---|
| `flaky.recorded` | `id`, `count` | `taskId`, `attempt`, `load` |
| `flaky.escalated` | `id`, `count` | `taskId` (the steward's task) or `escalation`; `ask: "confirm"` for the first occurrence's question |
| `flaky.closed` | `id`, `by` | `reason` |
| `suite.flaky` | `n`, `commit`, `how`, `tests` | `same` (RR-6, DESIGN.md 7.10: tests a batched run found failing on one run and not on another of the same code; `how` is `rerun` or `same-tree`) |
| `flaky.confirmed` | `id`, `by` | `reason` |
| `budget.result` | `budget`, `measurement`, `value`, `bound`, `over` | `unit`, `load`, `job`, `run` |
| `budget.task` | `budget`, `measurement`, `taskId` | `values` |

The attempt record of a try whose own check was flaky carries the flag `flaky` (as a flaky suite's does today),
and `accepted-after-rerun` when it passed because of the rerun (F8.2).

### F8.2 A task's check in the done gate

Nothing here may weaken the check before acceptance (the brief's first rule): a check that fails one time in
two would pass three times in four if every failure got a second chance. So with `flaky.mode: "record"`, a
task's own check, or one of its extra checks, that fails (`fail`, not `undetermined`) is run once more in the
same clean copy, and:

- **A check the ledger does not know** (no open record for its id): the try fails, as today, whatever the
  rerun says. The rerun only learns: if it passes, the occurrence is recorded (`flaky.recorded`) and the
  try's feedback says the check failed and then passed. A first failure never becomes a pass.
- **A check with an open record that nobody confirmed**: as for an unknown check. A record is opened by the
  failing tries of the very task whose check it is, so a worker could open one itself: code that fails the
  check's first run and passes the second (found in review, 19 Nov). An open record alone never lets a try
  pass.
- **A check with an open record a person confirmed** (`ratchet flaky confirm`) for its command as it reads
  now (`confirmedCmd`, the command's hash: a task edit that changes the command starts unconfirmed; a
  replacement task has another id): if the rerun passes, the occurrence is recorded, and the try is judged on
  the rerun (`flaky.judge: "rerun"`, the default) and the gate goes on, or on the first run
  (`flaky.judge: "first"`), when the try fails as for an unknown check. Which one a project uses is the
  owner's decision 5; the default taken is stricter than the brief's recommendation, since a pass made by
  the worker cannot be undone and the owner can relax a rule: judged on the rerun, but only for a check a
  person has confirmed. Nothing a worker, a task edit or the cycle does confirms a record.
- Either way a failure followed by a pass is an occurrence, never a clean pass; it counts toward F8.3's task.
- The try's attempt record is flagged `flaky`; one that passed because of a rerun is flagged also
  `accepted-after-rerun`, and its gate receipt's check entry carries `rerun: { first, second }` (the two
  runs' states, exit codes and output files): what `task show`, the digest and the interface show.
- The rerun runs in a **fresh copy of the candidate**, set up anew (`project.setup`), never in the copy the
  first run used: a check that only passes once something is warm (a cache, a mark the first run left) is
  not flaky, it fails cold, and it fails (found in review). A setup that does not pass makes the rerun
  `undetermined`; a rerun the supervisor cut short makes the gate `aborted`.
- A rerun that fails again is a failure, as today; nothing is recorded.
- The ledger is read **before the candidate's setup runs**, and only when every file under `flaky/` is as
  the supervisor sealed it; otherwise no rerun decides in that gate (and the supervisor stops on the
  violation, as for any other).
- **The first occurrence asks a person** (between cycles): an escalation of kind `flaky`, once per record
  (`confirmAsk`), with both runs, the tasks, and the warning when all occurrences come from the task that
  would gain. Without it a task whose check is flaky could only fail. Answering it with `ratchet decide`
  neither confirms nor closes the record: `ratchet flaky confirm` and `ratchet flaky close` do. Either one
  settles the question if it is still open, `resolvedBy: "ratchet"`, with an answer that says what happened
  (`Confirmed flaky by <by>: <reason>.`, `Closed by <by>: <reason>.`), so it no longer counts toward
  `humanQueue.maxOpenEscalations` (T1-1: in trial T1 it stayed open after the confirmation); a question a
  person already answered stays as the person left it.
- If the task has already failed when confirmation is asked for, the question names it and the recommendation
  gives its open `task-failed` question's `ratchet decide <id> "<why retrying is appropriate>" --retry` command.
  Without an open task-failed question it names `ratchet task retry <task>`. Confirmation alone changes no task
  status; the owner still decides whether retrying is appropriate.
- No rerun for a task made to find a race (its finding is `flaky`): its acceptance closes the record (F8.3).
  No rerun for an extra check named `main`, which would share the key of the task's own check.
- A reviewer's hidden check (a held-out probe, `QUALITY.md` Q10) is rerun the same way, its held-out files
  written into the rerun's fresh copy as into the first run's checkout, never into the worker's directory
  (NX-9; before, it was never rerun and never recorded, so a flaky probe read as a reproduced defect, was
  split off as a dispute, and its follow-up could pass by luck).
- Each run of the check, the first and the rerun alike, gets its own empty `TMPDIR` (and `XDG_RUNTIME_DIR`
  when the supervisor has one), beside the clean copy and removed after it: code that counts its runs there
  cannot pass on the second. This narrows what a worker can do and does not close it: an absolute path
  (`/tmp/…`, `~/.cache`) still outlives a run. The confirmation is the line that holds.

The contract gate (fail-first at admission) never reruns. A reviewer's held-out probe is not rerun in this
version. The regression suite gets no new rerun: its one rerun is today's (`gate.flaky`); with
`flaky.mode: "record"`, each test it names in `differing` gets an occurrence (`suite:<suiteId>:<name>`), or
`suite:<suiteId>:*` when it names none (a TAP line without a description names none), and its verdict is
unchanged.

### F8.3 The third occurrence

When a record reaches `flaky.taskAt` occurrences and has neither a task nor an escalation, the supervisor
(between cycles, under the lock, after the steward's step; ledger work is due work, so a cycle with nothing
else to do still does it) asks for its race to be found:

- **A task's own or extra check** (`check:<taskId>:<checkId>`, its command known): a task through the contract
  gate, origin `steward`, profile `builder` (the race may be in the code the check tests as much as in the
  test; `test-steward` writes tests only), scoped to the original task's scope and the protected test folders
  (unscoped when the original task is unscoped):
  "Find why `<taskId>`'s check fails now and then". Its goal names the command and carries the newest three
  occurrences (each cut to its last 1,500 characters, with its time, try and load). Its check runs the flaky
  check `flaky.repeat` times in a row (default 10, `bin/flaky-repeat.mjs`) and passes only when every run
  passes. The contract gate's fail-first rule holds as for any task: if the race does not show on the
  integration tip within those runs, the gate refuses the task (`check-passes-on-baseline`). An admitted task
  follows `plan.approval` like every steward task: with the default `human` it waits as `proposed` for
  `ratchet task approve`. It is maintenance (`QUALITY.md` Q6, "Tasks the supervisor makes for itself", NX-7):
  while `stewardship.maxPending` maintenance tasks are queued the record waits, neither asked for nor
  escalated, until a later cycle has room.
- **Otherwise** (that refusal, a suite test or a requirement check whose command is not the supervisor's to
  repeat, a task that is gone, a reviewer's hidden check, whose command and files no worker may see): an
  escalation of kind `flaky` for a person, its context carrying the same
  outputs, its recommendation the `ratchet flaky confirm` command (if the check is flaky through no fault of
  the work) and the `ratchet flaky close` command.

Either is journaled `flaky.escalated` and noted on the record (`task` or `escalation`). The record stays open
until that task is accepted (the cycle then closes it, `closedBy: "task:<id>"`) or a person closes it. Either
close settles the record's questions still open, as F8.2 says.

### F8.4 For FL-4 and FL-11

A statement whose only proof is a check with an open record is `partly` (FL-4 reads `openFlaky`). The
catalogue's stability tag (FL-11) reads the same map. Without the capability, both treat every check as
stable.

### F8.5 Budgets

Capability **`budgets`**. `project.budgets` (default `[]`), each:

```json
{ "id": "map-frame", "cmd": "node bench/map.mjs", "timeoutSec": 600, "on": [{ "every": "60m" }, { "accepted": 10 }],
  "measurements": [{ "name": "map.frame.p95", "bound": 18.4, "unit": "ms", "worse": "above" }] }
```

`id` matches `[a-z0-9][a-z0-9-]{0,31}`; `on` takes FL-9's triggers; `worse` is `above` or `below`; `unit` is
optional; `confine: false` runs it unconfined where bubblewrap is missing (FL-9's rule).

- **A job of kind `budget`** (`src/budgets.mjs`, registered with FL-9's `registerJobKind`; id
  `budget-<id>`): never in the done gate, never inside a try, holding the exclusive lease `measure` for its
  whole run. Its command is a wrapper (`bin/budget-run.mjs`) that **waits until no try runs** (it reads the
  task records, read only, from `RATCHET_STATE_DIR`), then runs the budget's `cmd`; a state it cannot read is
  not "nothing runs": it does not measure (exit 75, the run ends `failed`). After `--wait-sec` (default an
  hour) of tries still running it does not measure either.
- **While the lease is held, no try starts** (`measuring(ctx)`, read where the cycle picks new tries):
  running tries go on; the cycle notes "a budget is measuring: no try was started". Under the pipeline the
  dispatcher then waits for a running flow to end, or ends its turn when none runs; it never asks again at
  once (a loop that did so never yielded to the event loop, so the lock's heartbeat stopped).
- **The measurements**: the command writes `result.json` (`{ "measurements": [{ "name", "value", "unit" }] }`)
  in `$RATCHET_JOB_OUT`; the kind's `end` reads it with FL-9's `readJobOutput` (no link, no FIFO, regular file,
  at most 64 KB) and keeps the entries with a name and a finite number in `job.end.measurements`. What a job
  wrote is a record; it can only make the cycle ask for work, never accept any.
- **A budget is advice, never a gate.** Its numbers come from unsealed output that the tip's own code writes,
  so that code can report anything: "over the bound" three times, and a steward task is proposed (which
  still goes through the contract gate and `plan.approval`); "within the bound", and a real regression stays
  hidden from the budget. Neither accepts, rejects or changes any work. A bound that must hold for work to
  be accepted belongs in a task's check or the done gate, which the supervisor runs itself.
- **Between cycles** (budget runs to act on are due work: a cycle with nothing else to do still reads them)
  the supervisor reads the unconsumed `job.end` events of kind `budget`
  (`unconsumedJobEnds`, then `markJobConsumed`), journals one `budget.result` per declared measurement found
  in an `ok` run (with the run's load), and when one measurement has been over its bound in its last
  `budgets.overRuns` results since its last `budget.task` (default 3), and no task for it is unfinished,
  submits **one task** under the policy for every task the supervisor makes for itself (`QUALITY.md` Q6, NX-7:
  it is maintenance; it waits, its results still counted, while `stewardship.maxPending` maintenance tasks are
  queued; once two of its tasks ended without bringing it back since one last did, it is given up,
  journaled `budget.task { taskId: null, refused: "given-up" }` and said once in `NOTES.md`) through the
  contract gate (origin `steward`, finding `budget:<id>:<name>`): "Bring
  `<name>` back within `<bound>`", citing the values with their loads and saying to measure with the task's
  check (the command run by hand may write its `result.json` into the repository). Like every steward task it follows
  `plan.approval` (with the default `human` it waits as `proposed` for `ratchet task approve`). Its check (`bin/budget-check.mjs`)
  runs the budget's command and passes only within the bound (exit 1 over it; 126, undetermined, when the
  command fails or names no such measurement). Journaled `budget.task { taskId }`, or `{ taskId: null, refused }`
  when the contract gate refused it (the bound held on the tip by then); either starts the count again.
- **No lease under the home directory**: the lease lives under `execution.leaseRoot`, else
  `$XDG_CACHE_HOME/ratchet/leases`; with neither, the run does not happen (FL-9: `job.end { result:
  "failed", reason: "lease" }`) and nothing is written.

### F8.6 Options

| Key | Default | Meaning |
|---|---|---|
| `flaky.mode` | `"off"` | `"record"`: rerun a failing task check once, record flaky checks and suite tests (F8.2). |
| `flaky.judge` | `"rerun"` | Which run decides a try whose check, already in the ledger, failed and then passed: `"rerun"` or `"first"`. A check the ledger does not know is always judged on its first run. |
| `flaky.taskAt` | `3` | At this many occurrences the steward asks for the race to be found (F8.3). |
| `flaky.repeat` | `10` | How many times that task's check runs the flaky check. |
| `flaky.outputChars` | `4000` | How much of each run's output an occurrence keeps (`0`: none). |
| `flaky.keep` | `10` | How many occurrences a record keeps (its `count` counts them all). |
| `project.budgets` | `[]` | Measuring commands (F8.5). |
| `budgets.overRuns` | `3` | Consecutive results over the bound that make a task. |

---

## F9. Standing work: jobs, and the owner's remarks

Capabilities **`jobs`** and **`feedback`**.

Some work is never a task: a demo that always runs the newest accepted build, a slow suite on the hour, a
measurement against a bound. Some input is never a discovery element: the owner's sentence about what he
sees. F9 gives the first a place (**jobs**) and the second a record that cannot be dropped (**feedback**).
Both are off until configured or used.

### F9.1 What others may rely on

This part is fixed before the code. FL-8 (budgets) and FL-11 (scheduled suites) build on it; a client may
rely on every name here.

**Declaration.** `config.jobs` is a map from a job's id (`[a-z0-9][a-z0-9-]{0,39}`) to:

| Field | Meaning |
|---|---|
| `kind` | `preview` or `command` (this package). `suite` (FL-11) and `budget` (FL-8) are contributed by their packages from their own declarations (below). |
| `on` | A list of triggers, any of which makes the job due: `"integration-moved"` (the tip moved since this job last started), `{ "every": "<n>m" \| "<n>h" }`, `{ "accepted": N }` (N tasks accepted since it last started), `"demand"` (only `ratchet jobs run <id>`). |
| `cmd` | Shell command, run in the job's work directory, which holds an export of the commit it runs for. |
| `timeoutSec` | Hard limit; the command is killed and the run ends `timeout`. |
| `lease` | Optional host-wide exclusive lease, `suite` or `measure` (`jobLease` in `src/resources.mjs`). Two runs holding the same lease never overlap on a host; a run waits for its lease before its command starts. The lease lives under `execution.leaseRoot`, else `$XDG_CACHE_HOME/ratchet/leases`; with neither set, a job that names a lease does not run (`job.end { result: 'failed', reason: 'lease' }`): there is no fallback into the home directory. `measureLeaseHeld(config, env)` tells another part of the supervisor (FL-8: dispatch) that a measurement is running. |
| `env` | Extra environment for the command. |
| `confine` | `false` to run without bubblewrap (below); default `true`. |

`config.jobs` is absent from the defaults: a project that does not set it has no jobs and behaves as before.

**One declaration per thing.** **`declaredJobs(config)`** (`src/jobs.mjs`) returns every job: those in
`config.jobs` and those other packages derive from their own declarations (`project.suites` with tier
`scheduled`, `project.budgets`), so a thing is declared once and scheduled in one place. A package adds a
kind with `registerJobKind(kind, { jobs(config), env(job, ctx), end(run) })`: `jobs` derives its jobs from
the configuration, `env` adds environment to a run (FL-11: `RATCHET_JOBS`, `RATCHET_TEST_TARGETS`), `end`
runs in the job's process after its command and returns the fields its decisions need, which go into
`job.end` (FL-8: `measurements`, read from `result.json` in `RATCHET_JOB_OUT`). `end` is given
`{ job, n, runDir, outDir, commit, outcome }`; `outDir` is the command's `RATCHET_JOB_OUT`, written by the
job, so `end` reads it with **`readJobOutput(outDir, name, { maxBytes })`** (`src/jobs.mjs`: never through a
link, never a FIFO or device, at most 1 MB by default; null otherwise) and records what it finds. What a job
wrote is a record, never a decision: a decision reads only the journal (below).

Every run's command gets `RATCHET_JOB_ID`, `RATCHET_JOB_RUN` (its `n`), `RATCHET_JOB_COMMIT`,
`RATCHET_JOB_OUT` (its run's `out/` directory, for `result.json` and artifacts), and `HOME`,
`XDG_CACHE_HOME` (the job's `home/` and `cache/`, kept between runs) and `TMPDIR`.

**Running.** The locked cycle only decides which jobs are due and starts each as a detached process
(`ratchet jobs run <id> --trigger <t> --commit <sha>`) in its own session. It is never recorded among the
lock's children: stopping a cycle or recovering a stale lock does not kill it. The run takes a per-job lock
(one run of a job at a time; its holder is named by pid and start time, so a reused pid does not hold it)
and its lease, exports the commit into its work directory (`<workRoot>/jobs/<id>/runs/<n>` or, for a
preview, `builds/<n>`; no worktree, no ref, nothing in the repository changes), runs `cmd` within the
time limit, and ends.

**A job never writes the ledger and never changes the repository.** On Linux the command runs under
bubblewrap:

- the whole file system is read-only except the command's own checkout or build, its `home/` and
  `cache/`, and its run's `out/`; a write elsewhere fails in the command;
- `/tmp` is private, and so is `/run`, which keeps only the resolver's directory: the user's session
  bus, agents and the container daemon's socket are out of reach;
- it has a process namespace of its own: it sees and signals only its own processes, and when its first
  process is killed all of them go.

**The runner trusts nothing a job can write.** Its own files sit beside the job's directories, where the
command can neither write nor plant a link: the job's lock and a preview's `current.json` and
`forward.json` in `<workRoot>/jobs/<id>/`, a run's `job.json` and logs in `<stateDir>/jobs/<id>/<n>/`. A
process the runner started is signalled only while its pid still names that process (pid, start time and
boot recorded when it started), and only a build directory `<workRoot>/jobs/<id>/builds/<n>` is ever
removed. The network is not confined: a job can reach services on loopback and abstract sockets.
Confinement protects writes only. The rest of the file system stays readable, the user's home directory
included (keys and tokens under `~/.ssh`, `~/.claude`, `~/.codex` and the like), and with the network open
a job could read a secret and send it out: a job runs code from the integration tip, so it reads what a
worker could. (A private home with binds of only what the build needs would close this; not done.)

Where bubblewrap is not available, a job runs only if it says `"confine": false`. Such a job is trusted
like a configured command: it can reach the runner's files. The run compares the repository's files, HEAD
and refs (except Ratchet's own branches under `refs/heads/ratchet/`, which the cycle may move meanwhile)
and the sealed state before and after, and ends `trespass` if any changed; it does not look at the work
root or the home directory.

Under `ratchet timer`, a cycle runs as a one-shot service whose leftover processes are killed when it ends.
When jobs are declared, `ratchet timer install` writes `KillMode=process` into that service (on macOS,
`AbandonProcessGroup`) so that a cycle's jobs outlive it; install the timer again after declaring the first
job. Without jobs the unit is unchanged. `ratchet jobs` says when the installed timer predates the jobs
(each cycle's end would then stop them; `timerKeepsJobs: false` in `--json`, `true` when it keeps them,
null when no timer is installed).

**Results.** Runs are numbered `n` = 1, 2, … per job. Everything a decision may use is in the journal:

| Event | Fields |
|---|---|
| `job.start` | `id`, `n`, `kind`, `trigger`, `commit` |
| `job.end` | `id`, `n`, `kind`, `trigger`, `commit`, `result` (`ok`, `failed`, `timeout`, `trespass`, `stopped`), `reason` (why, when not `ok`), `exit` (number or null), `ms`, `load { start, mean, max }` (the 1-minute load average, sampled every 5 s), `cpuSec` (CPU the command used, user and system; null where it cannot be measured), and the fields the kind adds (FL-11 suite: `state` `pass` \| `fail` \| `undetermined`, `passed`, `failed`; FL-8 budget: `measurements [{ name, value, unit }]`; F9.2 preview: `address`, `served`, `replaced`). |
| `job.skipped` | `id`, `trigger`, `reason` (`running`: a run of it is going; `no-integration`: nothing to run it on yet) |

A run that times out or is stopped still ends with `job.end`: SIGINT, SIGTERM or SIGHUP to `ratchet jobs
run` kills its command and ends it `stopped` (exit 5); only SIGKILL leaves a `job.start` without its end,
and the next run takes the dead holder's lock. A job that is due while its previous run is
still going is not started again (journaled `job.skipped { id, trigger, reason: 'running' }`; `reason:
'no-integration'` when there is no integration commit yet).

`<stateDir>/jobs/<id>/<n>/` holds `job.json` (the `job.end` fields, for people), `out.log` (the command's
output; a preview's are `build.log` and `serve.log`), and `out/`, what the command left in
`RATCHET_JOB_OUT`. The last 20 runs of each job are kept. This directory is not sealed: **nothing decides
on it**.

**Acting on results.** Only the cycle (the lock holder) acts on a job's result. It remembers what it has
acted on in `state.json` `jobs.consumed { <id>: n }`. `unconsumedJobEnds(ctx, kind)` returns the `job.end`
events of that kind not yet consumed, oldest first; `markJobConsumed(ctx, id, n)` records one. FL-8 and
FL-11 use these two to act on runs.

**Reading.** `ratchet jobs [--json]` (no lock): every declared job, its triggers, its last run (`n`,
`result`, `commit`, `at`, `ms`), whether a run is going now, and for a `preview` its address, the commit it
serves and whether it answers. `ratchet jobs run <id> [--commit <sha>] [--json]` runs the job now in the
foreground (trigger `demand`, on the integration tip unless `--commit` names another) and prints its
`job.end`: exit 0 when it ended `ok`, 4 when it did not or a run of it is already going. It takes no
supervisor lock.

### F9.2 The `preview` job

A preview keeps the newest accepted build running where the owner can reach it, at one address that does
not change while builds come and go.

```json
"jobs": { "demo": { "kind": "preview", "on": ["integration-moved"],
  "cmd": "npm ci && npm run build", "serve": "node server.js --port $PORT",
  "port": 8790, "health": "/", "timeoutSec": 900, "startSec": 60 } }
```

- `cmd` builds the exported commit; `serve` then starts it with `PORT` set to a free loopback port of its
  own. The owner's address is `http://127.0.0.1:<port>/`, a forwarder (TCP, so HTTP and WebSockets alike)
  that Ratchet keeps on `port` and points at the current instance.
- The new instance runs beside the old one until it answers `health` (an HTTP GET with a 2xx or 3xx answer)
  within `startSec`; only then does the forwarder send new connections to it, and the old instance stops
  once its open connections have had `drainSec` (default 30) to finish. A build that fails, or an instance
  that never answers, leaves the old one serving; `job.end { result: 'failed', reason: 'build' | 'start' |
  'health' | 'exposed' }` says why, and `served` stays the old commit.
- Loopback only. The forwarder binds `127.0.0.1`; the instance is given `HOST=127.0.0.1` with `PORT`. Once
  it answers, the runner reads the TCP sockets its processes and their descendants listen on (Linux
  `/proc`) and stops an instance that listens beyond loopback before the forwarder sends it anything
  (`reason: 'exposed'`, the addresses in `job.json`'s `detail`). The check is made at the start, for TCP,
  where `/proc` exists. A preview reachable beyond loopback is the owner's decision, not an option here.
- The forwarder passes bytes and does not look at the HTTP `Host` header, so a page the owner has open
  could reach the preview through DNS rebinding: a preview must serve nothing private.
- Processes, never a service unit of their own: the forwarder and the instance are detached processes,
  recorded with pid and start time in the job's work directory (`forward.json`, `current.json`). Each
  cycle checks that the preview answers and, if it does not, starts it again from its last good build
  (`job.start { trigger: 'revive' }`, no build).

### F9.3 Feedback: the owner's remark, recorded and disposed of

`ratchet feedback add --on <task:<id> | commit:<sha> | preview:<job> | requirement:<id>> --text "…"
[--file <image>] [--json]` records one remark, sealed, as `feedback/<id>.json` (`F0001`, `F0002`, …). It
takes no supervisor lock: the owner never waits for a cycle to say something. The text is held to what
`task tell` accepts, since it reaches the manager, the planner and a try: at most 2,000 characters, and
refused (exit 3) when it names the repository's path, the state directory's, `/.ratchet` or the word
`heldout`, or, for a remark on a task, one of that task's held-out files or the command of a reviewer's
check. It records what he was looking at:

| `on` | `commit` recorded |
|---|---|
| `preview:<job>` | the commit that preview served at that moment |
| `task:<id>` | the task's accepted commit, else its latest try's commit, else null |
| `commit:<sha>` | the commit itself, resolved to a full id; an unknown commit is refused |
| `requirement:<id>` | the integration tip |

An image (`png`, `jpeg`, `webp`, at most 10 MB) is copied beside the record and sealed with it.

**Every remark ends in exactly one disposition**, recorded on the remark (sealed) with who decided, when and
why:

| `as` | What happens | Recorded |
|---|---|---|
| `task` | The planner is asked for work with the remark as its guidance (its text, and the commit it was about); the remark records the tasks it admitted. They follow `plan.approval` like any planned task. If the owner disposed of the remark while the planner worked, his disposition stands; the tasks are recorded on the remark as `lateTasks: [{ tasks, plan, at }]` and he gets a note naming them. | `tasks`, `plan` |
| `guidance` | The remark's substance goes to the task it concerns, as `task tell` does: a running try reads it at its next step; otherwise the next try's brief carries it. | `taskId`, `attempt` (null without a running try), `guidanceId`, `live` |
| `ruling` | A ruling is proposed through FL-7's `proposeRuling` (`src/rulings.mjs`, `source: { feedback: id }`, `about`: the manager's topic, else the remark's first words), which leaves it `proposed` until a person runs `ratchet ruling adopt <n>`. Where it cannot be proposed (no `src/rulings.mjs`, or `proposeRuling` refuses with `E_USAGE_RULINGS`: rulings are off, or this ruling cannot be made), the proposed text goes to the owner as a note for the operator (`ratchet notes`) that says why in FL-7's words, to adopt as a standing decision if he agrees. | `ruling` (its `n`) or `note` (the note's time) |
| `no-action` | Nothing is done. | `reason` (required) |

The manager disposes: undisposed remarks are in its snapshot (images copied into its checkout), and its
action `dispose { feedback, as, reason, … }` is applied by the supervisor under the same checks as its other
actions. The owner may dispose himself: `ratchet feedback dispose <id> --as no-action --reason "…"`, or
`--as task --task <id>` to link a task that already exists (guidance and rulings have their own commands).
A remark still undisposed after two manager reviews is raised to the owner once, in a note for the
operator (`raised` on the remark). `status` counts undisposed remarks (the `feedback` key, `{ count,
undisposed: [ids] }`, appears in `status --json` only when there are remarks).

Journal:

| Event | Fields |
|---|---|
| `feedback.added` | `id`, `on` (`kind:ref`), `commit`, `image` (whether one is attached) |
| `feedback.disposed` | `id`, `as`, `by`, `reason`, and the fields its disposition records (`tasks`, `plan`; `taskId`, `attempt`, `guidanceId`, `live`; `ruling` or `note`) |

A remark record: `{ id, at, by, on: { kind, ref }, text, commit, image: { file, type, bytes, sha256 } |
null, disposition: { as, by, at, reason, … } | null, managerRuns, raised }`, and `lateTasks` once tasks
were planned for a remark already disposed of. Two remarks added at the same moment take different ids,
and each keeps its own image: the id is claimed by its record before its image is written.

`ratchet feedback [list] [--all] [--json]` and `ratchet feedback show <id> [--json]` read without a lock.

---

## F11. Test economy and the test catalogue

The test catalogue: one derived record per test Ratchet knows of, a few fixed tags, a ranking of the tests
for a change, and plain files that hold it. FL-11 is built in three steps: the catalogue (F11.1 to F11.6,
`core: FL-11a`), suites with tiers, affected tests and caps (`FL-11b`), and what agents are told (`FL-11c`).
This section gives the supported behavior for API clients.

Capability **`tests.catalogue`**. Option `tests.catalogue: "off" | "on"` (default `"off"`: nothing of this
section exists; no file is written, no brief changes).

### F11.1 What it must never do

- **It never decides.** Nothing in admission, the done gate, review, integration or the batch reads the
  catalogue or its statistics. Deleting every file of F11.3 changes no outcome of any try.
- **Hidden stays hidden.** A reviewer's adopted counterexample (an extra check of origin `verifier`) never
  appears, by id, command or count, in what a worker can read; with `--role worker`, and in any command run
  inside a try, it is absent. Other roles see it with `hidden: true`.
- **Derived, never maintained.** No command sets a tag. Delete the cache: the same catalogue comes back.

### F11.2 Tests, ids and records

| Test | Id | From |
|---|---|---|
| a task's own check | `check:<taskId>:main` | the ledger (every task not `rejected` or `superseded`) |
| a task's extra check | `check:<taskId>:<checkId>` | the ledger; `hidden` when its origin is `verifier` |
| a requirement's check | `mission:<requirementId>:<n>`, `n` from 0 | `mission.requirements.<id>.checks[n]` |
| a target of a suite | `suite:<suiteId>:<target>` | the targets its TAP output named in recorded runs, else `*` for the whole suite |

An id is opaque; split it only on its first two colons. The same ids name tests in FL-4 (proofs) and FL-8
(the flaky ledger). Until FL-11b the only suite is `project.regression`, id `regression`, tier `batch` under
`schedule: "batched"`, else `try`. A target unseen in `tests.results.forgetAfterRuns` full runs of its
suite (default 20) leaves the catalogue.

A record (`ratchet tests show <id> --json`):

```json
{
  "id": "suite:regression:test/a.test.mjs",
  "what": "check" | "extra-check" | "mission-check" | "suite-target",
  "suite": "regression", "target": "test/a.test.mjs",
  "command": "npm test",
  "tier": "try" | "batch" | "scheduled",
  "kind": "unit" | "integration" | "browser" | "device" | "unknown",
  "needs": ["browser"],
  "cost": { "class": "fast" | "medium" | "slow" | "unknown", "ms": 1840, "runs": 37 },
  "stability": { "class": "stable" | "flaky" | "unknown", "flaky": 0, "lastFailAt": null },
  "strength": "strong" | "fair" | "weak" | "unknown",
  "protects": [{ "path": "src/a.mjs", "by": "measured" | "selector" | "task-scope", "strength": 0.83, "measuredAt": "<commit>" }],
  "proves": [{ "requirement": "R07", "statement": null }],
  "origin": { "by": "human" | "planner" | "auditor" | "verifier" | "steward", "task": "T0041" },
  "hidden": false,
  "firstSeen": "ISO" | null,
  "lastRun": "ISO" | null
}
```

`suite` and `target` only for a suite target. For a suite target `command` is the suite's command (a
per-target command comes with FL-11b's selector contract).

Where each field comes from:

- `kind`, `needs`: the first rule of `tests.kinds: [{ match, kind, needs? }]` whose glob matches the id, the
  target or the command; else `unknown` and none.
- `cost`: `ms` is the typical duration (the newest run weighs 0.3), `class` against `tests.cost.fastSec` (5)
  and `slowSec` (60); `unknown` without a recorded run.
- `stability`: `unknown` under 5 recorded runs; `flaky` when a fail-then-pass on the same commit is among the
  last `tests.stability.window` (50) runs, or FL-8's ledger (capability `flaky.ledger`, `openFlaky(ctx)`)
  has an open record for the id; `stable` otherwise. A worker's run never changes it.
- `protects`: `task-scope`, the files an accepted task changed (its integrated commit against its base),
  for each of that task's checks; `measured`, a protection record (QUALITY.md Q5) of a file, for each test
  whose command was among the checks measured, with that record's score as `strength`; `selector` comes with
  FL-11b. Never guessed: a relation without a measurement has `strength: null`.
- `strength`: the class of the best measured strength among `protects`: `strong` at 0.8 and above, `weak`
  under 0.5, `unknown` without one, else `fair`.
- `proves`: the requirements of the test's task (`statement` is null until FL-4 says which statement a check
  proves); a requirement's check proves its requirement.

### F11.3 Files

All under the state directory, plain and unsealed (nothing decides on them), written atomically:

| File | What | If deleted |
|---|---|---|
| `cache/tests/catalogue.json` | `{ schema: 1, builtFrom, tests: { <id>: record }, byPath: { <path>: [ids] } }` | built again, byte for byte |
| `tests/stats.json` | `{ schema: 1, tests: { <id>: { runs, passes, fails, flaky, msAvg, msMax, firstRunAt, lastRunAt, lastFailAt, lastFailCommit, lastFlakyAt, unseenFullRuns, recent, workerRuns } } }` | costs and stability read `unknown` and are learned again |
| `tests/results/<YYYY-MM-DD>.jsonl` | one line per run: `{ at, by, task, attempt, commit, suite, targets, ms, jobs, counts: { pass, fail, flaky, other }, failed: [ids], flaky: [ids], slowest: [[id, ms] × ≤10] }` | history only |

`builtFrom` fingerprints the journal (its manifest entry: every ledger change journals), `config.json`, the
integration tip, the statistics file and the protection records; a different fingerprint rebuilds the whole
cache. Any reader may build it, without the lock: it is derived and written atomically, so two builders
write the same bytes and a reader never sees half of one. `tests.results.keepDays` (30) days of results are kept (the cycle's housekeeping removes older days).

### F11.4 Recording runs

Only the process that holds the supervisor lock records, synchronously. Recorded: the task's check and
extra checks in the done gate (`by: gate`); the suite in the done gate, per target when its output is TAP,
where a target that fails and then passes in the gate's single re-run is one `flaky` (`by: gate`); every
measurement of the suite on a commit (baselines, the batch: `by: batch`, a full run); a requirement's checks
on the tip (`by: batch`). A worker's own runs (`by: worker`) are counted apart (`workerRuns`) and change no
stability; they are read from the step record with FL-11c.

### F11.5 Ranking and commands

`rank` (pure): candidates are the tests with a relation to one of the paths (an exact file, or a file under
a path given as a directory) and the tests that prove a requirement of the task. A worker never gets a
hidden one. Order: proves a requirement of the task; exact before inside a directory; `measured`, then
`selector`, then `task-scope`; strength descending with unknown between fair and weak; cost ascending with
unknown last; stable, unknown, then flaky; id. Each entry: `{ id, command, tier, kind, needs, ms,
stability, strength, why, group, hidden }`, `why` being `proves <requirement>` or `protects <path>`,
`group` being `now` (a `try` test the runner can run), `gate` (a `try` test that needs what the runner has
not), `later` (a `batch` or `scheduled` test).

Commands, no lock, all with `--json` (documents carry `schema: 1`); refused with
`E_PRECONDITION_CATALOGUE` (exit 3) when the catalogue is off:

- `ratchet tests list [--kind K] [--tier T] [--flaky] [--role R]` → `{ schema, tests: [record] }`;
  `--unprotected-paths` → `{ schema, paths }`, the source files of the tip (`health.include` minus
  `exclude` and the protected globs) that no test protects.
- `ratchet tests show <id> [--role R]` → the record; unknown (or hidden from a worker): `E_NOT_FOUND_TEST`.
- `ratchet tests for <path>… [--task <id>] [--role R]` → `{ schema, role, paths, tests: [ranked] }`.
- `ratchet tests rebuild` → `{ schema, builtFrom, tests, paths }`.

`--role` is `worker`, `planner`, `reviewer` or `operator` (default). A command whose environment names a
try's task file (`RATCHET_TASK_FILE`) is answered as `worker` whatever it asks. The JSON schema of these
documents is `docs/schemas/tests.schema.json`.

### F11.6 Departures from the catalogue specification

- The capability is listed by every release that has the code (`version --json` reads no project); whether
  a project has the catalogue on is its `tests.catalogue`, and the commands refuse while it is off.
- Stability needs five runs, as section 4 of the specification says; its criterion 4 ("three recorded runs
  bring them back") holds for costs.
- `tests.list.cmd` (a project's own lister) and the `selector` relation come with FL-11b, which defines the
  target contract they share.

### F11.7 Affected tests in the done gate (FL-11b)

Capability **`suites.tiers`**. Options `project.regression.select` (default `null`: as before) and
`project.regression.jobs` (default `null`).

Under `project.regression.schedule: "batched"` the done gate used to leave the whole suite to the batched
run. With `select` set, the gate runs the targets the project's selector names for the change (the `try`
tier), and the batch keeps running everything, bisecting and reverting (the `batch` tier). A test the
selector misses is therefore caught within the batch's interval by the machinery that already takes a
breaking change back out; Ratchet never guesses a mapping.

**The selector.** One of:

- `{ "cmd": "<command>", "script": "<path>", "timeoutSec": 120 }`: `script` is the file the command runs,
  under `project.protected` (otherwise the configuration is refused: the selector decides what a done gate
  runs, and no worker may change it). The gate runs the script **as the base commit has it**: read from the
  object store into a file outside the checkout, put in the command in place of `script`, with the
  candidate's checkout (after setup) as the working directory and `RATCHET_CHANGED_FILES` naming a file of
  the changed paths (the candidate against its base, one per line). So the script must stand alone: it may
  not import files beside it. Its standard output is the answer: one target per line (blank lines and `#`
  lines ignored); what it writes on stderr is only logged.
- `{ "map": [{ "paths": [glob…], "targets": [target…] }] }`: the union of the targets of every entry whose
  globs match a changed path.

**Rules.**

- A change that touches *source* and gets no target runs **everything** (never nothing). Source here is
  `health.include` minus `health.exclude` and the protected globs (not the code-health sensors' built-in
  exclusions: a data file can break a test). A map with a changed source path that no entry covers also
  means everything.
- A selector that fails, times out, or names more than 1,000 targets means everything; a failure is
  journaled `selection.failed { detail }`.
- A change that touches a protected file (the project's or the task's, the selector's script among them:
  what decides or runs the tests) runs everything, and the receipt's `selection.reason` says so.
- `select.runner` (required, both forms) names the test runner's own files: the suite command's script,
  `package.json`, the runner's configuration. Each must lie under `project.protected`, else the
  configuration is refused, so no worker can make a selected run pass by testing nothing. The guard is only
  as complete as the `runner` list the operator writes: a test configuration file left off it is not
  protected. A runner that reads code the candidate may change still needs protection for those inputs.
- A change that touches no source and gets no target runs nothing: the gate's regression step is
  `deferred`, as before.
- Not while the line is known red (`state.batch.failing`): then failures in the gate would say nothing of
  this change, and the gate defers as before.

**The run.** The suite's command runs with `RATCHET_TEST_TARGETS` (the targets, one per line, so an
unquoted `$RATCHET_TEST_TARGETS` passes them as words) or without it for everything, and with
`RATCHET_JOBS` when `jobs` is set (also in the batch's and every baseline's run). There is no baseline of
the base commit under the batched schedule, so the run is judged on its own: a failing TAP result or a
failing exit is a failure, run once more as the full step is; a failure that passes the second time is
flaky (`undetermined`, as today). The receipt's `regression` entry gains
`selection: { by: "cmd" | "map", all, targets, reason }`.

**A miss.** When the batch blames a task (its bisect names the culprit) whose accepted try ran a selection
and passed it, or whose gate deferred because the selector named nothing for a change to no source, the
selector missed: `selection.miss { taskId, tests, count, selector, changed, targets }` is journaled after
the revert, so a repair task is admitted on a green line; noting it never fails the batch (`tests`: what
the suite lost; `selector`: a fingerprint of the selector, so a changed selector counts from one again). At
every third miss of one selector:

- a command selector gets a steward task (origin `steward`, profile `test-steward` with the script in its
  scope, finding `{ kind: "selector", key: "selector:<fingerprint>" }`, following `plan.approval` like every
  steward task; its own gate runs the whole suite, as a test steward's does) whose check is
  `node bin/selector-check.mjs --select "<cmd>" --case "<changed,…>=<test,…>"…`, one case per distinct
  miss: it fails until the selector names each test (a target equal to the test, or leading it before a
  space, `/`, `:`, `>` or `#`, or ending in `/`). It is maintenance (`QUALITY.md` Q6, NX-7): while a repair
  of the same selector is open, while `stewardship.maxPending` maintenance tasks are queued, or once two of
  its repairs ended without one, a note for the operator says why no task was made, with the misses;
- a map selector gets a note for the operator: the map is in `config.json`, which no worker may change;
- so does a command selector whose suite names no tests (`format: "exit"`): a miss without named tests
  gives no case a repair task could be checked against.

A selected run is not a full run for the catalogue's statistics (`unseenFullRuns` counts whole runs only).
Under `format: "exit"` or `"count"`, a selection whose targets the suite does not know runs nothing and
passes; the batch, which runs everything, is the net (TAP reports no test and the run is `infra`).

**What waits for the suite.** `status --json` gains, when the gate selects,
`suite: { pending: [taskId…], lastGreen: { commit, at } }`: the accepted tasks whose integrated commit is
not an ancestor of the last commit the suite passed on. `suitePending(ctx)` (src/batch.mjs) returns the same
set, for FL-5's assurance ("checked, suite pending"). A commit the repository does not have (a rewritten or
pruned history, a copied state directory), whether the task's or the last green one, cannot be shown to be
covered: the task is pending, and `status`, `progress` and the assurance still answer.

A report MUST use the same task and batch records for its pending list and assurance counts. It MAY
ask Git once which task refs are ancestors of the green commit. A positive answer counts only for the
exact accepted commit. Missing, moved or unmatched refs still require checking the recorded commit.
No ancestry or task data is cached across reports.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `selection.failed` | `detail` | a selector failed, timed out or answered too much; everything ran |
| `selection.miss` | `taskId`, `tests`, `count`, `selector`, `changed`, `targets` | the batch blamed a change whose gate ran a selection and passed it |

**Not yet** (FL-11b's second commit, after FL-9's jobs): more suites in `project.suites`, the
`scheduled` tier (a suite job of FL-9), and the host lease `suite` for batch runs through FL-9's
`jobLease`.

### F11.8 Telling agents, and what testing costs (FL-11c)

Capability **`tests.brief`** (listed since NX-12; the change list named it before the code reported it). Options `tests.brief: { block: "off", maxChars: 600, maxTests: 5, budgetSec: 120 }` and
`tests.fullSuiteCheck: "allow" | "warn" | "refuse"` (default `"allow"`). Both need nothing else; the block
needs `tests.catalogue: "on"`.

**The worker's block** (`block: "on"`). The brief gains `## Tests for this task` after the task section:
the task's own check first ("your task's check"), then up to `maxTests` of the ranking for the task's scope
and requirements (FLOW.md F11.5, role `worker`: never a hidden check), group `now`, whose measured costs fit
in `budgetSec` together, one line each: the command, whole seconds, one reason ("protects <path>" or
"proves <requirement>"). Then what the gate does ("runs your check and the whole test suite", "… and the
suite's tests for the files you changed" when FL-11b selects, or "runs your check"), "The whole suite runs
later, on the accepted work: not your job." under the batched schedule, and where the rest is. What the gate
does follows the task's profile, as the gate does (`QUALITY.md` Q2): a refactorer's or a test steward's gate
runs the whole suite whatever the schedule, so its block says so and never that the suite is not its job
(NX-8; before, it was told the batched schedule's lines). The block
never exceeds `maxChars`: lines are added in that order and the block stops before one would not fit; the
task's own check is always named. With nothing protecting the task's files: "No test protects the files of
this task yet; your check is the only one." With the block off the brief is byte for byte what it was.

A test is named by the command that runs it alone. A check is its own command. A target of the suite is
`RATCHET_TEST_TARGETS=<target> <the suite's command>` when the project has a selector (its suite reads that
variable, F11.7); without one a suite target has no narrow command and is only in the ranking file. The
worker plugin's guard lets such a run of named targets through. It still refuses the suite's command
without them (and with `RATCHET_TEST_TARGETS` empty), as section 7.8 of DESIGN.md has it, but never the task's own
check, with a selector or without (NX-14).

The line naming the ranking file is not part of `maxChars`: its path is as long as the try's directory,
and it must not cost a test line.

**What a selector tells the catalogue** (F11.5's `selector` relation). Each entry of a selection map names
the suite targets that protect the tip's files its globs match (`protects: [{ path, by: "selector" }]`).
With a selector the suite's targets are of tier `try`, since the done gate runs them when they are
selected, and the batch runs them all as well. A selector command gives no relation: it says nothing until
it is asked about a change.

**The ranking file**: `RATCHET-TESTS.md` in the try's scratch directory (its I/O directory without one):
the uncut ranking for the task as a table (command, seconds, kind, needs, stability, why) in three parts
(run while you work; the gate runs these; these run later), at most 200 rows each with a count of the rest.
Nothing reads it back.

**The reviewer**: with the block on, the reviewer's prompt gains `## Tests near this change`: at most five
tests that protect the files the try changed and that its done gate did not run (the gate's ids from the
try's receipt, `evidence/<task>/<n>/gate.json`: its checks, and the suite's targets, those it selected or
all), hidden ones included and marked. Nothing when there are none. (NX-8: the ids were read from a
`receipt.json` that nothing writes, so every suite target the gate ran was shown as not run.)

**The planner**: with the block on, the planner's prompt gains `## Code the tests do not protect`: at most
five source files of the tip that no test protects (`tests list --unprotected-paths`) or that are protected
weakly (measured strength under 0.5), the weakest first. Nothing when there are none.

**A check that is the whole suite** (`fullSuiteCheck` `"warn"` or `"refuse"`): at admission (the contract
gate), a task whose own check or a visible extra check contains `project.regression.cmd` is journaled
`task.lint { taskId, mode, problems: [{ code: "full-suite", message }] }`; under `"refuse"` it is rejected
with reason `lint` and the message ("the task's check runs the whole test suite (…), which the gate and the
batched run already run; name the tests that prove this task instead"), which a planned task's rejection
carries into the planner's next prompt (its refused section). With a selector, the plugin's entry for the
suite's command (`ownCheck: true`) lets a task's own check through when that check is the suite's command;
without a selector the suite stays the supervisor's, and the operator's `limits.workerDeniedCommands` deny
a task's own check like any command.

**What testing costs** (`ratchet flow`, `tests`): the done gate's `gate.result` gains
`testMs { checks, suite }` (milliseconds: the task's checks; the suite, whole or selected, its re-run
included). `flowMeasures` adds `tests: { inTries: { ms, checksMs, suiteMs, gates }, onTips: { ms, runs },
perAccepted: { inTriesMs, onTipsMs } | null, share, selectionMisses }`: "on tips" are the suite's runs
outside a try (`suite.measured`: baselines and batched runs); `share` is of the window's wall time; one
line in `ratchet flow`.

**Departures.**
- The plugin's reminder at a configured count before refusing (the flow brief's FL-11 item 4) is not
  built: the plugin already refuses the suite's command at its first run (DESIGN.md section 7.8), which is
  stronger. FL-11c only exempts the task's own check.
- A worker's own test runs (QE-9's step record) are not in the cost measures yet: the journal does not
  carry them; the catalogue's statistics count them apart (`workerRuns`).

**Journal.**

| Event | Fields | When |
|---|---|---|
| `task.lint` | `taskId`, `mode`, `problems` | admission found a check that is the whole suite (`fullSuiteCheck` warn or refuse) |

---

## F12. "The goal is met" is a claim, not a planner failure (FL-12)

The FL-10 live trial stopped twice the same way: the planner believed the goal met and proposed
nothing, two such plans counted as a failed planner (`limits.roleRetries`), and escalation `plan` stopped
automatic planning with the question "What is wrong with the planner runner or its output?". The
requirement audit at that moment said nine of nine requirements had no task.

Capability **`plan.claims`**. Option `goalClaims.mode: "off" | "check"` (default `"off"`: an empty plan is
`none-admitted` and counts toward the planner's retry cap, as before; no prompt, record or event changes).
`goalClaims.handbacks` (default 2, 0 to 5) bounds F12.2.

### F12.1 What a claim is

With `"check"`, a plan that proposes no task, while nothing can advance (no task ready, running or gated), is a
**claim** that the goal is met, whether a refill made it, `ratchet plan`, or an audit's findings (7.6); a split
(section 7.8) is excluded. With work that can still advance, an empty refill is `waiting` and an
empty `ratchet plan` is `none-admitted`, as before. Its record is `result: "goal-claimed"` (`plan.result`, `plans/<n>/result.json`
with `claim: { decision, gaps }`). The planner did what it was asked, so its retry count starts again, as after
any plan that admitted work; a retry-cap question still open about it is answered.

Still failures, unchanged: a plan whose tasks were all refused at admission (`none-admitted`), and a plan that
could not be read or a planner that did not end normally (`undetermined`).

A claim is checked against what Ratchet knows. The goal check (`goal.doneCmd`, section 6.1 step 6) runs at the
start of each cycle, before planning; had it passed, planning would be held (`goal-met`), so the question only
says whether it failed on the tip or has not run on it yet (the cycle's own work moved the tip). Then the
requirement audit (F4) runs, with `trigger: "goal-claim"` and **no auditor** (no agent starts): it is sealed and
journaled like any run, and re-runs proofs only as `requirementAudit.rerun` allows (default 0: the results
already recorded). Its **gaps** are the requirements `partly`, `wrong` or `noTask`. An `open` requirement (it
has tasks not settled: blocked, or waiting for approval) is not a gap: more tasks for it would duplicate them.

A plan that admits work forgets the claim; a question about it still open (F12.3) is answered "Plan n admitted
new work.", with `resolvedBy: "ratchet"`.

### F12.2 Handing the gaps back

When there are gaps and fewer than `goalClaims.handbacks` claims in a row were handed back, the claim is handed
back: `plan.claim { decision: "handed-back", gaps, handback, audit }`, and the next plan (due as usual) carries
a section of its own:

```
## The goal is not met yet

Your last plan proposed nothing, as if the goal were met. The requirement audit says these requirements do not
work yet (hand-back 1 of 2):
- R3 (noTask):
  - R3-01: a project page lists its runs (unclaimed)
Plan tasks for these requirements, each naming in `requirements` the ids it serves. Propose nothing again only
if each of them is met; the supervisor then asks the owner.
```

At most 10 requirements (then "and N more"), 6 statements each (those not proven), 200 characters a statement.
"In a row" means with no admitted work between: a plan refused at admission keeps the count.

### F12.3 Asking the owner

Otherwise (no gap, no requirement stated, an audit that could not run, or the hand-backs used up) the owner is
asked, once: an escalation of the flow kind **`goal-claim`** (`escalation.open { kind: "goal-claim" }`), and
`plan.claim { decision: "asked", gaps, handback, audit, escalation }`. The question says what the planner
said and what the audit says, and nothing about a broken runner:

> The planner says the goal is met (plan 7): it proposed no task, and no task is left to run. The requirement
> audit of 9 requirements says: 2 works, 7 noTask; not working yet: R3, R4, …, shown to the planner 2 times.
> Is the goal met, or what is missing?

(or "… says: 9 works. Is the goal met?", "… The project states no requirements to check that against. …",
"… The requirement audit could not run to check it. …"; a goal check that does not pass on the tip is said
too). Its `context` is `{ goalClaim: true, plan, audit, gaps, handbacks }`. A claim following an audit's replan
also keeps that audit's findings as `replan` in the context and claim state. The question includes up to eight
claims and their reproduced violations, so proposing no task cannot hide the problem that asked for a plan.
The findings survive ordinary hand-back plans until new findings replace them or admitted work clears the claim.

While it is open, automatic planning (a refill, the manager's) waits: `ratchet plan` still runs, and a claim it
makes restates the open question instead of opening another: the record's `question` and `context` are
replaced with the new plan's and audit's, `amendedAt` is set, and `escalation.amended { id, kind }` is journaled
(no notification: it is the same question). The answer (`ratchet decide <id> "…"`) is recorded
as every answer is (`DECISIONS.md`, or a ruling under `rulings.scoped`), the next plan reads it, and the count
of F12.2 starts again. If the goal is met, `ratchet pause` stops the run.

### F12.4 What a claim never does

- It accepts nothing, changes no task, marks no requirement met (the audit records what is), sets no
  `goalMet` (that is `goal.doneCmd`'s) and opens no hold.
- It cannot loop: at most `handbacks + 1` plans of a streak run before the owner is asked, and then automatic
  planning waits for an answer or for work admitted by other means.

**Checked in passing: refusals reach the next plan.** A planned task refused at admission is named with the
gate's reason and detail in the next planner prompt ("Tasks of earlier plans that were refused", QUALITY.md
Q8; `test/scenarios/quality-lint.test.mjs`). In FL-10's interrupted try both follow-up plans were refused; their
records went with the sandbox, so whether the second plan read the first's reasons cannot be shown there; FL-12's
own live-agent check shows them in every later prompt, with real agents. Not
covered, a finding for the owner: a plan that could not be read (`undetermined`) leaves its problems in
`plans/<n>/result.json` only; the next prompt does not name them.

**State.** `goalClaim: { n, at, handbacks, gaps, audit, asked? }` while a claim stands (optional key, version 1).

**Journal.**

| Event | Fields | When |
|---|---|---|
| `plan.claim` | `n`, `decision`, `gaps`, `handback`, `audit` | a plan claimed the goal met; `decision` is `handed-back` or `asked` (then `escalation`) |
| `escalation.amended` | `id`, `kind` | an open question was restated with newer facts (a claim joining an open `goal-claim` question) |

---

## F13. A command that waits for input cannot hold a cycle (FL-13)

The FL-10 live trial: a Sonnet reviewer wrote its file with a bare `cat > file` (no here-document).
The command waited for input. Claude Code's command limit (120 s) did not stop it: it moved the command to the
background. The reviewer wrote a right verdict and said its last word at 145 s, and then `claude -p` waited
for that background command for another ten minutes. The review took 741 s; the other area's next try waited
the whole time, because serial dispatch finishes a batch's tries one after another before it starts the next.

Capability **`agents.contained`**. Option `agentCommands.contain: "off" | "on"` (default `"off"`: no prompt,
environment or run changes). `agentCommands.commandTimeoutSec` (default 120, 10 to 3600) and
`agentCommands.afterFinalSec` (default 30, 1 to 600).

### F13.1 At the source: commands get no input

Where Ratchet runs a command itself (checks, setup, the gate's steps, the suite, the goal check, jobs), its
standard input is already `/dev/null`. An agent's process gets its prompt on a pipe that is then closed, or
`/dev/null` (`stdin: "none"`). What an agent's own tool runs is the agent's: Claude Code gives each command a
pipe of its own that never carries anything. So, with `"on"`, every role's prompt (the worker's brief, the
reviewer's, the planner's, the auditor's, the manager's and every other fresh role's) ends with one line, part
of the prompt as recorded (`brief.md`, `<role>.prompt.md`) and as sent:

> Commands you run get no input: nothing ever arrives on their standard input, so a command that reads it,
> such as a bare `cat > file`, waits until its time limit. Write and change files with your file-writing tool,
> not with a shell command.

(NX-11: the line recommended a here-document before. A file written by a shell command is out of sight of the
worker plugin's scope guard and after-pass limit, which see the file tools only, `QUALITY.md` Q14.)

The canary's fixed prompt (DESIGN.md 7.4) is unchanged.

### F13.2 A `claude` runner: a command ends at its limit

With `"on"`, a `claude` runner's process gets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (Claude Code then stops a
command at its limit instead of moving it to the background, and has no background commands to wait for after
its last word) and `BASH_DEFAULT_TIMEOUT_MS` from `commandTimeoutSec` (the limit of a command that names none;
Claude Code's own `BASH_MAX_TIMEOUT_MS` still bounds what one may name). Both sit below the project's `env` and
the runner's `env`, which win. A command that waits for input then costs at most its limit, and the agent is told
it timed out. Other presets are unchanged: `dsh` and `command` runners have their own command limits, and an
agent that starts work in the background there is bounded by F13.3 for a reviewer and by the role's time limit
otherwise.

### F13.3 A reviewer that said its last word ends

With `"on"`, a reviewer (`verifier` role, any preset) whose stream said it completed (`final` with `completed`)
and whose process is still running `afterFinalSec` later is stopped (its process group, with the runner's kill
grace), and its run counts as ended normally: its verdict, written before its last word, is read as usual.
Journal `run.lingered { role, runner, taskId, attempt, seconds }`. A stream whose last word was an error, or
none, is not stopped early: the role's time limit and the monitors apply as before.

Only the reviewer: a worker's and a planner's product is the directory they leave, which a stop could cut
short, while a reviewer's is the verdict it wrote before its last word.

### F13.4 In the schedule: what the single writer allows

One supervisor holds the lock and owns every try from its start to its integration; the record is sealed by
it, and a try is accepted only after its checks and its review. Within that:

- **Built (FL-13):** the bounds above. FL-10's review would have ended at about 150 s with F13.3 (its last word
  came at 145 s), or at 120 s plus the time to its verdict with F13.2, instead of 741 s.
- **There already:** `parallel.pipeline: true` (DESIGN.md 6.4). Each try is its own flow; a flow's review
  holds only that flow, and the others go on starting and integrating within `parallel.inFlight` and the cycle's
  window. Serial dispatch (`pipeline: false`, the default, and FL-10's setting) finishes the tries of a batch
  one after another, so a slow review there holds the batch's other try and the next batch. The owner chooses the dispatch mode.
- **Not possible without weakening something:** a cycle cannot end, and the next cannot start, while a try it
  started is in review: the review decides acceptance, and only the lock holder may record it and integrate.
  Running reviews as detached jobs (like FL-9's) that a later cycle reads back would keep the single writer
  only if the cycle re-validated every verdict it reads; that is a new design, not built.

### F13.5 Detached commands in a runner's scratch checkout

On Linux, each runner receives a fresh `RATCHET_PROCESS_SCOPE` invocation marker. When the runner ends,
Ratchet also stops newly created processes that inherited this exact marker and whose current directory remains
inside that invocation's unique scratch checkout. This covers commands that created their own session and
escaped the runner's process group. It acts before a role's output is used or its checkout removed, even when
the runner was interrupted. It uses the runner's normal kill grace: continue and terminate, then kill.

Authority is narrow: the checkout must be a real, uniquely named Ratchet scratch directory; its device and
inode must stay unchanged. Pre-existing process IDs are excluded. Each signal rechecks the process's start
identity, user, current directory and readable environment marker; no process group is signalled by this sweep.
Sharing a checkout alone never grants signal authority. A missing or different marker, a sibling checkout, a
symlink, a reused PID or a process that moved away is never a target. If cleanup of an observed leftover
cannot be confirmed, the run is abnormal (`fault: "cleanup"`), so it cannot supply an accepted verdict.
Successful cleanup keeps the original result and marks `leftover: true`.

This is cleanup, not confinement. It cannot discover a detached command that already changed to an unrelated
directory, or whose launcher discarded the marker, or inspect a process whose `/proc` entries are unreadable;
it cannot run after the supervisor itself
is killed. Other operating systems retain process-group cleanup. A runner requiring stronger guarantees must
supply process containment of its own (for example a private PID namespace for Linux trials).

**Journal.**

| Event | Fields | When |
|---|---|---|
| `run.lingered` | `role`, `runner`, `taskId`, `attempt`, `seconds` | a reviewer still running `afterFinalSec` after its last word was stopped; its run counts as ended normally |

---

## F14. Planned work names its requirements; accepted work can be linked (FL-14)

In the FL-10 and FL-12 live checks no task of a first plan named a requirement. So every
requirement row read "no task" and every accepted task was unlinked, and with goal claims (F12) the claim was
handed back for work already done. The planner put it plainly: "a bookkeeping gap, not missing behaviour". A
hand-back could only ask for new tasks, and a new task cannot link work already accepted.

Capability **`requirements.links`**. Option `requirementLinks.mode: "off" | "ask"` (default `"off"`: no
prompt, record or event changes, and `ratchet link add` refuses).

### F14.1 Off, asking, enforcing

| | `off` | `requirementLinks.mode: "ask"` | `mission.enforce` (DESIGN.md) |
|---|---|---|---|
| the planner sees the requirements | no | ids, and their statements numbered (F14.2) | the whole index, as JSON, in the goal |
| a task that names no requirement | admitted | admitted; asked to name its ids, or to say why it serves none (`noRequirement`) | refused at admission |
| the statements its check proves | not asked | asked to copy them word for word into `acceptance` | must be copied, every one |
| evidence | the audit reads what tasks claim | the same, and links (F14.3) | structured evidence checks required for every requirement |
| accepted work linked later | no | yes, by the planner or a person (F14.3) | yes, with `"ask"` set too |

`"ask"` asks and never refuses. `mission.enforce` refuses and needs evidence checks, which is why FL-10 kept it
off. With both, the index is shown once (enforce's) and `"ask"` adds its instructions and links.

### F14.2 The planner is asked

With `"ask"`, and when the project states requirements (`mission.requirements` or the approved discovery
plan's), the planner's prompt gains a section after "Tasks so far":

```
## Requirements

The project states 9 requirements. Every task names in "requirements" the ids it serves, and copies into
"acceptance", word for word, each statement of theirs its check proves: that is how the requirement audit
finds what proves what. A task that serves none says why instead: "noRequirement": "why".
- API-1:
  1. GET /api/projects returns every project of fixtures/projects.json with …
  2. GET /api/projects/<id>/now and /api/projects/<id>/tasks/<task> return the fixture data; …
- PRJ-1:
  1. The Projects page lists every project …
Work already accepted (see "Tasks so far") that serves a requirement is linked, not planned again. Beside
"tasks", write "links": [{ "task": "T0010", "requirement": "API-1", "statements": [1, 2], "reason": "what in
its check proves them" }]. …
```

At most 40 requirements, 8 statements each and 300 characters a statement are shown. Each planned task's answer
is kept in `plans/<n>/result.json`: `requirements` (the ids it named) and `noRequirement` (why none, when it
said so). Nothing is refused for it.

### F14.3 Links

A **link** says: this accepted task's check proves these statements of this requirement. It is a claim.

- **Who makes one.** The planner, in a plan (`"links"` beside `"tasks"`), or a person
  (`ratchet link add <task> <requirement> <statement>... --reason R`). Both need `"ask"`.
- **The record.** Each link is kept in the sealed `links.json` (`{ version: 1, links: [...] }`, covered by the
  integrity manifest): `{ n, taskId, requirement, statements, by, plan, reason, at }`. Statements are numbered
  from 1, as the prompt shows them.
- **What is refused.** A link is refused, on its own and with its reason in `requirement.link.refused`, when:
  - its task does not exist or is not accepted (`accepted`, `merged`, `satisfied`); planned work names its
    requirements itself;
  - its requirement is unknown or excluded;
  - its statements are empty, out of range or repeated;
  - its reason is empty or over 500 characters;
  - it is past the 40 links one plan or command may make.

  A bad link never spoils the plan around it. A link already on record (same task, requirement and statement)
  creates no duplicate record or event, and is listed as existing in a planner receipt.
- **Journal.** A link made is journaled `requirement.linked`. `ratchet link drop <n>` withdraws one
  (`requirement.unlinked`). `ratchet link list` shows them (no lock).

**What the audit does with a link** (F4): it reads it as it reads a task's own claim, and judges by F4's rules,
unchanged:
- the linked task serves the requirement, so the row is no longer `noTask`;
- each statement the link names is claimed by that task, and its proof is the task's check, with its result at
  acceptance and on the tip;
- a self-graded task proves nothing (`claimed`), a flaky check proves nothing, a check failing on the tip makes
  the statement `failing` and the requirement `wrong`, and held-out checks are never re-run on the tip without
  their files;
- a statement claimed only by a link is judged at most `checked` (F5), whatever the task's own level, and says
  why: `capped: "linked after acceptance; not reviewed for this statement"`. A reviewer judged the task's own
  statements against its change; a statement linked later never was. `checked` holds (F4), so the cap lowers
  the level a reader is shown, not the proof (found in review);
- the run's statement carries `links: [{ task, n, by }]` when a link, not the task's own acceptance, claimed it.

**What a link never does.**
- It marks nothing met, and it changes no task.
- It does not make a check test a statement. Ratchet judges that the linked check passes, not that it
  exercises the statement. This is less than a planned task's own claim, which a reviewer judged against the
  change, hence the cap above. Every link also carries who made it (`planner` or a person) and why, and the
  owner's question (F12.3) says how many proven statements rest on links. A person withdraws a link that does
  not fit with `ratchet link drop`. Whether a planner's link may make a requirement `works`, or only a person's,
  is a policy choice; both may in this release, with the cap.

**A plan that only links.** With no task admitted and at least one valid link made or already recorded, the
plan's result is `linked`, not `none-admitted`: it counts as a plan that worked. A repeated valid link creates
no duplicate record or event; the plan's receipt lists it under `links.existing`. Invalid links remain refused.
Under F12 a plan of no task is a claim as before, checked after its links are recorded, so the audit already sees them.

### F14.4 The hand-back tells link from plan

With `"ask"` and F12's `"check"`, a handed-back claim's section sorts its gaps:

- **Accepted work may serve these: link each statement a task's check proves; plan what no accepted task
  proves.** Each such requirement is shown with up to 5 accepted tasks that may serve it:
  - those already serving it (some statements may be theirs to prove);
  - then those whose title, goal or acceptance names one of the requirement's `terms`;
  - or, when it has no terms, those that serve no requirement.
- **No accepted work serves these: plan them.** A `wrong` requirement (a proof failing on the tip) is always
  here: a link cannot fix a failing check.

Statements are numbered as in F14.2, and the section ends with how to write a planned task and a link. Without
`"ask"` the section is F12.2's, unchanged.

### F14.5 The refusal of a check that loads a directory

Rule 4b of the contract gate (DESIGN.md 7.8) refuses a check that fails because it cannot load a protected
module. A check such as `node --test test/server/` makes Node load the directory as a module. The refusal was
right: no change can make that check pass. Its words were wrong: "cannot load test/server, which is protected …
Commit the missing file", though nothing is missing. In FL-12's check the planner repeated the form in three
plans.

When every path the rule names is a directory in the checkout, the refusal now says so: "the check fails
because it loads the directory test/server as a module, which no change can make work: name the test files
instead (for node --test, the files or a quoted glob such as "test/server/*.test.mjs")". The reason code stays
`check-broken-import`. This diagnostic fix applies regardless of the option. The admission rule itself is
unchanged from the prior release.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `requirement.linked` | `n`, `taskId`, `requirement`, `statements`, `by` | a link was recorded |
| `requirement.link.refused` | `taskId`, `requirement`, `reason`, `by` | a proposed link was refused |
| `requirement.unlinked` | `n`, `taskId`, `requirement`, `by` | a link was withdrawn (`ratchet link drop`) |

---

## F15. Work no task made, and checks whose files exist nowhere (FL-15)

From a stall on a running project (FL-15's evidence notes, in the ratchet-ui repository):
1. An operator committed failing contract tests by hand onto the integration branch and accepted the move
   with `trust`.
2. A task was merged on top, and the batched suite turned red.
3. The bisect looks only at commits Ratchet made, so it blamed the task, and its revert took the hand commit
   out with it.
4. The tasks whose checks were those files then burned tries on "check file not found" (T0133: 7 attempts on
   every tier).
5. The operator seeded the files again, edited `state.json` by hand, ran `trust`, and it all started over.

Parts 1 and 3 are **fixes**, on whatever any option says (agreed in review: today's behaviour silently
deletes a person's commit, or spends tries on a check no worker may write; the fix stops and asks). Parts 2 and
4 are additive. Capabilities: `batch.foreign`, `checks.missing`, `integration.accepted`, `task.contract`.

### F15.1 The batched suite never blames a task for work that is not its own

A revert (DESIGN.md 7.10) takes out everything between `previous`, the last point that passes, and the culprit.
Before any revert, every commit on the culprit's first-parent chain after `previous` must be one of two things:
- a point the ledger and journal know (a task's integration, a sync, an earlier revert, an accepted move,
  F15.2, or a test fix, DESIGN.md 7.9: `testfix.applied { commit }`, ratchet's own commit on the branch);
- the contract base of the task whose point comes right after it.

When other tasks come out with the culprit (DESIGN.md 7.10, RR-8), the same holds for each of their changes, from the
integration point before it; when everything from the culprit to the tip comes out, up to the tip.

A commit is a task's contract base only when, on its first parent, it adds files of that task's contract with
the contract commit's blob and mode, and changes nothing else. A commit that adds those files and anything
more, changes a mode, or holds other content is not. A merge is judged on the first-parent chain like any
commit: it is not a point, so it is foreign.

When any commit fails this, **nothing is reverted and no task is blamed**:
- `batch.result { reason: "foreign", culprit: null, commit, foreign: [{ commit, author, subject }] }`;
- one question to the owner (escalation `infra`, `context.hold: "baseline"`) that names each commit with its id,
  author and subject, with `context.foreign`, and the remedy: take test files for unbuilt work off the branch
  and give them to their tasks (F15.4); or repair on the main branch and sync.

When the first failing point is itself not a task's work (`reason: "no-task"`, as run 39 found), the report
now names that commit, its author and subject, and how it came onto the branch (an accepted move names
`trust` or `sync`, and when). A test fix that is itself the first failing version is named as ratchet's test
fix of its task: it is never listed in `foreign` and never set aside (F17.5), as a revert of ratchet's is not.

**Dispatch while the question is open:** the `baseline` hold, as for every result that reverts nothing. The tip's
failing measurement is cached, so no try starts on a tip the batch found red. The supervisor measures again on
every cycle and goes on by itself once the suite passes, for example after the owner's repair on the main
branch and `ratchet sync`.

### F15.2 Accepting foreign work leaves a record

- **`ratchet trust`** now journals what it accepted, not only which files: `human.action { action: "trust",
  files, accepted, changes: [{ path, reason, fields? }], refs? }`.
  - For `state.json`, `fields` lists each top-level field that changed, `{ field, from, to }`, against its last
    sealed copy. A value over 200 characters is described, not copied.
  - `state.json` is now among the files whose sealed content is kept in `sealed/` (beside `config.json`,
    `LESSONS.md`, `DECISIONS.md`), but never restored automatically. Its cost is one more small file write per
    sealed write of the state.
  - When `integration` is one of the fields, `refs` names the integration branch's move, from and to.
- **`integration.accepted { from, to, commits, by }`** is journaled when `trust` accepts a moved `integration`
  (`by: "trust"`), and when a sync fast-forwards the integration branch to the main branch (`by: "sync"`; a
  merge is a sync point already).
  - `commits` are the first-parent commits after `from` up to `to`, oldest first, at most 1,000; it is just `to`
    when `from` is not on that chain.
  - The batched suite takes them as points of their own kind, so its bisect can land on exactly the hand commit
    (and then reports `no-task`, F15.1).

### F15.3 A task whose check file exists nowhere is held before any try is spent

**When.** At admission, and at re-admission before an attempt. Both look in a scratch checkout of the task's
base (the integration tip plus its contract files) after `project.setup` ran, so a file setup makes is never
missing.

**What counts.** A task is held when its check command names a protected path that is not in that checkout.
- Only literal paths count: words that look like a file (a name with an extension) and hold nothing a shell
  would expand or that would make them an option, an assignment, a redirection or a quoted word.
- A glob, a variable or anything else that cannot be resolved without running the command never holds: it runs
  as before.
- A path a worker may write never holds: one that is not protected, and one the task's profile lets its worker
  add, as rule 4b judges it (QUALITY.md Q2: a test steward's new test in its scope, or a file it was given to
  rewrite).

**What happens.**
- **At admission:** the task is admitted, then held, never refused (`task.contract { result: "admitted", missing
  }`).
- **At re-admission:** the attempt ends with the new outcome **`check-missing`** before any worker runs. It is
  not a failed attempt and moves no tier.
- **Either way:** the task becomes `blocked` with reason `check-missing`, keeps the paths in `checkMissing: {
  paths, at }`, and has one escalation of the new flow kind **`check-missing`**. The escalation names the file
  and the supported remedy (F15.4, or commit it on the main branch and sync).

**Release.**
- By `ratchet task contract` (F15.4).
- Or by the tick's housekeeping, once every path is on the integration tip (a sync or an accepted task brought
  it): `check.found { taskId, paths, commit }`, the task is `ready` again, its question answered. The release
  looks in the tree; the next try's re-admission looks again after setup.

### F15.4 Giving an existing task its contract

**`ratchet task contract <id> --contract-ref REF`** gives an existing task the files `REF` adds relative to the
integration tip, under the supervisor lock.

| Step | What happens |
|---|---|
| Who may | a task that is `proposed`, `ready`, `blocked` or `failed`, with no contract files yet |
| The gate | the contract gate judges the task with the files first; if it refuses (for example the check now passes on the baseline), the command fails and nothing changes |
| What it records | the files become the task's contract (`ratchet/contract/<id>`); `task.contract { taskId, result, given }` and `task.contract.given { taskId, commit, files, by }` are journaled; a task held as `check-missing` is released |
| Where the files go | an attempt starts from them on its contract base; they reach the integration branch only when the task is accepted |
| Through the inbox | with `commands.inbox: "on"` it is queued like every command on a task, and waits while that task's try is in flight |

**The halt's hint.** When the integrity halt is about the integration branch, and it was moved by commits that
only add files under `project.protected`, its recommendation adds one sentence: put the branch back, and give
tasks their test files with `ratchet task contract <task> --contract-ref <commit>` (or `task add …
--contract-ref` for a new task).

**`trust` refuses such a move** (NX-22). A move of the
integration branch that state.json records, made by commits that only add files under `project.protected` (the
same test as the hint's, on the first-parent chain, at most 20 commits), is not accepted: exit 3,
`E_PRECONDITION_SEEDED`, nothing sealed, and the words name both supported ways: `ratchet restore` (it puts the
branch back), then `ratchet task contract <task> --contract-ref <commit>` (or `task add … --contract-ref`); and,
for tests that pass already, `ratchet integration adopt <commit>`, which runs the gate on them. Ratchet does not
run the tests to see whether they fail: a test committed alone onto the branch by hand is either for work not
built yet (a task's contract) or one the gate should run (adopt), and neither needs `trust`. A move whose commits
also change other files is accepted as before (F15.2). It applies to everyone, a person included. The rule fails
open where it cannot judge (noted in review): a move of more than 20 commits, or one git cannot read, is accepted as
before. It is advice against the mistake a running project made, not a boundary; the seal and the bisect still name
such commits (F15.1, F15.2).

**Journal.**

| Event | Fields | When |
|---|---|---|
| `integration.accepted` | `from`, `to`, `commits`, `by` | `trust` accepted a moved integration branch, or a sync fast-forwarded it |
| `check.found` | `taskId`, `paths`, `commit` | a task held as `check-missing` was released because its files are on the integration tip |
| `task.contract.given` | `taskId`, `commit`, `files`, `by` | `ratchet task contract` gave a task its test files |

---

## F16. A refused root task does not stop planning (FL-16)

In FL-14's first live check, each plan's root task was refused at admission: a directory check
in plan 1, a scope outside its area in plan 2. Its three dependents fell with it (`dependency-rejected`). Each
plan admitted nothing and counted as a planner failure, so after two of them escalation `plan` asked "what is
wrong with the planner runner or its output?". The planner was working: plan 2 had already corrected what
plan 1 was refused for.

A **fix**, on with no option (agreed in review: today's behaviour asks about the runner when the runner worked,
and hides the root reason behind its dependents). Capability `plan.refusals`. Admission is untouched: a refused
task stays refused, and nothing is admitted to keep a plan alive.

### F16.1 Which plans count where

| A plan that | Result | Counts toward |
|---|---|---|
| admits at least one task | `admitted` | resets both counts |
| has tasks, and the contract gate refused every one (whatever was cut as beyond `plan.maxTasks`) | `refused` (new) | `plan.maxRefusedPlans`: one per plan, however many dependents fell; the runner's count starts again, since the runner wrote a plan |
| proposes no task | `none-admitted` as before, or `waiting`, or F12's `goal-claimed` | `limits.roleRetries`, as before |
| could not be read, or the planner did not end normally, or git failed | `undetermined` as before | `limits.roleRetries`, as before |

`limits.roleRetries` keeps its meaning (the runner fails) and its value; it is not the bound for refused plans
and raising it is not the fix.

**`plan.maxRefusedPlans`** (default 3, 1 to 10) is the number of refused plans in a row before the owner is
asked. The count lives in sealed state (`planRefusals: { count, plans, asked? }`) and survives a restart. Only
three things reset it:
- a plan that admits work;
- the owner's answer to the question of F16.3;
- `ratchet resume`.

An unreadable, crashed or empty plan does not reset it, so refused plans alternating with failing ones still
reach a bound. A plan that is refused journals `plan.refused { n, count, roots, dependents }`.

The cost: at most `maxRefusedPlans` refused plans (3) per owner answer, where today a planner stopped after
`roleRetries` (2) plans that admitted nothing. A refused plan starts the runner's count again, since the runner
did write a plan, so failing plans may come between refused ones; but `roleRetries` failing plans in a row
still stop planning as before. So one owner answer buys at most about `maxRefusedPlans × roleRetries` planner
runs (6 with the defaults; found in review).

### F16.2 Every refusal reaches the next plan

The next planner prompt's section "Tasks of earlier plans that were refused" now has three parts:
- **The roots.** Every planned task refused for its own reason, newest first, with the gate's reason code and
  detail, the same for every code. These lines are as before.
- **The dependents.** One line per root for the tasks that fell with it ("… fell with "make p1root": they
  depend on it").
- **What was cut.** The section is limited to 3,000 characters of refusals. The oldest roots are cut first, and
  the section says how many were cut. A dependent never takes a root's place.

**Held, not refused** (NX-11). A planned task whose check names a protected file that exists nowhere is admitted and
then held (F15.3, `check-missing`), so the plan counts as admitted and the planner was never told: it could repeat
the defect plan after plan, one question each. Such a task is listed among the roots, in the same order: `- "<title>":
check-missing: held, not run: its check names <paths>, which exists nowhere: a check's protected files are delivered
as its contract files`. With one among them the section's heading reads "… that were refused or held", and its last
sentence too; without one, the section is as before.

The prompt is scrubbed as every role's prompt is.

### F16.3 At the bound: the owner is asked what the planner should be told

The `maxRefusedPlans`-th refused plan in a row opens one escalation of the flow kind **`plan-refused`**. It names:
- the plans;
- each root refusal (task, plan, reason);
- each reason code with how many times it came and its newest detail;
- how many dependents fell.

It says nothing about the runner. Automatic planning (a refill, the manager's) waits for the answer; `ratchet
plan` still runs.

The answer (`ratchet decide <id> "…"`) is recorded as every answer is (`DECISIONS.md`, or a ruling under
`rulings.scoped`). The next plan reads it, and the count starts again. A plan that admits work answers the
question itself. `ratchet resume` lets planning go on without an answer.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `plan.refused` | `n`, `count`, `roots`, `dependents` | a plan's tasks were all refused at admission |

---

## F17. A run never stands still waiting for a person to ping it (FL-17)

The live run stood halted for 7 h 18 min of a 12-hour window after a power-off, with a working timer and 18
tasks ready (FL-17's evidence notes, in the ratchet-ui repository):
1. Its operator had edited sealed files by hand (config, seven task records, `state.json`) and committed a
   test onto the integration branch.
2. Its `trust`, `unhalt`, `decide` and `task retry` were shell processes waiting at the lock. The power-off
   killed them.
3. The first tick after boot halted on the edited `state.json`. Then 4,395 ticks, one every 6 seconds,
   each wrote two journal lines, and nobody was told (`notify.cmd` was empty).

The principle: the whole run stops only when going on would be unsafe or pointless, and then it says so
loudly. Everything else degrades: what truly depends on a person waits, the rest goes on, and whatever Ratchet
can put right by itself it puts right and records. FL-17 is built in steps; this section grows with them.

### F17.1 Outside changes are put back from the sealed record, and the run goes on

Option **`limits.onOutsideEdit: "halt" | "restore"`** (default `"halt"`: an outside change of these halts the run,
as before). Capability `records.restore`. With `"restore"`, Ratchet does for `state.json`, the task records
and the integration branch what it already does for `config.json` and the `.md` files under
`limits.onOperatorEdit` (DESIGN.md 9.6):

- **The files.** A changed, removed or unknown `state.json` or `tasks/<id>.json` is set aside under
  `set-aside/` and its sealed content put back from `sealed/`. Task records keep a sealed copy only while the
  option is on (`sealed/tasks__<id>.json`, written by every sealed write and filled in at the first
  verification); `state.json` has one since FL-15. This happens at the start of a cycle, before the cycle reads
  or writes its state, and again wherever the record is verified. Journal `operator.restored` per file,
  `notify.cmd` (`operator-edit`), and one note.
- **The integration branch**, after the state has been verified or put back (never the other way round). When
  `refs/heads/<integration>` differs from `state.integration`, it is put back to `state.integration` whichever
  way it was moved:
  - forward or aside by a hand commit: the commits it was moved to are kept on the branch
    `ratchet/foreign/<stamp>`, which Ratchet never deletes and `status` lists (`status --json` `foreign`);
  - back by a rewind: the accepted work is on it again, and nothing needs keeping.

  Journal `integration.restored { from, to, kept }`, the note and `notify.cmd`.
- **The note names the command that applies the edit properly**, field by field (F17.3): `ratchet task
  priority b 1`, `ratchet task edit …`, `ratchet task retry …`, `ratchet integration adopt <commit>` for a
  moved branch (or `ratchet task contract <task> --contract-ref <commit>` when the commits only add protected
  test files), `ratchet config set --file …`. A field Ratchet writes itself is said to have no command.

**When Ratchet does not restore, and halts as before:**
- there is no trustworthy copy (the copy is missing, or does not hash to its manifest entry: a crash between a
  seal and its copy, or an outside write), or the manifest itself is damaged;
- another kind of violation is present in the same verification (the journal, `heldout/`, a task ref);
- the integration branch is checked out in any worktree: moving it would leave that person's working tree
  showing the difference as staged changes (a running project's operator worked in such a checkout);
- `state.integration` is not a commit;
- the same file, or the integration branch, was put back 3 times within 30 minutes: an edit that keeps coming
  back is a person or a program at work, and a halt is the honest answer.

**Against the first rule** (the brief: nothing may weaken the sealed record, the single writer, the
forward-only integration branch, the check before acceptance):
- Restoring writes back exactly the bytes the manifest vouches for, so it enforces the sealed record and
  accepts nothing.
- No outside change becomes Ratchet's except through a person's command (`trust`, `integration adopt`,
  `task contract`), and that command runs the same gates as before.
- The integration branch moves only to the tip Ratchet's own record names, which never went backwards. An
  outsider's commits are kept, not destroyed. A forward move by hand is undone rather than accepted, which is
  what forward-only protects: the branch holds only what passed the gate.
- The single writer is untouched: only the lock holder restores.

### F17.2 A command a person gave is a record, not a waiting process

With `commands.inbox: "on"`, a queued command survives the death of the process that waits for it. SIGTERM
and SIGHUP leave the request queued (F1.2), and the first cycle that takes the lock, after a restart too,
applies it in order. This is a **fix**, agreed in review.

Of the operator's commands on the night:
- `decide` and `task retry` are inbox commands (F1.3);
- `unhalt`, `note`, `config set` and `task priority` take no lock and never wait;
- `trust` waits for the lock and is **not** an inbox command. A worker or an unconfined job could queue
  `ratchet trust` during its own try; applied at the next cycle's start, before verification, it would make
  the agent's own outside edit sealed. Today the same `trust` waits until the try has ended and its process
  is gone. A person must run trust separately; it is not queued. What a
  power-off costs then is F17.1's, the next step: an outside edit no `trust` accepted is put back from the
  sealed record, and the notice names the command that applies it properly.

### F17.3 Nobody needs to edit by hand

Each thing the operator edited by hand on the night has a command, and the notice of F17.1 (and the integrity
halt of F15.4) names it:

| Edited by hand | The command |
|---|---|
| a task's priority | `ratchet task priority <id> <n>` (no lock) |
| a task's fields | `ratchet task edit <id> …` (no lock) |
| `config.json` | `ratchet config set KEY JSON` (no lock; in da327fb already) |
| a task's test files | `ratchet task contract <id> --contract-ref REF` (FL-15) |
| a commit put on the integration branch | **`ratchet integration adopt <commit>`** (new; capability `integration.adopt`) |
| the integration branch moved, or `state.json` edited, and the run halted for it | **`ratchet restore`**, then `ratchet unhalt` (F19) |
| a `ratchet/foreign/` branch nobody wants deleted | **`ratchet integration discard <branch>`** (`--delete` removes it; F20) |

`integration adopt` brings one commit into the integration branch behind the same gate as `sync`:
- setup and the regression baseline run on the result;
- it fast-forwards, or merges when the commit is not a descendant;
- it is journaled `sync.result { by: "adopt" }`, plus `integration.accepted { by: "adopt" }` for a fast-forward;
- when the branch was moved by hand to that very commit, it first puts the branch back to the sealed tip, so
  the commit goes through the gate like any other.

It is a person's command under the lock and never queued (found in review): it integrates code no task made and
no reviewer read.

### F17.4 A halted run stops spinning, and says so

**Fixes**, agreed in review.

- **Quiet while halted.** The systemd timer still fires every few seconds; its interval is the unit's, not
  Ratchet's. But a tick under `HALT` records nothing between its reports: no state write, no journal line.
  - The first skipped tick after the halt journals as before (`tick.start`, `tick.skipped`).
  - Then, once every `notify.haltRepeatMinutes` (default 30; 0 reports every tick, as before), one line
    **`halt.reported { reason, since }`**. The interface reads it as the reason no cycle ran, not as a stopped
    timer.
  - A tick under `PAUSE` is quiet the same way, with `tick.skipped { repeat: true }` once a period. It does
    record a hold or notice that a person's change of the records cleared or set meanwhile (F25.1).
- **Said again while it lasts.** `notify.cmd` runs for the halt when it begins (its escalation), and again with
  each `halt.reported` (event `halt.reminder`: "ratchet is still halted since …: <reason>. Nothing runs until
  "ratchet unhalt" …").
- **Nothing is applied while a halt stands.** No queued command can end a halt (`unhalt` takes no lock, and
  `trust` is not an inbox command, F17.2), so none is applied until it ends. Under `PAUSE` queued commands are
  applied as before. The one exception is `restore` (F19): a halted cycle applies it, because it is what a
  halt about an outside change asks for, and it ends no halt.
- **`status` and the digest lead with it.** Their first line is the halt, with its reason and since when.
  `status --json` keeps its keys.
- **A stall is said too** (option `notify.stallMinutes`, default 0: off). When nothing has moved (no try
  started, ended or integrated) for that many minutes while tasks are ready, the run journals `run.stalled
  { since, ready, holds }` and runs `notify.cmd` (`run.stalled`), once a period. `status` leads with "STALLED:
  …", and `status --json` gains `stalled { since, minutes, ready }`.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `halt.reported` | `reason`, `since` | a halt that lasts, once a period (`notify.haltRepeatMinutes`) |
| `integration.restored` | `from`, `to`, `kept` | the integration branch, moved outside ratchet, was put back to its sealed tip (`limits.onOutsideEdit: "restore"`) |
| `run.stalled` | `since`, `ready`, `holds` | nothing moved for `notify.stallMinutes` while tasks are ready, once a period |

### F17.5 Every full stop, and the smallest part that has to wait

Every state in which the whole run, or all of its new work, waits for a person, as of FL-17. Lines are those
of `claude/flow` at this step. "Reduced" names what FL-17 built; the last column says why a person is still
needed for what is left.

**The whole run halts** (`HALT`: nothing runs until `ratchet unhalt`).

| Stop | Where | What it blocks | Smallest part that must wait | Reduced | Why a person, for what is left |
|---|---|---|---|---|---|
| A sealed record or ledger ref changed outside Ratchet | `src/tick.mjs:2161` (`integrity: <paths>`); `src/cli.mjs:465` (a command that finds it) | everything | nothing, when Ratchet holds a copy it can vouch for | `config.json`, `LESSONS.md`, `DECISIONS.md` put back (`limits.onOperatorEdit`, default); `state.json`, task records, the integration branch moved, rewound or deleted put back (`limits.onOutsideEdit: "restore"`, F17.1) | Left halting: sealed records without a copy (escalations, requests, rulings, the flaky ledger, areas, links, the requirement audit's runs, the owner's remarks, the journal, `heldout/`, `goal.lock.json`, the manifest; DESIGN.md 9.6 lists them), task refs, a copy that does not hash to its entry, the same thing put back 3 times in 30 minutes, a checked-out integration branch. Ratchet cannot tell which version is right without a copy it vouches for; something that keeps changing the record is a person or a program at work; moving a checked-out branch changes a person's working tree. |
| The supervisor killed 3 ticks in a row while tries ran (`CRASH_LIMIT`) | `src/tick.mjs:603` (step 4, `recover`) | everything | the task that was running each time | **`limits.onCrashLoop: "hold-task"`** (built in this step, below) | Left halting: crashes with no task common to all three (power, sleep, a killer outside the run). The cause is outside the run, and the next cycle would start the same kind of work on a machine that keeps killing it. The halt is said again every period (F17.4). |
| An internal error 3 ticks in a row | `src/tick.mjs:2227` (`internalError`) | everything | not knowable: the failure is Ratchet's own code or its environment (a full disk, a broken configuration) | none | Every further cycle would fail the same way; a repair of Ratchet or of the machine is needed. Said again every period. |
| `ratchet halt` | `src/cli.mjs:3093` | everything | (the person's choice) | none | It is the person's own stop. |

**All new tries are held** (the `holds` of section 9.3, `src/holds.mjs` `evaluateConditions`; the cycle runs its
other steps, and the hold ends by itself when its condition is gone).

| Hold | Where | Smallest part that must wait | Reduced | Why a person, for what is left |
|---|---|---|---|---|
| `baseline`: the suite does not pass on the integration tip, and the batched run could not take the cause out (FL-15's foreign work among it) | `src/holds.mjs:163`; `src/batch.mjs` `nothingReverted` | when the cause is work no task made: that work | **`project.regression.onForeign: "set-aside"`** (built in this step, below) | Left holding: a cause in the environment (the suite fails on `green` too), a merge or a commit of the main branch, a change that cannot be taken out, nothing green to compare with. No try can be judged against a red line, and Ratchet does not undo the main branch's work. It measures again every cycle and goes on by itself once the suite passes. |
| `infra`: 2 tries in a row ended with a runner or setup fault | `src/holds.mjs:166` | (all tries share the runner) | probed every cycle (`probeInfra`); ends by itself | Only while the runner stays broken; the question says so. |
| `integration-checked-out` | `src/holds.mjs:170` | integration | none | Ratchet never moves a branch a person has checked out; it goes on by itself once the checkout is gone. |
| `verification`: more gated tasks than `humanQueue.maxAwaitingReview` | `src/holds.mjs:159` | (the reviewer's queue) | the verify step drains it every cycle | No person: it ends when the reviewer catches up. |
| `goal-met` | `src/holds.mjs:155` | (the run is done) | none | Not a stall: the goal's completion checks passed. |
| `review-queue`, `escalations` | `src/holds.mjs:137`, `:140` | only under `humanQueue.onFull: "hold"` (default `"notice"`: nothing held) | none | The owner chose to cap unreviewed work. |
| `no-progress` | `src/holds.mjs:148` | only under `progress.onNoProgress: "hold"` (default `"notice"`) | none | The owner chose to stop a run that fails too often. |
| `audit` | `src/holds.mjs:152` | only under `audit.onCritical: "hold"` (default `"replan"`: the finding becomes planning input) | none | The owner chose to read critical findings first. |

**Only planning waits** (tasks that exist go on): the planner runner failing `limits.roleRetries` times in a row
(`src/holds.mjs:438` `roleCapReached`, `src/planner.mjs:66`), refused plans at `plan.maxRefusedPlans` (F16), a
claim that the goal is met (F12). **Only one task waits** (already the smallest part): `task-failed`,
`task-blocked`, `check-missing` (F15.3), and a task held by a crash loop (below). **Ends by itself**: the frontier
budget (`src/budget.mjs:57`) until the next budget day; a lock held by a dead supervisor, taken over by the next
cycle (F17.6); a lock held by a live one, which the next tick waits out (`lock.busy`; a cycle starts no try after
`tick.maxSeconds` and each try is bounded by `limits.attemptSeconds`; a command that waits for input cannot hold it, FL-13). **Set-up, not a stop**: no worker runner or no approved goal
(`src/tick.mjs:2294` `preflight`); a deleted integration branch with a recorded tip is not a precondition but
F17.1's (made again at the sealed tip). A `GOAL.md` edited by hand keeps the approved goal by default
(`goal.onEdit: "keep-approved"`).

**Reduction 1: work no task made is taken out alone** (option **`project.regression.onForeign: "hold" |
"set-aside"`**, default `"hold"`: FL-15's baseline hold, unchanged; capability `batch.set-aside`). With `"set-aside"`, when a failing batched run
finds that the cause lies in work no task made (FL-15's `reason: "foreign"`, and `"no-task"` when the first failing
version is such a commit):
- each such commit's change is taken out alone, on top of the tip (newest first); the tasks' work stays;
- the suite runs on the result; only when it passes does the integration branch advance to it, inside the
  integration lock, with a receipt (`kind: "set-aside"`) as for a revert;
- each commit is kept on a branch `ratchet/foreign/<stamp>` (`status` lists it);
- `batch.result { reason: "foreign", reverted: [], revert, setAside: [{ commit, author, subject, ref }] }`;
- one question of the flow kind **`foreign-set-aside`**, which holds nothing: does the work belong on the
  branch? Test files for unbuilt work go to their tasks (`ratchet task contract`); work that belongs is
  repaired and brought back with `ratchet integration adopt <commit>`, which makes a change that was taken out
  again on the tip, as a new commit, behind the same gate (`human.action { action: "integration.adopt", again }`);
  work that is not wanted is said to be so with `ratchet integration discard <branch>` (F20). The question
  closes by itself once each piece is settled one of these ways, and `decide` does not answer it (F20.1).

It is never done, and the hold stands as before with the reason in the question's detail, for a merge, a commit
of the main branch, one of Ratchet's own reverts, a change that conflicts with later work, or when the suite
does not pass without it. *Against the first rule:* the branch moves forward only, to a commit the suite passed
on; nothing is lost (the commits stay in history and on their branch); nothing outside the run's own work is
taken out.

**Reduction 2: a crash loop holds the task, not the run** (option **`limits.onCrashLoop: "halt" | "hold-task"`**,
default `"halt"`; capability `crash.hold-task`). With `"hold-task"`, at the third tick in a row that recovers a crashed try, the tasks that were
running at each of those three crashes (`recover.crash` since the last cycle that ended in good order) are held:
`blocked`, reason `crash-loop`, one `crash-loop` question each ("What kills the supervisor when this task
runs?"; `ratchet task retry <id>` runs it again). The count starts again and the cycle goes on with the rest.
When no task was running at all three, the run halts as before. A machine that keeps killing the supervisor
sees at most three kills per held task. The held task's question stays open until a person answers it or
retries the task: `unhalt` does not close it (F19.3), and a question ratchet closed itself is no answer, so the
tick's repair step (DESIGN section 6.1, step 4) asks again, with the same question, for a task still held
(NX-6).

### F17.6 Stopped at any step, started again, it goes on by itself

`RATCHET_FAULT=step:<step>:sigterm` (with `RATCHET_TEST=1`) sends the supervisor SIGTERM as it enters a step of
its cycle, and the signal is taken before the step goes on; `step:<step>` kills it (SIGKILL). The steps, in
order: `lock`, `sentinels`, `integrity`, `recover`, `housekeeping`, `pre-check`, `baseline`, `goal-check`,
`holds`, `canary`, `verify`, `dispatch`, `batch`, `audit`, `testfix`, `split`, `plan`, `steward`, `close`.

The restart scenarios (`test/unit/restart.test.mjs`), with `limits.onOutsideEdit: "restore"` and the inbox on:
- **The live night.** A cycle dispatches; meanwhile, by hand: `config.json` (`parallel.inFlight`), two task
  priorities, a commit on the integration branch with `state.json` pointing at it; `ratchet trust` waits at the
  lock and `ratchet task retry` is queued. Then SIGTERM to every process, as a shutdown sends it. The stopping
  cycle looks at its seals once more after its worker ends, puts the records back and ends; the next
  supervisor puts the branch back (the hand commit kept), applies the queued retry, and every task is done
  with no command from a person. With the option off, the same night halts, and the retry waits for the halt
  to end. (On the live night the cycle was waiting in dispatch with no worker running, so the boot found the
  edits; the per-step tests below cover that case.) Of the operator's commands that night, the retries sat
  behind `trust` in one shell job, so they would not have been queued either; with F17.1 the run does not need
  that `trust`.
- **SIGTERM at each of the 19 steps**, with a hand-edited task record and a queued `task add` pending when the
  cycle starts, and a hand-edited `state.json`, a hand commit on the branch and another queued `task add`
  pending when it starts again: the stop is recorded at that step (`tick.stopped { reason: "signal:SIGTERM",
  step }`), the next cycles finish every task, each queued command is applied once, and nothing halts or asks.
- **SIGKILL at `integrity`, `dispatch` and `close`** (a power loss with no SIGTERM): the dead supervisor's lock is
  taken over and the run goes on the same way.

## F18. What the review of the core engine found (FL-18)

QE-1 to QE-16 (the core engine, on `main` since `b5b9b818`) were reviewed on 21 Nov, at the owner's word
("Yes, review them"): no HIGH, nothing that changes acceptance with every option at its default, and QE-12
and QE-13 not accepted until four findings were fixed (the review's ledger and probes are in the ratchet-ui
repository). Every change here is a **fix** the review asked for, or (QM5) the owner decided. None adds an option, and a builder task with every option at its default goes
through admission, the gates and integration as before. The QE packages are specified in `QUALITY.md`,
and so are these changes; this section says what was wrong, what holds now, and what is left open.
The review accepted QE-12, QE-13 and QM5 at `13a945d5` (21 Nov), with five LOW notes: R1 (a
test for the wait under `"off"`), R2 and R3 (two sentences that said too much) are done below; R4 and R5
are in F18.2.

### F18.1 The fixes

| Finding | What was wrong | What holds now | `QUALITY.md` | Tests |
|---|---|---|---|---|
| QM1 (QE-13) | A planted bug whose line changed was `stale` and the preservation step still passed. A test steward whose scope covered product code (`**` for tests at the root, `<dir>/**` for tests beside their source) could write the line another way (`age >= 18` as `18 <= age`) and weaken the test; a base that moved did the same with no worker trying. | A stale bug on a file the candidate changed is a `gate-fail`; a kill set more than half stale is undetermined. A test steward's scope holds test files only: the steward gives it the protected globs that hold the files, and the gate counts a path outside the effective protected set (and not in `rewrites`) as outside the scope, whatever the globs say. A rewrite the steward made whose kill set no longer fits the tip is withdrawn before a worker is chosen (`kill-set-stale`) and made again. | Q2, Q6, Q11 | `protection.test.mjs` "a rewrite that changes the line a planted bug sits on…", "one stale planted bug…"; `quality-rewrite.test.mjs` "a test steward changes test files only…", "tests that sit beside their source…", "a kill set the code moved away from…" |
| QM2 (QE-12, QE-13) | Neither the preservation step nor `protection-check` planted the null mutant. A test that fails whenever the file's bytes change, or that looks for the note in `$TMPDIR` or at the file's time stamp, "caught" every planted bug. | Both plant the null mutant after the clean runs, exactly as they plant a bug (in `protection-check` its note too, so that whatever tells a planted bug apart from what the code does tells the null mutant apart as well), and refuse when it is caught. | Q5, Q11 | `protection.test.mjs` "tests that notice that the file changed, not what it does…" (both) |
| QM3 (QE-13) | `task add --profile test-steward --rewrite` (where Q6 sends a person) made a task with no kill set, so preservation never ran; under `verification.mode: "off"` there was no review either. | Admission refuses a rewrite without a reviewer (`no-reviewer`) and gives a person's rewrite a kill set made as the steward makes it, on the contract base, or refuses it (`no-kill-set`). The steward skips a finding whose tests catch no planted bug (`preservation-nothing-caught`). The done gate runs preservation for every rewrite (no kill set is undetermined, never skipped), and under `"off"` a rewrite admitted earlier waits for a person. These rules hold for a rewrite of tests: the selector's repair (F11.7) rewrites the selector's script only, which catches no planted bug, and is admitted, gated and accepted as before. | Q6, Q11 | `quality-rewrite.test.mjs` "a person's rewrite is bound to a kill set…", "…refused without a reviewer, and without anything to bind it to"; `protection.test.mjs` "a task that rewrites tests and has no kill set…"; `quality-profiles.test.mjs` "a test steward may not change an existing test it was not given…"; `quality-rewrite.test.mjs` "a rewrite admitted with a reviewer waits for a person once verification is switched off…" (review note R1); `selection.test.mjs` "the repair rewrites the selector, not a test…" |
| QM4 (QE-12) | A stopped `protection-check` put the file back and exited, but its test ran on in its own session: a planted bug that loops kept a core at 100 %. | A signal stops the test run under way with its whole process group, during the clean runs too, before the file is put back. | Q5 | `protection.test.mjs` "a stopped check stops the test it runs…" |
| QM6 (QE-1, QE-4) | Comment lines put into one copy broke every window of the clone detector: the duplication was disguised, not removed, and the check passed. | Lines that hold only a comment, read by the file's dialect, are not part of a run, as blank lines were not. | Q3 | `health.test.mjs` "lines that hold only a comment are not part of a block…" |
| QL1 (QE-3, QE-4) | `stewardOrder` applied the steward's share with stewardship off (it caught FL-11's selection-miss tasks too). | With `stewardship.enabled` false a profiled task is dispatched in its place like any other. | Q6 | `steward.test.mjs` "stewardOrder: with stewardship off…" |
| QL6, part (QE-11) | `#` after white space started a comment in JavaScript, where it names a private member: a field declared at the start of its line hid what followed, and a template string the field holds was read as code and mutated. | `#` is no comment in JavaScript and TypeScript; a first line `#!` is a comment in every language. | Q5 | `mutate.test.mjs` "# in JavaScript and TypeScript is a private member…" |
| QL7, part (QE-12) | `protection-check` put the file back as UTF-8 text: other bytes changed. | It keeps and restores the bytes; its note holds them in base64 (a note in the old form still heals). | Q5 | `protection.test.mjs` "the file is put back byte for byte…" |
| QM5 (QE-15), the owner's decision | Under `lateFindings: "defer"` a reproduced counterexample that made no follow-up (beyond `maxDeferred`, every late finding of a follow-up itself, a key that existed, a follow-up that could not be made) was `dropped` and its candidate integrated, with only a count on record; FL-6's observation follow-ups shared the cap and the drops. | Asked "When a reproduced counterexample cannot become a follow-up, hold the candidate back?", the owner answered "Hold it back" (question 26). Every finding of the verdict is checked first: it joins an unstarted follow-up, stays with its unfinished one, or fits within `maxDeferred`. If one cannot, nothing is deferred and the verdict is decided as under `"block"` (`verify-fail`, the counterexamples become hidden checks; observations alone fail the try), with `heldBack` on record. A follow-up found invalid only as it is made (`not-made`) holds the candidate back too, and the follow-ups made before it stay, each waiting on the task. With `verification.observations` at its default `"off"`, the default `"block"` is byte for byte as before (for observations, below the table). | Q10; FLOW.md F6.3 | `quality-deferral.test.mjs` "at most maxDeferred follow-ups per task: findings beyond them hold the candidate back…", "a follow-up does not have follow-ups: its late finding holds it back…"; `review-observations.test.mjs` "3: the bound of Q10 holds for observations…" |
| QL8 (QE-9) | The step record kept the first 200 characters of a shell command, the body of a here-document included: the content of a file, which Q12 says it must not hold. | A command that opens a here-document is kept as its commands without the bodies; any other command as before. | Q12 | `steps.test.mjs` "targetOf: the body of a here-document…" |

Every test above fails without its fix (each was run against the code of `18941945`, or with the one line
taken out where the module could not be swapped alone). The review's probes, pointed at this branch: the clone
probe fails the sprinkled copy, both tell probes fail the null mutant, the orphan probe leaves nothing
running. One measure moved: a health measurement of 30,438 lines takes 93 ms instead of 51 ms (the comment
scan; QE-1's figure was 53 ms), once per integration tip.

New words, for an interface that shows them: the rejection reasons `no-reviewer` and `no-kill-set`, the
status reason `kill-set-stale`, the steward's skip reason `preservation-nothing-caught`,
`task.contract { preserved }`, and `verify.result { heldBack }` (`max-deferred`, `follow-up`, `finished`,
`not-made`).

FL-6's acceptance changes in one mode (review note R3). Under `verification.observations: "block-on-high"`,
from `deferFromRound` on, a holding observation that finds no room (beyond `maxDeferred`, or one on a
follow-up) now holds the candidate back (`consequence: "failed"`) where FL-6 dropped it. That is stricter.
Question 26 had named counterexamples; FL-6's observation follow-ups share their cap and their drops, and
asked on 21 Nov "Should a serious reviewer observation that cannot be queued also hold the change back?",
the owner answered on 22 Nov "Yes, hold it back". With observations `"off"` (the
default) or `"advise"`, FL-6 is as accepted; FL-8 is unchanged.

Three tests that pinned the drops of QM5 now pin the owner's decision instead (the two of
`quality-deferral.test.mjs` and test 3 of `review-observations.test.mjs` named above); each fails on the
verifier as it was.

### F18.2 Left open, written down

- **QL2**: the steward's protection measurements run inside the tick, under the lock, outside the share. A
  measurement belongs in a job of its own (FL-9's jobs), which is a design change, not a fix.
- **QL3**: the licence at the change measures at the base only; the checks that decided it are not run on the
  candidate. **QL4**: only three changed files are measured. Both are limits of the proof as specified (Q5).
- **QL5**: a flaky protecting check counts its flaky failures as caught; FL-8's ledger is not consulted. The
  controls (two clean runs) bound it; consulting the ledger is the fix when `flaky.mode` is `record`.
- **QL6, the rest**: the planted-run limit is capped at the check's own limit, so a timeout under load could
  read as caught. Done in NX-15 on the owner's answer ("Undetermined", question I of the release plan, 24 Nov): a
  planted run stopped at its limit is caught only when the unchanged code, run again at once, passes within half
  that limit; else undetermined (`QUALITY.md` Q5, Q11). Still as Q5 specifies: `applyMutant` falls back to a
  mutant's position when its identity is gone.
- **QL7, the rest**: two `protection-check` runs in one checkout can undo each other's plant. The steward
  never makes two such tasks for one file at once; a person could.
- **QL9**: `splitReportedChecks` is not all-or-none when a follow-up fails after the first move; nothing is
  lost. **QL10**, done in NX-14: without a selector, a check that begins with the regression command was denied
  to a DSH worker, and the refusal said to run it; the regression entry now carries `ownCheck` with a selector
  or without (`tests-brief.test.mjs` "the deny list and a task's own check").
- **R4** (QM6, what is left): lines that are code but do nothing still break a clone's windows: a Python
  string statement (`"""…"""`) or a bare JavaScript string put into one copy hides it as comments did.
  Comment lines in JavaScript, TypeScript and Python are now found; telling an expression statement that
  does nothing from one that does is a parser's work, not the line scanner's.
- **R5** (QM2, what is left): the null mutant is one fixed change (a line break appended). A test that
  reads the source text and ignores trailing white space tells every planted bug apart and still passes
  the control. Only the reviewer stands against such a test.
- **QL11**, done in NX-13: `test/unit/off-unchanged.test.mjs` runs a project shaped as da327fb writes it (no later
  key in its configuration) through one cycle and holds the worker's brief, the prompt it is sent and the
  reviewer's prompt byte for byte to da327fb's own run (`test/fixtures/off-unchanged/baseline.json`, made with
  da327fb's `ratchet` and kit by `probe.mjs` beside it). Its journal, records and evidence keep every type, key and
  file da327fb wrote, and gain only the measures of packages on by default: `suite.measured` (QE-2); `attention`,
  `ranAt`, `ranTo` on `attempt.end` and `attention` on the attempt record, `steps.jsonl` (QE-9); `testMs` on
  `gate.result` (FL-11c); `changes` on trust's `human.action` (FL-15); `phases` on `tick.end` (FL-2); the
  accepted try's `verification` (FL-5).
- **QL12**: the task lint's trespass test misses `../.ratchet/`, `$REPO/.ratchet`, `~/` and `/a/./b`; it runs at
  admission only and is a lint, not a guard. **QL13**: `normalizeState` does not validate `protection`,
  `health`, `steward` or `teeth`; they are sealed, so only a supervisor bug could write them wrong.

## F19. A branch moved by hand is put back with one ratchet command (FL-19)

Found in review and by a sandbox test of the interface (21 Nov). With
`limits.onOutsideEdit` at its default, `"halt"`, a run halted because its integration branch was moved by hand
had no way back through ratchet. Its own advice was "put the branch back to the ledger's tip, unhalt, then
integration adopt", and both halves were dead ends for an operator agent:
- `integration adopt` refuses while the halt stands, and the integrity halt always comes first;
- putting the branch back meant `git update-ref` on `ratchet/*` by hand. That is what ratchet-view's guard
  refuses in the operator's session, and what caused both stalls of that week (FL-15's and FL-17's
  evidence notes).

It falls under the owner's words for FL-17: "It should never get locked like that waiting for a human to ping
it." It is a **fix**: an addition no option turns on. With nobody running the new command, everything is as
before, except two things that are stricter or quieter: `unhalt` closes the questions the halt opened once
their cause is gone (F19.2), and F17.1's restore by itself halts, instead of moving the branch, where moving
it could undo ratchet's own work (F19.1).

### F19.1 `ratchet restore`

**`ratchet restore`** (capability `records.restore-command`) does once, on a person's word, what
`limits.onOutsideEdit: "restore"` does by itself (F17.1). It is the opposite of `trust`: `trust` seals what is
on disk, `restore` puts back what ratchet sealed. In order:

1. **The files.** `state.json` (whose copy every sealed write keeps, F15.2) and the task records while
   `limits.onOutsideEdit` is `"restore"` (only then do they keep copies) are put back from their copies
   whatever that option says. The operator files are put back as `limits.onOperatorEdit` says: by default
   (`"restore"`) they are, and ratchet puts them back by itself too; under `"halt"` a hand edit of them is
   often meant, and `restore` leaves it for `trust`. A copy is used only when it hashes to its manifest
   entry (a stale copy cannot, by the manifest's pending protocol), and a damaged manifest vouches for
   nothing, so nothing is put back from it. Each edit is set aside under `set-aside/`, with
   `operator.restored` and the note that names the command for each field (F17.3), as F17.1 does. Unlike
   F17.1, these files are put back even when other changes remain (a journal edited, a held-out file, a task
   record without a copy, a meant `config.json`). A later `trust` then seals only those, never a hand-edited
   `state.json`. On 20 Nov the operator had written the moved tip into `state.json`, and its `trust`
   accepted the move, ungated (a fixture test's finding: `trust` alone accepts nothing for a moved branch; it accepts
   the move only when `state.json`'s `integration` was edited to match).
2. **The integration branch**, only once the sealed record verifies (never the other way round, a review
   condition (a) for F17.1). `refs/heads/<integration>` goes back to `state.integration`, whichever way it
   was moved. Commits not in that tip are kept on `ratchet/foreign/<stamp>`, which ratchet never deletes and
   `status` lists. Journal `integration.restored { from, to, kept }`. There is no limit on how often: a
   person asked. When `config.json` was among the files put back, the branch is left for a second run: the
   process read the configuration as it had been edited, and judges no branch by it. Its output names the
   order (`restore` again, `unhalt`, `integration adopt`, and `config set` if the edit was meant); when a meant
   `config.json` is left as edited, the order is `trust`, `restore` again, `unhalt`, `integration adopt`.
   **Never back past ratchet's own work** (a review condition). While an integration is in flight
   (`state.integrating`, a crash in its middle), the branch goes to the end of that move it holds: its `to`
   when ratchet had moved the branch and commits were put on top, else its `from` when the move never
   reached it. Ratchet's recovery accepts the branch at either end, and the next cycle finishes or undoes the
   integration. A branch that holds neither end is refused. Nor is the branch moved when a commit between the
   tip it would go to and the branch is one the journal or the ledger names as ratchet's own
   (the batched suite's `knownTips`, F15.1 and F15.2: an `integrate.result`, an `accepted.commit`, a `sync.result`, an
   `integration.accepted`, a revert of the batched suite). Only commits nobody recorded are kept aside. The
   same guard holds for F17.1's restore by itself, which halts instead, as before.
3. **What it does not do.** It accepts nothing: the commits it kept come in only through
   `integration adopt` and its gate, or `task contract --contract-ref` when they only add test files (its
   output names which). It ends no halt: `unhalt` does, afterwards (F17.4 stays true for every other
   command). It does not move a task's ref (`ratchet/task/*`); a moved one is reported.

It refuses, leaving the branch where it is, with exit 4 and the reason (`refused` in `--json`):
- an integration is in flight and the branch holds neither end of it (`in-flight`; the way out is a
  person's, and the refusal names it: the branch put at one end by hand, then `unhalt`), or the branch
  holds a commit ratchet made or accepted after the tip (`ratchets-own`, with the commit; the record is then
  behind ratchet's own work, which no outside change explains, and `doctor` shows the refs and the ledger);
- the branch is checked out in a worktree (`checked-out`, with the path): moving it would leave that working
  tree showing the difference as staged changes;
- `state.integration` is not a commit (`no-tip`);
- the branch moved again meanwhile (`moved`).
Files it has no trustworthy copy of are named, with `trust` for them if they are right. `--json` is
`{ files, branch: { from, to, kept } | null, remaining, refused? }`. Exit 0 when everything is back, or when
nothing was changed. Journal `human.action { action: "restore", files, branch, remaining }`.

**While halted, and queued.** `restore` takes the lock and is allowed while halted or paused. It is an inbox
command (F1.2): with `commands.inbox: "on"` it is queued while a cycle holds the lock and applied at the
cycle's end, never under its feet. A halted cycle applies a queued `restore`, and only that (the request
table's `whileHalted`). Every other request waits for the halt to end, and nothing is written about it. So a
person's `restore` survives the death of the process that waited for it (F17.2), even under a halt.

**The sequence for "I moved the branch":** `ratchet restore`, `ratchet unhalt`, then
`ratchet integration adopt <commit>`, or nothing, and the commits stay kept. Every place a halted operator
looks names the first step:
- the integrity escalation's recommendation ("To put it back as ratchet recorded it, run "ratchet
  restore" (the integration branch goes back to …, and the commits it was moved to are kept on a
  ratchet/foreign/ branch; once the run goes on, "ratchet integration adopt <commit>" brings them in through
  the gate) … Then run "ratchet unhalt"."), in the tick's halt and in a command's;
- the hint for commits that only add test files ("run "ratchet restore" …, "ratchet unhalt", and "ratchet
  task contract …"");
- `status`'s first line ("HALTED: integrity: … ; nothing runs until "ratchet unhalt"; first, "ratchet
  restore" puts back what was changed outside ratchet"), and `CHECKPOINT.md` likewise;
- the refusal of `integration adopt`, and of every command refused while halted ("the supervisor is halted
  (integrity: …); "ratchet restore" puts back what was changed outside ratchet, and then "ratchet unhalt"
  lets it work again");
- `unhalt`'s warning when the record or the branch still differs ("the next tick will halt again.
  "ratchet restore" puts …");
- `doctor`'s branches check, for a moved integration branch ("ratchet restore" puts it back, and keeps the
  commits it was moved to) and for a deleted one ("ratchet restore" makes it again at that tip), where it said
  `git branch …` before;
- `help`.

Three tests pinned the old advice and now pin the new, because the advice is what FL-19 changes: the
deleted-branch case of `tick.test.mjs` (its recommendation said `git branch ratchet/integration <tip>`; it
now names `restore`, and the test runs it and sees the branch made again), the test-files hint of
`foreign-work.test.mjs` ("put the branch back at … and run …"), and the deleted-branch check of
`doctor.test.mjs`.

**Against the first rule.** `restore` writes back only the bytes the manifest vouches for, and moves the
branch only to the tip ratchet's own record names, which never went backwards. It enforces the sealed record
and the forward-only branch, and accepts nothing. An outsider's commits are kept, not destroyed. It is safe
to queue, for anyone: queued by an agent, it would undo the agent's own outside change. The single writer
is untouched: it runs under the lock.

### F19.2 The question a halt opened closes when the halt ends

A fixture made with the real Ratchet showed that after `unhalt` the integrity question
the halt opened stays open (E0076 on a running project on 21 Nov: the operator ran `decide E0076` after `trust` and
`unhalt`). An integrity question has no task, so it is always among the active questions: it counts toward
`humanQueue.maxOpenEscalations` (default 3). With `onFull: "notice"`, the default, a full queue is a notice;
with `"hold"`, it holds all dispatch. It also reads, in `status` and the interface, as waiting for a person
who has nothing left to decide.

So `unhalt` closes the questions the halt opened, with why (`resolvedBy: "ratchet"`, the answer below,
`escalation.resolved` as before; `unhalt --json` gains `closed`), unless something in them is still to be
decided:

| Question | Closed at `unhalt` | Why |
|---|---|---|
| `integrity` | when the sealed record verifies and every ratchet ref is where the record says | "The halt ended: what was changed outside ratchet is put back or sealed, and the record and its branches are as ratchet wrote them. A new question opens if they change again." While something still differs it stays open: the next tick halts on the same paths again, and the question is the same one. |
| `crash-loop` | always, when it is about no task | "The halt ended: "ratchet unhalt" reset the crash counter. A new question opens if the supervisor fails again." |

`restore` closes none: it ends no halt, and while the halt stands its question says why. A `ratchet halt
"<reason>"` opens no question. Questions about tasks are untouched: a halt's questions are about no task, and a
`crash-loop` question about a task is a crash-loop hold's (F17.5), which no halt opened and `unhalt` does not
end (NX-6; before, `unhalt` closed it too, and the held task stayed `blocked` with nobody asked). RR-30: it closes, like every question about a task's fate, when its task reaches a status it never leaves
(DESIGN.md section 9.7), with `resolvedBy: "ratchet"` and an answer naming what settled it.

**Tests** (`test/unit/restore-command.test.mjs`; each fails without FL-19, except the last, which pins that
nothing changes while nobody runs `restore`):
- "the real sequence": a hand commit, `git branch -f`, the halt, then only ratchet commands until the work is
  in through the gate; the advice in the question, `status`, adopt's refusal and `help`; the question closed
  at `unhalt`;
- "the mixed form of 20 Nov": `state.json`'s `integration` edited to the moved branch; both are put back, the
  commit is kept, the output names `task contract`, and a `trust` afterwards accepts nothing (no
  `integration.accepted { by: "trust" }`);
- "two steps, limits.onOperatorEdit "halt"" and "two steps, at the defaults": `state.json`, `config.json` and
  the branch changed together; what the first `restore` leaves, the order it names, and the second
  `restore`;
- "queued while a cycle holds the lock, its waiter stopped by SIGTERM": the cycle halts on the moved branch,
  and the next, halted, applies the restore and leaves a `task hold` waiting, unrecorded, until the halt ends;
- "it never moves the branch back past ratchet's own work": an integration in flight, with the branch
  holding its end (put there, and the recovery finishes it), only its start, or neither (refused); a commit
  the journal names as ratchet's;
- "trust over a hand move that state.json was edited to match says in words what it accepts";
- "what it cannot put back it leaves": the branch checked out in a worktree, a tip that is no commit, a task
  ref moved, a damaged manifest;
- "the questions a halt opened close when it ends": an integrity question stays open while the branch is
  still moved, and closes once it is put back; a crash-loop question closes;
- "with every option at its default, nothing changes until someone runs restore".

`command-inbox.test.mjs` adds "a halted cycle applies "ratchet restore" and nothing else" and lists
`restore` among the requests applied at a cycle's end.

The review accepted FL-19 at `bd0d5242` with two LOW notes, both done since: an integration in flight with the
branch moved past it by hand (the branch now goes to the end of the move it holds, above), and `trust`'s
words. `trust` still accepts a hand move of the branch when `state.json`'s `integration` was edited to
match (F15.2 records it as `integration.accepted { by: "trust" }`, ungated), and now says so in its output:
"accepted the move of <branch> from X to Y: N commits that no task made, which no gate checked ("ratchet
restore" and "ratchet integration adopt <commit>" are the checked way)"; `--json` gains `moved { ref, from,
to, commits }`. `restore` first, as the advice says, leaves `trust` nothing of the kind.

### F19.3 Left open

`restore` does not end the halt: asked on 22 Nov "Should `ratchet restore` also end the halt by itself?", the
owner answered "No, keep unhalt". Two commands end a halt about a branch moved by hand,
`restore` and then `unhalt`, a separate, deliberate step; F17.4 keeps that no queued command ends a halt.

- An integration in flight whose branch holds neither end of it (moved onto an unrelated history): the way
  out is a person's, by hand, and the refusal says so.
- A `config.json` edited into something ratchet cannot read stops every command, `restore` too, at the
  start. `trust` cannot seal it either; the set-aside copy and a hand repair are the way out, as before.
- With `limits.onOutsideEdit: "restore"` (the owner's question 23 on its default) no halt arises for these
  cases at all: F17.1 puts them back by itself.

## F20. Set-aside work has a recorded "no" (FL-20)

Found in review of the vendored Ratchet, after the owner decided (ruling 40, 22 Nov, "Yes, count them")
that the website's "Needs you" counts set-aside work that waits for the owner. Work kept on a
`ratchet/foreign/` branch had no end in Ratchet's records but `integration adopt`:
- the batch form (taken out of a failing batched suite, F17.5) had a question, but nothing closed it;
- the restore form (kept when the branch was put back, F17.1 and F19) had no question and no discard;
- ratchet never deletes such a branch, deleting it by hand records nothing, and ratchet-view's guard refuses
  that delete in the operator's session;
- `status` listed every such branch for ever, adopted ones included.

So a commit nobody wants was a standing "waits for a person" with no ratchet way to answer it. That is the class
of FL-19, under the owner's words for FL-17. It is a **fix**: an addition no option turns on.

### F20.1 `ratchet integration discard <branch> [--delete]`

Capability `integration.discard`. A person's word that a piece of set-aside work is not wanted, for both
forms. `<branch>` is `ratchet/foreign/<stamp>`, the full ref, or `<stamp>`.
- **The record.** It journals `integration.discarded { ref, commit, deleted, form, question, by }` and
  `human.action { action: "integration.discard", ref, commit, deleted }`, with who (`--by`) and when.
- **Nothing is destroyed without an explicit word.** By default the branch stays, so its commits stay
  reachable, and ratchet still never deletes it by itself. `--delete` removes the branch after the record is
  written (compare-and-swap on the commit). The record keeps the commit, so a person can make the branch
  again until git's own clean-up drops the commit. A flag rather than a second command: the decision is one
  ("not wanted"); removing the branch is how far it goes, and it is never the default.
- **One way to answer, for the batch form.** Its `foreign-set-aside` question closes by itself once each
  piece of the work it asked about is settled, with how each ended (`resolvedBy: "ratchet"`, "Settled by what
  happened to the work: <branch> not wanted (<who>); …"). The three ways are discarded, adopted
  (`integration adopt`), or given to a task (`task contract --contract-ref <commit>`, whose `human.action`
  now names the commit given as `commit`, and the contract commit made from it as `contract`). `ratchet
  decide` on such a question while its work still waits is refused (exit 3, `E_USAGE_SET_ASIDE`), naming
  those three ways. A resolved question and work still waiting would say two different things.
- **Refusals.** Work already adopted or given to a task: exit 4, "there is nothing to discard". A name that is
  no set-aside work: exit 3. Work already dismissed: exit 0 and nothing changes, or with `--delete`, the
  branch is removed and recorded once more.
- **When it runs.** It takes the lock, and is allowed while halted or paused (it changes nothing the cycle
  works on). It is an inbox command (`when: "quiet"`), so a shutdown does not lose it (F17.2).

**Journal.**

| Event | Fields | When |
|---|---|---|
| `integration.discarded` | `ref`, `commit`, `deleted`, `form`, `question`, `by` | a person recorded set-aside work as not wanted (`integration discard`); `deleted` when the branch was removed too |

### F20.2 Where each piece of set-aside work stands

`status --json` `foreign` lists each `ratchet/foreign/` branch that exists as
`{ ref, commit, form, question, state, settled }`:
- `form`: `batch` (named by a `foreign-set-aside` question, whose id is `question`) or `restore`;
- `state`: `waiting` (for a person), `adopted` (adopted, or given to a task) or `dismissed`, from the
  journal, the latest settling event winning;
- `settled`: `null`, or `{ how: "adopt" | "contract" | "discard", at, by }`.

A branch removed with `--delete` is no longer listed; its end is the journal's `integration.discarded {
deleted: true }`. Only `waiting` waits for a person, so the website and the guard need not guess from the
journal. The text of `status` names the waiting ones and both ways out ("set aside, waiting for a person:
… ; "ratchet integration adopt <commit>" brings one in through the gate, "ratchet integration discard
<branch>" records that it is not wanted"). It counts the settled ones ("also N adopted, M dismissed", or
"set aside earlier, all settled: …") instead of listing them for ever.

**The advice names both ways out** where set-aside work is announced:
- the restore's output and F17.1's note: "… If they are not wanted, "ratchet integration discard
  ratchet/foreign/<stamp>" records that (the branch stays, and the work can still be adopted, unless you add
  --delete)." (a review note: a discard without `--delete` is not final, and a later adopt settles the
  work as adopted);
- the batch question's recommendation ("If it is not wanted, say so with "ratchet integration discard
  <branch>" (…). This question closes by itself once each is adopted, given to a task or discarded.");
- `status`, as above, and `help`.

**With nobody running it** nothing changes, except that `status` tells the three states apart (its
`foreign` entries gain `form`, `question`, `state` and `settled`; its text lists only the waiting ones), and
that adopt and task contract close a set-aside question they settle.

**Tests** (`test/unit/set-aside-discard.test.mjs`; each fails without FL-20):
- "the restore form": kept and waiting; discarded with who and when, with the branch staying; already
  dismissed; `--delete`; adopted work that cannot be discarded; a name that is no set-aside work;
- "the batch form": the question names both ways out, `decide` does not answer it, and discard closes it with
  why;
- "the batch form settled the other ways": adopted after the repair, or given to a task, closes the question;
- "it goes through the command queue";
- "with nobody running it, set-aside work just waits".

`restore-outside.test.mjs` pinned `status --json` `foreign` as `{ ref, commit }`, and now pins the entry with
its state.


## F21. A provider that stops serving is waited out, or a listed fallback serves (NX-16, NX-17)

Capabilities **`providers.unavailable`** (F21.1 to F21.3) and **`runners.fallback`** (F21.4).

From the live long-running project's last day: the reviewer's Claude account ran out of usage credits. Every
reviewer call exited 1 within seconds with no tool call; each was charged a frontier call; an undetermined
canary left the canary stale, so it was due on the next cycle: 236 charged calls in 77 minutes until the daily
cap was spent, then a day with no review, and four questions to a person about a reviewer "that ended
abnormally". Nothing told a provider's limit from a broken runner. The owner decided (24 Nov) that Ratchet
should also fall back to other models or providers by itself, within the rules of F21.4.

### F21.1 Recognising a provider that stopped serving

A run's provider stopped serving when both hold:
- the run ended **abnormally** (never a normal end, never a kill by a monitor or a person);
- one of the **last five lines** of its own error output (`stderr`, the runner-level `error` lines), or for a run
  with no tool call also of its final text, is a **limit message** its CLI prints.

The messages are data per preset (`src/providers.mjs`, `LIMIT_MESSAGES`), each with its cause: `credits`
(out of usage credits, credit balance too low), `usage` (a usage limit reached), `rate`, `overload`, `login`
(an expired login or a bad key). They are the CLIs' own lines, anchored at the start of a line, and the
Anthropic API's error types in its error JSON (`"type":"rate_limit_error"`, `"overloaded_error"`,
`"authentication_error"`); for Codex its usage message and its own `ERROR:` lines. Never a bare status code
(429, 503, 529) or a bare phrase ("rate limit", "too many requests"): a text-format runner reports no tool calls,
so its stdout (a model's answer) and its stderr (a Codex log with the output of every command it ran) are read,
and a task about a rate limiter, or a test log that prints HTTP 429, must not read as the provider's. A `claude`
runner knows Claude Code's messages; a `command` runner, which usually wraps a CLI, knows Claude Code's and
Codex's; a `dsh` runner none. `runners.<name>.limitMessages` adds regular expressions of the owner's (cause
`usage`), read the same way.

A **stated reset** is kept when the message names one within the next week: Claude Code's `usage limit
reached|<epoch>`, or "try again at …" / "resets at …" followed by a date.

### F21.2 What Ratchet does

- **No charge.** A run its provider refused at once (no tool call) gets its frontier call back
  (`refundBudget`). A run cut off after tool calls is charged its run as before.
- **No failure.** The run counts toward no `limits.roleRetries`, no undetermined review and no canary state. A
  fresh role's run is reported as `blocked: "unavailable"` (the path a budget refusal takes: the planner, the
  auditor and the coach record it as blocked, a review is `notRun` with reason `unavailable-provider`).
- **The runner waits.** `state.providers[<runner>] = { since, until, cause, message, role, failures, fallback? }`:
  until the stated reset, else a back-off of 5 minutes doubling to an hour per failure in a row (at least
  15 minutes for a runner that has fallbacks, F21.4). While it waits nothing calls it and nothing is charged:
  a review is not run (`unavailable-provider`), no canary of it is due, a worker task whose chain cannot serve
  waits in dispatch ("a worker runner's provider is unavailable: its tasks wait"). At `until` the next call tries
  it again; a call that is served closes the record.
- **Said once.** `runner.unavailable` when an episode starts, `runner.available` when the runner serves again,
  one notice through `notify.cmd` at the start; `status` shows each record and `status --json` gains
  `providers` while any exists.
- **Never a silent loop.** A runner refused four times in a row (`failures` 4) with no reset time stated is put
  to a person once: an `infra` question (`context.provider`) asking whether its account, login or configuration
  is right, since a limit that never ends may be no limit at all. The runner keeps waiting meanwhile; the
  question closes by itself (`resolvedBy: "ratchet"`) when the runner serves again.
- **The canary backs off** after any undetermined result, whatever the cause: `state.canaryRetry[<runner>] =
  { failures, until }`, 5 minutes doubling to an hour, cleared by a determined result. A broken reviewer is never
  called on every cycle again.

### F21.3 A worker cut off mid-run

A worker run that its provider stopped, and whose change does not pass the done gate, ends `infra` with cause
`provider`: no failed attempt is counted (`failedInTier` unchanged; `consecutiveInfra` is reset, not counted)
and no question is asked. The next try runs on a runner that can serve (F21.4), from the files it left when
`attempts.retryFrom` is `"previous"`. A change that passes the gate anyway is gated as any other.

A try waiting for a worker slot can discover that the provider became unavailable before it started. It ends
`aborted`, uncharged, with its task still ready. Its attempt record, `outcome.json` and `attempt.end` retain the
reason in `detail`, including the runner, reset time and cause, even though there is no worker transcript.

### F21.4 Falling back to runners the owner lists

`runners.<name>.fallback: [names]` lists, in order, the runners that may serve while `<name>`'s provider is
out. Ratchet never picks a runner the owner did not list; a listed name must be a defined runner other than
itself (else a configuration error).

- **Only for unavailability.** A fallback serves only while the configured runner is recorded unavailable
  (F21.2). A bad answer, a failed check or a refused review is never a reason to switch; the worker tiers stay
  as they are.
- **The checks still decide.** The done gate and the review judge a candidate whatever runner made it. Each
  attempt records the runner that actually ran (`attempts[n].runner`), and each review its reviewer
  (`verify.result.runner`).
- **A reviewer stays independent.** A fallback reviewer may not be the runner that made the change under
  review, nor run the same model (a `claude` runner's `model`, a `command` runner's `--model`/`-m`, a `dsh`
  runner's `followModel`, when given). With no independent fallback, the review waits. (Recommended default;
  the owner has not answered this point yet.)
- **Its own canary.** With `verification.canary.required`, a fallback reviewer's own canary must pass before
  its verdict counts; while it serves, its canary is due as a reviewer's is. A review and a canary run exactly
  the runner chosen for them, never a fallback picked in the middle of the call. A canary counts only for the
  definition of the runner it passed with (DESIGN.md 7.4, T1-3); `fallback` and `limitMessages` are not part
  of that definition, so listing a fallback or a limit message leaves the runner's own canary standing.
- **Same caps.** A frontier fallback is charged to the same daily caps; switching never raises them.
- **A DSH worker's fallback** that is not a DSH runner loads no ratchet-gate plugin: no live scope guard,
  after-pass budget or deny list. The done gate still checks scope afterwards; `ratchet doctor` warns of such a
  chain.
- **Every runner out.** When no runner of the chain can serve, the role waits as in F21.2: no charge, one
  notice.
- **Coming back.** The configured runner is tried again once its `until` passes (at least 15 minutes after the
  switch, so the run does not flap); the call that it serves closes its record and journals `runner.restored`.
- **Said once per switch.** `runner.fallback` and one notice when a fallback starts serving for a runner.

### F21.5 Journal events

| Event | Fields | When |
|---|---|---|
| `runner.unavailable` | `runner`, `role`, `cause`, `until`, `message` | a runner's provider stopped serving: an episode starts (a further failure in the same episode moves `until` silently) |
| `runner.available` | `runner`, `since`, `failures` | the runner served a call again; the episode ends |
| `runner.fallback` | `role`, `from`, `to`, `cause`, `until` | a listed fallback starts serving in `from`'s place |
| `runner.restored` | `role`, `runner`, `from` | the configured runner served again after `from` had served in its place |

A refusal shown by repetition (F21.7) is a `runner.unavailable` with cause `refused`.

### F21.6 Tests

`test/unit/provider-limits.test.mjs` (each fails without the change): a reviewer out of credits is called once
in four cycles, its call given back, one notice, the change waits, and is reviewed once the back-off ends and
the provider serves; with `canary.required` no canary storm; a listed fallback reviews and the reviewer takes
over again afterwards; a fallback that is the worker's own runner is refused; a fallback reviewer's canary must
pass first; a worker cut off mid-run is no failed attempt and the next try runs on its fallback; recognition
needs an abnormal end and the CLI's own words, and keeps a stated reset; a model's answer about rate limiting and
a Codex log that prints HTTP 429 are not the provider's, nor is a limit line above the last five; a text-format
reviewer whose answer discusses rate limiting and exits 1 is a broken run; four refusals in a row with no stated
reset ask a person once, and the question closes when the runner serves.

### F21.7 A refusal in words Ratchet does not know (RR-5)

From the live long-running project (29 Nov): Claude Code began to print "Failed to authenticate: OAuth session expired
and could not be refreshed", and Codex "You’ve hit your usage limit" with a typographic apostrophe. Neither line was
in `LIMIT_MESSAGES`, so for six and a half hours every review, plan, coaching and manager review "ended abnormally":
seven changes that had passed their gates waited on a reviewer that answered in under a second, were blocked, and
seven questions went to a person about work nobody had looked at. Both lines are now known (and every apostrophe in
the patterns may be either kind). Since a CLI's wording will change again, the repetition is recognised too:

- A run **may be a refusal** when it ended abnormally within `REFUSAL_SECONDS` (30), with no tool call, and printed
  a last line (its own error output, else its runner-level errors, else its final text).
- `state.refusals[<runner>] = { signature, line, count, subjects, since }` counts such runs in a row whose last
  line is the same with digits removed; a run with another line starts the count again, and any other run (one
  that served, took its time or made a tool call) ends it.
- At `REFUSALS_IN_A_ROW` (3), for **at least two different calls** (`subject`: the role and its task and attempt;
  a plan, an audit or a manager review the digest of its prompt, F25.5),
  the runner is recorded unavailable with cause `refused` and no stated reset, and F21.2 and F21.4 apply as for a
  known limit: no charge for a run with no tool call, no failure, the back-off, the listed fallback, and the
  question to a person after four in a row. One call failing alike three times (a prompt its CLI refuses) is not
  enough. Only the shape of the runs is read, never the model's words, so an answer about rate limiting is still
  a broken run (F21.1).

Tests (`test/unit/provider-limits.test.mjs`): the two new lines and their stated reset; three alike refusals of
different calls are the provider's, one call three times is not, a slow run, another line and a served run each
end the count; a reviewer refusing in unknown words is called at most four times for two changes, asks no
question about the work, and both changes are accepted once it serves again.

## F22. A park defers a task (NX-18)

From the live long-running project: the hourly manager parked ready tasks 49 times under in-flight pressure. A park
blocked the task (`manager-parked`), so 16 became questions to a person, and every one was answered "requeue";
the operator made it a standing rule: "Manager slot-parking is not a design block." The owner approved the
change on 24 Nov 2026. It is **always on**: no option turns it off.

### F22.1 What others may rely on

- **A park changes when a task runs, never its status.** The manager's `park` (AUTONOMY.md) applies to a
  `ready` task only. The task stays `ready` and gains `parkedUntil`, an ISO timestamp: when the manager's next
  review is due (the start of the review that parked it plus `manager.intervalMinutes`, as the review's
  schedule counts it). A park is never a question to a person: it opens no escalation, and nobody needs to end
  it.
- **Dispatch skips a task that carries `parkedUntil`**, in the serial and the pipelined loop alike; it is not
  among the runnable tasks (`dispatchCandidates`, the manager's `runnable`). The first cycle at or after that
  time removes the field and journals `task.unparked`: in its housekeeping, before the manager's review of that
  cycle, or, when the time comes in the middle of a cycle, before the next choice of work. From then on the
  task runs as any ready task.
- **The field lives on a `ready` task only.** Any change of status removes it, without `task.unparked` (the
  `task.status` event says what happened); a record with `parkedUntil` in another status is not a task
  record. Parking a parked task again moves `parkedUntil` and journals `task.parked` again. A human edit
  (`task edit`, `task priority`) keeps it.
- **Optional.** The field is absent on every task that is not parked. It is a managed key: an import ignores
  it. A park still records the action as the task's `managerAdvice`, as before.
- **The manager's receipt** of an applied park (`manager.action`, the review's `result.json`) carries `until`.
  The manager's snapshot shows a parked task's `parkedUntil`, and its prompt says what a park does.
- **Records written before NX-18 stay as they are.** A task an older Ratchet parked is `blocked` with reason
  `manager-parked` and has its escalation; it is not converted. A manager recovery with a probe, or a person
  (`task retry`, `decide --retry`), brings it back, as before.

## F23. A trespass is refused before it kills (NX-19)

Seen in the live long-running project: 18 tries ended as `trespass` and 10 of them became questions for the owner,
each a worker that named the repository or the state directory (a stray absolute path, a `cd` to the
repository), which the rulings call "a harness slip". The trespass monitor (DESIGN.md 9.4) stopped each at
its first such call, and the try and its work were lost. Approved by the owner on 24 Nov 2026: a runner that
can refuse a tool call now refuses a trespassing one before it runs and tells the worker where to work; the
monitor kills only when the refusal did not happen or did not help.

**What is a trespass** is unchanged: a tool call's arguments (every string, keys included, compared in NFC and
lower case) name the state directory or the repository (any spelling, as a whole path), the path component
`/.ratchet` or `heldout`; the role's own working directory and I/O directory never count. The refusal and the
monitor share one matcher (`src/trespass.mjs`), the same allowed directories and the same patterns, so they
match the same calls.

**Who refuses.** A role whose runner can stop a call:
- `dsh` workers: ratchet-gate refuses it in `tools/pre-execute`, before every other guard of the plugin. The model sees
  `Error: <refusal>`; the denial carries the plugin's usual identity (`RATCHET_GATE_DENIED`).
- `claude`: the runner registers a `PreToolUse` hook for every tool (`matcher: "*"`) running
  `bin/steer-hook.mjs pre-tool-use <task file>`, which answers `permissionDecision: "deny"` with the refusal as
  `permissionDecisionReason`. It is registered for every Claude role while `monitor.trespass` is on, with or
  without a try code. Fresh roles get their own rules file in their I/O directory. Guidance hooks remain
  worker-only and still need a try code (DESIGN.md 11.5).
- `command` runners, and non-worker DSH roles, refuse nothing.

Task lint flags repository and state-directory paths at admission, using the same case folding and path
boundaries as the monitor. It never rewrites the task; `lint.tasks` still chooses warning or rejection.

The refusal starts with `ratchet: refused (trespass): `. It says that the call did not run, that the worker's
checkout is `<cwd>` (the task file's `cwd`), to read and change files there and nowhere else, and that a
second such call stops the try. It names no pattern and no other path.

**How the paths reach the refuser without reaching the worker.** A worker can read its task file and the
hook's command line, and it is never given the state directory's path (DESIGN.md 3). The plugin task file
gains one field, written for every worker try:

```jsonc
"trespass": {                       // null when monitor.trespass is false: nothing is refused
  "allowed": ["/abs/worker-dir", "/abs/io-dir"],   // the role's own directories, every spelling
  "paths": [ { "label": "the state directory", "length": 31, "sha256": "<64 hex>" },
             { "label": "the project repository", "length": 22, "sha256": "<64 hex>" } ]
}
```

Each entry of `paths` is one spelling (as given, the real path, the macOS alias) of the state directory or the
repository: `sha256` is the SHA-256, in hex, of the spelling in NFC and lower case, and `length` the length of
that form in UTF-16 code units. The refuser folds each argument string the same way, and at every `/` not
preceded by a name character it hashes the slice of each `length` that is not followed by one, and compares.
It finds exactly what the plain pattern finds. `/.ratchet` and `heldout` stay literal, as before. The hook is
given only the task file's path. A digest keeps the paths out of plain text; it is no secret against a worker
that sets out to guess paths, and the monitor still stops such a worker. ratchet-gate keeps the field
(`normalizeTask`); a malformed one makes the task file unusable and the plugin inert, as for any other field.

**The monitor's rule.** For a DSH worker or any Claude role whose rules file carries the rules:
1. The first trespassing call that has an id is held, not killed: the monitor waits for that call's result.
2. If the result is an error whose text contains `ratchet: refused (trespass): `, the call was refused: the run
   goes on, and `trespass.refused` is journaled.
3. Any other result (the call ran: the refusal missed it, the plugin was not loaded, the hook failed, or the
   result was lost) kills the run with reason `trespass`, the held call's tool and patterns as its detail.
4. Every later trespassing call kills at once, refused or not, and so does a trespassing call without an id.

Other monitored runs are killed at their first trespassing call, as before. With `monitor.trespass` false,
no role is refused or killed for a trespass. The kill reason stays `trespass`, its journal event stays
`trespass { role, runner, taskId, attempt, patterns, detail }`, and a killed worker's outcome stays `trespass`,
with the task flag and the fixed line in the next brief (DESIGN.md 6.3, 9.4). A refused call alone charges
nothing and flags nothing.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `task.parked` | `taskId`, `until`, `reason` | the manager parked a ready task; `reason` is the manager's |
| `task.unparked` | `taskId` | the time of a park came; the task can run again |

**Tests** (`test/unit/manager-park.test.mjs`; each fails without NX-18), the first two for the serial and the
pipelined loop:
- "a parked task waits for the next review, then a free slot runs it with no question": not run before the
  review is due, run in the cycle in which it is due, with no escalation and no person;
- "a park whose time comes during a cycle ends in it, and the task runs in that cycle";
- "a park lives on a ready task only: any change of status ends it".
| `trespass.refused` | `role`, `runner`, `taskId`, `attempt`, `patterns`, `detail` | a worker's trespassing call was refused by its runner before it ran, and the run went on; the fields are those of `trespass` |

**With nobody running it** a worker's slip costs one refused call instead of the try, and the owner gets no
question for it. A worker that trespasses again after the refusal is stopped as before.

**Tests** (each fails without NX-19): `test/unit/trespass-refusal.test.mjs` (the monitor's rule; the PreToolUse
hook's answers; a scripted Claude worker refused once and accepted; a second trespass that still kills; the
task file and the hook's command line without the paths in plain text; a scripted DSH worker loading the real
plugin, refused once and accepted); `ratchet-gate/test/test.mjs` "the trespass refusal" (the refusal and its
message, what it lets through, the mounted plugin, `normalizeTask`) and "the supervisor's trespass rules reach
the refusal".


## F24. Who may vouch: a person, not an agent (NX-21)

Seen in the live long-running project: the operator, an agent, edited `state.json` by hand and then ran `trust` on its
own edit, 13 times in all, and changed the configuration 36 times; none of its 380 operator actions named an
actor. A sealed record that an agent may re-seal at will seals nothing. Decided by the owner on 24 Nov 2026
(F24): the commands that vouch for what no gate checked are a
person's.

**What only a person may run.**

| Command | What it vouches for |
|---|---|
| `trust` | an edit made outside ratchet, sealed as it is |
| `integration adopt` | work brought onto the integration branch past the task gate |
| `task drop-check` | a reviewer's check dropped |
| `flaky confirm` | a check called flaky |
| `config set` (by key or `--file`) that turns a gate down | a weaker gate (below) |
| `config preset` (NX-23) that turns a gate down | a weaker gate (below) |
| `goal approve`, `goal set --approve` (NX-24) | the goal every task is judged against |
| `task edit --accept` (NX-24) | the statements a task's work is judged against |
| `ruling adopt`, `ruling add` (NX-24) | a ruling, which steers the reviewers (`ruling add` adopts at once, F7.1) |
| `decide`, with any flag (R-APPROVAL-1) | the answer adopted as a ruling; `--apply` also approves a protected test fix |
| `decisions set` (R-APPROVAL-1) | replacement standing rulings, which steer the reviewers |

The decision commands have the same boundary whether `rulings.scoped` is on or off: an answer written
directly to `DECISIONS.md` steers the reviewers too. Refusal happens before a protected test fix is applied,
before a question or task changes, and before waiting for the lock or adding an inbox request. A queued
decision is checked again by its requester's actor, under the cycle rule below.

A `config set` that turns no gate down (a time limit, a runner, the planner's targets) is anyone's, and so is
one that raises a gate.

**Turning a gate down.** Every key of the configuration has a rule (`CONFIG_RULES` in `src/vouch.mjs`), judged
on the merged configurations before and after the change (NX21-M1, found in review: a list of gates alone let loosening
keys through):
- **a level**, changed toward its loosest value: `project.regression.schedule` (`every-attempt` to `batched`),
  `project.regression.recheckBaseline`, `mission.enforce`, `limits.operatorFilesReadOnly`, `monitor.trespass`
  (true when absent), `verification.mode` (`required`, `advisory`, `off`), `verification.onUnreproduced` (`block`
  to `flag`), `verification.canary.required`, `verification.lateFindings` (`block` to `defer`),
  `verification.observations` (`block-on-high`, `advise`, `off`), `verification.ambiguities` (`ask` to `keep`),
  `plan.approval` (`human` to `contract-gate`), `sizing.importCheck`, `sizing.review` (`first-dispatch` to `off`),
  `testFixes.approval` and `stewardship.tests.approval` (`human` to `reviewer`), `plugin.scopeGuard`,
  `reportGaps.reviewer` (false to true), `lint.tasks` (`reject`, `warn`, `off`), `areas.enforce` (`on`, `warn`,
  `off`), `flaky.mode` (`off` to `record`), `flaky.judge` (`first` to `rerun`), `goalClaims.mode`,
  `agentCommands.contain`, `requirementLinks.mode`, `tests.fullSuiteCheck` (`refuse`, `warn`, `allow`);
- **entries that each guard something**, one removed or changed: `project.protected`, `project.budgets`,
  `mission.requirements`, `limits.forbiddenPaths`, `limits.workerDeniedCommands`, `testFixes.controls`,
  `stewardship.tests.map`;
- **entries that each let something through**, one added: `exit.undeterminedCodes`;
- **a command that decides acceptance**, changed or emptied (one given where none was raises the gate):
  `project.setup.cmd`, `project.contractPreflight.cmd`, `project.regression.cmd`, `goal.doneCmd`;
- **how a result is reached or read**, any change: `mainBranch`, `integrationBranch`, `shell`, `env`, `checks`,
  `project.regression.format`, `project.regression.passCountRegex`;
- **a number that loosens upward**: `limits.maxChangedLines`, `maxChangedFiles`, `maxFileBytes`,
  `maxChangedBytes`, `verification.canary.maxAgeHours`, `verification.routine.maxLines`,
  `verification.maxDeferred`, `budgets.overRuns`;
- **a number that loosens downward**: `verification.sample`, `verification.maxRounds`,
  `verification.deferFromRound`, `mission.minimumHours`, `stewardship.refactor.minProtection`,
  `stewardship.tests.repeat`, `stewardship.mutation.sample`;
- **a limit where 0 is none**, raised or taken off: `project.regression.batch.minutes` and `batch.accepted`,
  `plan.limits.maxScopeGlobs`, `maxGoalChars`, `maxAcceptance`;
- **who reviews, or what is run**: `project.regression.select` and `verification.routine.runner`, set where none
  was or changed; `roles.verifier`, changed once there is one; and in `runners`, any change to a runner that
  reviews (the verifier, the routine reviewer, or a fallback of either).

Every other key is anyone's: time limits and timeouts, the other roles and the runners that do not review, the
planner's and manager's targets, attempts, parallelism, the brief, notices, the journal, retention, health,
execution limits, the monitor's thresholds, and how an outside edit is put back (each way keeps the record). A
changed key with no rule counts as turned down (fail closed), and `vouch.test.mjs` walks the merged defaults and
fails on a key without one, so a new key is classified when it is added. A rule covers one key: only a map of
names the project chooses (`env`, `checks`, `runners`, `jobs`, `mission.requirements`, `testFixes.controls`,
`progress.areas`) takes one rule for all its entries, and the test fails on a rule given to a whole section (lane
R: a key added to such a section later would have been anyone's unseen).

**Who is an agent.** A command is an agent's when its environment carries the marker of one, or its actor names
one:
- `RATCHET_ROLE` (ratchet's own runs: a worker, a reviewer, a planner);
- `CLAUDECODE` (Claude Code's shell), `DSH_SHELL` or `DSH_SESSION_ID` (a DSH agent's), `CODEX_TOOL_CALL_ID`,
  `CODEX_SANDBOX` or `CODEX_SANDBOX_NETWORK_DISABLED` (Codex's), and `AI_AGENT` (set by agents of several makers);
- an actor (`--by`, `RATCHET_ACTOR`) that is `agent` or `agent:<name>`, or one of ratchet's roles (`worker`,
  `planner`, `verifier`, `reviewer`, `auditor`, `manager`, `coach`, `steward`).

A queued request the cycle applies (F1) is judged by its actor only: the cycle's environment is not the
requester's, whose environment was looked at when it was queued.

**The refusal.** Before the command changes anything, and before it waits for the lock or is queued: exit 3,
`E_PRECONDITION_PERSON`, `vouch.refused` journaled, and the words `<command> <what it vouches for>, and only a
person may: this command was run by <the agent>. Ask the project's owner to run it`. A `config set` names each
gate and its change. The refusal names the agent, not how it was known.

**The limit, plainly.** Ratchet knows an agent by what its environment says and by the actor it names. Without
separate operating-system users this stops an honest agent and an accident, not a hostile one: an agent that
clears its own environment passes as a person. The supervisor's seal stays the boundary against an outside
edit; this decides who may accept one.

**Clients.** A client that runs commands only on a person's word (a web interface whose server was started in
an agent's shell, say) leaves the markers out of ratchet's environment. Ratchet UI's server does: every command it
runs is a person's click or a console proposal the person confirmed. Capability: `vouch.person`, for every
command of the table, NX-24's included (no release had the name before them).

**Added on 25 Nov (NX-24; the owner's decision after review).** Approving the
goal, changing a task's acceptance statements and adopting a ruling are a person's too. `ruling add` is in the
list because it adopts its ruling at once (F7.1); left open, it would do what `ruling adopt` may not. What stays
open to an agent: `goal set` without `--approve` (the goal is written, not approved), `task edit` without
`--accept`, `ruling reject`, and `task contract`. The owner chose to keep `task contract` open: it is the supported
way to give a task its test files instead of a hand edit (F15.4), agents already write contracts through the
planner, and the contract gate judges the files either way. The cost, as the review named it: an agent can give a held
task a check from any ref, its own included, as long as the contract gate admits it.

**Unchanged.** A person's `trust` is still not queued (F17.2).

**Journal.**

| Event | Fields | When |
|---|---|---|
| `vouch.refused` | `command`, `agent`, optional `keys`, `by`, `request` | an agent ran a command only a person may; `agent` is `ratchet`, `claude-code`, `dsh`, `codex`, `agent` or `actor`; `keys` are the gates a `config set` would have turned down |

**Tests.** `unit/vouch.test.mjs`: each marker and an agent's actor; the cycle's rule; which changes turn a gate
down and which do not, the review's twelve probes among them, a runner that reviews, and every key classified; every command refused to every kind of agent before anything changes, the hand edit
still there for a person's `trust`; `config set` by key and by file.

### Project authorization journal

| Event | Fields | When |
|---|---|---|
| `authorization.used` | `command`, `agent`, `mode`, optional `by`, `request` | An operator agent uses recorded project authority or adopts the project policy through the sealed CLI. The original actor identity is retained. |

## F25. A run left standing says so, and recovers (RR-1 to RR-4, RR-9)

From the live long-running project of 28 Nov 2026. An operator agent paused the run "while this attempt finishes",
ran out of provider quota and never resumed it: the run stood paused for more than eleven hours, and nothing
said more than "The supervisor is paused". Meanwhile four questions were answered with `ratchet decide`, and
`status`, the digest and `CHECKPOINT.md` went on saying "4 escalations are open (limit 3)" with no question
open. Three `check-missing` questions were answered "check now runs …. Retry." with `--retry`, which changed
nothing the check reads, so each task would only be held again. And a change of `project.setup.timeoutSec`
made every ready task of an element "use an older specification", which dispatch skipped without a word.
Each part below is a **fix**, on whatever any option says, except the notice of F25.2, which has an option.

### F25.1 What a person changes while the run is paused is seen at once (RR-1)

Three conditions are read from the task and escalation records alone (`RECORD_KINDS` in `src/holds.mjs`):
`review-queue`, `escalations` (each a hold or a notice by `humanQueue.onFull`) and `audit` (a hold with
`audit.onCritical: "hold"`). A person changes those records between cycles: `decide`, `review ack`, `task
reject` and the rest work while the run is paused (or halted).

- **Reports read them as they stand.** `status` (and `status --json` `holds` and `notices`), `digest`,
  `progress` and the progress page show what the last cycle recorded in `state.holds` and `state.notices`,
  with each of these three looked at again in the records: one whose condition is gone is left out, one that
  still holds carries its reason with the count as it is now (its `since` is kept). Nothing is added: a
  condition is set, journaled and notified by the cycle that records it. A `no-progress` that `ratchet
  resume` cleared is left out as before. The keys of `status --json` are unchanged.
- **A paused cycle records what changed.** A cycle under `PAUSE` starts nothing, but after applying the
  queued commands (F1.3) it looks at these three conditions again, as a running cycle does at step 9, and
  records the difference: `hold.cleared` or `notice.cleared` (resolving the question the hold or notice
  opened, if any), a reason reworded, or, when the records now pass a limit, `hold` or `notice` with its
  notification. Every other hold and notice is kept as the last running cycle recorded it; their conditions
  are measured (a baseline, a probe, a goal check) by a running cycle only. A quiet paused cycle (F17.4)
  stays quiet unless something changed; when something did, it journals only that and writes
  `CHECKPOINT.md`, whose "This tick" says `while paused: <kind> cleared`. A paused cycle that cannot read or
  write its records (a `state.json` changed outside ratchet, say) leaves them as they are and logs a warning.
- **Not while halted.** A cycle under `HALT` still records nothing (F17.4); the reports above read the
  conditions as they stand all the same.

Tests: `unit/paused-notices.test.mjs`.

**Journal.** No new event: `hold`, `hold.cleared`, `notice` and `notice.cleared` as in DESIGN.md 9.3, now also
from a paused cycle.

### F25.2 A pause says who made it, why, and how long; one that lasts is said again (RR-2)

**`ratchet pause [--for <duration>] [--reason "<text>"]`.** `--for` takes minutes, hours or days (`30m`, `2h`,
`1.5d`, as `flow --since`); `--reason` 1 to 500 characters. Takes no lock, as before. `PAUSE` holds:

| Field | What |
|---|---|
| `at` | when the pause began |
| `by` | who paused: `--by` or `RATCHET_ACTOR`; else `agent:<kind>` when the environment marks an agent (F24: `agent:dsh`, `agent:claude-code`, …); else `human` |
| `reason` | `--reason`, or null |
| `until` | now plus `--for`, or null |

On a run already paused, `--for` or `--reason` changes the pause: what is given is replaced (`by` is who changed
it), `at` and what is not given are kept. Without either, `pause` changes nothing, as before. Each change is
journaled `human.action { action: "pause", reason?, until? }`. `pause --json` prints `{ paused, changed, pause }`.

**Reading an older record.** A `PAUSE` written before (`{ at, by: "ratchet pause" }`) reads as `by: null`
(that `by` named the command, not who ran it), `reason` and `until` null: it never ends by itself. A file made
by hand reads the same way, dated by the file when it says no time.

**A timed pause ends by itself.** The first cycle at or after `until`, while no `HALT` stands, removes `PAUSE`
before it reads the sentinels and runs as any cycle. It journals `human.action { action: "resume", by: "ratchet",
reason: "pause-expired", pause }` (the record that ended), leaves a note for the operator from `ratchet` (DESIGN.md
9.8, shown by `status` and `digest`), says `resumed by itself: …` in `CHECKPOINT.md`'s "This tick", and runs
`notify.cmd` (`pause.expired`). Unlike `ratchet resume` it clears neither the no-progress counter nor the role
retry caps: nobody has looked at the run. A pause without `until` never ends by itself.

**A pause that lasts is a notice: `paused-long`.** Option **`limits.pauseNoticeMinutes`** (default 60; null:
never; at most 10,080): when a pause without `until` has lasted longer, the notice `paused-long` is set, by the
paused cycle (F25.1 looks at it with the record kinds). Its reason names who paused, since when and why; it holds
no duration, so it is not reworded while the pause lasts. It is journaled `notice` and notified once, in words
that say the run is still paused ("Ratchet is still paused: paused since … by … (…), longer than 60 min, and
nobody has resumed it."), not "nothing has stopped". It clears when the pause ends, or becomes a timed one; a
report leaves it out at once (F25.1). It opens no question: `resume` answers it.

**Where it is said.** `status` leads with the pause in words ("paused since … (11 h 5 min) by …: …; nothing ends
it but "ratchet resume""), and `status --json` gains `pause`, the record, only while paused (so the document
is unchanged for a run that is not; `paused` stays). The digest's line on how the run stands names who paused,
since when, why and until when. `CHECKPOINT.md` says "The supervisor is paused since
… by …: …", then what ends it. `doctor`'s `sentinels` names the time a timed pause ends.

Capability: `pause.timed`. Tests: `unit/pause-timed.test.mjs`.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `human.action` | `action: "pause"`, optional `reason`, `until` | a pause made or changed |
| `human.action` | `action: "resume"`, `by: "ratchet"`, `reason: "pause-expired"`, `pause` | a timed pause ended by itself |
| `notice` | `kind: "paused-long"`, `reason` | a pause without a time limit lasted longer than `limits.pauseNoticeMinutes` |

### F25.3 A retry that cannot change what a held check reads is refused (RR-3)

A task held as `check-missing` (F15.3) waits for files its check names. Its check cannot be edited (`task edit`
keeps it), so an answer that "the check now runs another file" changes nothing the check reads: the task would
be `ready` again only to be held again at its next re-admission.

- **`decide <id> "<answer>" --retry`** on an open `check-missing` question whose task is still `blocked` with
  reason `check-missing`, and **`task retry <id>`** on such a task, look at the files the question names (the
  task's `checkMissing.paths` for `task retry`) in the trees, as the release sweep does: on the integration tip,
  and among the task's contract files in its contract commit. When any is in neither, the command is refused
  before anything is written (exit 3, `E_PRECONDITION_CHECK_MISSING`, `details: { taskId, paths }`): the
  question stays open, the task stays held, nothing goes into `DECISIONS.md` or the journal. Under
  `commands.inbox` the queued command is judged when the cycle applies it.
- **The words say what works:** give the task the file with `ratchet task contract <task> --contract-ref
  <commit>` (F15.4), or commit it on the main branch and `ratchet sync`; either releases the task by itself. If
  the check should run another file, withdraw the task (`ratchet task reject <task>`, or `decide <id> "<why>"
  --supersede`) and add a replacement with the new check.
- **Still allowed:** `--supersede`, an answer without a flag (the task keeps waiting for its file), a retry once
  every file is on the tip or in the contract, and a retry of a question whose task is held for another reason.
  The question's recommendation now says that `--retry` is refused while the file is missing.
- **The limit, plainly:** a file that only `project.setup` makes is not looked for here (that needs setup run in
  a checkout, under the lock), nor by the sweep. Admission looks after setup (F15.3), so this matters only when
  `project.setup` was changed to make the file after the task was held: withdraw the task and add it again.

Tests: `unit/check-missing-retry.test.mjs`. No new event; no option.

### F25.4 A setup time limit is not a specification; a ready task that will not start is said (RR-4)

**What an element's revision holds** (DISCOVERY.md; `elementRevision` in `src/discovery.mjs`): the approved
plan's inputs and summary, the element, its requirements, its dependencies' revisions, its checks' definitions,
and **`project.setup.cmd`**. It held the whole of `project.setup` before, its `timeoutSec` too, so a longer time
limit for setup made every task and review of every element "older". A time limit says how long a command may
take, not what is built; the command stays in, since what setup makes is part of what a check runs on.

**Records stamped before.** A task's `elementRevision` and a review's `elementRevision` written by an earlier
release match their element when they equal either the revision as it is now, or the revision computed the
older way (the whole of `project.setup`) from the configuration as it is now (`revisionCurrent`). So the
upgrade itself makes no task and no review older, and nothing is rewritten: a record keeps the stamp it has, and
a new task or review is stamped the new way. The limit, plainly: a record stamped the older way still holds the
time limit of its day, so it matches only while `project.setup.timeoutSec` is what it was when the record was
stamped; a later change of the time limit makes those records (and only those) older, as before. Replanning the
task (or presenting the element again) stamps it the new way. On a run whose time limit was already changed
under the older release, the records stamped before that change match neither form until the time limit is set
back to the value they were stamped with.

**A ready task that will not start is a notice: `dispatch-skipped`.** Dispatch skips a `ready` task (unparked,
its dependencies done) when the approved specification says it may not start. Some of those reasons are a wait
for the client (the plan or a changed specification waits for approval, a preview waits for feedback, an
upstream element's review is still needed); the others are the task's own and need it replanned or withdrawn:
it names no approved element, it uses an older specification, it says nothing it proves on its own, or its
element is already accepted (`dispatchSkipped` in `src/ledger.mjs`, `discoveryTaskProblems(…, { waits: false
})`). While any ready task is skipped for a reason of its own, the notice `dispatch-skipped` is set, with the tasks
and why ("1 ready task will not start as it stands: T0201 (Hero rig: task uses an older specification; replan
it)"; at most three reasons with eight tasks each, then counts), journaled `notice` and notified once ("Some
ready tasks are not being started: …"). It is reworded when the tasks change and clears when none is left.
**An idle cycle sets it too**, since such tasks are often why a cycle is idle: an idle cycle still records only
the clearing of the other conditions, and sets only this one (`refreshHolds` with `settable`). A task waiting
for the client is not in it.

Tests: `unit/setup-revision.test.mjs`. No option; no new event.

### F25.5 A planner that stopped, a spent budget and an empty queue are said; an answer restarts the planner (RR-9)

From the live long-running project (29-30 Nov). The planner failed twice while its provider could not serve, reached
`limits.roleRetries` and asked its question. The question was answered ("resume planning"), but only `ratchet
resume` cleared the count: planning stayed off for ten hours with no question open, the manager's four requests
to plan were refused with "planner retry cap reached", and `status` said "new work is not stopped" while the queue
drained. On 23 Nov the day's frontier budget ran out: plans, audits and the canary stayed due, and were refused, on
every tick for eight hours (11,373 `budget.block` events), and nothing said why the run stood still.

- **An answer restarts a capped planner or auditor.** The cap (section 9.3) stands while its question is open. An
  answer, by anyone (`decide`, the manager), gives the role one more try; a failure caps it again and asks again;
  a run that succeeds clears the count, as before. `ratchet resume` still clears it.
- **The manager answers it, once.** Under project authorization the first retry-cap question of a streak (`plan`
  or `audit` whose context has `roleRetryCap` and `failures` at most `limits.roleRetries`) is a technical question
  (RR-7): an incident review answers it with effect `none` when the cause was outside the role and is gone (its
  provider serves again). If the extra try fails, the next question is a person's: a role broken on its own is not
  retried, a review and a plan each time, without end. An `audit` question that reports findings stays the owner's.
- **A plan, an audit or a manager review is a subject of F21.7 by its input** (`<role>:<purpose>:<digest of the
  prompt>`, `runFreshRole` `subject: "prompt"`): three such runs on different input failing alike are the
  provider's refusal, so the planner waits and is not counted; the same prompt failing alike again is one call,
  the role's own (a prompt its CLI refuses), and counts. Before, every plan was one subject and never reached two.
- **A role is judged by the limits it is charged by.** `budgetStatus` takes the role (`roleLimits`): the planner,
  the auditor and frontier workers by the limits less the reserve; reviews, coaching and the manager by the full
  limits. An audit, a plan or a split is not due while the budget refuses it (an audit keeps its interval), and a
  canary is not due while its two calls do not fit. None of them makes a record or a scratch checkout only to be
  refused.
- **Two notices.** `planning` while planning cannot add work: the planner is capped, the owner is asked (F12.3,
  F16.3), the budget refuses it, or the pending queue is full or waits for work to advance while no task is
  runnable, running or gated; its reason says what lifts it (`planningBlocker` in `src/planner.mjs`).
  `frontier-budget` while the day's budget refuses a role: down to its reserve, or spent, until the UTC day rolls
  (`budgetCondition` in `src/budget.mjs`). An idle cycle sets both, like `dispatch-skipped` (F25.4): they are often
  why it is idle. The progress headline of `status` and `digest`, and `ratchet progress`, add "No new tasks are
  being planned: <reason>."
- **An empty queue is a stall.** With `notify.stallMinutes`, `run.stalled` (F17.4) is also said when no task is
  ready, running, waiting for its review or proposed and the goal is not met, under automatic planning with an
  approved specification (without them a person adds the work, and an empty queue is the run waiting for it).
- **Splits wait** while the planner is capped or the budget refuses it, instead of each opening a `task-too-large`
  question that would outlive the cap.

**Journal.**

| Event | Fields | When |
|---|---|---|
| `notice` | `kind: "planning"`, `reason` | planning cannot add work, and why |
| `notice` | `kind: "frontier-budget"`, `reason` | the day's frontier budget refuses a role, until the UTC day rolls |

Tests: `unit/rr9-planning.test.mjs` (an answer gives one more try and a failure asks again; plans are subjects by
their input, three alike refusals on different input wait uncounted, the same prompt counts; the manager answers
the first retry-cap question of a streak and not the next, nor an audit's findings; role limits agree with the charge and no plan record is made only to be refused; plans, audits, splits
and canaries are not due while the budget refuses them; the `planning` notice and headline; an empty queue
stalls; on real cycles an idle cycle sets `planning` and an answer lets the next cycle plan), and the updated cap
tests in `unit/planner.test.mjs` and `unit/auditor.test.mjs`. No option; no new event type.

### Test migration journal events

| Event | Required fields | Meaning |
| --- | --- | --- |
| `test-migration.validated` | `state`, `candidate`, `baseline`, `anchor`, `configSha256`, `discoverySha256`, `manifests` | The candidate's declared migrations were checked against the configured discovery. |
| `test-migration.reconcile-requested` | `by`, `from`, `to`, `disabled`, `retired`, `enrolled`, `commit` | A verified operator transition was requested; nullable fields identify absent prior baselines or optional actions. |
| `test-migration.reconciled` | `by`, `from`, `to`, `disabled`, `retired`, `enrolled`, `commit`, `discoverySha256` | The transition was stored in sealed state after verification. |
