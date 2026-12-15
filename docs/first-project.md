# First project

Before leaving a project running overnight, watch one task make it all the way through. Use a disposable clone of a trusted repository. Pick a bug you can reproduce and a separate regression command that already passes.

## Choose a checkout

Start in the Ratchet directory where you ran `npm ci`. Keep the supervisor outside the project it manages. These shell variables last for this terminal session.

```bash
RATCHET_HOME="$PWD"
ratchet() { node "$RATCHET_HOME/vendor/dsh-plugins/ratchet/bin/ratchet.mjs" "$@"; }
ratchet version --json
```

Change into your project. Confirm the name of the main branch and check that your work is committed. The project needs at least one commit. The examples use `main`.

```bash
cd /path/to/your-project
git status --short --branch
git log -1 --oneline
ratchet init --main main --authorization human
```

Ratchet creates its local state under `.ratchet/` and prepares `ratchet/integration`. Keep state out of commits. Check `git status` and your ignore rules before adding files.

**The explicit authorization flag matters.** A fresh `init` without it selects project authorization, which delegates more decisions to the automation. Human mode keeps operator approvals in the loop. Changing an existing project is a separate decision. Read [Safety and limits](safety.md#authorization) first.

## Set a goal

Write a short Markdown file outside the project. Describe the desired result, observable success criteria, constraints and exclusions. The following example assumes a project with a basket module.

```bash
goal_file="$(mktemp)"
cat > "$goal_file" <<'GOAL'
# Goal
Retain basket quantities when a shopper reloads the page.

## Success criteria
Three notebooks remain three after reloading.

## Constraints
Do not change the test files or add dependencies.

## Non-goals
Payments and account sign-in are out of scope.
GOAL
ratchet goal set --file "$goal_file" --approve
ratchet goal show
```

## Configure the checks

Adapt the paths and command to your repository. Run the regression command yourself first. Keep the failing reproduction out of that baseline suite.

```bash
ratchet config set project.protected '["test/**","package.json","package-lock.json"]'
ratchet config set project.regression.cmd '"npm test"'
ratchet config show project
```

If clean checkouts require dependencies, configure a trusted setup command. Package installation can execute scripts. Review the package sources before allowing it.

## Connect a worker

Follow [Agent integration](agents.md) to define a worker and any required verifier. Check the effective settings, then run the diagnostic command. It can execute project setup and regression commands.

```bash
ratchet config show roles
ratchet config show verification
ratchet doctor
```

Resolve failures before proceeding. Run a verifier canary if required. A canary is a real invocation that can consume provider credits.

## Give it a task

This example assumes you already have a standalone `test/quantity.check.mjs` that exercises an existing function. It must run successfully as a program and fail an assertion on the broken baseline. The demo repository illustrates this shape in its [Basket template](../tools/sandbox/basket.ts).

```bash
ratchet task add --id quantities \
  --title "Keep quantities on refresh" \
  --goal "Restore each saved positive count when the basket opens" \
  --check "node test/quantity.check.mjs" \
  --accept "Three saved notebooks still show three after refresh" \
  --scope "src/**"
ratchet task show quantities
```

If a task is proposed, inspect it before `ratchet task approve quantities`. If the check already passes, choose a reproduction that actually detects the bug. A missing command is a setup problem.

## Run one cycle

```bash
ratchet tick
ratchet progress
ratchet review list
git diff main...ratchet/integration
```

A cycle can make several attempts. Watch costs, inspect the diff, and rerun your project checks. Decide separately whether to merge or publish. [Operating a run](operations.md#review-and-ship) explains what a review acknowledgment records.

## Hand off to the next cycle

Run `ratchet task show quantities` again. Find the attempt number, the check result and the candidate commit. If it failed, explain what the next worker should learn from that failure. If it passed, identify the new integration commit. When those answers are clear, [rehearse several cycles](long-runs.md#rehearse-the-schedule).

## Open the UI

From the project checkout, save its absolute path. Start the UI from the Ratchet directory. The first registration is read-only.

```bash
project_dir="$PWD"
cd "$RATCHET_HOME"
npm run build
npm start -- projects add "$project_dir"
npm start -- --host 127.0.0.1 --port 8780 --require-login
```

In a second terminal in the Ratchet checkout, use `npm start -- token` to print your local sign-in token. Treat it like a password. Open [the operator workspace](workspace.md) at the address printed by the server.

Choose operate mode only for projects you intend to change. For an initial writable registration, use `npm start -- projects add "$project_dir" --operate` instead of the read-only registration.
