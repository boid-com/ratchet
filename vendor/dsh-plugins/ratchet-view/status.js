/**
 * Status in the conversation (stage 1b): the run's status and progress as text, for clients that draw no plugin
 * page (`ops/night/reports/lane-d-VIEW1.md`, 1a). Three ways to the same two texts, each behind its own setting:
 *
 * - the tools `ratchet_status` and `ratchet_progress`, which the operator's model calls in a turn;
 * - the command `/ratchet [progress]`, which runs with no model (DSH's web client, DSH Go);
 * - the skill `ratchet-status`, which only the owner invokes (Android's `/` menu lists skills, not commands): it
 *   asks the model to call the tool.
 *
 * The texts come composed from the UI server (`statusText`, `progressText` in `@ratchet-ui/shared`), so both
 * interfaces say the same thing. They are plain lines and `- ` lists: DSH Go shows tool and command output as plain
 * text, Android as markdown. With `websiteUrl`, the text ends with a link into the website (`links.js`): the Now page
 * for the status, the Work page for the progress; a markdown link in a tool's result, which a model reads and
 * Android draws as markdown, and the bare address in a command's, which every client draws as plain text. Nothing
 * here imports DSH; `index.js` registers these definitions.
 */
import { BridgeError, readStatus } from './lib.js'
import { linkLine } from './links.js'

export const STATUS_TOOL = 'ratchet_status'
export const PROGRESS_TOOL = 'ratchet_progress'
export const STATUS_COMMAND = 'ratchet'
export const STATUS_SKILL = 'ratchet-status'

/** The page each text leads to. */
const PAGE_OF = Object.freeze({ text: 'now', progress: 'work' })

/** A text with its link, when there is a website to link into. */
function withLink(text, status, which, website, form) {
  const link = linkLine(website, PAGE_OF[which], status.project.id, { form })
  return link === null ? text : `${text}\n${link}`
}

/** What a failure says: the bridge's own words, never an exception's details. */
function failureText(error) {
  return `Ratchet: ${error instanceof BridgeError ? error.message : 'the bridge failed'}.`
}

/**
 * @param {'text' | 'progress'} which
 * @param {string} name
 * @param {string} title
 * @param {string} description
 */
function tool(bridge, config, which, name, title, description) {
  return {
    name,
    description,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() {
      try {
        const status = await readStatus(bridge, config.project)
        return withLink(status[which], status, which, config.website ?? null, 'markdown')
      } catch (error) {
        // A throw is how a tool reports failure: the model sees `Error: <message>` and the turn goes on.
        throw new Error(failureText(error))
      }
    },
    presentCall: () => ({ card: 'generic', title, kind: 'read' }),
    presentResult: () => ({ card: 'generic', title }),
  }
}

/**
 * The two tools. Each reads the UI server's status route once per call; neither changes anything.
 * @param {ReturnType<import('./lib.js').createBridge>} bridge
 * @param {{ project: string | null }} config
 */
export function statusTools(bridge, config) {
  return [
    tool(
      bridge,
      config,
      'text',
      STATUS_TOOL,
      'Ratchet status',
      "The Ratchet run now: its state and since when, what waits for the owner, the tries in flight with their step, and the full test suite's last result. Read only. Pass the text on as it is when asked for the status.",
    ),
    tool(
      bridge,
      config,
      'progress',
      PROGRESS_TOOL,
      'Ratchet progress',
      'Progress of the Ratchet run toward its goal: tasks done, being built, next, waiting, and what needs the owner. Read only.',
    ),
  ]
}

/**
 * `/ratchet` (status) and `/ratchet progress`. Runs against no model: the result is the text itself.
 * @param {ReturnType<import('./lib.js').createBridge>} bridge
 * @param {{ project: string | null }} config
 */
export function statusCommand(bridge, config) {
  return {
    name: STATUS_COMMAND,
    description: "The Ratchet run's status, or its progress with /ratchet progress. Read only; no model.",
    input: { hint: '[progress]' },
    async handler({ rawInput }) {
      const word = String(rawInput ?? '').trim().toLowerCase()
      if (word !== '' && word !== 'status' && word !== 'progress') {
        return { kind: 'error', text: 'Use /ratchet for the status, or /ratchet progress.' }
      }
      try {
        const status = await readStatus(bridge, config.project)
        const which = word === 'progress' ? 'progress' : 'text'
        return { kind: 'success', text: withLink(status[which], status, which, config.website ?? null, 'plain') }
      } catch (error) {
        return { kind: 'error', text: failureText(error) }
      }
    },
  }
}

/** The skill only the owner invokes; it asks the model for the two tools' texts, unchanged. */
export function statusSkill() {
  return {
    name: STATUS_SKILL,
    description: "The Ratchet run's status and progress, read from the Ratchet UI.",
    source: 'runtime',
    invocation: { modelInvocable: false, userInvocable: true },
    content: [
      `Call the \`${STATUS_TOOL}\` tool, then the \`${PROGRESS_TOOL}\` tool.`,
      'Reply with their two texts exactly as they are, the status first, under the headings "Status" and "Progress".',
      'Add nothing, and change nothing in the run.',
    ].join('\n'),
  }
}
