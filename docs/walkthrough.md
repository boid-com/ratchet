# Video walkthrough

Follow a shopping basket bug from the first report to a checked change. The animation uses a fictional shop, a scripted coding agent and a synthetic voice.

[Download the video](assets/ratchet.mp4) · [English captions](assets/ratchet.vtt) · [Run the example](index.md#try-it-locally)

## What to watch for

The first check should **fail**. That proves it can see the bug in the original code. The same check must pass with the candidate change. A reply from the worker saying it fixed the problem cannot substitute for that result.

The example compresses time. The real application shows the current job, recent results and the queue. The illustrated messages show how to guide an agent and edit a waiting task.

## Transcript

**00:00** You ask a coding agent to fix one small bug. It says it’s done. But did the fix actually work?

**00:07** Meet Ratchet. It gives your coding agents a job, checks their work, and keeps you in control.

**00:13** Take this little shop. Put three notebooks in your basket. Refresh the page, and suddenly there’s only one.

**00:20** First, Ratchet checks that the bug is real. Then the agent works in a separate copy. Your main branch stays right where it was.

**00:28** Open the workspace. You can see the job in progress, what just passed, and what’s up next.

**00:34** Spot a detail that’s missing? Open the task and send a note. You can also edit the next job before it starts.

**00:42** Now Ratchet runs the check again. This time, all three notebooks are still there. A failed check would keep the change out.

**00:49** Review the result and decide what to ship. Try the built-in demo. It runs on your computer. You don’t need an account.

## Try a variation

Open the pending checkout task and change its title. Reload the workspace. The new title should still appear. Open the task and compare the request with the work it produced.

For a worker that can interpret free-form feedback, [configure a runner](agents.md) in your own project. A real provider may charge for each attempt.
