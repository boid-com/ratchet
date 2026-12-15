# Checks and evidence

A worker says it fixed the basket and ran the tests. Before another task builds on that change, you need to know which code it tested. Ratchet runs the configured checks itself and ties the results to the candidate.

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

If a second task lands first, Git may move your change along with a renamed file. Ratchet checks the merged paths against the task scope, forbidden paths and the checks protected on the new tip. Approved contract files must match their pinned versions. If a path falls outside the rules, integration stops before setup runs. Review the new tip and update the task if its scope really needs to change.

### Where checks can write

Keep tracked files and hidden checks unchanged. Ratchet makes them read-only in the candidate checkout and verifies their contents and file metadata around each command. A change, deletion or replacement stops the gate at `inputs`. A passing receipt applies to the recorded tree.

For example, a compiler can write to an untracked `dist/` directory. Each candidate checkout also gets a temporary `$RATCHET_ARTIFACTS` directory. Setup and checks in that checkout share it. A hidden check or a fresh retry gets its own copy and output directory. Ratchet removes these directories when evaluation ends. For scripts that also run outside a candidate gate, use a fallback such as `${RATCHET_ARTIFACTS:-dist}`.

Build outputs and installed dependencies are outside the receipt. Run commands you trust in an isolated environment. Review the attempt's output and recorded commit. When independent verification is enabled, a verifier can suggest a counterexample. Ratchet reruns the probe before relying on it.

## Different jobs need different proof

A role tells you who is responsible. A task profile tells Ratchet which changes a worker may make and what the result has to demonstrate. These are the [three profiles in the implementation](../vendor/dsh-plugins/ratchet/src/profiles.mjs).

| Profile | Example | What to look for |
| --- | --- | --- |
| `builder` | Restore a saved basket. | The reproduction fails on the baseline and passes on the candidate. The configured regression schedule applies. |
| `refactorer` | Remove duplicate subtotal calculations. | The targeted health problem goes away and the full suite passes on the same candidate. Check that tests detect deliberately introduced errors in the changed code. The worker can’t edit the tests. |
| `test-steward` | Catch a reload that drops every item after the first. | A scoped test catches the planted defect, the correct version passes and the full suite stays green. A rewrite must retain coverage of the planted defects the previous tests caught. |

For example, a test that counts rows can miss a quantity changing from three to one. Plant that exact mistake and run the test. If it still passes, you’ve found a gap. The [quality specification](../vendor/dsh-plugins/ratchet/docs/QUALITY.md) explains the controls and limits.

The optional maintenance steward is supervisor code. It turns measured findings into proposed maintenance work. The test steward is a profile for a worker carrying out a particular task.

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
