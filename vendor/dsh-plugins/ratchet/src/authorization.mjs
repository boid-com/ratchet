/** Authorization granted when the project is initiated, recorded in its sealed configuration.
 * Old configurations without this field retain their existing human-review policy.
 * This delegates operator decisions; it does not let an implementation role grade its own work.
 */
export const projectAuthorized = (config) => config.authorization?.mode === 'project'

export function approvalPolicy(config, kind) {
  if (projectAuthorized(config)) return kind === 'plan' ? 'contract-gate' : 'reviewer'
  return kind === 'plan' ? config.plan.approval
    : kind === 'tests' ? config.stewardship.tests.approval : config.testFixes.approval
}
