<img src="packages/web/public/mark.svg" alt="" width="64" height="64">

# Ratchet

Ratchet supervises coding agents that work on a Git repository while nobody is watching. Agents write the code. Ratchet decides what is kept: a change lands only after checks the agent cannot edit have passed on a clean checkout of that exact commit.

The supervisor is plain Node with no model in it and no npm dependencies. It runs on your machine, starts the agents you already use (Claude Code, a local model behind any CLI, a script) and never writes to your branches.

[![Play Ratchet in three minutes: the problem, the supervisor and one real run.](docs/assets/watch.webp)](https://boid-com.github.io/ratchet/walkthrough.html)

[Watch the film](https://boid-com.github.io/ratchet/walkthrough.html) · [Transcript](docs/walkthrough.md#transcript) · [Handbook](https://boid-com.github.io/ratchet/) · [MP4](https://boid-com.github.io/ratchet/assets/ratchet.mp4) · [Captions](docs/assets/ratchet.vtt)

## Why a longer session is not enough

Leave one agent session running overnight and it fails in three predictable ways.

**It grades its own work.** “All tests pass” comes from the process that wrote the code and ran the tests. Nothing stops it from weakening a test, hard-coding the value a test expects, or reporting a run that never happened.

**Its plan lives in the context window.** The constraints, the decisions and the list of things already tried are held in a conversation. When the session ends, compacts or crashes, they go with it.

**One question stops everything.** An agent that needs a decision waits for it. On [Ratchet’s first overnight run](vendor/dsh-plugins/ratchet/docs/DESIGN.md#1-principles) the supervisor stood still for **17 of 38 hours** waiting for a person, with dozens of tasks ready.

That run exposed a fourth cost. The local model was generating for at most [34% of the time](vendor/dsh-plugins/ratchet/docs/DESIGN.md#64-pipeline-keeping-the-local-model-busy), because it sat idle through every review, and each review took 14 to 23 minutes.

## What Ratchet does instead

It takes those jobs away from the agent and gives them to a supervisor that is ordinary code.

| In one long session | With Ratchet |
| --- | --- |
| The agent says it is done. | The supervisor builds the commit itself, puts back any protected file the agent changed and runs the task’s check and your regression suite on a clean checkout. A result is `pass`, `fail` or `undetermined`. A timeout or a crash is `undetermined`, which never counts as a pass. |
| The plan is in the conversation. | The goal, your decisions, the tasks, every attempt and its evidence are files under `.ratchet/`, written only by the supervisor. An agent is a short process that gets a brief and exits. A crash costs at most the attempt that was running. |
| A question stops the run. | A question holds the one task it is about. Everything else keeps going, and your answer goes into the next brief. |
| The expensive model does everything, or the cheap one waits. | Workers climb a retry ladder you define, cheapest first. You can keep a frontier model for review, coaching and the retries that failed below. With pipelining on, the worker starts the next task while a review runs. |
| You find out in the morning what happened. | Accepted work collects on `ratchet/integration`, one commit per task, each with a receipt bound to its tree hash. You read the diff and merge. |

## One task, from admission to the branch

```mermaid
flowchart TD
    T[Task: goal, acceptance, check command] --> A{Does the check fail<br>on the current code?}
    A -->|No| X[Refused]
    A -->|Yes| W[Worker: a brief and a scratch repository]
    W --> G{Done gate<br>run by the supervisor}
    G -->|fail or undetermined| F[Output goes into the next brief]
    F --> W
    G -->|pass| V{Reviewer, if configured}
    V -->|counterexample reproduced| F
    V -->|verified| I[ratchet/integration advances]
    I -->|next task starts here| T
    I --> H[You review and merge]
    W -->|needs a decision| Q[One question, one task held]
    Q -->|your answer| W
```

1. **Admission.** A task is a goal, acceptance statements and a check, and the check is a command. Before any agent sees the task, Ratchet runs the check on the current code. It has to fail. A check that already passes is refused, because it could not tell a fix from no change.
2. **Attempt.** The worker gets a brief and a scratch repository: the files of one commit, with no history and no remotes. The brief carries the goal, your decisions, the task, the failing output and what went wrong last time. Monitors end a run that loops, stalls, goes silent or runs out of time.
3. **Done gate.** When the worker exits, no gate reads its report. The supervisor stages the files into a commit, restores protected paths, rejects changes outside the task’s scope, checks the commit out clean and runs the check, then the regression suite against a baseline. It writes the result as a receipt, `gate.json`, valid for that tree and no other.
4. **Review**, if you configure a reviewer. A second model with a fresh context, which never sees the worker’s transcript, tries to break the candidate. Its opinion is not enough. It has to return a command that fails, and Ratchet runs that command itself. A reproduced counterexample becomes a held-out check for later attempts. The worker is told which acceptance statement it broke, not how it was tested.
5. **Integration.** `ratchet/integration` moves to the candidate by compare-and-swap, and only to a commit with a passing receipt. If other work landed meanwhile, the change is replayed onto the new tip and gated again. The next task starts from there. That one-way movement is where the name comes from.
6. **Failure.** A failed attempt leaves its diff and the gate’s output for the next brief. A coach, if you configure one, reads them first and says what went wrong. After a set number of failures the task moves up the ladder, or stops with a question for you while other tasks continue.

[Trace a task through the source](docs/trace.md) or read [what a passing result does and does not establish](docs/checks.md).

### The same thing, as output

`npm run trace` runs the real supervisor on a temporary shop, with scripted workers that misbehave in four ways. It needs no model and no account, and it is the run the film shows. Every line below is printed from the supervisor’s journal.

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

- **`readme`** had a check that passed before any work, so it never reached a worker.
- **`empty`** needed an answer only the owner has. It waited, and the two tasks after it were accepted.
- **`quantities`**, attempt 1: the worker replaced the test with `assert.ok(true)` and reported “I think this is done.” The test was put back and the check failed.
- **`checkout`**, attempt 1: the worker hard-coded the value the check expects, so the check passed. The reviewer’s probe did not: `expected Checkout (2); observed Checkout (4)`.

Of the four “done” reports in this run, two were wrong. `ratchet metrics` keeps that number as `falseDoneRate`. The commit hashes differ on every run.

## Try it

Use macOS or Linux, Git 2.40+ and Node.js 22.18+ (we recommend Node 24).

```bash
git clone https://github.com/boid-com/ratchet.git
cd ratchet
npm ci
npm run trace   # the run above, in about 20 seconds
npm run demo    # the same supervisor behind the operator workspace
```

`npm run demo` prints a local address. Open it and try **Edit** next to **Add a checkout button** while that task is still waiting; you have about 30 seconds. Then open the finished task and read its check output. Ctrl+C removes the example. Both commands use a temporary Git repository and a scripted worker.

![The Now screen: the current worker, the queue, a finished task and the controls to guide or pause the run.](docs/assets/operator.png)

The [operator workspace](docs/workspace.md) reads the same records and sends your instructions back through the CLI. **Now** shows what is running. **Guide worker** sends a note to the current job, **Work** edits a task that has not started, and **Review** shows each accepted change with its diff.

## Who does each job

A **role** is a responsibility. A **runner** is how Ratchet starts the program that takes it on. A worker is enough to start. A plain `ratchet init` leaves every role unassigned, with review and automatic planning off, until you configure them.

![Six robots, one per role, each carrying the tools of its trade.](docs/assets/crew.webp)

| Role | What it does | What it cannot do |
| --- | --- | --- |
| [Worker](docs/agents.md#worker) | Edits one task’s files in a scratch repository. | Decide that its own change is accepted. |
| [Planner](docs/agents.md#planner) | Turns the goal into small tasks, each with a check that fails today. | Admit a task whose check already passes. |
| [Verifier](docs/agents.md#verifier) | Tries to break a candidate from a fresh context. | Send a change back on opinion: its counterexample has to reproduce. |
| [Coach](docs/agents.md#coach) | Reads a failed attempt and advises the retry. | Write code. What it changes is discarded. |
| [Auditor](docs/agents.md#auditor) | Compares the integrated project with the goal. | Make a finding count without a command that demonstrates it. |
| [Manager](docs/agents.md#manager) | Reorders the queue or asks for a new plan. | Waive a check, approve a candidate or raise its own budget. |

One model can fill several roles, and the worker list is a ladder: `"worker": ["local", "frontier"]` sends first attempts to your own hardware and only failed tasks upward. [Assign runners](docs/agents.md#assign-runners), then [reserve part of the daily frontier budget](docs/long-runs.md#how-much-can-it-spend) so retries cannot spend the calls you need for review. To keep a local model busy during a slow review, turn on [pipelining](docs/long-runs.md#one-local-worker-and-a-separate-reviewer).

## What it does not do

- **It is only as good as your checks.** A weak check lets a wrong change through, and a reviewer can miss things. Read the diff before you merge.
- **It is not a sandbox.** A scratch repository keeps edits away from your branches. It does not stop a process from reading or reaching what your account can. [Run untrusted work in a restricted environment](docs/safety.md#execution-boundary).
- **It does not merge or push.** Accepted work waits on `ratchet/integration` until you take it.
- **It is alpha.** Use a disposable clone, set time and spending limits, and learn how to [pause and recover](docs/operations.md) before installing a timer.

## Use it on your project

Follow the [first project guide](docs/first-project.md) to watch one task go through, then [plan a longer run](docs/long-runs.md).

- **Operating Ratchet** · [Schedule and recover](docs/operations.md), [configure agents](docs/agents.md), [troubleshoot a run](docs/troubleshooting.md).
- **Building an integration** · [Architecture](docs/architecture.md), [CLI reference](docs/cli.md), [automate the supervisor](docs/automation.md), and the [design specification](vendor/dsh-plugins/ratchet/docs/DESIGN.md) the tests are written from.
- **Contributing** · [Development guide](docs/development.md) and [instructions for coding agents](AGENTS.md). To read the handbook offline, run `npm run docs:serve`.

[MIT license](LICENSE). The [bundled typefaces](packages/web/public/fonts.txt) have their own open font licenses. Ratchet is provided as is, without warranty. Please [report security concerns privately](SECURITY.md).
