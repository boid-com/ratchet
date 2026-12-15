# Ratchet Gate

This optional DeepSeek Harness plugin helps a worker stay inside the assigned task. It checks tool calls against the task's scope, tracks the worker's checks and hands a report back to Ratchet. The supervisor still determines whether a change passes.

Use [the agent setup guide](../../../docs/agents.md) to configure a worker. The supervisor command `dsh setup` writes the worker overlay with a path to this plugin. If you move the installation, regenerate the overlay from the new release. Preserve the worker's model selection and any other configured plugins. Verify the result with `doctor` before starting a job.

A plugin is only one control. Run untrusted work in an isolated environment without private credentials or access to unrelated projects. Keep independent checks outside the worker's write scope.

From the repository root, run the plugin tests with `node --test vendor/dsh-plugins/ratchet-gate/test/test.mjs`. See the [supervisor reference](../ratchet/README.md) for the rest of the checks.
