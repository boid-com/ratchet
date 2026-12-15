# Agent integration

A runner describes **how to start a program**. A role describes **what to ask it to do**. Begin with one worker. Give it a narrow task and a low time limit before enabling additional roles.

## Pick a runner

| Runner | Best fit | What to configure |
| --- | --- | --- |
| `command` | A local script or an agent with a command-line interface | An argument array, output format and how to deliver the prompt |
| `claude` | A separately installed, signed-in Claude Code CLI | Executable, model, permissions and usage limits |
| `dsh` | A DeepSeek Harness installation | Profile, model, patch files, executable and worker plugin |

The built-in demo uses a script. It requires none of these external applications. Ratchet itself does not include a model, a provider subscription or an API key.

## Define a command runner

Use the [shell function](first-project.md#choose-a-checkout) inside the managed project. Replace the executable path with an absolute path to a program you trust. This example uses the default prompt on standard input and plain text on standard output.

```bash
ratchet config set runners.local '{"preset":"command","argv":["/absolute/path/to/my-worker"],"format":"text"}'
ratchet config set roles.worker '["local"]'
ratchet config set limits.attemptSeconds 600
ratchet config show runners.local
ratchet doctor
```

Keep credentials in a restricted runtime environment. Do not paste them into a command, a checked-in file or an agent message. The worker runs in a temporary working directory. It should modify files there, report what it did, and exit. Let Ratchet assemble the candidate.

Use the argument tokens `{cwd}`, `{promptFile}` and `{outDir}` when a tool needs paths. A runner that reads the prompt from a file can use `"stdin": "none"`. Do not assume a text runner provides structured tool-call events. Monitoring is more limited for text output.

## Worker contract

A worker receives its brief and role-specific environment. Use `RATCHET_ROLE`, `RATCHET_TASK_ID` and `RATCHET_ATTEMPT` for context. Write a JSON report to `RATCHET_REPORT_FILE` when the role supplies it. A report can explain a result. Only the supervisor decides whether the change passed.

```json
{
  "status": "blocked",
  "summary": "The saved quantity has no defined upper limit.",
  "blocker": "The task does not specify a maximum quantity.",
  "request": "Should the basket accept more than 99 items?",
  "resumeCondition": "An operator records a quantity limit."
}
```

Return a concrete blocker when progress depends on an answer. Never write another role's records, approve your own changes, edit the supervisor's state or push a branch.

## DeepSeek Harness

Configure the desired DSH profile, then generate the worker overlay using the same Ratchet release the supervisor uses.

```bash
ratchet dsh setup --from-profile desktop
ratchet config set roles.worker '["local"]'
ratchet config show runners.local
ratchet doctor
```

Setup writes the plugin paths and enables following the chosen profile's model. Set `runners.local.followModel` to JSON `null` after setup to pin the model in the generated overlay instead. Recheck after each upgrade. Use `--with-plugin` for each additional trusted plugin you need. The DSH executable path may need an override on your platform.

## Verification and other roles

A plain new project starts with verification off. Protected check results are still distinct from an independent review. Configure an appropriate verifier before enabling it. A verifier should be independent of the worker and able to give a reproducible counterexample.

```bash
ratchet config show roles
ratchet config show verification
ratchet canary
```

Only run the canary on a configured verifier. It can make a real, billable call. Ratchet uses the role's output directory for structured results such as `verdict.json`. It can also read a final fenced JSON block. Missing or invalid structured output cannot count as a pass.

The planner proposes work. The manager can coordinate recovery and alignment. The auditor checks coverage. A coach can suggest a different approach after a failure. Enable each role to solve a problem you have observed. Every additional role may add latency, access and cost.

Read [Automation](automation.md) for safe controller behavior and [Safety and limits](safety.md) for trust boundaries.
