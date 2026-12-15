# What happens when you go home?

Ratchet is a local supervisor for long-running coding projects. Suppose you leave it a checkout to finish by morning. It’s 1 am when a worker asks what to charge for delivery. You won’t see the question for seven hours. What could still get done?

## A night at the shop

Three $4 notebooks should still be in the basket after a reload, and the subtotal should be $12. Delivery needs your decision. The other jobs can proceed while you sleep.

A worker gets stuck changing the save button. The error log gives the next worker a clue. The saved count is correct, but the shop reads it back as one. After Ratchet checks the fix, the next job can build on it. By morning you can inspect two changes and decide what to do about delivery.

Watch [Simple · The Night Shift](walkthrough.md) (3:00) for the shop story or [Detailed · Inside the supervisor](detailed.md) (2:43) for the actual checks and journal. See [Running a project overnight](long-runs.md) for setup.

## Why the supervisor matters

Ask a model to “keep going” and it can spend hours on unrelated cleanup. It might tell you it ran a test you can’t find. Ratchet keeps the goal, task limits and check results outside the conversation. That gives each new worker a starting point and gives you a way to challenge its report.

You choose the model for each job. A worker on your own hardware might fix the basket. A separate verifier might try buying two different items. [See what each role does](agents.md) or [try overlapping work and review](long-runs.md#one-local-worker-and-a-separate-reviewer). Ratchet applies the rules you configured, so a missing or weak check can still let a mistake through.

## Try it locally

The local demo uses a real temporary Git repository and a scripted worker. You don’t need an account or a model. Use macOS or Linux with Git 2.40 or newer and Node.js 22.18 or newer. We recommend Node 24 and npm 11.

```bash
git clone https://github.com/boid-com/ratchet.git
cd ratchet
npm ci
npm run demo
```

Keep the terminal open and visit the local address it prints. The port changes between runs.

For the same supervisor without a browser, `npm run trace` prints one run in about 20 seconds: a refused task, a rewritten test put back, a hard-coded answer caught by a reviewer and one question that holds one task. [The film](walkthrough.md) follows that run.

1. Start with **Up next**. Click **Edit** beside **Add a checkout button** and change its title. You have about 30 seconds before the job starts.
2. Reload the page. Find the title you just saved and the completed **Show an empty basket** check.
3. On an active task, choose **Guide worker**. The script records your note but can’t reason about it.
4. In **Review**, open a result, follow **open the task**, then choose **Change** to inspect the diff.

The demo deletes its temporary data when you press Ctrl+C or after 30 minutes. Run it again if you miss the editing window.

## Before using your own code

Ratchet is **alpha software**. Agents and checks can run commands with your account’s permissions. Use a disposable clone and read [Safety and limits](safety.md). A fresh initialization delegates routine decisions unless you choose human authorization.

Begin with [one attended cycle](first-project.md). Learn how to [pause and recover](operations.md) before installing a timer. If you’re connecting another tool, follow [the automation guide](automation.md).

## Read offline

After installing dependencies, run `npm run docs:serve` in the Ratchet checkout. To publish your own copy, run `npm run docs:build` and serve the files in `dist/docs/`. The handbook needs neither a running project nor a database.
