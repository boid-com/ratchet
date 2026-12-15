# Operator workspace

Start on **Now**. If you’ve been away, read **Recently finished** before opening the live conversation. A new worker may have taken over, and the last message only describes its own attempt.

![Basket in the Ratchet workspace, with one running task, one job up next and a recently completed check.](assets/operator.png)

## Your first five minutes back

Look for a decision that’s holding up other work. In [the shop example](long-runs.md#when-the-queue-goes-quiet), you can let the team keep working on prices while you decide how to handle delivery. If you choose free pickup only, check that the next brief and its tests agree with that decision. An old test for a shipping fee would send the next worker in the wrong direction.

If no action is needed, compare the last accepted change with the last passing suite. [Operating a run](operations.md) includes the equivalent terminal commands.

## What is happening?

The project header shows the selected project and current run state. **Right now** describes active work. Read the task title, the current step and the attempt number. Open the conversation for details when a short update is ambiguous.

The time shown for an attempt measures elapsed time against its budget. It does not predict how much of the implementation is complete. If a connection drops, wait for the workspace to reconnect before acting on stale data.

## What changed?

Use **Recently finished** for the latest outcomes. In **Review**, choose a result, follow **open the task**, then choose **Change** to read the diff. You can also open the task title from **Recently finished**. Inspect the checks and changed files before choosing a release.

An accepted task and a fully tested integration branch are different facts. A project with batched regression checks may still be waiting for its next full suite. [Checks and evidence](checks.md) explains the distinction.

## What runs next?

**Up next** shows the current order. Dependencies, holds, available workers and later decisions can change the order. For all tasks, open **Work**. Select a task to inspect the goal, checks, previous attempts and links.

Use **Edit** on a waiting task to clarify the goal, acceptance criteria or priority. A smaller priority number runs earlier among eligible tasks. Save the change, then check the task again. Its protected check stays in place.

## How to intervene

| Need | Action | Confirm |
| --- | --- | --- |
| Correct one task | Choose **Guide worker** and describe the observed gap. | Check the next brief or delivery receipt. |
| Change upcoming work | Edit the pending task in **Work** or **Up next**. | Reopen it and check its saved fields. |
| Flag an unwanted result | Leave focused feedback on the result in **Review**. | Follow the feedback record to see where it went. |
| Change a project-wide instruction | Open **Steer** and review the current goal or standing guidance. | Verify the saved revision and whether approval is needed. |
| Stop new work | Choose **Pause** on **Now**. | Check the header. A worker may still be finishing. |

**Pause** stops new work. **Stop the run** is the stronger action and requests a reason.

A message being saved only confirms that Ratchet received it. A runner that supports live guidance can pick it up during an attempt. Otherwise it may appear in the next brief. Delivery is still separate from proof that the fix works.

## When an action is unavailable

Check whether the project is observe-only, whether the server itself is read-only, and whether the installed CLI supports the action. After a stale request, refresh and read the new revision before deciding again. A queued action can still be waiting for the project lock.

**Agents** shows sessions. **Activity** records changes and pending commands. **Settings** shows project configuration and the releases in use. On a small screen, look under **More** for secondary views.

For a persistent hold, a stopped run or an unsuccessful command, follow [Troubleshooting](troubleshooting.md).
