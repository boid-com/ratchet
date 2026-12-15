<img src="packages/web/public/mark.svg" alt="" width="64" height="64">

# Ratchet

**Ratchet keeps long coding projects moving across short agent sessions.** Give it a goal, a Git repository and a way to check the work. A supervisor on your computer hands out tasks, tests the changes and keeps the record that the next worker needs.

On [Ratchet’s first overnight run](vendor/dsh-plugins/ratchet/docs/DESIGN.md#1-principles), the supervisor spent **17 of 38 hours** waiting for a person. Dozens of tasks were ready. One question had stopped the whole project.

Suppose you’re building an online shop. At 1 am an agent asks what to charge for delivery. You’re asleep. Does the basket really have to stay broken until you wake up?

Ratchet holds the delivery task for your answer. The basket fix can go ahead.

## Watch the explainers

| [Simple · The Night Shift](https://boid-com.github.io/ratchet/walkthrough.html) | [Detailed · Inside the supervisor](https://boid-com.github.io/ratchet/detailed.html) |
| --- | --- |
| [![Play Simple, the story of an overnight shift at a stationery shop](docs/assets/watch.webp)](https://boid-com.github.io/ratchet/walkthrough.html) | [![Play Detailed, a real supervisor run with scripted workers](docs/assets/detailed-watch.webp)](https://boid-com.github.io/ratchet/detailed.html) |
| **3:00** · Follow six robot coworkers as they fix the shop while the owner sleeps. See what’s waiting for you in the morning. | **2:43** · Watch a worker rewrite a test and another hard-code an answer. Follow the checks and Git history, then repeat the run yourself. |
| [Transcript](docs/walkthrough.md#transcript) · [MP4](https://boid-com.github.io/ratchet/assets/ratchet.mp4) · [Captions](docs/assets/ratchet.vtt) | [Transcript](docs/detailed.md#transcript) · [MP4](https://boid-com.github.io/ratchet/assets/detailed-ratchet.mp4) · [Captions](docs/assets/detailed-ratchet.vtt) |

[Run the interactive night shift](https://boid-com.github.io/ratchet/) · [Try the demo](#try-it-locally) · [Meet the crew](#who-does-each-job) · [Plan an overnight run](docs/long-runs.md)

## Why does an agent need a supervisor?

You ask an agent to fix the checkout by morning. Six hours later it’s redesigned the logo twice and says every test passed. Add three notebooks to the basket, refresh the page, and two still disappear.

An open-ended prompt leaves plenty of room for busywork. An agent can lose the plan when its context fills up, change the test it’s meant to pass or report a result it never observed. Giving it more time can make that worse.

Ratchet keeps the plan and the evidence outside the conversation. The supervisor is a Node.js program with no model of its own. It runs the checks and records exactly which files passed. A **task** can outlast several workers. Each worker gets one **attempt** and a brief that explains what went wrong last time.

Here’s how a night at the fictional shop might go.

| Time | At the shop | What carries over |
| --- | --- | --- |
| 6 pm | You ask for saved quantities and an accurate subtotal. Payments can wait. | The goal, exclusions and a check for each task. |
| 9 pm | The worker keeps changing how the basket saves. The same failure comes back. | Ratchet ends the attempt and keeps its diff and error log. |
| 10 pm | A coach spots the saved count in the log. It was right all along. | A fresh worker fixes how the basket **loads**. The check now finds three notebooks. |
| 1 am | Delivery needs a decision. Another worker checks the subtotal. | One open question and evidence that three $4 notebooks cost $12. |
| 8 am | You choose free pickup for launch. | A decision for the next brief and a branch you can inspect before merging. |

## Try it locally

Both examples use the real supervisor in a temporary Git repository. Scripts play the agents, so you don’t need a model or an account. Use macOS or Linux with Git 2.40+ and Node.js 22.18+ (we recommend Node 24).

```bash
git clone https://github.com/boid-com/ratchet.git
cd ratchet
npm ci
npm run trace
npm run demo
```

`npm run trace` reproduces the run in **Detailed**. It prints the decisions from five cycles, followed by a Git diff summary, accepted tasks, open questions and a few metrics. Add `-- --keep` to inspect the repository afterward.

`npm run demo` opens a different example in the operator workspace. Visit the address it prints. Try **Edit** next to **Add a checkout button** while the task is waiting. You have about 30 seconds. Change the title, reload the page and open the finished task to read the check output. The script records feedback but can’t act on your note. Ctrl+C removes the demo.

<details>
<summary>Read the terminal example and see which two “done” reports were wrong</summary>

```text
admission  readme      check-passes-on-baseline   the check already passes on the baseline: there is nothing to do, or the check cannot fail
admission  empty       admitted
admission  quantities  admitted
admission  checkout    admitted
tick 1     empty       attempt 1: blocked-report  gate no-change
tick 1     empty       question E0001             task-blocked
tick 2     quantities  attempt 1: gate-fail       protected test/quantities.mjs: restore; gate gate-fail
tick 3     quantities  attempt 2: accepted        gate pass; review verified; integration 287d414 → d9c5926
tick 4     checkout    attempt 1: verify-fail     gate pass; review verify-fail (1 counterexample reproduced)
tick 5     checkout    attempt 2: accepted        gate pass; review verified; integration d9c5926 → 15352f2
```

The `readme` check passed before any work, so Ratchet refused the task. The `empty` task needed the owner to pick a message. It waited while the other two tasks moved ahead.

The first `quantities` worker replaced a protected test with `assert.ok(true)`. Ratchet put the test back. The check failed. On `checkout`, the worker returned the number 4 for every nonempty basket. That fooled the original check. A reviewer's two-item basket caught it.

Two of the four completion reports were wrong. You can see that in `falseDoneRate` for this scripted run. Commit hashes change on each run. [Read the script](tools/trace.ts) or [follow its journal in the film](docs/detailed.md#reproduce-the-run).

</details>

## How a task earns a commit

```mermaid
flowchart TD
    G[Approved goal and decisions] --> A{Does the check fail on the starting code?}
    A -->|Already passes| X[Refuse the task]
    A -->|Yes| Q[Queue the task]
    Q -->|Dependencies ready| W[Worker in a separate checkout]
    W -->|Needs your decision| H[Hold this task]
    H -->|Answer recorded| Q
    W --> C{Supervisor checks the candidate}
    C -->|Fail| F[Save evidence for a retry]
    F -->|Within limits| Q
    C -->|Pass| V{Independent review if enabled}
    V -->|Reproduced failure| F
    V -->|Cleared| I[Advance ratchet/integration]
    I -->|New starting point| Q
    I --> R[You review and merge]
```

A supervisor cycle is called a **tick**. It reads the [ledger and journal](docs/architecture.md), reconciles interrupted attempts and looks for work it can start within your limits. A tick may finish idle or handle several attempts. A foreground loop or [timer](docs/long-runs.md#rehearse-the-schedule) starts the next cycle. If you use a timer, closing the browser leaves the job running.

1. **Admission.** For a bug fix, the supervisor runs the proposed check on the starting code. A useful check fails for the reason you expect. A missing tool tells you little about the bug.
2. **Attempt.** The worker gets a scratch repository with the files of one commit and a brief with the goal, decisions and previous evidence. Monitors can end a stalled or looping process. A coach can read its log before the next attempt.
3. **Checks.** Ratchet enforces file scope, restores or rejects changes to protected tests, then evaluates a clean candidate. Tracked inputs stay read-only. If a command changes them, the gate fails. A passing receipt in `gate.json` names the exact Git tree. [See where checks can write](docs/checks.md#where-checks-can-write).
4. **Verification.** If enabled, a fresh reviewer tries to break the candidate. Ratchet runs the reviewer’s counterexample itself. A reproduced failure can become a hidden check for the retry. The worker learns which requirement it missed.
5. **Integration.** Ratchet advances `ratchet/integration` only with a passing receipt. If another task landed first, Ratchet replays the change, checks the merged paths against the new tip and runs the gate again. Later tasks can build on that accepted work.

You can [trace a task through the source](docs/trace.md) or read the [design specification](vendor/dsh-plugins/ratchet/docs/DESIGN.md).

## Who does each job?

A **role** describes a responsibility. A **runner** tells Ratchet which program to launch. Start with a task you wrote and a worker. A plain initialization leaves the roles unassigned, with automatic planning and independent review off.

![Six robot workers with tools for their jobs](docs/assets/crew.webp)

[Watch the crew in 3D](https://boid-com.github.io/ratchet/assets/crew.mp4) · [Download the models](https://boid-com.github.io/ratchet/assets/crew.glb)

| Role | How it helps at the shop | Where its authority ends |
| --- | --- | --- |
| [Planner](docs/agents.md#planner) | Separates basket recovery from pricing and proposes a check for each task. | The supervisor decides which tasks qualify. |
| [Worker](docs/agents.md#worker) | Fixes the load routine in a separate checkout. | Its completion report can’t approve the change. |
| [Coach](docs/agents.md#coach) | Spots the correct count in the failed worker’s log and suggests checking the reader. | Its advice goes into a brief. Its edits are discarded. |
| [Verifier](docs/agents.md#verifier) | Tries a different basket size to catch a hard-coded answer. | Ratchet must reproduce the failure. |
| [Manager](docs/agents.md#manager) | Adjusts priorities or requests a new plan when the queue runs low. | It can’t waive checks or increase its own budget. |
| [Auditor](docs/agents.md#auditor) | Compares the integrated shop with your goal. The quantities survived a refresh. Did the prices? | A finding needs evidence the supervisor can check. |

### Keep a local model busy

You might run a worker on your own hardware and use a frontier model for planning, coaching or independent review. A worker list such as `"worker": ["local", "frontier"]` lets a task move up to a stronger runner after the configured number of failed attempts. [Assign the runners](docs/agents.md#assign-runners) and [reserve part of the budget](docs/long-runs.md#how-much-can-it-spend) for review.

Suppose a local edit takes six minutes and a separate reviewer needs ten. With pipelining enabled, the worker can start an independent job during review. A job that needs the first fix waits for it to land. [Change the timings and dependencies](https://boid-com.github.io/ratchet/long-runs.html#one-local-worker-and-a-separate-reviewer) to see when that saves time.

<details>
<summary>What if the job is a refactor or a better test?</summary>

The [task profile](docs/checks.md#different-jobs-need-different-proof) determines what the worker has to prove. A builder fixes observable behavior. A refactorer must preserve behavior and pass the suite. A test steward can show that a new test catches a deliberately planted bug. When replacing tests, it must retain their ability to catch known defects.

</details>

<details>
<summary>What can stop the whole run?</summary>

A question can hold one task and its dependents while other work continues. A broken regression baseline can prevent new attempts across the project. An integrity failure can halt it. [Diagnose a quiet run](docs/long-runs.md#when-the-queue-goes-quiet) before raising a limit.

</details>

## When you come back

![Ratchet’s Now screen with a worker, the queue and controls to intervene](docs/assets/operator.png)

Start on **Now** to see what’s running, what finished and what’s next. Use **Guide worker** for a correction to the current job. Depending on the runner, the note may arrive in the next brief. Open **Work** to edit a waiting task, or **Steer** to change the project’s direction.

In **Review**, inspect **Change** for each result. If you batch regression tests, the newest accepted commit may still be waiting for the full suite. Check the version you intend to ship. You decide when to merge and push.

## Run your own project

> [!NOTE]
> Ratchet is in alpha. AI can make mistakes, so review changes before merging.

Follow the [first project guide](docs/first-project.md) in a disposable clone. Set time and spending limits before scheduling a longer run. A scratch checkout keeps edits separate, but commands still have the permissions of the account that runs them. [Review the execution boundary](docs/safety.md#execution-boundary).

| I want to… | Read |
| --- | --- |
| Monitor a job or change its plan | [Workspace](docs/workspace.md) · [Operations and recovery](docs/operations.md) · [Troubleshooting](docs/troubleshooting.md) |
| Connect an agent or build a client | [Agent setup](docs/agents.md) · [CLI reference](docs/cli.md) · [Automation contract](docs/automation.md) |
| Contribute or read the handbook offline | [Development](docs/development.md) · [Agent instructions](AGENTS.md) · `npm run docs:serve` |

[MIT license](LICENSE). Ratchet comes without warranty. The [bundled typefaces](packages/web/public/fonts.txt) have their own licenses. Please [report security concerns privately](SECURITY.md).
