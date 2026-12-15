# Ratchet View

This optional DeepSeek Harness plugin lets a human operator read job status from a conversation. The host connects to a Ratchet UI server on the same machine. The browser receives the host's summary. Credentials stay on the host.

## Connect a project

1. Start the UI with login required. For access by this plugin only, enable the separate read token with `--read-token`. Keep the service bound to loopback.
2. Configure the host's plugin row with `uiUrl`, such as `http://127.0.0.1:8780`, and `project`, the registered project ID. Use `readToken` on the host if access requires authentication. Keep tokens outside Git.
3. Enable `statusCommand` to read `/ratchet` and `/ratchet progress` in supported clients. Use `statusTools` for agent-readable status. Configure session wake-ups only for a trusted operator conversation.

The plugin reads project status through the UI API. Use [Ratchet commands](../../../docs/cli.md) to change the job. For access and deployment guidance, see [operations](../../../docs/operations.md).

Run the adapter tests from the repository root with `node --test "vendor/dsh-plugins/ratchet-view/test/*.test.mjs"`.
