/** Projects and Now ship in the entry bundle. Other pages load when opened. */
import type { RouteDef } from './router.ts'
import NowPage from './routes/now/NowPage.svelte'
import ProjectsPage from './routes/projects/ProjectsPage.svelte'

/**
 * One loader for both Review routes: moving between them keeps the page (and its state) mounted, and the
 * version is a choice inside the page (`choices`), so choosing one keeps the window where it is.
 */
const reviewPage = () => import('./routes/review/ReviewPage.svelte')

export const routes: RouteDef[] = [
  { path: '/', title: 'Projects', component: ProjectsPage },
  { path: '/projects/new', title: 'New project', load: () => import('./routes/projects/new/NewProjectPage.svelte') },
  { path: '/p/:project/now', title: 'Now', section: 'now', component: NowPage },
  { path: '/p/:project/work', title: 'Work', section: 'work', load: () => import('./routes/work/WorkPage.svelte') },
  {
    path: '/p/:project/tasks/:task',
    title: 'Task',
    section: 'work',
    load: () => import('./routes/task/TaskPage.svelte'),
  },
  {
    path: '/p/:project/agents',
    title: 'Agents',
    section: 'agents',
    load: () => import('./routes/agents/AgentsPage.svelte'),
  },
  {
    path: '/p/:project/runs/:run',
    title: 'Agent run',
    section: 'agents',
    load: () => import('./routes/agents/RunPage.svelte'),
  },
  {
    path: '/p/:project/review',
    title: 'Review',
    section: 'review',
    load: reviewPage,
  },
  {
    path: '/p/:project/review/:commit',
    title: 'Review',
    section: 'review',
    load: reviewPage,
    choices: ['commit'],
  },
  {
    path: '/p/:project/steer',
    title: 'Steer',
    section: 'steer',
    load: () => import('./routes/steer/SteerPage.svelte'),
  },
  {
    path: '/p/:project/activity',
    title: 'Activity',
    section: 'activity',
    load: () => import('./routes/activity/ActivityPage.svelte'),
  },
  {
    path: '/p/:project/settings',
    title: 'Settings',
    section: 'settings',
    load: () => import('./routes/settings/SettingsPage.svelte'),
  },
  { path: '/__kit', title: 'Component kit', load: () => import('./routes/kit/KitPage.svelte') },
  { path: '/__commands', title: 'Command buttons', load: () => import('./routes/dev-commands/CommandsGallery.svelte') },
]
