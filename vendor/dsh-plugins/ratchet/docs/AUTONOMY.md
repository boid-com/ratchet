# Unattended missions and the hourly frontier manager

## Project authorization (26 November 2026)

In project mode, initiation delegates routine work on the approved goal. New `ratchet init` projects record `authorization.mode: "project"`; `--authorization human` explicitly selects human checkpoints. The unattended preset selects project authorization and reviewer test repair. Existing configurations without the new field retain their prior behavior; migrate through `ratchet config set authorization.mode project` or the unattended preset. Re-running init is idempotent and does not change an existing policy.

An authorized operator agent may use decision commands without another human permission step. Ratchet's implementation/review roles still cannot self-approve. Decisions use sealed writes and retain actor identity in `authorization.used` journal entries. Project mode admits planner and auditor proposals through the contract gate, reviews test repairs independently against the original goal and decisions, and rejects weakened repairs. An unavailable reviewer remains due for technical recovery, without opening a human approval question. Existing pending repair questions are transferred to review on the next tick.

Discovery proposals are validated and approved under this authority; every element requires registered checks. Preserved previews are accepted by those checks, never by invented client confirmation. Failed checks, missing artifacts, budgets, pause/halt, integrity, scope, and evidence freshness still apply. Project authorization does not promise a failed technical task will succeed, or authorize a different project.

The historical human-only policies below apply to explicit human mode. Historical trial results remain evidence of what those exact earlier versions did.


They extend the existing candidate isolation, independent verification, coaching and batched regression. Older projects keep their existing behavior until the new options are enabled. Configuration changes use `ratchet config set`; do not edit sealed runtime records.

## Manager responsibilities and authority

`roles.manager` names a **frontier** runner. Configuration refuses a local runner for this role. The manager runs initially and is due every `manager.intervalMinutes` (60 by default). The timer still drives ticks; no second chat or DSH reminder is required. `ratchet manager` performs a due review manually. Reviews execute at safe supervisor boundaries, including when ordinary work is held; a long active attempt can delay a due review. Bound attempt duration accordingly.

The manager receives the original approved goal, source-linked requirements, runnable/blocked tasks, recent failure evidence, recovery counts, the current integration revision, and current/stale mission evidence. Preserved artifacts are copied by verified hash into its disposable checkout, subject to a 64 MiB total bound. It may inspect the product there; its code edits are discarded.

It returns `manager.json` containing a summary and at most five proposed actions:

