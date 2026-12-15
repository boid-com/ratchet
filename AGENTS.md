# Working on Ratchet

Read [the automation contract](docs/automation.md), [architecture](docs/architecture.md) and [safety notes](docs/safety.md) first. For a first run, use the scripted [Basket demo](docs/index.md).

## Development rules

- Check the project path and current Git status. Preserve unrelated changes. Use Node 24, npm workspaces and Git 2.40 or newer.
- Use throwaway repositories and synthetic records. Isolate caches, work roots and agent configuration from real projects. Do not start paid workers or install user services during tests.
- The CLI owns sealed project records. Use its commands for changes. Never edit an operator's state directly. Do not clear a pause, bypass a human approval or change policy to make a test pass.
- Commands should check mode, capability and revision. When a result is unclear, reconcile the request and journal before retrying.
- Start servers on loopback with a free port and close them in cleanup. Keep logs, fixtures and screenshots free of private information.
- Check the new behavior and update its documentation. Run focused tests, then `npm run verify`. See [development](docs/development.md) for browser installation and additional checks.

## Useful entry points

| Work | Location |
| --- | --- |
| Run a cycle | `vendor/dsh-plugins/ratchet/src/tick.mjs` |
| CLI dispatch and capabilities | `vendor/dsh-plugins/ratchet/src/cli.mjs` |
| Jobs, feedback, commands, live state | `packages/server/src/` |
| Shared types and validation | `packages/shared/src/` |
| Operator views | `packages/web/src/routes/` |
| Reproducible example | `tools/demo.ts` and `tools/sandbox/basket.ts` |
| The run in the README and the Detailed film | `tools/trace.ts` and its test in `tools/test/` |
| Markdown and site generation | `docs/` and `tools/build-docs.mjs` |

Resist adding new settings for rare cases. Prefer one source of truth, one clear default and an example that demonstrates why the behavior matters.
