# How Ratchet works

A project can last weeks even if a worker only lasts ten minutes. The supervisor owns the state that connects those attempts. The browser and agents are clients of that state.

## What keeps running

A foreground loop or user timer starts a [supervisor cycle](../vendor/dsh-plugins/ratchet/src/tick.mjs). The cycle acquires the lock, respects pauses and halts, checks the integrity of the project records and reconciles interrupted work. It can then check the baseline, dispatch ready tasks and evaluate candidates. Planning, audits and manager reviews depend on policy and what’s due.

The browser can disconnect without ending an independently scheduled run. The reverse is true too. A working dashboard doesn’t tell you that a timer is firing. Look for new journal entries.

| Component | Responsibility between attempts |
| --- | --- |
| Goal and decisions | Keep the operator’s constraints available to each new brief. Structured mission requirements can link evidence back to passages of the approved goal. |
| Ledger | Record task dependencies, eligibility, attempts and accepted commits. |
| Journal | Give readers an ordered history to follow or replay after reconnecting. |
| Runner and monitor | Start a role, observe the events it exposes and enforce limits. The worker can supply a report. The supervisor determines its outcome. |
| Gates and receipts | Check scope and behavior. Bind the verdict to the evaluated tree. |
| Git integration branch | Give the next task a base containing the work accepted so far. Recheck candidates if their base has changed. |
| Operator server | Read project state, track commands and relay authorized actions. It doesn’t need to be the scheduler. |

[Run the project overnight](long-runs.md) walks through a failure, a handoff and a morning review.

## One change, end to end

1. A person defines a goal and a task. The baseline check establishes what is broken.
2. The supervisor chooses eligible work, prepares a separate checkout, and gives a worker a brief.
3. The worker writes a candidate. Ratchet checks scope and protected paths, runs the configured checks, and records the result.
4. Accepted changes accumulate on an integration branch. A rejected candidate stays out. Retries, blocked tasks and questions retain their own records.
5. The server follows the ledger and journal. The UI shows the current state, completed work and pending actions. A human reviews and decides what to release.

## Source map

| Area | Start reading here | Responsibility |
| --- | --- | --- |
| Command-line entry | [CLI](../vendor/dsh-plugins/ratchet/bin/ratchet.mjs) | Process entry, exit status and interruption handling |
| Supervisor | [Core modules](../vendor/dsh-plugins/ratchet/src) | Task lifecycle, checks, verification, scheduling and evidence |
| DSH integration | [Gate plugin](../vendor/dsh-plugins/ratchet-gate) | Worker guidance and the supported DSH controls |
| Interface server | [Composition](../packages/server/src/compose.ts) | Project registry, access checks, modules and cleanup |
| Live view | [Project index](../packages/server/src/live/index.ts) | Incremental updates and reconciliation |
| Commands | [Queue](../packages/server/src/commands/service.ts) | Durable requests, ordering, lock waits and recovery |
| Shared types | [Protocol](../packages/shared/src/protocol.ts) | Validated requests and responses used on both sides |
| Client | [Application](../packages/web/src/App.svelte) | Operator routes, interactions and responsive layout |
| DSH status | [View plugin](../vendor/dsh-plugins/ratchet-view) | Optional read access to project status in a trusted operator conversation |
| Demo | [Basket](../tools/sandbox/basket.ts) | Deterministic tasks and protected checks |

For the complete path through the implementation, [trace one task](trace.md) from admission to integration.

## What is authoritative?

The Git repository stores committed source. Ratchet's local state holds the approved goal, configuration, task records, evidence and integrity information. The server has a separate data directory for the project registry, command history and interface settings. It also maintains a derived in-memory index.

The index can be refreshed from the source records. A browser label is never sufficient proof of acceptance. Trace a task to the check evidence and the candidate commit. Read [Checks and evidence](checks.md) for what a passing result establishes.

## Writes and concurrency

Use Ratchet commands to change state. The interface checks project mode, capability and data revision before starting the operation. Commands that need the supervisor lock wait in order. Independent commands can proceed, provided they do not overtake an earlier decision on the same task or question.

A request may reach the supervisor's inbox before the client gets an answer. After a restart the queue checks the inbox and journal where available. If an effect is unknown, verify it rather than replaying a potentially completed action.

## Failure boundaries

The system deliberately distinguishes a negative test result from an undetermined result. Broken infrastructure, missing files, ambiguous output and interrupted work may require separate recovery. A held task can coexist with unrelated eligible work. A project halt has wider scope.

Keep the CLI, UI and worker plugin on compatible versions. Compare their release identifiers and advertised capabilities when debugging a missing control. Read [Automation](automation.md) before building an integration.
