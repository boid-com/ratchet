# Trace a task through the supervisor

When a worker disappears halfway through a project, follow its task ID. That ties the brief to the worker’s attempt and, if a change landed, to the commit the next worker inherited. For a view across many tasks, start with the [morning handoff](long-runs.md#the-morning-handoff).

## Follow a single change

Suppose a customer adds three notebooks to a basket. A page refresh resets the quantity to one. The check should reproduce that exact action and fail while the bug exists.

| Stage | What to establish | Where to read |
| --- | --- | --- |
| Admission | The check can run and exposes the problem on the starting version. | [Contract](../vendor/dsh-plugins/ratchet/src/contract.mjs) |
| Selection | Dependencies are satisfied, the task is eligible, and a runner has capacity. | [Task graph](../vendor/dsh-plugins/ratchet/src/task-graph.mjs) and [dispatch](../vendor/dsh-plugins/ratchet/src/tick-dispatch.mjs) |
| Attempt | A worker receives a scoped brief and a separate checkout. A retry records which earlier changes it could carry forward. | [Attempt](../vendor/dsh-plugins/ratchet/src/attempt.mjs) |
| Checks | Ratchet protects the tests and checks the candidate. The quantity must stay at three. | [Scope](../vendor/dsh-plugins/ratchet/src/gate-scope.mjs) and [checks](../vendor/dsh-plugins/ratchet/src/gate-checks.mjs) |
| Verification | When configured, a fresh reviewer can challenge the result. Ratchet reruns proposed counterexamples. | [Review selection](../vendor/dsh-plugins/ratchet/src/review-selection.mjs) and [probes](../vendor/dsh-plugins/ratchet/src/review-probes.mjs) |
| Integration | The candidate needs a passing receipt for the exact tree that will land. A changed base can require new checks. | [Integration](../vendor/dsh-plugins/ratchet/src/integrate.mjs) |
| Delivery | The latest applicable suite and a human's release review determine whether to ship. | [Checks and evidence](checks.md) and [operations](operations.md) |

For a reproducible introduction, run the [Basket demo](../README.md). A real project needs a trusted runner and its own meaningful checks.

## Decide what to inspect next

Use the [CLI guide](cli.md) to run these commands against the intended repository. Substitute a real task or request ID.

- **Nothing is starting.** Read `ratchet status --json` for a deliberate pause, a halt, a hold or a pending decision. Then inspect `ratchet task show <id> --json` for eligibility, attempt history and unmet dependencies. See [cycle order](../vendor/dsh-plugins/ratchet/src/tick.mjs) and [holds](../vendor/dsh-plugins/ratchet/src/holds.mjs).
- **The worker says it succeeded.** Inspect the recorded outcome and candidate commit. A worker report is a claim. The supervisor owns the receipt. [Assurance](../vendor/dsh-plugins/ratchet/src/assurance.mjs) describes who checked the work. For batched suites, coverage depends on whether the accepted commit is an ancestor of the last green commit.
- **A command stopped waiting.** Exit 6 means the request is still pending. Use `ratchet command show <request> --json` before retrying. The [command lock](../vendor/dsh-plugins/ratchet/src/cli-lock.mjs) and [cycle inbox](../vendor/dsh-plugins/ratchet/src/tick-inbox.mjs) determine when the change can run.
- **A review acknowledgment was refused.** The task may have been reaccepted since the review began. Compare the latest attempt and accepted commit before acknowledging again. [Review commands](../vendor/dsh-plugins/ratchet/src/cli-review.mjs) check the recorded acceptance before changing the task.
- **The project is halted.** Inspect the reason and compare the current records with trusted backups. The [recovery path](../vendor/dsh-plugins/ratchet/src/tick-recovery.mjs) separates interrupted work from integrity failures. Avoid manually editing sealed files or automatically trusting an unexpected change.

## Change the framework safely

Start with the module responsible for the decision. Add a regression that demonstrates the old behavior and an assertion for the desired outcome. Use a disposable repository, a temporary work root and a scripted runner. Run the [development checks](development.md) before integrating.

Keep these constraints intact when optimizing.

1. Scope caches to one report or bind them to the exact inputs they describe. A branch name alone does not identify an acceptance.
2. Preserve both the passing and failing paths. Missing evidence, timeouts and interrupted checks cannot establish success.
3. Keep attempt execution, authorization and review separate. A queued operator action must follow the same checks as a direct command.
4. Respect the distinction between the supervisor lock, which coordinates work, and the integrity checks that protect stored records. Only Ratchet writes its sealed state.
5. An acknowledgment records a review. It does not merge your Git branches or publish a release.
