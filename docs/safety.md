# Safety and limits

**Ratchet is alpha software.** It can run commands and change files. Use a disposable clone of a trusted project, restrict the account that runs it and keep a recovery path. Read the [MIT license](../LICENSE) for the warranty and liability terms.

## Before leaving the keyboard

A bad command can do more damage in an unattended loop. Check which account will run the timer, what that account can read and where it can write. Set time and retry limits before starting. Try a pause and verify that no new attempts start. Record how to stop the schedule from another terminal.

Keep a backup of the repository and project state. If you can’t tell which worker is running or what it can reach, stay with the first run. [Rehearse the schedule](long-runs.md#rehearse-the-schedule) in a disposable checkout.

## Authorization

A fresh CLI initialization uses project authorization unless you choose otherwise. Project authorization lets configured automation make more decisions about plans and test repairs. The supervisor still evaluates the candidate. A reviewer can be wrong, and an incomplete check can pass.

For a first run choose `ratchet init --main main --authorization human`. This retains human approval for plans and proposed test fixes at initialization. It is not a per-command operating-system permission prompt. Inspect the effective configuration in existing projects. Check authorization, approval policy, worker permissions, verifier policy and the limits that apply.

## Execution boundary

A Git worktree isolates edits from your working branch. Code running in it can still reach resources available to the process. A protected test guards the integrity of a decision. It cannot protect a password the account can read.

- Run untrusted work in a separate restricted machine or environment with its own user, limited filesystem access and appropriate network controls.
- Review install scripts, project setup, test commands, agents and hooks. Even diagnostic commands can run project code.
- Remove cloud credentials, deployment tokens, personal keys and sensitive environment variables. Use scoped, short-lived credentials only when essential.
- Limit time, repeated attempts, concurrency and provider spend. Set limits with the provider too.

## Network and UI

Keep the interface on `127.0.0.1`. Require login on shared machines. Pass `--require-login` before using any tunnel, local proxy or forwarded preview. A loopback peer can be a forwarding service. Only trust extra allowed hostnames you control. Do not expose a demo, preview, development server or unauthenticated progress page to the public internet.

The main UI and preview pages use separate origins. Rendered project content may itself include scripts and links. Treat it as untrusted. Do not enter secrets into previews. Keep the sign-in token and the UI data directory private.

Observe mode limits the actions exposed by the server. Read access can still disclose proprietary source, paths, task descriptions and transcripts. Do not treat a read-only token as public.

## Child processes

The UI passes a limited environment to its CLI, setup and console children by default. This includes executable search paths, home, locale, temporary and configuration directories. Use `RATCHET_UI_PASS_ENV` with a comma-separated list of variable names only if a tool genuinely needs them. An allowed value may become available to multiple child processes. CLI commands run independently of the UI inherit the environment of the shell that starts them.

Project-specific process settings can include extra variables. The server stores those settings in its local SQLite database. Protect the database, its write-ahead log and backups. Prefer a dedicated account and narrowly scoped credentials.

## Records and retention

The project state, UI database, logs, evidence, work directories and session stores may contain prompts or command output. Redaction helps but cannot recognize every secret. Store backups with the same care as the original data. Review screenshots and exported archives before sharing.

## If something goes wrong

Stop dispatch. If necessary, stop the worker and isolate its environment. Preserve the relevant records privately. Rotate credentials that might have been exposed and review changes and outbound activity before resuming. Restore a tested snapshot when you cannot account for an effect.

For a security report, follow [SECURITY.md](../SECURITY.md). Never post a working credential or a private job transcript.
