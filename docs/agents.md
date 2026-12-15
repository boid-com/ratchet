# Choosing agents

Which part of the job calls for your best model? It might be figuring out why the last four attempts failed. You can pay for that diagnosis once and hand the next edit back to a cheaper worker.

Ratchet calls the responsibility a **role**. A **runner** is a named configuration for launching an agent or script. Several roles can use the same runner. You choose the assignments and the order of worker retries.

![The planner carries a drawing, the worker a wrench and the coach a headset. The verifier has one large lens, the manager a radio and the auditor a checklist.](assets/crew.webp)

[See the models turn](assets/crew.mp4) or [download the six robots as a GLB file](assets/crew.glb).

## Six jobs on one project

Take a small online shop, the example [the film](walkthrough.md) and the demo use. Here’s what each role contributes and what authority it has.

### Planner

“Get checkout ready” leaves room for a surprising amount of unrelated work. The planner turns the goal into proposals small enough for one attempt. The basket ticket might cover loading saved items, limit edits to the basket module and provide a check that reloads three notebooks.

Pick an agent that can read the repository and write a failing reproduction. The supervisor evaluates the contract. Approval policy determines whether you also need to review the proposal. You can write the tasks yourself.

### Worker

A worker reads a brief, edits a separate checkout and may leave a report. It gets a scope and a budget. Ratchet collects the changes, checks protected paths and runs commands against the candidate. The worker can’t certify its own fix.

