# Glossary

A project can have many tasks. It can take several attempts to finish one task, and a single supervisor cycle may handle several attempts.

## Work

| Term | Meaning |
| --- | --- |
| Supervisor | The program that owns the project records, selects eligible work and checks results across agent sessions. |
| Mission | An approved goal tracked through requirements and the evidence for them. |
| Goal | The approved outcome, constraints and exclusions for one project. |
| Task | A bounded piece of work with an observable acceptance condition. |
| Attempt | One worker's try at a task. A retry gets its own record. |
| Tick | One supervisor cycle. It can choose work, run checks, recover interrupted work or remain idle. |
| Runner | Configuration describing how to invoke a program. |
| Role | The responsibility assigned to a runner, such as worker or verifier. |
| Profile | The kind of work a task requires and the proof it must supply. See [task profiles](checks.md#different-jobs-need-different-proof). |
| Tier | A position on the configured worker retry ladder. |
| Brief | The instructions and relevant context for a single attempt. |
| Guidance | An operator message for a task or role. |

## Evidence

| Term | Meaning |
| --- | --- |
| Baseline | The original commit used for comparison. |
| Candidate | A proposed change assembled for evaluation. |
| Contract | The check and conditions that establish what a task must improve. |
| Protected path | A file or directory whose changes are restricted during evaluation. |
| Receipt | A record tying the outcome of checks to the evaluated candidate. |
| Canary | A known exercise used to check that a verifier works. |
| Regression | A previously working behavior that broke. |
| Green tip | The exact integration commit covered by a passing suite. |

## Decisions

| Term | Meaning |
| --- | --- |
| Accepted | The change met the configured criteria and entered the integration history. |
| Merged | Ratchet's review status after acknowledgment. Check Git separately to establish what reached main. |
| Blocked | A task cannot proceed under its present conditions. |
| Escalation | A question or failure that needs a decision. |
| Hold | A condition preventing a task or class of work from starting. |
| Pause | A temporary or indefinite suspension of dispatch. |
| Halt | A stronger stop requiring investigation and explicit clearance. |
| Integration branch | The branch where accepted work accumulates for review. |
| Observe | Read-only project mode in the UI. |
| Operate | Project mode in which authorized UI actions can submit commands. |
