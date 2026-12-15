---
name: ratchet
description: Use Ratchet to supervise coding tasks in an authorized Git repository. Read job state, inspect evidence, guide a worker, and report what requires a decision.
---

# Operate a Ratchet project

Use this guide from the Ratchet checkout, with the target repository passed explicitly. Start in a disposable clone with fake credentials. Read the [agent guide](../../../../../docs/agents.md) and [operations guide](../../../../../docs/operations.md) before using a real runner. The supervisor deals with project commands and generated files, so a worker needs a separate boundary appropriate to its level of trust.

## Establish the scope

Confirm the target repository, approved objective, protected paths, model choice, budget and signs of completion. Never assume permission to publish code, deploy changes or spend additional credits. Honor any existing owner pause.

```sh
RATCHET=vendor/dsh-plugins/ratchet/bin/ratchet.mjs
PROJECT=/absolute/path/to/your/project
node "$RATCHET" version --json
node "$RATCHET" status --repo "$PROJECT" --json
node "$RATCHET" config show authorization.mode --repo "$PROJECT"
node "$RATCHET" digest --repo "$PROJECT"
```

For a repository that has never used Ratchet, follow the [initial setup instructions](../../../../../docs/cli.md). Review every configured command, especially setup and regression commands, before running `doctor`. That command can execute project code.

## Understand one job

1. Read `status` and `digest` to see whether an attempt is running or work is paused. If the supervisor has halted, investigate the reason before taking any action.
2. Use `task list --full --json` and `task show` to inspect dependencies, evidence and the task's check. The ready queue can change when a worker finishes. Treat the next task as a prediction.
3. Read the most recent journal entries. A worker finishing an attempt is different from a change passing its checks or being acknowledged by a reviewer.

```sh
node "$RATCHET" task list --full --json --repo "$PROJECT"
node "$RATCHET" journal --limit 20 --json --repo "$PROJECT"
TASK=T0001
node "$RATCHET" task show "$TASK" --repo "$PROJECT"
```

## Give guidance

When asked to steer a task, choose the target from the project's current list. Record the change using the CLI. Use the operator's real identity for `--by`, and check the command receipt or journal before saying it was applied.

```sh
node "$RATCHET" task tell "$TASK" "Keep the existing API and cover the empty input." --by operator --repo "$PROJECT"
```

Never rewrite the sealed state, impersonate a reviewer or weaken protected checks to unblock a run. Keep the operator's control decisions separate from worker output. Keep credentials, transcripts, private URLs and raw environment variables out of reports.

## Choose the right operator action

Each row shows an argument sequence for the CLI above. Replace the placeholders before using it. Confirm the project's scope and your authority first. A plan or a manager review may call a paid provider.

| Operator intent | Command | What to check |
| --- | --- | --- |
| Read the current goal | `goal show` | Compare approved text with any pending edit. |
| Propose a revised goal | `goal set --file PATH` | Keep the original constraints and let the designated reviewer approve it. |
| Check earlier rulings | `decisions show` | Use the latest decision that applies to this work. |
| Catch up since an event | `journal --since SEQ --limit 50` | Retain the last sequence number for the next read. |
| Reorder waiting work | `task priority ID N` | Lower numbers run first among eligible tasks. |
| Change a future task | `task edit ID --title TEXT --goal TEXT` | Verify the task after editing. Keep acceptance checks intact. |
| Hold a waiting task | `task hold ID REASON` | Review the cause before considering `task retry ID`. |
| Stop a specific attempt | `task cancel ID REASON --attempt N --hold` | Check the attempt number immediately beforehand. |
| Suggest a direction | `plan --guidance TEXT` | The planner treats the suggestion as a hypothesis. Inspect the proposed work. |
| Request alignment now | `manager --now --note TEXT` | Read the review before requesting another one. |
| Pause dispatch temporarily | `pause --for 30m --reason TEXT` | An active worker may finish. An existing owner pause takes precedence. |

For an operator command, set `--by <name>` to the actual actor. Use `--request <id>` to correlate a submitted command with its receipt. If you need to distinguish waiting from execution, `--announce-lock` reports lock acquisition on stderr. Check `command show <id>` and the journal before retrying an uncertain operation.

## Report outcomes

Give the operator four short answers. What is running? Which change passed, failed or was set aside? What can the supervisor start next? Which decision or piece of feedback would let it continue? Include the relevant task ID and the evidence that supports each claim.