A fast model that follows narrow instructions may be a good first choice. Give it a realistic exercise and inspect the patch before entrusting it with a queue. For differences between building features and maintaining code or tests, see [task profiles](checks.md#different-jobs-need-different-proof).

### Coach

A worker changes the save routine repeatedly, yet reloading still loses two notebooks. A fresh coach reads the evidence and notices the saved data already contains the right count. Its advice for the next attempt is to look at the load path.

The coach can recommend an approach and whether to start fresh or build on previous work. It doesn’t land a patch. Try a stronger reasoning model here if your workers keep repeating a plausible mistake.

### Verifier

A verifier challenges one candidate without seeing the worker’s transcript. “What happens with a pen and a notebook in the same basket?” can become an executable counterexample. Ratchet runs the proposed probe itself. A reviewer’s suspicion alone doesn’t prove a defect.

Choose a model that can design and run adversarial examples within your project’s scope. Use a different model from the worker. Test it on the [canary](#check-the-reviewer) before depending on its judgment.

### Manager

The manager looks at the run over time. It can see tasks waiting for decisions, repeated failures, the integration revision and available mission evidence. If the queue is drying up it can request a new plan. If subtotal work would unblock several other tasks it can propose a priority change.

The manager runs at safe boundaries when due. With the default interval for a configured manager, that’s roughly hourly. A long attempt can delay it. Ratchet validates a limited set of actions. The manager can’t waive checks, approve a candidate, expand its budget or choose your delivery policy. See [manager responsibilities](../vendor/dsh-plugins/ratchet/docs/AUTONOMY.md).

### Auditor

An auditor compares the integrated product to the goal. The basket task passed, and a subtotal test passed on a newly created order. Did either one check the **price after a reload**? That gap matters to a customer and might be invisible in the task count.

Choose a model that can reason across features and turn an observation into a reproducible finding. An audit can prompt new work or an operator question. The original goal remains yours.

## Assign runners

Suppose you’ve defined four runners. The following excerpt illustrates how you might use them. Runner names are local aliases. Ratchet doesn’t benchmark models or infer which will work best on your code.

```json
{
  "roles": {
    "worker": ["local", "specialist"],
    "planner": "specialist",
    "coach": "specialist",
    "verifier": "reviewer",
    "manager": "lead",
    "auditor": "reviewer"
  }
}
```

- **local** handles the first attempts. The ordered worker array is a retry ladder. A task can move up a tier under the retry policy. The two entries don’t put two workers on every task.
- **specialist** could be a frontier model you call for planning and coaching. Here it can also take a difficult retry. Leave it out of the worker array if you want to keep all coding attempts local.
- **reviewer** runs a fresh review. Make its model independent of both worker tiers. A different alias can still start the same underlying model.
- **lead** must be a runner marked `frontier: true`. Set its budget deliberately. Even a manager review that requests no changes consumes a call.

A plain `init` leaves the worker list empty, the other role slots unset, automatic planning off and verification off. Assigning a runner and enabling a policy are distinct steps. Configure only the roles you can afford to exercise. Check the effective configuration before scheduling a long run.

```bash
ratchet config show roles
ratchet config show attempts
ratchet config show plan
ratchet config show verification
ratchet config show manager
ratchet config show budget
```

See [the configuration source](../vendor/dsh-plugins/ratchet/src/config.mjs), [worker retry decisions](../vendor/dsh-plugins/ratchet/src/task-outcomes.mjs) and [reviewer selection](../vendor/dsh-plugins/ratchet/src/review-selection.mjs).

## When two names share a machine

Say you have one GPU and two local runner aliases for the same model server. Calling them `quick` and `careful` doesn’t give you two GPUs. Start with one worker slot. If you add more slots, a shared `capacityKey` lets the supervisor account for worker aliases drawing on the same capacity. Across projects, check the host execution pool too.

A provider fallback deals with an unavailable runner. A retry tier changes who gets the next attempt after a task fails. Neither setting automatically chooses the cheapest capable model for you.

If your machine spends most of the night waiting for a remote reviewer, [compare the timelines](long-runs.md#one-local-worker-and-a-separate-reviewer) before adding another GPU.

## Pick a runner

| Preset | When to use it | What you supply |
| --- | --- | --- |
| `command` | A local script or another coding CLI | An executable and argument array, prompt delivery and output format |
| `claude` | A separately installed and authenticated Claude Code CLI | Model, permissions and usage limits |
| `dsh` | DeepSeek Harness | Profile, model policy, worker overlay and any approved plugins |

The demo uses a script. Ratchet doesn’t include a model subscription or credentials.

## Define a command runner

In the managed checkout, use the [shell function](first-project.md#choose-a-checkout) from the first-project guide. Replace the path with the executable you intend to run. This example sends the prompt on standard input and reads plain text.

```bash
ratchet config set runners.local '{"preset":"command","argv":["/absolute/path/to/my-worker"],"format":"text"}'
ratchet config set roles.worker '["local"]'
ratchet config set limits.attemptSeconds 600
ratchet config show runners.local
ratchet doctor
```

Pass `{cwd}`, `{promptFile}` or `{outDir}` in the argument array when the program needs paths. A file-based runner can use `"stdin": "none"`. Plain text exposes fewer tool events than structured output, so some forms of monitoring have less information.

Keep credentials in a restricted runtime environment. Review what the worker can reach outside its checkout. [Safety and limits](safety.md) explains why a Git worktree alone won’t contain a process.

## Worker contract

Edit the files in the supplied working directory. Use `RATCHET_ROLE`, `RATCHET_TASK_ID` and `RATCHET_ATTEMPT` to identify the assignment. If the runner receives `RATCHET_REPORT_FILE`, it can write a JSON report there. A useful blocker identifies the missing decision and what would resolve it.

```json
{
  "status": "blocked",
  "summary": "The shop has no delivery fee policy.",
  "blocker": "I cannot calculate the total due for delivery.",
  "request": "Should launch orders support delivery or only local pickup?",
  "resumeCondition": "The owner records a fulfillment policy."
}
```

Leave candidate assembly to Ratchet. Don’t edit supervisor records, write another role’s verdict or push a branch.

## DeepSeek Harness

Use the profile that will run the worker. Generate the overlay with the same Ratchet release as the supervisor.

```bash
ratchet dsh setup --from-profile desktop
ratchet config set roles.worker '["local"]'
ratchet config show runners.local
ratchet doctor
```

Setup writes plugin paths and follows the selected profile’s model. Set `runners.local.followModel` to JSON `null` after setup to pin the model in the generated overlay. Check it after upgrades. Use `--with-plugin` only for additional plugins you trust. Some installations need an explicit executable path.

## Check the reviewer

A verifier canary is a real invocation and may incur charges. After configuring the verifier, run `ratchet canary` and inspect the result for the runner that will actually review the work. Review the verification mode and canary requirements separately. A passing exercise alone doesn’t enable independent review.

Ratchet looks for a structured result such as `verdict.json` in the role’s output directory. It can also read a final fenced JSON block. Missing or invalid output can’t count as a pass. See [Checks and evidence](checks.md) and [Automation](automation.md) for the response to an inconclusive result.
