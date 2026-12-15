# Command reference

Use the supervisor to run the project. Use the UI server to register that project and open the workspace. They have separate help and data directories. If you want work to continue between sessions, choose a [foreground loop or a timer](long-runs.md#rehearse-the-schedule).

## Choose the program

From the Ratchet checkout, inspect the supervisor's commands and start the UI server with these entry points.

```bash
npm run ratchet -- help
npm run ratchet -- version --json
npm start -- --help
```

Inside a managed repository, the examples below assume the [shell function](first-project.md#choose-a-checkout) named `ratchet`. Pass `--repo /absolute/project` when invoking it from elsewhere. Explicit paths are especially useful in scripts. `--state` selects a custom state directory. Mixing projects and state directories is unsafe.

## Read first

| Command | Use it to |
| --- | --- |
| `version --json` | Read the version, optional release commit and supported capabilities. A source checkout may report a null commit. |
| `status --json` | Check pauses, holds, the current integration commit, worker activity and decisions. |
| `progress --since 8` | Get a plain-language summary for the last eight hours. |
| `digest` | Catch up before taking over a run. |
| `metrics` or `flow --since 90m` | Investigate throughput, waits and resource use. |
| `task list --status ready` | See eligible candidates. Read the scheduler's order before predicting the next start. |
| `task list --full --json` | Get complete task records for tools. Treat the result as private. |
| `task show ID` | Inspect scope, attempts, acceptance and evidence. |
| `journal --since 100 --limit 50 --json` | Read events after a sequence number. |
| `review list --limit 5` | Inspect accepted work in small batches. |
| `escalations` | List unresolved questions. |

## Create and configure

`init --main main --authorization human` creates a project with human authorization. A bare `init` uses project authorization. Review the differences in [Safety and limits](safety.md).

Use `goal set --file PATH --approve` to record an approved goal. Use `config show KEY` to check a setting and `config set KEY JSON` to change it. `config set --file PATH` replaces the entire configuration. Inspect the full input before applying it.

`dsh setup` writes a worker patch and local runner. After moving Ratchet, run `dsh setup --refresh-plugins` with the new CLI. It updates the existing sealed gate path and keeps the provider and model settings. If an extra plugin moved too, pass `--with-plugin /new/path/to/plugin` with the same directory name. Ratchet refuses missing or ambiguous entries before making any changes.

`doctor` checks the project and may execute setup and regression commands. `canary` tests a configured verifier. Both can have costs.

## Work with tasks

| Command | Effect |
| --- | --- |
| `task add --title T --goal G --check CMD` | Submit a task for admission. Add explicit scope, acceptance criteria and protected files. |
| `task import PATH` | Read a JSON array of task descriptions. Review every command first. |
| `task approve ID` | Approve a proposed task. |
| `task edit ID --title T` | Update a waiting task without changing its check. |
| `task priority ID N` | Change relative ordering. Smaller numbers go earlier. |
| `task tell ID "message"` | Send a task-specific instruction. |
| `task hold ID "reason"` | Keep ready work from starting. |
| `task retry ID` | Release or retry eligible work after resolving the cause. |
| `task cancel ID "reason" --attempt N --hold` | Stop the specified attempt and keep it from immediately restarting. |
| `task reject ID` | Withdraw work that should no longer proceed. |

Use `feedback add --on task:ID --text "remark"` for feedback on a result, or `feedback list` to find feedback to route. Use `decide ID "answer"` to resolve a particular escalation. Read the complete request before combining a decision with another action.

## Run and review

```bash
ratchet tick
ratchet run --ticks 3 --interval 30
ratchet review list
```

The first command executes a cycle. The second runs an additional bounded loop in the foreground. Do not start both if you want only one cycle.

Use `pause --for 30m --reason "Review"` to stop scheduling temporarily. `halt "reason"` is an urgent stop. `resume` and `unhalt` apply to different conditions. Investigate before clearing either.

`review ack ID` records review. `sync` takes main into integration behind the configured checks. Neither publishes your product. See [Operating a run](operations.md).

## Advanced commands

Use `ratchet help` for exact options. These command families are useful once the basic workflow is stable.

- `discovery`, `plan` and `manager` support planning and adjustment.
- `tests`, `flaky`, `health`, `protection` and `audit requirements` help assess test coverage and reliability.
- `lessons`, `ruling` and `note` preserve guidance at different scopes.
- `jobs` runs configured work such as previews. `timer` manages recurring supervisor cycles.
- `restore`, `trust`, `integration adopt` and `integration discard` can change the accepted state. Use the [recovery guide](troubleshooting.md) before acting.

## Exit behavior

| Code | How to respond |
| --- | --- |
| 0 | Read the result. An idle tick can succeed without completing a task. |
| 1 | Investigate an internal failure and preserve the evidence. |
| 2 | Inspect a pause or halt. |
| 3 | The request was refused. Correct the precondition. |
| 4 | The command ran with a negative result. Read its details. |
| 5 | Interrupted. Check whether the action took effect before trying again. |
| 6 | The supervisor still holds the request. Keep the receipt and query it. |

See [Automation](automation.md) before building retries around these codes.
