# Checks and evidence

A check makes a statement testable. For the basket example, the statement is “a quantity of three survives a page refresh.” The check must distinguish the broken implementation from the fixed one.

## Start with a reproduction

First run the check against the current baseline. It should fail for a reason you recognize. For example, you want an assertion showing that the actual count was one when three was expected. A missing executable or broken setup tells you nothing about that behavior.

| Result | Meaning | Operator response |
| --- | --- | --- |
| Fails on the original behavior | The check can expose the bug. | Inspect the failure and admit a narrowly scoped task. |
| Passes before the change | This check cannot demonstrate a new improvement. | Recheck the requirement and reproduction. |
| Cannot be evaluated | The environment or check is inconclusive. | Repair setup or the command before retrying. |

Use a protected check file or a contract branch that adds the check. Protect setup scripts and configuration that determine how the assertions run. A test that only checks for a file's existence can miss a broken implementation.

## Check the candidate

Ratchet prepares work separately from the main branch, collects the candidate and evaluates it against the task contract. A protected path cannot quietly become the worker's new definition of success. A scope limit bounds the intended change. Neither mechanism is an operating-system sandbox.

Review the attempt's check output and the recorded commit. A receipt describes that candidate. New work on top may need new checks. When independent verification is enabled, a verifier can suggest a counterexample. Ratchet reruns the probe before relying on it.

## Know which suite passed

A task check tests one claim. The project regression suite checks the wider project. For a first project, prefer a small, reliable regression command on every attempt. Commands that install dependencies, start services or contact external resources require explicit operational care.

Batched verification can improve throughput. It can also leave accepted changes ahead of the last green integration tip. If the batch fails, inspect the implicated changes, comparison evidence and any subsequent recovery. Wait for a green result on the exact release candidate.

## When the tests must change

Separate legitimate test maintenance from implementation work. Preserve current checks until the replacement exists, the runner actually discovers it and the required verification passes. Keep the test repair review independent. A passing command that found zero tests is poor evidence.

Use `ratchet tests list` if the catalogue is enabled. Review the actual test paths and runner configuration. A migration declaration only covers what was declared. Reason separately about unrelated removals and any paths the runner omits.

## Review before delivery

1. Read the acceptance criteria and check the exact commit.
2. Inspect the change and the protected files it depends on.
3. Check the relevant test count, outcomes, skips and diagnostics.
4. Reproduce a high-impact behavior yourself. Screenshots are useful for layout, but exercise the interaction too.
5. Confirm the integration tip matches the one you intend to ship.

See [Review and ship](operations.md#review-and-ship) for the difference between recording an acknowledgment and merging Git branches.
