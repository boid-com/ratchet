# The Night Shift

A stationery shop needs a working checkout by morning. The first attempt produces two logo designs and a basket that still loses items. Rewind the clock to see how Ratchet handles the same assignment across several agent sessions.

[Download the video](assets/ratchet.mp4) · [English captions](assets/ratchet.vtt) · [Try the local demo](index.md#try-it-locally)

The film lasts 4 minutes 21 seconds and uses a synthetic voice. The overnight shift is an illustration. The last section shows the actual [operator workspace](workspace.md) with the scripted Basket demo. It uses a shorter queue so you can try the controls in a few minutes.

## What to look for

At **1:52**, watch what passes between workers. The second worker gets a specific clue about where to look. The first worker’s entire conversation would be a poor substitute for that clue.

At **2:55**, follow the yellow parcel. The owner has to decide whether to charge for delivery. The purple parcel can go through because adding up the price of the goods doesn’t require a delivery policy.

At **3:48**, look for **Guide worker** and **Edit**. A note can influence a running attempt if the runner supports it. A saved edit changes a waiting task. You can try either one without giving the agent permission to release anything.

[Choose the agents for a project](agents.md) or [rehearse an unattended run](long-runs.md).

## Transcript

**00:00 Closing time**

It’s six. You’ve got your coat on. You ask your coding agent to finish up the checkout for your stationery shop. “Keep going till morning.”

**00:09 Two logos and a broken basket**

By morning, you’ve got two new logos. The agent says the basket is fixed and all the tests passed. You refresh the page. Your three notebooks turn into one.

**00:19 Where the night went**

How did we spend a whole night on that? An agent can drift into busywork, or even tell you it ran a test that it never touched. Who’s keeping track of the job once you’ve gone home?

**00:30 Running the night shift**

Ratchet manages long-running coding projects across many short agent sessions. Let’s rewind to six and put Ratchet in charge of the night shift.

**00:40 What to put in the brief**

Picture the project as an assembly line on the shop floor. Before you head out, write down what customers need to do. Keep the basket on refresh. Show the right subtotal. Payments can wait.

**00:52 Choosing agents**

You get to pick the crew. A role is a job description. The runner is how Ratchet starts the agent you chose for it. A small local model might handle everyday changes just fine. You can bring in a stronger model for a tricky retry, and a different one to review the result.

**01:09 The planner’s ticket**

The planner writes a ticket for each job. Take the basket. The ticket names the files the worker can change and the test its fix has to pass. That rules out another crack at the logo.

**01:21 One supervisor cycle**

Every few minutes, a timer starts a round of work called a tick. The supervisor reads the project records and picks the next job that fits within the limits you set.

**01:31 Reproducing the bug**

Put three notebooks in the basket. Now refresh the page. We’ve lost two notebooks. That’s the first result we need. It tells us our test can catch the bug.

**01:41 The first worker**

The runner starts the first worker on a separate copy of the code. It keeps trying to fix the save button. When the same error keeps coming back, the supervisor can stop the attempt.

**01:52 A clue for the next attempt**

The worker’s gone. Its error log is still here. A coach reads the log and spots something. The shop saved all three notebooks. Maybe the trouble starts when the basket loads. That clue goes into the next brief. Another worker can try it while you’re still asleep.

**02:07 Independent verification**

This time, three go in and three come back. Ratchet runs the protected check on the worker’s changes. A verifier gets a fresh look at the code, without the worker’s explanation. What if we buy a pen as well?

**02:21 What earns a place on integration**

A failing test keeps the change out. If the test times out, we still don’t know whether the fix works. Once the required checks pass, Ratchet can add the fix to a separate integration branch. Now there’s a record of which code passed and what actually ran. The next worker starts with the basket fix already in place.

**02:40 Three worker profiles**

What counts as proof depends on the job. A builder gets the basket working. A refactorer takes the duplication out without changing what customers see. A test steward has to show that the new test catches a mistake we planted on purpose.

**02:55 A question that can wait**

At one in the morning, somebody has to decide what to charge for delivery. That’s your call, so delivery waits. In the meantime, the shop can still add up the price of the notebooks. If the test system itself breaks, though, the supervisor may have to stop the line.

**03:11 The manager and the auditor**

A manager checks in on the run. Is the queue getting thin? It can ask the planner for more work, or move the subtotal up the list. The auditor goes back to your original brief. We checked the number of notebooks. Did anybody check the price after a reload? That’s a job worth adding.

**03:28 The morning report**

By breakfast, two changes are ready for review and you owe the team an answer. You can trace the basket fix back to that first error and see what’s still waiting.

**03:38 Changing the plan**

You decide the shop will open with free pickup only. Write it down so whoever works on checkout knows to leave out shipping. You can update the plan and keep the work that already passed.

**03:48 Inside the real demo**

Let’s look at Ratchet’s own demo. Here’s the job in progress, the last result, and what’s coming up. You can send a note to a worker or edit a job that hasn’t started yet. If you need time to read the changes, pause new work.

**04:03 Reviewing the release**

Before you merge, read the diff and make sure the full suite passed on the version you’re looking at. You decide what goes into main.

**04:10 Try it locally**

To try it, run the local demo. It uses a script in place of a model, so you won’t need an account. See what happens when you change the next job.
