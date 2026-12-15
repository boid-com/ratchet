/**
 * Generated work graphs for map tests: built by the server's own graph builder from the synthetic task
 * records the server tests and the end-to-end benches use, so their shape is what the server sends.
 */
import type { WorkGraph } from '@ratchet-ui/shared'
import { buildWorkGraph } from '../../../server/src/review/graph.ts'
import {
  GENERATED_AT,
  type GeneratedOptions,
  generatedProject,
} from '../../../server/test/helpers/generated-project.ts'

export const AT = GENERATED_AT

export function generatedGraph(options: GeneratedOptions): WorkGraph {
  const project = generatedProject(options)
  return buildWorkGraph({ tasks: project.tasks, discovery: project.discovery, at: AT })
}
