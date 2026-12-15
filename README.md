<img src="packages/web/public/mark.svg" alt="" width="64" height="64">

# Ratchet

Ratchet runs **long coding projects across many short agent sessions**. Give it a goal, a Git repository and a way to check the work. Its local supervisor keeps track of the project while agents come and go.

On [Ratchet’s first overnight run](vendor/dsh-plugins/ratchet/docs/DESIGN.md#1-principles), the supervisor spent **17 of 38 hours** waiting for a person. Dozens of tasks were ready. One unanswered question had brought the whole thing to a standstill.

That experience shaped a simple rule. If the agent needs you to set a delivery fee, let delivery wait. It can still fix the shopping basket.

[![Play The Night Shift, a three-minute film about one shop, six agent roles and a question that can wait until morning.](docs/assets/watch.webp)](https://boid-com.github.io/ratchet/walkthrough.html)

[Run the interactive night shift](https://boid-com.github.io/ratchet/) · [Read the handbook](https://boid-com.github.io/ratchet/long-runs.html) · [Transcript](docs/walkthrough.md#transcript) · [MP4](https://boid-com.github.io/ratchet/assets/ratchet.mp4) · [Captions](docs/assets/ratchet.vtt)

## What can go wrong overnight?

Imagine asking an agent to get your shop ready for checkout by morning. You come back to two new versions of the logo and a confident report that the tests passed. You put three notebooks in the basket, refresh the page and find one.

A longer session gives an agent more time to drift into busywork. It can also hallucinate a test result. Ratchet keeps the approved plan and the evidence outside the conversation. You can ask **which command ran, on which version, and what happened**.

Here’s how the same night could go with Ratchet. The shop is fictional. The controls and checks are real.

| Time | What happens at the shop | What Ratchet records |
| --- | --- | --- |
| 6 pm | You want saved quantities and a correct subtotal. Payments can wait. | An approved goal, exclusions and small tasks with checks. |
| 9 pm | The worker keeps editing the save routine. The same error comes back. | A stopped attempt, its diff and the error log. |
| 10 pm | A coach notices that the saved count was right all along. A fresh worker fixes the code that **loads** it. | A new attempt on the same task. The check now finds all three notebooks. |
| 1 am | The delivery fee needs your decision. The subtotal job goes ahead. | One open question. Separate evidence that three $4 notebooks add up to $12. |
| 8 am | You choose free pickup for launch and review the changes. | A decision for future work and a branch you can inspect before merging. |

## Try it on your computer

The demo uses a temporary Git repository. A script plays the worker, so you can try the real supervisor and workspace without a model or an account. Use macOS or Linux, Git 2.40+ and Node.js 22.18+ (we recommend Node 24).

```bash
git clone https://github.com/boid-com/ratchet.git
cd ratchet
npm ci
npm run demo
```

Open the address in the terminal. Try **Edit** next to **Add a checkout button** first, while it’s still waiting. You have about 30 seconds. Change the title, save it and reload. Then open the completed task and read its check output. The demo records feedback, but the script can’t interpret your note. Ctrl+C removes the example.

## How the project survives a handoff

A **task** can last longer than any one worker. Each try is an **attempt**. An agent can exit halfway through the night without taking the plan, previous failures or accepted code with it.

```mermaid
flowchart TD
    A[Approved goal and decisions] --> Q[Tasks and dependencies]
    Q --> S{What can run now?}
    S -->|Ready| W[Worker in a separate checkout]
    S -->|Needs a decision| H[Hold that task]
    H -->|Answer recorded| Q
    W --> C{Required checks}
    C -->|Pass| I[Integration branch]
    C -->|Fail or inconclusive| L[Record the evidence]
    L -->|Retry if allowed| Q
    I -->|New starting point| Q
    I --> R[Human release review]
```

The **supervisor** is ordinary code. Each time it runs a cycle, called a *tick*, it reads the project records, reconciles interrupted work and checks what can run. A tick may handle several attempts or finish idle. The foreground loop or a timer starts subsequent cycles. Closing the browser leaves a separately scheduled run alone.

A worker edits its own checkout. Ratchet checks the scope, protects the tests and evaluates the proposed change on a clean copy. A passing receipt identifies the exact code that passed. Accepted work collects on `ratchet/integration`, where later tasks can build on it. That’s the ratchet in the name.

The [task ledger and journal](docs/architecture.md) preserve what happened. The [operator workspace](docs/workspace.md) reads those records and sends your instructions back to the supervisor. You can leave the chat behind.

## Who does each job?

A **role** describes a responsibility. A **runner** tells Ratchet how to launch the program taking it on. You might use a local model for routine edits, keep a stronger model in reserve for retries and choose a different model to review the result. You configure those assignments. You don’t need six separate models.

![The six agent roles in the film, each carrying the tools of its trade.](docs/assets/crew.webp)

[See the crew in 3D](https://boid-com.github.io/ratchet/assets/crew.mp4) · [Download the models](https://boid-com.github.io/ratchet/assets/crew.glb)

| Role | A useful contribution on this project |
| --- | --- |
| [Planner](docs/agents.md#planner) | Separates restoring a saved basket from deciding delivery fees. Writes a check for each proposed change. |
| [Worker](docs/agents.md#worker) | Edits the basket code within the ticket’s scope and attempt budget. |
| [Coach](docs/agents.md#coach) | Reads the failed attempt and suggests checking the load path before another worker spends an hour on save. |
| [Verifier](docs/agents.md#verifier) | Tries a pen and a notebook together. Ratchet reruns the proposed counterexample before relying on it. |
| [Manager](docs/agents.md#manager) | Notices the ready queue thinning, asks for a new plan or adjusts a priority within the powers you allowed. |
| [Auditor](docs/agents.md#auditor) | Goes back to the goal. Three items survived a refresh, but did their **price** survive too? |

Start with a worker and a task you wrote. [Add the other roles](docs/agents.md#assign-runners) when their work is worth the cost. A plain initialization leaves independent verification and automatic planning off.

<details>
<summary>What if the job is a refactor or a better test?</summary>

A worker’s [task profile](docs/checks.md#different-jobs-need-different-proof) changes what it must prove. A builder fixes observable behavior. A refactorer can remove duplicated code, but the suite must still pass. A test steward has to show that a test detects a deliberate defect. A larger test count alone tells you little.

</details>

<details>
<summary>What makes the whole run stop?</summary>

A task can exhaust its retries without blocking unrelated work. A broken regression baseline can prevent new attempts across the project. An integrity failure can halt it. With no eligible work, the supervisor can sit idle. [Diagnose a quiet run](docs/long-runs.md#when-the-queue-goes-quiet) before increasing a limit.

</details>

## Put your local rig to work during review

Suppose a local coding model finishes the basket fix in six minutes. A separate reviewer needs ten minutes to check it. Does your workstation really have to wait?

With [pipelining](https://boid-com.github.io/ratchet/long-runs.html#one-local-worker-and-a-separate-reviewer) enabled, the local worker slot can take the subtotal job while the first change is under review. One model on your hardware can do both coding jobs, one at a time. If the second job needs the first fix, it waits for that fix to land.

A practical starting point is to use your own hardware for most edits and call a frontier model for planning or coaching. You choose the [worker tiers and review model](docs/agents.md#assign-runners). You can also [reserve part of the daily budget](docs/long-runs.md#how-much-can-it-spend) so retries don’t spend the last call you needed to review a change.

## Pick up where you left off

![Ratchet’s Now screen showing the current worker, the queue, a finished job and controls to intervene.](docs/assets/operator.png)

Start on **Now**. **Guide worker** sends a note about the current job. Depending on the runner, it may arrive in the next brief. To change a waiting task, open **Work**. Use **Steer** for a project-wide instruction.

In **Review**, open a result and inspect **Change**. If you batch the regression suite, some accepted work may still be waiting for the full test run. Check the exact version you intend to ship. Ratchet leaves the merge into your main branch to you.

## Run your own project

> [!NOTE]
> Ratchet is in alpha. AI can make mistakes, so review changes before you merge them.

Follow the [first project guide](docs/first-project.md) to watch one task run. Then [plan a longer run](docs/long-runs.md). The handbook covers [permissions and limits](docs/safety.md).

- **Operating Ratchet** · [Schedule and recover](docs/operations.md), [configure agents](docs/agents.md) or [troubleshoot a run](docs/troubleshooting.md).
- **Building an integration** · [Trace a task](docs/trace.md), [read the CLI reference](docs/cli.md) or [automate the supervisor](docs/automation.md).
- **Contributing** · [Development guide](docs/development.md) and [instructions for coding agents](AGENTS.md). To read the handbook offline, run `npm run docs:serve`.

[MIT license](LICENSE). The [bundled typefaces](packages/web/public/fonts.txt) have their own open font licenses. Ratchet is provided as is, without warranty. The license describes the limits of liability. Please [report security concerns privately](SECURITY.md).
