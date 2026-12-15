import { projectHref } from '../../router.ts'
import { questionAnchor } from '../format/standing.ts'

/**
 * Where one of Ratchet's questions is answered: its card on Now, named by the address so that it opens also
 * inside the collapsed technical issues (RS-2; lane R RS40-L1).
 */
export function questionHref(project: string, id: string): string {
  return `${projectHref(project, 'now')}#${questionAnchor(id)}`
}
