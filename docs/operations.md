# Operating a run

Coming back after a night away? Check which commit the suite covered before reading the worker logs. Then look for questions only you can answer. For the first setup, [rehearse a short run](long-runs.md#rehearse-the-schedule) before installing a background schedule.

## Read the run

```bash
ratchet status
ratchet progress --since 8
ratchet digest
ratchet journal --limit 20
```

Start with the current job, recently accepted changes, pending decisions and the next eligible task. A worker may be busy while the accepted count stays flat. Ratchet may also be measuring a batch, waiting for a lock, or checking a candidate without running a worker.

Use `ratchet watch --follow` for live worker output. Logs may contain sensitive project information. Share only reviewed excerpts.

## Edit or guide a job

Use a task id from `ratchet task list`. Lower numbers run earlier among eligible tasks. Edit a waiting task. Guide a running one.

```bash
ratchet task show quantities
ratchet task tell quantities "Also check a negative quantity."
ratchet task priority checkout 10
ratchet task edit checkout --title "Show the item count at checkout"
```

Changing a title does not change the protected check. If an acceptance condition changes, review whether the test still demonstrates it.

## Pause and recover

```bash
ratchet pause --for 30m --reason "Reviewing the integration diff"
ratchet status
```

A pause stops dispatch. Already-running work can still finish. Omit the duration for an indefinite pause. For a single worker, use `task cancel` with the observed attempt number so that a newer attempt is not accidentally targeted.

```bash
ratchet task cancel quantities "Requirements changed" --attempt 1 --hold
ratchet task show quantities
```

Use `resume` only when authorized and after checking who paused the run. It can also clear retry limits. Use `halt` for an urgent stop. Inspect interrupted work before `unhalt`. An integrity failure requires investigation, not repeated restarts.

## Review and ship

```bash
ratchet review list --limit 5
git log --oneline main..ratchet/integration
git diff --stat main...ratchet/integration
git diff main...ratchet/integration
```

Open the exact accepted commit, check the evidence and confirm the required suite has passed. Record acknowledgment after reviewing. Use the CLI help for commit-bound evidence if your workflow requires it.

```bash
ratchet review ack quantities
```

This changes Ratchet's review status. The ledger may call the task `merged`. Acknowledgment does **not** merge the integration branch into your Git main branch, push code, deploy software or constitute independent release approval. Use your usual code review and deployment process for those actions.

## Schedule deliberately

```bash
ratchet timer print --interval 300
```

Inspect the generated user service, working directory, executable, interval and environment. Confirm attempts are bounded and credentials are appropriate for that account. If the preview is correct and you’ve decided to schedule this project, `ratchet timer install --interval 300` registers a user schedule. Check for fresh journal entries under the intended account. An interval of 300 seconds is a scheduling request. A busy supervisor can skip a cycle.

To retire that schedule, use `ratchet timer uninstall`. Check `ratchet status` afterward. Removing the schedule doesn’t stop a child that’s already running.

## Upgrade a running installation

1. Record the current CLI, plugin, project configuration and Git refs. Back up state, receipts and the service configuration privately.
2. Stage a separate release. Run a rehearsal with copies of the repository and state. Never run a rehearsal against the real jobs.
3. Choose a quiet, verified point. Pause dispatch, wait for work and locks to clear, and stop only the scheduler you own.
4. Check the base unit, overrides, UI registration, launch scripts, monitoring helpers and the worker plugin paths together. A changed service file can leave an older override active.
5. Regenerate DSH setup if applicable and restore the intended model policy. Verify `version --json`, `status`, `task list --full --json`, `doctor` and the UI's release settings.
6. Restore the intended schedule. Preserve any owner pause. Remove old releases only after no active reference depends on them.

Do not downgrade a state directory after enabling new settings without testing the older reader against a copy. Restore a matched snapshot if needed.
