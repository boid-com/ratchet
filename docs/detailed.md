# Detailed · Inside the supervisor

Watch Ratchet reject a task, restore a test that a worker rewrote and catch a hard-coded answer. You can repeat all five cycles on your computer with `npm run trace`.

[Watch Simple](walkthrough.md) for the overnight story. You can also [download Detailed](assets/detailed-ratchet.mp4) · [English captions](assets/detailed-ratchet.vtt) · [Run it yourself](index.md#try-it-locally)

The film runs 2 minutes 43 seconds and uses an AI-generated voice. From 0:35 to 2:30, anything in a terminal or marked “real supervisor output” was produced by the supervisor on a temporary repository, with a script standing in for the model. The figures quoted at 1:46 and 2:08 (17 of 38 hours waiting, a local model generating at most 34% of the time) come from Ratchet’s first overnight run, recorded in the [design specification](../vendor/dsh-plugins/ratchet/docs/DESIGN.md#1-principles).

## What to look for

**0:35** The `quantities` task is admitted because its check fails on the current code. The `readme` task is refused: its check passed before any work was done. [Start with a reproduction](checks.md#start-with-a-reproduction) explains what that rule keeps out.

**0:51** The first worker rewrites a protected test and reports success. The done gate never reads the report. It puts the test back, then runs the check on a clean checkout. [Check the candidate](checks.md#check-the-candidate) covers protected paths and scope.

**1:12** A receipt names the tree it is valid for, and the integration branch moves only after it. [What is authoritative?](architecture.md#what-is-authoritative) lists the records behind that.

**1:26** The second task passes its check with a hard-coded answer. The reviewer’s probe fails when the supervisor runs it, and becomes a check the worker never sees. [Verifier](agents.md#verifier) and [the canary](agents.md#check-the-reviewer) describe the reviewer’s limits.

**1:46** One task waits for the owner while two others are accepted. Then the retry ladder, and a worker that starts the next task during a review. Try the numbers in [One local worker and a separate reviewer](long-runs.md#one-local-worker-and-a-separate-reviewer).

**2:13** The records on disk and the three commands to run in the morning. [The morning handoff](long-runs.md#the-morning-handoff) has the full list.

## Reproduce the run

In the Ratchet checkout, after `npm ci`:

```bash
npm run trace
```

It builds the same temporary shop, runs the supervisor for five cycles and prints one line per decision from its journal, followed by `git diff --stat`, `ratchet review list`, `ratchet escalations` and three lines of `ratchet metrics`. `npm run trace -- --keep` leaves the repository in place so you can read `.ratchet/` yourself. Commit hashes and times differ on every run. The scripted behaviours are in [the trace tool](../tools/trace.ts).

## Transcript

**00:00 Three things go wrong**

Leave a coding agent alone overnight and three things go wrong. It says the tests pass, but it ran them itself, and it could rewrite them. Its plan lives in a context window, and ends with the session. And when it needs a decision from you at one in the morning, everything stops until you wake up.

**00:18 A supervisor outside the session**

Ratchet takes those jobs away from the agent. It's a supervisor: ordinary code, no model, running on your machine. It keeps the tasks, the checks, and a Git branch. Agents are processes it starts and stops. They write code. It decides what's kept.

**00:35 The check has to fail first**

Here's a real run, with a script standing in for the model. Every task has a check, which is just a command. Before any agent sees the task, Ratchet runs it on the current code, and it has to fail. If it passes, there's nothing to prove, and the task is refused.

**00:51 A report is not evidence**

The first worker, in a throwaway copy of the repo, rewrote the test and reported success. Ratchet doesn't read reports. It builds the commit itself, restores the protected test, and runs the check on a clean checkout. It fails, and that output goes into the next brief. A timeout or a crash is undetermined, never a pass.

**01:12 A receipt, then the branch moves**

The second attempt passes the check and the regression suite. Ratchet writes a receipt for that exact tree, and moves the integration branch forward. The next task starts from there. The branch only moves onto commits that passed, hence the name.

**01:26 A reviewer has to prove it**

A check can still be gamed. The next worker hard-coded the value the test expects. So you can add a reviewer: a second model that never sees the worker's transcript. Its opinion doesn't count. It has to return a command that fails, and Ratchet runs it. This one reproduced, and became a hidden check for the retry.

**01:46 One question holds one task**

On Ratchet's first overnight run, waiting for a person cost seventeen of thirty-eight hours. So a question now holds only its own task. Here, one task waited for the owner while the other two went ahead. Retries climb a ladder you set, so a local model can do most of the work, with a frontier model for review and the hard cases. And with pipelining on, the worker starts the next task while a review runs.

**02:13 What you have by morning**

It's all plain files and Git refs, so a new worker, or a restart after a crash, picks up from the record. By morning there's a branch to diff, a receipt for every commit, and one question for you. Ratchet never writes to your branches and never pushes, so the merge is yours.

**02:30 Try the demo**

It's alpha, and only as good as the checks you give it. The demo runs this supervisor with a scripted worker: no model, no account. npm run demo.
