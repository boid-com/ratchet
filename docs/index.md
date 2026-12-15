# Meet Ratchet

Ratchet gives a coding agent a task, checks the result in a separate copy of your repository, and shows you what changed. You decide what goes into your main branch.

## See a check fail, then pass

A shopper puts three notebooks in a basket and refreshes the page. The basket now shows one. The task is easy to describe, and the test is precise. After a refresh, the quantity must still be three.

[Watch the 58-second walkthrough](walkthrough.md) or try the local example below. The demo uses scripted workers, real Git commits and executable checks. You need no account or API key.

## Try it locally

Use macOS or Linux with Git 2.40 or newer and Node.js 22.18 or newer. We recommend Node 24 and npm 11.

```bash
git clone https://github.com/boid-com/ratchet.git
cd ratchet
npm ci
npm run demo
```

Open the local address printed in your terminal. The port changes between runs. Keep the terminal open. The demo uses a temporary checkout and a separate local database.

1. Find **Show an empty basket** under recent results. Its check has already passed.
2. Watch **Keep quantities on refresh**. While it runs, open **Guide worker** and ask the worker to cover a negative count.
3. Find **Add a checkout button** under **Up next**. Open **Edit** before it starts. Try changing the title.
4. Open **Review** and inspect what changed. The scripted worker records messages but cannot reason about them.

If the jobs finish before you try an action, stop the demo with Ctrl+C and run it again. It cleans up when stopped and closes automatically after 30 minutes. Save anything you want to keep outside the demo.

## Before using your own code

Ratchet is **alpha software**. Start with a disposable clone of a trusted repository. Agents and checks can execute commands with your account's permissions. A Git checkout separates changes, but it does not isolate your computer.

- [First project](first-project.md) takes you from a clean branch to a reviewable change.
- [Operator workspace](workspace.md) explains activity, edits, feedback and decisions.
- [Safety and limits](safety.md) covers execution, credentials and network exposure.
- [Agent integration](agents.md) describes the worker interface and permission choices.
- [Automation](automation.md) is the shortest route for another coding agent or script.

## Read offline

After installing dependencies, run the following command from the Ratchet checkout.

```bash
npm run docs:serve
```

This builds the handbook and serves it on a free loopback port. To host the static site yourself, run `npm run docs:build` and copy the contents of `dist/docs/` to a static web server. The handbook does not need a Ratchet service or a database.
