# Contributing

A small, reproducible improvement is the easiest one to review.

1. Start with a problem an operator can recognize. Show the expected behavior and the smallest example that exhibits the problem.
2. Use synthetic records, a temporary Git checkout and scripted workers for tests. Do not include real project state or agent sessions.
3. Add a regression check before changing the implementation. Keep public command names, output contracts and state compatibility unless you document a migration.
4. For UI work, cover keyboard operation, narrow screens, observe mode, inactive jobs and error states. Confirm the change against an actual running interface.
5. Run the relevant checks in the [development guide](docs/development.md), then the full release gate. Document intentional changes and any remaining gaps.

Keep pull requests focused. Explain the behavior the tests protect. Never attach real credentials, captured personal data or raw traces. Follow the [private reporting instructions](SECURITY.md) for security-sensitive work.

Contributions are accepted under the [MIT license](LICENSE).
