# Development

Ratchet uses Node, npm workspaces, a Svelte client, a TypeScript server and a plain JavaScript supervisor. The supervisor can run without building the UI. The UI uses the matching source shipped with it.

## Install and run

Use Node 24, npm 11, Git 2.40 or newer and a current Chromium browser. Clone the repository, then use a clean dependency install.

```bash
npm ci
npm run build
npm start -- --host 127.0.0.1 --require-login
```

The server reads TypeScript via Node's type stripping. Keep server syntax compatible with that runtime. For an isolated example, use `npm run demo` instead of registering a real project. `npm run trace` runs the supervisor end to end without a browser. Its [test](../tools/test/trace.test.ts) fails if the run described in the README and the [Detailed explainer](detailed.md) stops being true.

## Update a checkout

Run `npm run verify` before pushing to `main`. On each machine, run `git pull --ff-only origin main` from a clean `main` checkout when you want the update. A scheduled supervisor reads the new code on its next cycle. If you run the web workspace, refresh dependencies with `npm ci` when the lockfile changes, rebuild with `npm run build` and restart the UI server.

## Check a change

Install the matching Chromium binary first. Some server tests also use browser capture.

```bash
npx playwright install chromium
npm run lint
npm run typecheck
npm test
npm run test:safety
npm run test:core
```

The workspace tests exercise shared schemas, server behavior and web components. The core suite uses disposable Git repositories and scripted agents. The safety checks cover boundaries such as observe-only behavior. The release does not require a real customer run to test.

Run the end-to-end checks against the built interface.

```bash
npm run test:e2e
```

For release validation, run `npm run verify`. Check the actual test count, skipped tests and browser failures. Follow a failure to its cause. Replacing a test requires equivalent behavioral coverage.

## Making changes

1. Identify the invariant. For example, a second request must not overtake an earlier edit to the same task.
2. Write a small synthetic test. Avoid customer data, copied transcripts or real credentials.
3. Change the narrowest module. Put shared domain logic behind a single owner. Comment invariants, surprising tradeoffs and failure behavior.
4. Verify the public behavior. Check both phone and desktop for user-facing changes. Watch keyboard focus, stale states and disconnected clients.
5. Update the matching handbook chapter when the operator workflow changes.

## Documentation

Edit Markdown under `docs/`. Update the chapter order in [the builder](../tools/build-docs.mjs) when adding a page. Keep links relative so they work on GitHub and in the generated site.

```bash
npm run docs:build
npm run docs:serve
```

The builder checks cross-references and writes static pages to `dist/docs/`. Preview serves the generated files over loopback. You can test the handbook with no running project.

Check both choices at the end of the night shift. Pause and restart the example, then seek to a chapter in each film with captions enabled. Keep the VTT files, transcript and player times together when editing the film. The app and handbook share a mark and locally served typefaces in [the web assets](../packages/web/public). Keep the [font licenses](../packages/web/public/fonts.txt) with those files.

## Release hygiene

Start from a clean checkout. Check that all examples use fictional data, that temporary worktrees and agent state are ignored, that dependencies are locked, and that the build reproduces the documented installation. Run the demo without model credentials.

Treat agent transcripts, test screenshots and issue attachments as potentially private. Review Git history, generated output and any downloadable release archive before publishing. See [Contributing](../CONTRIBUTING.md) and [Security](../SECURITY.md).
