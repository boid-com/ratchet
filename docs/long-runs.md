# Running a project overnight

Suppose you have eight hours, a backlog and one local model. You could give the model an eight-hour deadline. What will it work on at hour six, once it has forgotten why a file was off limits?

Ratchet keeps that decision outside the chat. You approve the goal and decide how much authority to delegate. Each worker gets a bounded attempt. A supervisor reads the project records between attempts, chooses eligible work and decides whether the result meets the configured checks.

## What to write before you leave

Describe an outcome a customer could observe. In the shop example, a useful brief reads like this.

> If I put three $4 notebooks in the basket and reload the page, I should still see three notebooks and a $12 subtotal. I haven’t chosen delivery fees. Leave payment processing and the site design alone.

That gives the planner two things it can check, a question to reserve for you and a reason to reject a logo redesign. It’s also incomplete. Does the price have to survive a change of currency? If that matters, specify it and add a check.

For a longer project, use [source-linked requirements](../vendor/dsh-plugins/ratchet/docs/AUTONOMY.md) to connect work to the approved text. With mission enforcement enabled, tasks refer to requirement IDs and acceptance statements. Read the mapping yourself. A literal quote can still support a bad interpretation.

## Why progress survives a worker

Consider a bug that appears to be in the save button. A worker spends its attempt there and hits the same error repeatedly. Under the configured stop rules, Ratchet can end that attempt and record the outcome. It keeps the task and available evidence.

A coach reading the diff and error log spots the detail the worker missed. The saved data already contains the number three. The next brief suggests looking at how the page reads the data. A different worker can take that brief, even if the previous conversation has ended.

If that attempt passes the required checks, the supervisor can add the fix to `ratchet/integration`. Later work starts from the new integration state. Work that started earlier may need to be replayed and checked again. A result for yesterday’s code can’t certify today’s tree.

The [architecture guide](architecture.md) describes the records that make this possible. [Follow a single attempt](trace.md) for the implementation.

## Rehearse the schedule

Work through [First project](first-project.md) in a trusted disposable checkout. The commands below use its `ratchet` shell function. Run them in the **managed repository**. Doctor, workers, setup commands and checks can execute code. A real model can cost money.

Before starting, read back the effective settings.

```bash
ratchet status
ratchet config show roles
ratchet config show plan
ratchet config show verification
ratchet config show limits
ratchet config show attempts
ratchet config show budget
ratchet config show tick
ratchet doctor
```

Check the worker order and who can approve proposals. Make sure you have ready tasks or an authorized planner configured to supply work. New projects have no worker until you configure one. A bare initialization grants project authorization, but it doesn’t install a timer or turn on automatic planning.

**Try a short foreground run** after a successful attended tick. Don’t start it over another schedule.

```bash
ratchet run --ticks 3 --interval 30
```

The loop runs up to three cycles and sleeps 30 seconds between them. A nonzero tick ends the loop. One cycle can include multiple attempts, checks and reviews. This command doesn’t impose a 90-second deadline.

For persistent scheduling, first inspect what the timer would install.

```bash
ratchet timer print --interval 300
```

