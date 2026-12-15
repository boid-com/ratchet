# Ratchet supervisor

Ratchet coordinates coding agents in a Git repository. Give it a goal, define a check, and inspect what passed before you merge. The supervisor keeps task history, evidence, and pending decisions together.

From the repository root, use Node 24 and run these commands to inspect the installed CLI.

```sh
npm run ratchet -- help
npm run ratchet -- version --json
```

Use `npm run demo` to watch a scripted agent work on a small shopping basket project. The demo creates a temporary repository. You do not need an account or an API key.

## Work on your own project

Begin in a disposable clone. Confirm the goal, worker permissions, review policy, and spending limits. Use the [CLI guide](../../../docs/cli.md) for the actual command sequence. The [agent guide](../../../docs/agents.md) explains how to give a worker a brief and read its result. The [operations guide](../../../docs/operations.md) covers routine checks, pauses and recovery.

Use the CLI to change state. Ratchet seals its records. An unexpected edit to the state directory can halt work.

Never list the port of a Ratchet UI started without `--require-login` in a remote preview's `loopback.ports` configuration. A forwarded request can appear to come from the local machine.

## Developer reference

- [Configuration and record formats](docs/DESIGN.md)
- [Event reference](docs/FLOW.md)
- [Worker plugin](../ratchet-gate/README.md)
- [Operator plugin](../ratchet-view/README.md)
- [Agent instructions](skills/ratchet/SKILL.md)

Run `npm run test:core` at the repository root for the CLI and plugin suites. The tests use temporary Git repositories and scripted workers.
