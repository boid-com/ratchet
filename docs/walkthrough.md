# Simple · The Night Shift

You run an online stationery shop. A customer puts three notebooks in her basket. She refreshes the page and two of them disappear. How do you get that fixed while you’re away, and how will you know it worked?

[Watch Detailed](detailed.md) to follow a run through the supervisor. You can also [download Simple](assets/ratchet.mp4) · [English captions](assets/ratchet.vtt) · [Run the local demo](index.md#try-it-locally)

This three-minute film uses an AI-generated voice. The overnight story is fictional. At 2:36 you’ll see the real [operator workspace](workspace.md) running the scripted demo.

## What to look for

**0:38** You can run a worker on your own hardware and use a frontier model to plan the job or coach a retry. [Choose your runners](agents.md#assign-runners) according to what each model does well.

**1:23** The coach finds an important detail in the first worker’s log. The correct number was already on disk. The next worker knows where to look.

**1:52** The local worker starts another job while a separate model reviews the basket fix. [Try different review times](long-runs.md#one-local-worker-and-a-separate-reviewer) and see what happens if the second job depends on the first.

**2:05** The yellow parcel waits for your decision about delivery. The subtotal can move ahead because it doesn’t depend on that decision.

## Transcript

**00:00 The customer’s basket**

You run an online stationery shop. A customer adds three notebooks to her basket. She refreshes the page, and two of them disappear. You ask your coding agent to fix it overnight.

**00:11 What happened overnight?**

By morning you’ve got two new logos, a message saying all the tests passed, and, yep, still just one notebook.

**00:18 When an agent drifts**

Leave an agent running long enough and it can drift into busywork, or even claim it ran a test it never touched.

**00:25 The night shift**

Ratchet keeps a long coding project on track, even when the agents change. Let’s give that same shop a night shift.

**00:32 Setting the goal**

Before you leave, you decide what matters. Keep the quantities, get the subtotal right, and leave payments alone.

**00:38 Local and frontier models**

You choose the models. Run the worker on your own hardware. Bring in a frontier model to plan the work or coach a tricky retry. A different model can review the result.

**00:49 The planner’s ticket**

The planner writes a ticket. It names the files the worker can edit and the check the fix has to pass. So much for that new logo.

**00:58 A supervisor cycle**

Every few minutes, a timer starts a round of work called a tick. Ratchet checks the budget and picks a job that’s ready.

**01:06 Reproducing the bug**

Before anyone changes the code, Ratchet tries the customer’s exact steps. Three notebooks go in. Only one comes back. Now we know the test works.

**01:15 The first attempt**

A worker tries fixing the save button in a separate copy of the code. When the same error keeps coming back, Ratchet stops the attempt.

**01:23 A coach and a fresh worker**

The coach spots something in the log. The shop actually saved all three. What happens when the page reads them back? That clue goes to the next worker.

**01:32 Independent verification**

This time, all three stay put. Ratchet runs the protected checks, and a verifier tries to break the fix. What if we add a pen?

**01:40 The integration branch**

A failed test keeps the change out. A timeout means we still don’t know. Once the checks pass, Ratchet adds the fix to a separate integration branch. That’s where the next worker starts.

**01:52 Keeping the local rig busy**

Say that review takes ten minutes. With pipelining on, your local rig can start another independent job while the reviewer works. You can also reserve some of your daily frontier calls for coaching and review.

**02:05 A decision that can wait**

At one in the morning, the team needs your delivery policy. You’re asleep. Delivery waits, but the subtotal moves ahead. A broken test system could stop the whole line.

**02:17 Manager and auditor**

A manager can reorder the queue, or ask for more work. An auditor goes back to the goal. Did we check the price after a reload?

**02:25 The morning report**

By breakfast, two changes are ready for review. One question needs your answer.

**02:31 Changing the brief**

Free pickup only. Record that decision and it goes into the next brief.

**02:36 The operator workspace**

Here’s Ratchet’s own demo. You can see what’s running and what passed, send a note to a worker, edit the next job, or pause new work.

**02:45 Before you merge**

Before you merge, read the diff and check the full test results. You decide what goes into main.

**02:52 Try the demo**

Try the local demo. There’s no account to set up. See if you can change the next job before the worker gets to it.
