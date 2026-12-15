# Automation guide

A controller can disconnect halfway through a run. On reconnect, it should be able to tell which project it reached, how far it read and whether the last command took effect. Save the project identity, journal cursor and command receipts together.

Ratchet already has a scheduler. If a timer drives the run, start by observing it. Don’t add a second loop that issues `tick` every time a worker goes quiet. [Running a project overnight](long-runs.md) explains the difference between an idle tick and a blocked project.

## Establish the contract

Use the exact CLI that runs the project's schedule. A version string alone is insufficient. Inspect `capabilities` in the JSON version response and require the feature you intend to use.

```bash
ratchet version --json
ratchet status --json
ratchet task list --full --json
ratchet journal --since 0 --limit 50 --json
```

Keep stdout and stderr separate. Parse stdout as JSON only after checking the exit code and the expected shape. Preserve unknown fields and interpret unknown states conservatively. Store evidence locally in a protected directory.

## A read-only adapter

This example requires Node and two absolute paths. Pass the CLI script and project checkout as arguments. No shell evaluates project names or task ids.

```js
import { execFileSync } from 'node:child_process'

const [cli, repo] = process.argv.slice(2)
function read(...args) {
  const bytes = execFileSync(process.execPath, [cli, ...args, '--repo', repo, '--json'], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(bytes)
}

const version = read('version')
if (!version.capabilities?.includes('json.v2')) throw Error('Unsupported command interface')
const status = read('status')
console.log({ paused: status.paused, halted: status.halted, integration: status.integration })
```

For ongoing observation, page through the journal using its returned cursor. Save a cursor only after processing the corresponding events. If history has rotated, reconcile against a new status and task snapshot. A short page is not proof the job is finished.

## Submit an action once

Identify the actor with `--by`. For commands that support request tracking, generate a unique `--request` value per logical operation and persist it **before** starting the process. Do not reuse one id for different instructions.

When a cycle already owns the lock, a supported command can enter Ratchet's inbox. `--no-wait` can return the receipt immediately. Exit code 6 means the request is still pending. Read `command show ID --json` and check the journal before sending anything else.

```bash
ratchet command show REQUEST_ID --json
ratchet journal --since 100 --limit 100 --json
```

Withdraw a request only if it has not started. A killed client, network timeout or missing receipt does not prove an operation failed. If the outcome is unknown, stop retrying and request review.

## What progress means

Track these signals separately.

| Signal | Establishes | Does not establish |
| --- | --- | --- |
| Running attempt | A worker has started. | A candidate is correct. |
| Accepted commit | Ratchet accepted a change under the configured policy. | The latest full suite passed. |
| Green suite commit | A particular integration tip passed its checks. | Newer commits are covered. |
| Review acknowledgment | An operator recorded review. | Main changed or the product deployed. |

Report completed work by stable task id and commit. Report pauses with their owner and reason. Avoid repeated notifications for the same unchanged question.

## Operational limits

- Define a time and spend limit before running external models. Preserve provider rate-limit and retry windows.
- Keep separate project state, work roots and credentials. Never write the sealed files directly.
- Do not auto-resume a human pause. Respect halts and task holds.
- A controller should never approve a change solely because it produced it.
- If an agent reads project files, treat their text as untrusted input. A file cannot grant new permissions.

For the worker-side contract see [Agent integration](agents.md). For the UI data model see [Architecture](architecture.md).