| Action | Supervisor behavior |
|---|---|
| `note` | Record an observation without changing task state. |
| `present-element` | Prepare an isolated preview through its approved producer. The model cannot declare client acceptance; explicitly delegated technical checks may accept it. |
| `prioritize` | Change a ready task's priority, retaining its requirements and scope. |
| `coach` | Put a concrete observation and next approach into a ready task's brief. |
| `replan` | Ask the existing planner to refill a small queue; normal contract admission still applies. Manager advice is labeled a hypothesis, not a reproduced audit result. |
| `review-check` | Invoke the existing suspicious-check review and reviewed protected-test repair paths. |
| `retry` | Retry recoverable failed/blocked work only after a configured diagnostic returns the expected determinate result. A changed approach is required; two recoveries per task are allowed by default. This counter survives retries. |
| `capacity` | Adjust a worker pool by one within `parallel.max`, only after fresh registered provider telemetry justifies it. |
| `answer` | Under project authorization only: answer an open **technical question** (`infra`, `verify-disputed`, `task-failed`, `task-blocked`, `flaky`, `canary`, `no-progress`, `crash-loop`, and since RR-9 the first retry-cap question of a planner's or auditor's streak: `plan` or `audit` whose context has `roleRetryCap`, never an audit's findings) with a ruling, and with `effect: "retry"` return its failed or blocked task to ready with the manager's advice in its next brief. A retry is one of the task's `maxRecoveriesPerTask`. The ruling closes the question; it is not a standing decision and is not added to `DECISIONS.md`. See "Incident reviews" below. |
| `park` | Defer a ready task that should not run before the next review. It stays `ready` with `parkedUntil`, when the next review is due; dispatch skips it until then, and then it runs as any ready task. A park never blocks a task and never asks a person ([FLOW.md](FLOW.md) F22). A task an older Ratchet parked stays `blocked` (`manager-parked`) until a recovery or an operator resumes it. |

The manager cannot approve a candidate, change requirements, run arbitrary commands through its action protocol, disable checks, publish, alter budgets, undo pause/halt or answer the owner's questions. A malformed review performs no actions and does not stop unrelated workers. Pause/halt is checked again before actions. Retry charges are recorded before the task changes so interruption cannot grant extra retries. Every applied/refused action and review is journaled; the latest review appears on the progress page.

This role complements the **coach** (diagnose one failed attempt), **verifier** (independently challenge one candidate), **planner** (propose scoped work), and **auditor** (evaluate product progress). It does not replace any acceptance gate.

## Incident reviews: the run's own questions (RR-7)

On the live long-running project (28-29 November) every question that stopped work was about the run, not the product: a flaky test blamed on a documentation task, a suite red from a known regression, seven changes "disputed" because the reviewer's login had expired. An operator outside Ratchet answered each one from the evidence with the sealed commands, an hour or more after it was raised. The owner asked for Ratchet to resolve such issues itself.

The design keeps three layers apart:

1. **What a rule can decide is decided by code**, at no cost, also while no frontier provider serves: a provider's refusal in words Ratchet does not know ([FLOW.md](FLOW.md) F21.7), and a flaky test in the batched suite ([DESIGN.md](DESIGN.md) 7.10, "Flaky tests"). Those questions are no longer raised.
2. **What needs judgement goes to the manager**, which is already the frontier role with a closed action protocol, a budget and a journal. With `manager.incidentMinutes` above 0 (off by default; 15 recommended), a review is due as soon as a technical question has waited that long and no review started since it was raised, instead of at the next hour; its result names the question (`incident`). Its snapshot then carries the incident dossier: the open technical questions with their context, the last three batched suite runs (what each measured, the tests it lost, the tests it found flaky), and the runners whose provider is out. It answers with `answer` (above), or asks for repair work with `replan`.
3. **What changes the product or its gates stays where it was**: a repair of a test or the harness is a task through the contract gate and its reviews, never an edit by the manager; the owner's questions (the goal, discovery, rulings on the work, test-fix approvals, set-aside work, integrity, scope) are never answered by the manager, and under human authorization it answers none.

A separate "fixing agent" with wider powers was considered and not built: the things it would fix (tests, checks, the suite runner, configuration) are the gates themselves, and an agent that may change them can make a red run green by weakening them; the incident that lasted longest (six and a half hours) was a provider outage, during which no frontier agent could have run at all.

**A planner that stopped (RR-9).** The planner and the auditor stop after `limits.roleRetries` failures in a row and ask one question. Since RR-9 an answer to it gives the role one more try (before, only `ratchet resume` did, and on a running project an answered question left planning off for ten hours while the queue drained). The manager answers it in an incident review when the cause was outside the role and is gone, typically when the planner's provider serves again; if that try fails too, the next question is the owner's, so a planner broken on its own is not retried without end. While planning cannot add work, for that reason or another, the notice `planning` says why ([FLOW.md](FLOW.md) F25.5).

Tests: `test/unit/manager-answer.test.mjs`, `test/unit/rr9-planning.test.mjs`.

## Recommended unattended configuration

After configuring the existing `local` and frontier `judge` runners, merge these settings into the project's configuration using the sealed configuration commands:

```json
{
  "roles": { "worker": ["local"], "manager": "judge", "coach": "judge", "planner": "judge", "verifier": "judge", "auditor": "judge" },
  "manager": { "intervalMinutes": 60, "timeoutSec": 600, "maxActions": 5, "maxRecoveriesPerTask": 2, "readyTarget": 3, "incidentMinutes": 15 },
  "plan": { "auto": true, "autoWhenEmpty": true, "approval": "contract-gate", "readyTarget": 3, "maxPending": 10 },
  "parallel": { "max": 1, "pipeline": true },
  "monitor": { "failureFamilyKillAt": 3, "jobAwareStall": true },
  "sizing": { "review": "first-dispatch" },
  "testFixes": { "approval": "human" },
  "verification": { "mode": "required", "canary": { "required": true, "maxAgeHours": 24 } },
  "project": { "regression": { "schedule": "batched", "batch": { "minutes": 60, "accepted": 5 } } },
  "budget": { "frontier": { "reserveCalls": 4, "reserveUsd": 2 } }
}
```

This is a merge example, not a replacement for project commands, runner definitions or protected paths. The preset `unattended` (`QUALITY.md`, "Two supported configurations") carries the parts of it that are not the project's own, with the quality and flow settings: `ratchet init --preset unattended`, or `ratchet config preset unattended` on an existing project. Keep budget totals appropriate to the mission: hourly manager reviews themselves consume calls. The reserve is available to manager, coach and verifier; ordinary planning/auditing/frontier-worker calls cannot spend it. Verification never silently downgrades when the budget runs out.

Run `ratchet doctor` and the verifier canary before enabling the timer. The manager can work without structured requirements for legacy projects, but `doctor` warns that deterministic requirement enforcement is off.

## Requirements are versioned inputs, not editable progress prose

Enable `mission.enforce` and supply atomic, source-linked requirements. Each source quotation must occur literally in the approved `GOAL.md`; tasks reference IDs using `--requirement ID` or `requirements: ["ID"]` in task imports/planner output. Acceptance statements must be retained verbatim. The manager judges whether the translation is faithful and useful; literal quotations alone do not establish semantic equivalence.

```json
{
  "mission": {
    "enforce": true,
    "minimumHours": 0,
    "requirements": {
      "spawn": {
        "source": "The hero must remain visible and stand safely on the starting platform.",
        "disposition": "required",
        "acceptance": ["The packaged game shows a grounded, visible hero throughout the spawn observation window."],
        "checks": ["playable-smoke"],
        "terms": []
      },
      "no-gamepad": {
        "source": "Do not add gamepad support.",
        "disposition": "excluded",
        "acceptance": [],
        "checks": [],
        "terms": ["gamepad", "virtual controller"]
      }
    }
  },
  "checks": {
    "playable-smoke": {
      "adapter": "godot",
      "argv": ["node", "/installed/ratchet/bin/check-adapter.mjs", "test/playable.json"],
      "inputs": ["test/**"],
      "sourceDependencies": ["src/**", "assets/**"],
      "requiredAssertions": ["launch", "new-game", "spawn", "move", "jump", "respawn"],
      "context": { "renderer": "hardware", "platform": "linux" },
      "artifacts": ["test-output/spawn.png"]
    }
  }
}
```

For mission checks, optional `sourceDependencies` lists repository-relative source globs. Ratchet records the matching Git paths, modes and object IDs with each check, and gives the manager a refresh plan that names changed paths. Every mission check still reruns on a new integration commit or policy. A declaration that matches no files makes that check undetermined. The fingerprints cover declared repository objects; runtime and external environment changes require their own evidence.

The example needs a real protected project adapter and a valid installed path. All adapter code, specifications and dependencies must be listed in `inputs` or `project.protected`; declared `inputs` are automatically protected in worker gates and the DSH write guard. Generated outputs should be ignored, not protected source files.

Admission rejects unknown/missing requirement references, explicit excluded references/terms, weakened acceptance, and duplicate unfinished requirement/check work. Exclusion terms are a deterministic backstop, not a semantic classifier; the manager must also detect indirect scope drift. Do not add an exclusion to a legitimate task's title merely to describe unrelated background.

Required behaviors must pass their registered structured checks on the current integration revision before the mission can finish. Optional requirements do not block completion. Exclusions without check commands display as not applicable; exclusions with negative-invariant checks must pass those checks before completion. Policy changes or a different integration revision invalidate old completion evidence. Raw logs have unique run paths; historical evidence is not overwritten to describe a newer build.

`minimumHours` is an optional wall-clock work horizon beginning at the first tick. Passing a task or even satisfying required behavior before that horizon does not end the mission. The planner/manager can choose further justified, authorized improvements. A user stop always wins, and an empty useful queue is not permission to invent unrelated work. No duration setting guarantees useful work exists for that entire time.

## Structured checks and artifact provenance

`checks` maps a check command/ID to a sealed argv invocation. When configured, Ratchet executes that argv directly rather than evaluating the command key through a shell pipeline. The adapter receives a fresh `RATCHET_CHECK_RUN_ID` and, where available, `RATCHET_SOURCE_TREE`.

It writes newline-delimited evidence events to stdout. Every event starts with the literal `RATCHET_CHECK ` prefix (including its space); unprefixed JSON is ordinary output and is not graded. Validate an adapter through the collector, not only by its process exit.

```text
RATCHET_CHECK {"version":1,"runId":"CURRENT_NONCE","type":"context","values":{"renderer":"hardware","platform":"linux"}}
RATCHET_CHECK {"version":1,"runId":"CURRENT_NONCE","type":"assertion","id":"spawn","status":"pass"}
RATCHET_CHECK {"version":1,"runId":"CURRENT_NONCE","type":"artifact","path":"test-output/spawn.png","sha256":"ACTUAL_FILE_HASH"}
RATCHET_CHECK {"version":1,"runId":"CURRENT_NONCE","type":"complete","status":"pass"}
```

The collector inspects the entire stream independently of the bounded stored log. It rejects stale nonces, malformed/duplicate events, failed or skipped mandatory assertions, zero assertions, missing completion, wrong environment, missing/old/changed artifacts and fatal Godot script/shader diagnostics. Nonzero exit, timeout, signal and cancellation always outrank a passing-looking event. Artifacts must be nonempty regular files, stay inside the checkout without symlinks and fit the size bound. Preserved artifacts are hashed and attached to receipts. Source-tree, policy-hash and process results remain separate fields.

The DSH plugin exposes `ratchet_run_check({id:"check"})` for configured checks. It supplies trustworthy feedback and a bounded output tail; the supervisor still grades the final candidate independently. It accepts no arbitrary command. The plugin and supervisor share the evidence/executor implementation, so install the companion `ratchet-gate` alongside `ratchet` as in this repository.

`bin/check-adapter.mjs --help` describes a reference adapter for Godot unit output and ordered product journeys. A protected specification contains argv, timeout, mode (`godot-tests` or `journey`), optional build/artifact paths, and optional journey predicates. Godot tests with zero assertions are skips. For journeys, a protected interaction driver emits `RATCHET_OBSERVATION` JSON records; `PLAYABLE_SLICE` requires ordered launch, new-game, safe/visible spawn, movement, jump and fast safe respawn. It observes multiple frames rather than accepting one screenshot as proof of temporal stability. Projects must supply real interaction/measurement code; the framework cannot infer gameplay truth from invented trace values. Visual/audio quality still needs suitable evidence and independent review.

The reference adapter derives platform and renderer classification from the execution environment/engine output, not a static claimed renderer. A configured build path requires a managed `buildArgv` step in the protected specification. Packaging must exit successfully and produce a fresh regular file; its hash is streamed and attached to the source-tree identity. A no-op build leaving an old payload is rejected. Run the adapter on the execution host, against the exported build where packaging is part of the requirement. A Linux run cannot fulfill a Mac requirement.

## Managed execution and cancellation

`execution.backend: "process"` preserves portable process-group behavior. It explicitly refuses hard memory/CPU/process limits, because it cannot enforce those guarantees. On a Linux execution host, `systemd` uses a transient user service with `MemoryMax`, swap disabled, `TasksMax`, optional CPU quota, a runtime deadline and `KillMode=control-group`.

An external lease heartbeat and an in-cgroup guardian bound work after the supervising process disappears. Detached descendants remain in the service cgroup. Normal completion/cancellation stops the exact owned service and checks that it is inactive; uncertain cleanup cannot count as success. There is no broad process-name kill and no unbounded fallback when the required backend is unavailable. As with the existing same-user runner, this is operational containment, not a security boundary against malicious code invoking other user services.

```json
{
  "execution": {
    "backend": "systemd",
    "memoryMiB": 2048,
    "maxProcesses": 256,
    "cpuPercent": 200,
    "leaseSeconds": 30,
    "key": "game-render-host",
    "slots": 1,
    "memoryBudgetMiB": 2048
  }
}
```

`key` names a host-wide resource pool across supervisor processes. Slot ownership is serialized by a filesystem mutex; live leases cannot be stolen. Every participant must use the same pool settings. Aggregate slot reservations must fit `memoryBudgetMiB`; choose that budget after reserving host/model headroom. Use separate private workspaces, user-data/output paths and correctly sized pools for incompatible displays, audio/input and builds.

For a remote project dispatcher, `bin/job-run.mjs --help` provides the host-side entrypoint:

```sh
node /installed/ratchet/bin/job-run.mjs --timeout 120 --memory-mib 2048 --key rendered-test --slots 1 -- PROGRAM ARGUMENTS
```

Invoke it through the project's normal dispatcher. Machine selection, snapshot synchronization, fallback and remote transport cleanup remain in the global `remote-run` skill. Ratchet does not duplicate that routing policy. Resource limits apply where this host-side entrypoint runs, not magically to any remote command launched from a bounded local shell. A lost connection is not permission to repeat arbitrary external side effects; jobs in isolated candidate trees can be discarded/retried, while external operations require their own idempotency/reconciliation contract.

Linux lock records include the PID namespace of their owner. A console running inside a private PID namespace must judge a host supervisor by its heartbeat, because the host PID is not visible there. It cannot reclaim a fresh lock or signal unrelated local processes using foreign PID numbers. Legacy Linux records without namespace identity also use heartbeat-only recovery; current same-namespace dead-process recovery is unchanged. The short state-file mutex follows the same namespace rule. Do not delete a live lock to make an operator command proceed.

## Recovery and reviewed harness repairs

`monitor.failureFamilyKillAt` detects repeated recognizable diagnostics even when shell spelling or unrelated files change. `jobAwareStall` does not kill an outstanding bounded tool merely because the source tree is unchanged; the overall deadline remains enforced. Diagnosis separates authorization, resource, capability, API/harness, behavior and ineffective-approach failures. Classification is guidance for a probe, not a finding that production code must change.

The manager and coach retain observations separately from proposed approaches. Generic retries do not erase the manager's lifetime recovery budget. Human authorization/integrity/scope blockers cannot be bypassed by a manager retry. Existing task splitting and suspicious-check reviews still apply.

A protected-test repair normally must leave the task check failing for the intended missing feature. To repair obsolete tests when production code is already correct, configure independently pinned good/bad control commits under `testFixes.controls[CHECK_CMD]`:

```json
{"good":"FULL_GOOD_COMMIT_HASH","bad":"FULL_SEEDED_DEFECT_COMMIT_HASH"}
```

The repaired test files are overlaid on both controls. The good control must pass and the real defect must fail; timeout/undetermined is insufficient. This permits a repaired check to pass on current code and permits repair of a red regression harness. Independent approval and the repaired full regression still apply. Workers cannot choose or rewrite the controls. Seed/control quality matters; merely calling an arbitrary commit “bad” does not make it a useful control.

## Scheduling and progress

`plan.readyTarget` refills executable work before the entire queue is empty; `plan.maxPending` bounds pending work. The existing pipeline overlaps implementation with grading. Runner aliases sharing `capacityKey` share the same worker semaphore within the supervisor; host-wide execution pools coordinate separate projects. These are worker/job limits, not a replacement for a request-level LLM router. The manager can request a one-slot change after a registered structured telemetry check returns `observedAt`, `queueSeconds`, `waiting`, `errors` and `gpuUtil`. The supervisor refuses stale/missing telemetry and unjustified changes: queue wait above 30 seconds or errors allow a reduction; low utilization below 60%, no queued requests and sufficient runnable work allow an increase. Changes never exceed `parallel.max`, running jobs finish normally, and stored adjustments expire after two hours. Calibrate the execution policy against actual provider behavior; do not manufacture telemetry from the activity estimate.

The progress page distinguishes verified required behaviors from finished tasks, flags stale evidence, and shows the manager's assessment. `metrics.supervision` counts manager reviews/actions and operator actions separately. `localBusy` remains a legacy estimate of worker elapsed time minus tool waits and is now labeled as such; it does not establish GPU utilization or exclude every provider queue delay. Use actual provider telemetry when tuning request rates rather than maximizing this proxy.

## Verification and compatibility

The `*-replay.test.mjs` and `autonomy-flow.test.mjs` files cover representative failure cases: false green summaries, missing/skipped assertions, pipeline status masking, scope drift, weakened requirements, wrong environment, incomplete journeys, stale artifacts, resource exhaustion, leases/cancellation, repeated diagnosis despite edits, protected-test repair controls, manager authority/cadence, independent progress after a failed manager review, and bounded recovery.


New fields are additive within configuration/state version 1. Old tasks lacking requirement references still load; enabling mission enforcement makes them ineligible for acceptance until aligned. Existing projects do not acquire a manager, resource policy or new mission automatically. Existing release and trust boundaries remain unchanged.

### Report only decisions the user owns

Use `ratchet progress` for a human update. In `progress --json`, `needsYou` lists explicit discovery questions and approvals. `status --json` exposes the same decisions in `attention.userDecisions` and current technical issues in `attention.operatorIssues`. Raw `escalations` are recorded issues, including any open historical records. A technical issue may stop a single task while other work continues. Check the active work and stop state before describing its impact. Keep operator details separate from the playable result and only request user input for a decision they own.

When an accepted change delivers the same work as an older blocked, failed or withdrawn task, an authorized operator can run `ratchet task replace <old> <accepted>`. Verify equivalent behavior before using it. Ratchet checks that the replacement is on the current integration branch, belongs to the same product element and revision, and covers the old task's recorded requirements. It retires the old task, closes its open issues, and keeps dependent work tied to the replacement's live status. If a regression later takes the replacement out of integration, dependent work waits again. The old attempts and evidence remain in the history.

## Watching retained evidence

Set `evidence.watches` to a bounded list of objects containing `id`, `manifest`, `sourceDependencies`, and `refreshGoal`. The repository JSON manifest has a full captured Git `revision` and a `source_files` map of repository paths to SHA-256 hashes. The manager compares those declared source files with the current integration tree and receives a concrete refresh request when they differ. An absent, oversized, malformed, unverified or incomplete manifest is unknown and needs investigation. Source equality does not establish runtime or environment freshness. Optional patterns can be listed in `optionalSourceDependencies`; they may match no files yet, and later additions are detected. Required patterns must match on both the captured and current trees. A watch proposes planning; it does not schedule or accept a task itself.
