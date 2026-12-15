# Security policy

Ratchet is **alpha software**. The current alpha on the default branch is the focus of fixes. There is no guarantee of support for older snapshots.

## Report a concern privately

Use [GitHub private vulnerability reporting](https://github.com/boid-com/ratchet/security/advisories/new) when available. If the form is unavailable, ask the maintainer for a private reporting channel without posting sensitive details.

Describe the affected version, platform, impact and a minimal example using fictional data. Do not send credentials, personal project records, real conversation logs or unreviewed screenshots. Never investigate by running against someone else's installation.

## Before connecting an agent

- Start with a trusted throwaway Git clone under a restricted account. Keep backups and review the full diff before applying it elsewhere.
- Review the project scripts, dependencies, agent permissions, work directory and resource limits. Jobs can run programs, modify files, use the network and consume paid API credits.
- Prefer `--authorization human` during setup. A plain `init` grants project authorization.
- Keep the UI on loopback. Require login on a shared machine, behind a local forwarding proxy or when using a tunnel. Never publish the operator server or a project preview as a public website.
- Keep the UI data directory, login and read tokens, session files, project state and logs private. Project process variables are persisted in the UI database. Avoid storing long-lived credentials there.

## Trust model

Ratchet can separate work from a main branch, run protected checks and keep a record of decisions. A checkout is not a security sandbox. A worker's operating-system account and execution environment determine its actual reach. A passed test proves only the behavior that test examined.

See [Safety and limits](docs/safety.md), [Operating a run](docs/operations.md) and the [MIT license](LICENSE).