Check the repository path, account, executable and access to the runner. An unattended machine must stay awake, and its service account must be able to start the same tools you tested. A laptop that sleeps all night won’t run the queue. [Schedule deliberately](operations.md#schedule-deliberately) covers installation and removal.

## How much can it spend?

Set an attempt duration, retry policy and a limit on work per tick. Review the worker ladder before adding a more expensive tier. A repeated failure can consume several calls without producing an accepted change.

Runners marked `frontier` use Ratchet’s frontier accounting. Inspect the daily call and cost limits, assumptions and reserved capacity, including manager reviews. Treat estimates as planning aids. Your provider controls the bill, so use provider limits where available. Local work also uses compute and storage.

For example, if the daily limit is ten frontier calls and you reserve three, the planner, auditor and any frontier workers share access to the first seven. The coach, verifier and manager can also use the reserve. Those three calls are a shared allowance, not one guaranteed call per role. A cost limit can bind sooner. See [the budget rules](../vendor/dsh-plugins/ratchet/src/budget.mjs).

## One local worker and a separate reviewer

Imagine two independent jobs. Each takes six minutes to code on your workstation and ten minutes to review on a separate model. The reviewer handles one change at a time.

| Time | Local worker | Reviewer |
| --- | --- | --- |
| 0–6 min | Fix the basket | Waiting for the first change |
| 6–12 min | Work on subtotal | Review the basket |
| 12–16 min | Available for another job | Finish reviewing the basket |
| 16–26 min | Available | Review the subtotal |

Working strictly in sequence would take 32 minutes. Overlap saves six minutes in this example. The review queue still limits throughput. These are illustrative times, excluding setup, checks, retries and integration.

### How to enable overlap

First check that the tasks can run independently. If the subtotal job needs the new basket code, record that dependency. It should wait. Keep the default sequential behavior until you trust the setup and know how much memory the commands use.

For a project you intend to change, the following example allows **one coding worker** and up to **two attempts in progress**, including a change that’s being checked. Run it in the managed repository using the [CLI setup](first-project.md#choose-a-checkout).

```bash
ratchet config show parallel
ratchet config set parallel.max 1
ratchet config set parallel.inFlight 2
ratchet config set parallel.pipeline true
ratchet config show parallel
```

The next attempt can start as soon as the worker slot is free and the other limits allow it. Integration still advances one change at a time. If the base changes during review, Ratchet may have to replay the patch and run checks again. Use `parallel.serializePaths` for shared files that repeatedly cause conflicts. You can return to sequential dispatch with `ratchet config set parallel.pipeline false`.

### Where the idle time goes

Look at `ratchet flow --since 90m` and the ready queue. If there’s nothing eligible, check dependencies and approvals. When automatic planning is configured, `plan.readyTarget` can ask for proposals before the queue empties. More proposals won’t help if every job is waiting on the same decision.

If the reviewer and worker both need the same GPU, overlapping their requests can slow them down. Compare accepted work per hour and the number of retries. Ratchet’s `localBusy` estimate measures worker time adjusted for tool waits. To see actual GPU use, check your hardware or model server. See [the scheduling rules](../vendor/dsh-plugins/ratchet/docs/DESIGN.md#64-pipeline-keeping-the-local-model-busy) and [the flow specification](../vendor/dsh-plugins/ratchet/docs/FLOW.md).

## When the queue goes quiet

The delivery fee is undecided. A job that quotes shipping needs an answer. Adding up the price of three notebooks can proceed if its dependencies and checks permit it. Declaring every task dependent on delivery would defeat that design.

| What you see | What to inspect |
| --- | --- |
| One task is waiting | Read its question, dependencies and last attempt. Look for other ready work. |
| Ready tasks, no new worker | Check for a pause, a dispatch hold, a busy lock, unavailable runners, a failed baseline or spent budget. Review and housekeeping can still take time. |
| Tasks keep failing in the same way | Check setup, the reproduction and the failed command before authorizing another attempt. A broken check can consume every tier. |
| An idle tick | A tick can finish successfully with no eligible work. Inspect planning settings, pending proposals and the goal check. |
| Integrity halt or repeated supervisor crashes | Keep the halt in place while you investigate. Follow [recovery guidance](troubleshooting.md). |

## The morning handoff

Start with the last eight hours. Adjust the window if you were away longer.

```bash
ratchet progress --since 8
ratchet digest
ratchet escalations
ratchet review list --limit 5
git diff --stat main...ratchet/integration
```

Look for accepted changes and the latest suite result. A worker can be busy while nothing lands. If the suite runs in batches, the newest changes may still be awaiting their first full run.

For the shop, record “Free pickup only at launch” as the owner’s decision. Check the affected task and its acceptance criteria. Changing the title alone won’t change the test. If the proposed work now needs a different check, use the project’s approval process before continuing.

Open [the workspace](workspace.md) to guide or pause the run. When the change looks ready, [review the precise release candidate](operations.md#review-and-ship). Ratchet’s review acknowledgment and a Git merge are separate operations.
