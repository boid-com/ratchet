/** Resource limits, standing jobs, and model availability. */
import { type EventFormatter, line, num, roleWords, str } from './journal-fields.ts'
import { aboutCost, formatDuration } from './time.ts'

/** A sentence's first letter in capitals. */
function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Why a model provider stopped serving (FLOW.md F21.1), in words. */
function causeWords(cause: string | null): string {
  switch (cause) {
    case 'credits':
      return 'out of credits'
    case 'usage':
      return 'a usage limit was reached'
    case 'rate':
      return 'too many requests'
    case 'overload':
      return 'overloaded'
    case 'login':
      return 'its login expired'
    default:
      return 'unavailable'
  }
}

export const resourceEvents = {
  'budget.block': ({ event }) => {
    const limit = event.reason === 'calls' ? 'call limit' : event.reason === 'usd' ? 'spending limit' : 'limit'
    return line(
      'supervisor',
      `${roleWords(str(event.role))} could not start: today’s ${limit} for cloud models is reached`,
      'warn',
    )
  },
  'budget.settle': ({ event }) =>
    line(
      'supervisor',
      `The cloud cost of an interrupted run was counted${typeof event.usd === 'number' ? `: ${aboutCost(event.usd)}` : ''}`,
    ),
  'metric.result': ({ event, tryOf }) => {
    const result = str(event.result)
    const words =
      result === 'improved'
        ? 'improved the measurement'
        : result === 'not-improved'
          ? 'did not improve the measurement'
          : result === 'aborted'
            ? 'was interrupted while it was measured'
            : 'could not be measured'
    return line('tries', `${tryOf} ${words}`, result === 'improved' ? 'ok' : result === 'not-improved' ? 'bad' : 'warn')
  },
  'budget.result': ({ event }) => {
    const unit = str(event.unit)
    const value = (v: number | null) => `${v ?? '?'}${unit ? ` ${unit}` : ''}`
    const over = event.over === true
    return {
      group: 'supervisor',
      text: `Measured ${str(event.measurement) ?? 'a speed budget'}: ${value(num(event.value))}, ${over ? 'over' : 'within'} its limit of ${value(num(event.bound))}`,
      tone: over ? 'warn' : 'ok',
    }
  },
  'budget.task': ({ event, task }) => {
    const measurement = str(event.measurement) ?? 'a measurement'
    return task
      ? { group: 'planning', text: `${task} was made to bring ${measurement} back within its limit`, tone: 'warn' }
      : {
          group: 'planning',
          text: `A task to bring ${measurement} back within its limit was not admitted`,
          tone: 'mute',
        }
  },
  'job.start': ({ id }) => ({ group: 'supervisor', text: `Standing job ${id ?? '?'} started`, tone: 'run' }),
  'job.end': ({ event, id }) => {
    const ms = num(event.ms)
    const after = ms !== null ? ` after ${formatDuration(ms)}` : ''
    switch (str(event.result)) {
      case 'ok':
        return { group: 'supervisor', text: `Standing job ${id ?? '?'} finished${after}`, tone: 'ok' }
      case 'timeout':
        return { group: 'supervisor', text: `Standing job ${id ?? '?'} ran out of time${after}`, tone: 'bad' }
      case 'trespass':
        return {
          group: 'supervisor',
          text: `Standing job ${id ?? '?'} was stopped: it wrote where it may not`,
          tone: 'bad',
        }
      case 'stopped':
        return { group: 'supervisor', text: `Standing job ${id ?? '?'} was stopped${after}`, tone: 'warn' }
      default:
        return { group: 'supervisor', text: `Standing job ${id ?? '?'} failed${after}`, tone: 'bad' }
    }
  },
  'job.skipped': ({ event, id }) => ({
    group: 'supervisor',
    text: `Standing job ${id ?? '?'} did not start: ${event.reason === 'no-integration' ? 'there is no finished work to run it on yet' : 'a run of it is still going'}`,
    tone: 'mute',
  }),
  'runner.unavailable': ({ event }) => {
    const until = str(event.until)
    return {
      group: 'supervisor',
      text: `${capital(roleWords(str(event.role)))} cannot be used: its model provider stopped serving (${causeWords(str(event.cause))}); nothing is charged while it waits`,
      tone: 'warn',
      ...(until ? { detail: `tried again at ${until}` } : {}),
    }
  },
  'runner.available': ({ event }) => ({
    group: 'supervisor',
    text: `The model ${str(event.runner) ?? 'provider'} serves again`,
    tone: 'ok',
  }),
  'runner.fallback': ({ event }) => ({
    group: 'supervisor',
    text: `${capital(roleWords(str(event.role)))} runs on ${str(event.to) ?? 'another model'} while ${str(event.from) ?? 'its usual model'} cannot be used`,
    tone: 'warn',
  }),
  'runner.restored': ({ event }) => ({
    group: 'supervisor',
    text: `${capital(roleWords(str(event.role)))} runs on ${str(event.runner) ?? 'its usual model'} again, in place of ${str(event.from) ?? 'the stand-in'}`,
    tone: 'ok',
  }),
} satisfies Record<string, EventFormatter>
