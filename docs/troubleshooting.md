# Troubleshooting

Start with the first unexpected state. Save the task id, command outcome, integration commit and a small redacted excerpt. Never use a real job as a test fixture.

## Nothing is running

Read `ratchet status` and `ratchet progress`. Check for a pause, a halt, unresolved decisions, a task dependency or a running verification step. A timer can be active while every tick correctly skips work.

If work is ready, confirm a worker is configured and the scheduler is actually running. Check budgets and provider availability. Respect the owner of a pause.

## The check was refused

Run the check in a disposable checkout. Does it fail for the intended behavior on the original code? A missing command, absent test file, setup failure or timeout needs a different repair from a failed assertion. If the check already passes, improve the reproduction.

## A message is waiting

Look at the command record. Waiting for the project lock is different from a worker reading a brief. If you have a request id, use `ratchet command show ID --json`. A queued request may survive a client restart. Do not repeat it just because the window closed.

## A control is missing

Verify observe or operate mode and whether login is required. Check the CLI capabilities in `version --json`. Confirm that the UI, timer and worker plugin refer to compatible releases. A service override may point somewhere different from the base unit.

## The worker cannot start

Check the program path, runner profile, permission mode and access to the selected model. Verify the service user's environment. A command available in your terminal may be absent from its path. For DSH, check the generated plugin paths and intended model policy. Run `doctor` only on a trusted checkout.

## The integration branch differs

Stop new work and inspect the journal, branch history and last known good tip. Preserve outside commits before reconciling. Use `integration adopt` for a reviewed external change when appropriate. Do not silently reset a branch or force-push to make a warning disappear.

## Integrity checks failed

A file may have changed outside Ratchet. Preserve a copy of both the current files and the last good state. Determine who changed what.

- `restore` puts recorded content back where Ratchet supports recovery. Inspect set-aside work afterward.
- `trust` accepts the current content as authoritative. Use it only after a human has reviewed every intentional difference.
- `unhalt` is a separate decision after resolving the cause.

## The documentation or UI does not load

Confirm the Node version. In the Ratchet checkout run `npm ci` and rebuild the appropriate output with `npm run build` or `npm run docs:build`. Open the exact URL printed by the server. Do not solve a loopback or port issue by exposing it to the internet.
