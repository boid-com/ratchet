# How Ratchet works

The supervisor owns the project records and the decision to accept a candidate. The server reads those records and submits commands. The browser presents one operator's view of the run.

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
