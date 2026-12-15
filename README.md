<p align="center"><img src="docs/assets/mark.svg" alt="" width="64" height="64"></p>

<h1 align="center">Ratchet</h1>

<p align="center"><strong>Give a coding agent a task. Check the result. Decide what ships.</strong></p>

<p align="center"><a href="https://boid-com.github.io/ratchet/">Try the interactive example</a> · <a href="https://boid-com.github.io/ratchet/walkthrough.html">Watch the 58-second tour</a> · <a href="docs/index.md">Read the guide</a></p>

A coding agent says it fixed a bug. How do you know?

Ratchet runs a check that exposes the bug, lets the agent work in a separate copy of your code, then runs the check again. You can watch the work, send a correction, and review the change before deciding whether to merge it into your main branch.

[![Play the walkthrough. Ratchet takes a shopping basket from a failing check to a reviewed fix.](docs/assets/watch.svg)](https://boid-com.github.io/ratchet/walkthrough.html)

[Video file](docs/assets/ratchet.mp4) · [Transcript](docs/walkthrough.md#transcript) · [English captions](docs/assets/ratchet.vtt)

## See it in action

Three notebooks go into a shopping basket. After a refresh, only one is left. Here's how Ratchet handles that job.

```mermaid
flowchart LR
    A["Reproduce the bug<br/>Expected 3, got 1"] --> B["Agent works<br/>in a separate copy"]
    B --> C{"Check again"}
    C -->|"Still wrong"| D["Retry or ask<br/>for guidance"]
    D --> B
    C -->|"3 remain"| E["Review the change"]
```

<details>
<summary><strong>What if the agent says it passed but the check failed?</strong></summary>

The candidate stays out of the integration branch. Open the attempt to see the evidence. Depending on your settings, Ratchet may retry, ask for help or stop that task. If a check cannot run, Ratchet treats the result as inconclusive. [How checks work](docs/checks.md)

</details>

<details>
<summary><strong>What if I change my mind halfway through?</strong></summary>

Open **Guide worker** to add a detail. The runner determines when the worker can receive it. You can also edit the next task before it starts or pause new work. [How to intervene](docs/workspace.md#how-to-intervene)

</details>

<details>
<summary><strong>Does it change my main branch?</strong></summary>

Accepted work collects on `ratchet/integration`. Inspect the diff and decide whether to merge it yourself. Acknowledging a review in Ratchet does not publish your code. [Review and ship](docs/operations.md#review-and-ship)

</details>

## Run the demo

Use macOS or Linux with Git 2.40+ and Node.js 22.18+ (Node 24 recommended). You don't need an AI account, a model download, or an existing project.

```bash
git clone https://github.com/boid-com/ratchet.git
cd ratchet
npm ci
npm run demo
```

Open the local address printed in your terminal. The demo creates a temporary Git repository and runs a **scripted worker** through the real supervisor. The tests and commits are real. The script cannot interpret your feedback like a model would.

Try changing the title of **Add a checkout button** under **Up next**. Then open the task to see the change. Press Ctrl+C to close and delete the example.

## One place to follow the work

![The Basket workspace shows the running task, its elapsed time, the latest result, and the next editable task.](docs/assets/operator.png)

| Your question | Where to look |
| --- | --- |
| What is happening right now? | **Now** shows the active task and the latest step. |
| What did the worker change? | Go to **Review** → **open the task** → **Change** for the diff. |
| What's next? | **Work** shows the queue, dependencies and priorities. |
| How do I change direction? | **Guide worker** adds a note to one task. **Steer** changes the broader goal. |

## Bring your own project

Start with a disposable clone and a small task. Ratchet supports command-line workers, Claude Code and DeepSeek Harness. A real runner requires its own installation and credentials, and may incur costs.

| Start here | Go deeper |
| --- | --- |
| [First project](docs/first-project.md) | [Agent integration](docs/agents.md) |
| [Operator guide](docs/workspace.md) | [Command reference](docs/cli.md) |
| [Pause and recovery](docs/operations.md) | [Architecture](docs/architecture.md) |
| [Troubleshooting](docs/troubleshooting.md) | [Automation for agents](docs/automation.md) |

Contributors can follow the [development guide](docs/development.md). Coding agents should start with [AGENTS.md](AGENTS.md). To read the handbook offline, run `npm run docs:serve`.

> [!WARNING]
> **Alpha software.** Agents and project checks can execute commands with your permissions. Use a restricted account, keep backups, and review every change. Start with `--authorization human` for human approvals. A bare `init` grants project authorization. [Read the safety guide](docs/safety.md) before connecting real code or credentials.

## License

[MIT](LICENSE). Provided as is, without warranty. The authors and copyright holders disclaim liability as described in the license. Please [report security concerns privately](SECURITY.md).
