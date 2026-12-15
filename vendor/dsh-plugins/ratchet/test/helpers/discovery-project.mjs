import { startProject } from './unit-tick.mjs'
import { startDiscovery, answerDiscovery, proposeDiscovery, approveDiscovery, loadDiscovery } from '../../src/discovery.mjs'

export const BRIEF = 'Build an original river otter character with basic animations and a controllable actor in a small test level. Also define the menu style. No multiplayer.'
const element = (id, title, deps, criteria) => ({ id, title, outcome: title, isolation: 'A standalone preview with the rest of the product removed.', requirements: ['hero'], dependsOn: deps, scope: ['src/**'], criteria, reviewSteps: ['Open the preview and compare it with the numbered criteria.'], checks: [], required: true })
export const DRAFT = {
  finalReview: 'product',
  summary: 'Approve the hero in stages, then integrate it; menu direction is independent.',
  requirements: [
    { id: 'hero', source: 'original river otter character with basic animations and a controllable actor in a small test level', disposition: 'required', acceptance: ['Original recognizable character', 'Usable actor'] },
    { id: 'menu', source: 'define the menu style', disposition: 'required', acceptance: ['Readable menu style'] },
    { id: 'no-network', source: 'No multiplayer.', disposition: 'excluded', acceptance: [] },
  ],
  elements: [
    element('design', 'Character design', [], ['Recognizable river otter silhouette', 'Client likes the palette']),
    element('animation', 'Basic animations', ['design'], ['Approved hero performs idle, run and jump']),
    element('actor', 'Engine actor and test level', ['animation'], ['Hero is visible, grounded and controllable']),
    { ...element('menu', 'Menu style board', [], ['Labels are readable']), requirements: ['menu'] },
    { ...element('product', 'Integrated product review', ['actor', 'menu'], ['The approved pieces work together']), requirements: ['hero', 'menu'] },
  ],
}
export async function discoveryProject(options = {}) {
  const p = await startProject({ goal: BRIEF, ...options })
  startDiscovery(p.ctx, BRIEF)
  for (const q of loadDiscovery(p.ctx).questions) answerDiscovery(p.ctx, q.id, 'Use the brief as written; no additional constraints for this fixture.')
  proposeDiscovery(p.ctx, structuredClone(DRAFT))
  return p
}
export function approve(p) {
  const revision = loadDiscovery(p.ctx).draft.revision
  approveDiscovery(p.ctx, revision, 'I have reviewed the specification and approve this plan.')
  return revision
}
