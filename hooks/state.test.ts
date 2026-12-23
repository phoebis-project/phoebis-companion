import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { SavedTask } from '../types'
import runA from './fixtures/run-a'
import runB from './fixtures/run-b'
import runC from './fixtures/run-c'
import runE from './fixtures/run-e'
import runH from './fixtures/run-h'
import { commandDeadline, isRealPrompt, nextFireAt, parkOf } from './rules'
import type { AgentRecord, Body, Cron } from './rules'
import { fakeRouter, heldClock, LEASE_MS, replay } from './testing'
import type { FakeRouter, Reply } from './testing'

const ROUTER_URL = 'http://127.0.0.1:1'
const CONFIGURED = { options: { management_url: ROUTER_URL } }
const KEY = 'k-test'
const T0 = 1_790_000_000_000
const LOGS = { 'run-a': runA, 'run-b': runB, 'run-c': runC, 'run-e': runE, 'run-h': runH }
const SUBAGENT = 'aa527667ce49d9bf3'

// Each kind of the PromptOrigin union, which holds the origins of a submitted prompt. The list is complete as of the
// declarations of Claude Code 2.1.299 and 2.1.328.
const ORIGINS = [
  'auto-continuation', 'bridge', 'channel', 'composer', 'coordinator', 'observer', 'observer-activity', 'peer',
  'peer-send-message', 'plugin', 'projects-relay', 'scheduled-trigger', 'sdk', 'slack-ping', 'task-notification',
  'unclassified',
]

const ok = (body: unknown): Reply => ({ status: 200, body })

// A local time in October 2026, where the 14th is a Wednesday, since a cron expression reads local time.
function local(day: number, hour: number, minute: number, second = 0): number {
  return new Date(2026, 9, day, hour, minute, second).getTime()
}

function host(on: On, now = T0, variables: Record<string, string> = {}): { clock: MockClock; router: FakeRouter } {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL, ...variables })
  const clock = mock.clock(on, { now })
  return { clock, router: fakeRouter(on, clock, { id: 'session-a' }) }
}

function replayHost(on: On): { clock: MockClock; router: FakeRouter } {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const clock = mock.clock(on)
  return { clock, router: fakeRouter(on, clock) }
}

function lines(log: string, from: number, to?: number): string {
  return log.split('\n').slice(from, to).join('\n')
}

async function start($: Engine, clock: MockClock): Promise<void> {
  await $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
  await clock.settle()
}

async function submit($: Engine, clock: MockClock, kind: string, text = 'hi', turnId?: string): Promise<void> {
  await $.prompt.submit({
    text,
    origin: { kind } as { kind: 'composer' },
    wait: false,
    ...(turnId === undefined ? {} : { turnId }),
  })
  await clock.settle()
}

// The test's `$` declares no `prompt.edit`, but the kit raises it as the engine does.
async function edit($: Engine, clock: MockClock): Promise<void> {
  const prompt = ($ as unknown as { prompt: { edit: (e: unknown) => Promise<unknown> } }).prompt
  await prompt.edit({ origin: { kind: 'composer' }, text: '', cursor: 0, start: 0, end: 0, inputText: 'a' })
  await clock.settle()
}

async function step($: Engine, clock: MockClock, agentId?: string): Promise<void> {
  const stream = $.turn.step({
    turnId: 'turn-1',
    index: 0,
    model: 'claude-haiku-4-5',
    messageCount: 1,
    ...(agentId === undefined ? {} : { agentId }),
  })
  for await (const _chunk of stream) {
    // Read to the end, as the engine reads a step.
  }
  await clock.settle()
}

async function complete($: Engine, clock: MockClock, agentId?: string): Promise<void> {
  await $.turn.complete({
    turnId: 'turn-1',
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    ...(agentId === undefined ? {} : { agentId }),
  })
  await clock.settle()
}

let calls = 0

// A tool call the recorded logs lack, answered by the host with the result the tool declares.
async function call($: Engine, clock: MockClock, router: FakeRouter, input: Record<string, unknown>,
  result: unknown): Promise<void> {
  calls += 1
  router.answerTool(() => result)
  await $.tool.call({ tool_use_id: `toolu_${calls}`, ...input } as Parameters<Engine['tool']['call']>[0])
  await clock.settle()
}

async function spawn($: Engine, clock: MockClock, parentAgentId?: string): Promise<void> {
  await $.agent.spawn({
    prompt: '',
    description: '',
    subagentType: 'Explore',
    ...(parentAgentId === undefined ? {} : { parentAgentId }),
  } as Parameters<Engine['agent']['spawn']>[0])
  await clock.settle()
}

function bash(task: string, timeout?: number): [Record<string, unknown>, unknown] {
  const input: Record<string, unknown> = { tool: 'Bash', command: 'sleep 600', run_in_background: true }
  if (timeout !== undefined) input.timeout = timeout
  return [input, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: task }]
}

function notification(task: string, status?: string): string {
  const tail = status === undefined ? '' : `\n<status>${status}</status>`
  return `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>toolu_1</tool-use-id>${tail}\n` +
    '</task-notification>'
}

function said(body: Body): string {
  switch (body.event) {
    case 'activity':
      return `activity ${body.agent_id} ${body.kind}`
    case 'agent_start':
      return `agent_start ${body.agent_id}`
    case 'state':
      return ['state', body.agent_id, body.state, body.park_kind, body.wake_at, body.deadline]
        .filter((part) => part !== undefined).join(' ')
    default:
      return body.event
  }
}

// Every body but the heartbeats, whose times the lease sets rather than the agents.
function told(router: FakeRouter): string[] {
  return router.requests.filter((body) => body.event !== 'heartbeat').map(said)
}

function states(router: FakeRouter): string[] {
  return router.requests.filter((body) => body.event === 'state').map(said)
}

function record(open: SavedTask[]): AgentRecord {
  return {
    id: 'main',
    state: 'idle',
    open: new Map(open.map((task) => [task.id, task])),
    lastPresence: 0,
  }
}

function cron(id: string, wakeAt: number): Cron {
  return { id, wakeAt, recurring: true, expression: '* * * * *', createdAt: T0 }
}

test('run-h: a background command parks main with its deadline, and the stop after its notification turn closes it',
  CONFIGURED, async ($, on) => {
    const { clock, router } = replayHost(on)
    await replay($, on, lines(runH, 0, 36), clock, router)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `state main parked background ${1795442796401 + 1800000}`,
    ])
    // The notification's turn ends with a stop whose registry no longer runs the command.
    await replay($, on, lines(runH, 36, 51), clock, router)
    expect(told(router).slice(3)).toEqual(['state main busy', 'state main idle'])
  })

test('run-h: a subagent starts under main, main parks on it without a deadline, and its turn end releases it',
  CONFIGURED, async ($, on) => {
    const { clock, router } = replayHost(on)
    await replay($, on, lines(runH, 0, 51), clock, router)
    const before = told(router).length
    await replay($, on, lines(runH, 51, 69), clock, router)
    expect(told(router).slice(before)).toEqual(['activity main prompt', `agent_start ${SUBAGENT}`])
    await replay($, on, lines(runH, 69, 91), clock, router)
    expect(told(router).slice(before + 2)).toEqual(['state main parked background'])
    await replay($, on, lines(runH, 91, 111), clock, router)
    expect(told(router).slice(before + 3)).toEqual([`state ${SUBAGENT} released`, 'state main idle'])
    await replay($, on, lines(runH, 111, 118), clock, router)
    expect(told(router).slice(before + 5)).toEqual(['state main busy', 'state main idle'])
  })

test('run-a: a non interactive run reports both tasks, the subagent and its end', CONFIGURED, async ($, on) => {
  const { clock, router } = replayHost(on)
  await replay($, on, runA, clock, router)
  const parked = `state main parked background ${1795442773359 + 1800000}`
  expect(told(router)).toEqual([
    'session_start',
    'activity main prompt',
    'agent_start a9544323d9962faf5',
    'state main parked background',
    'state a9544323d9962faf5 released',
    parked,
    'state main busy',
    parked,
    'state main busy',
    'state main idle',
    'session_end',
  ])
})

describe('run-b: a clear resets the model under the new id', () => {
  test('run-b', CONFIGURED, async ($, on) => {
    const first = '1cad27fc-c749-448a-ad5b-e5fa5ae2dcbf'
    const next = 'c35dc0d5-c915-4fd2-8606-fec71e0dad72'
    const { clock, router } = replayHost(on)
    await replay($, on, lines(runB, 0, 29), clock, router)
    // The first id leaves a cron and a background command open when it ends.
    await submit($, clock, 'composer')
    await call($, clock, router, { tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'check' },
      { id: 'cron-1', humanSchedule: 'Every 5 minutes', recurring: true })
    await call($, clock, router, ...bash('bg-1'))
    await complete($, clock)
    await replay($, on, lines(runB, 29), clock, router)
    const under = (id: string): string[] =>
      router.requests.filter((body) => body.session_id === id && body.event === 'state').map(said)
    expect(under(first).at(-1)).toBe(`state main parked both ${1790936485092 + 285000} ${1790936485092 + 1800000}`)
    expect(under(next)).toEqual(['state main idle'])
  })
})

test('a cron parks main scheduled with the earliest wake and a deleted cron leaves', CONFIGURED, async ($, on) => {
  const at = local(14, 10, 0)
  const { clock, router } = host(on, at)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'check the build' },
    { id: 'cron-1', humanSchedule: 'Every 5 minutes', recurring: true })
  await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: 90, reason: 'the build runs', prompt: 'go on' },
    { scheduledFor: at + 90000, clampedDelaySeconds: 90, wasClamped: false })
  await complete($, clock)
  await clock.advance(10000)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'CronDelete', id: 'cron-1' }, { id: 'cron-1' })
  await complete($, clock)
  await clock.advance(80000)
  await submit($, clock, 'scheduled-trigger', 'go on')
  expect(states(router)).toEqual([
    `state main parked scheduled ${at + 90000}`,
    `state main parked scheduled ${at + 90000}`,
    'state main idle',
  ])
})

test('a new wakeup replaces the pending one, and a wakeup with stop cancels it and leaves the crons', CONFIGURED,
  async ($, on) => {
  const at = local(14, 10, 0)
  const { clock, router } = host(on, at)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'check the build' },
    { id: 'cron-1', humanSchedule: 'Every 5 minutes', recurring: true })
  for (const delay of [90, 120]) {
    await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: delay, reason: 'waiting', prompt: 'go on' },
      { scheduledFor: at + delay * 1000, clampedDelaySeconds: delay, wasClamped: false })
  }
  await complete($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'ScheduleWakeup', stop: true },
    { scheduledFor: at + 60000, clampedDelaySeconds: 60, wasClamped: false, stopped: true, cancelledWakeups: 2 })
  await complete($, clock)
  expect(states(router)).toEqual([
    `state main parked scheduled ${at + 120000}`,
    `state main parked scheduled ${local(14, 10, 4, 45)}`,
  ])
})

test('a five-minute cron fires every 285 seconds from its creation, as the client schedules it', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on, local(14, 10, 3))
    await start($, clock)
    await submit($, clock, 'composer')
    await call($, clock, router, { tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'tick' },
      { id: '00000000', humanSchedule: 'Every 5 minutes', recurring: true })
    await complete($, clock)
    await clock.set(local(14, 10, 7, 45))
    await submit($, clock, 'scheduled-trigger', 'tick')
    // The client's scheduler fires on its next one-second check, and the next fire counts from that.
    await clock.set(local(14, 10, 12, 30) + 400)
    await submit($, clock, 'scheduled-trigger', 'tick')
    // A trigger read a moment before the computed time counts from that time, as the client's own fire does.
    await clock.set(local(14, 10, 17, 13) + 400)
    await submit($, clock, 'scheduled-trigger', 'tick')
    expect(states(router)).toEqual([
      `state main parked scheduled ${local(14, 10, 7, 45)}`,
      `state main parked scheduled ${local(14, 10, 12, 30)}`,
      `state main parked scheduled ${local(14, 10, 17, 15) + 400}`,
      `state main parked scheduled ${local(14, 10, 22) + 400}`,
    ])
  })

test('a recurring cron fires its grid time plus the delay its id gives, from the time it fired', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on, local(14, 10, 0))
    await start($, clock)
    await submit($, clock, 'composer')
    // An id of c0000000 spreads three quarters of half the hour, 22.5 minutes.
    await call($, clock, router, { tool: 'CronCreate', cron: '0 * * * *', prompt: 'hourly' },
      { id: 'c0000000', humanSchedule: 'Every hour', recurring: true })
    await complete($, clock)
    await clock.set(local(14, 11, 22, 30))
    await submit($, clock, 'scheduled-trigger', 'hourly')
    expect(states(router)).toEqual([
      `state main parked scheduled ${local(14, 11, 22, 30)}`,
      `state main parked scheduled ${local(14, 12, 22, 30)}`,
    ])
  })

test('a scheduled prompt a lower hook drops still advances its cron', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on, local(14, 10, 0))
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'CronCreate', cron: '0 * * * *', prompt: 'hourly' },
    { id: 'c0000000', humanSchedule: 'Every hour', recurring: true })
  await complete($, clock)
  await clock.set(local(14, 11, 22, 30))
  router.answerSubmit(() => ({ drop: 'no' }))
  await submit($, clock, 'scheduled-trigger', 'hourly')
  expect(states(router)).toEqual([
    `state main parked scheduled ${local(14, 11, 22, 30)}`,
    `state main parked scheduled ${local(14, 12, 22, 30)}`,
  ])
})

test('an every-minute cron advances a minute per fire, and a trigger between fires leaves it', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on, local(14, 9, 59, 30))
    await start($, clock)
    await submit($, clock, 'composer')
    // An id of 40000000 spreads a quarter of half the minute, 7.5 seconds.
    await call($, clock, router, { tool: 'CronCreate', cron: '* * * * *', prompt: 'tick' },
      { id: '40000000', humanSchedule: 'Every minute', recurring: true })
    await complete($, clock)
    await clock.set(local(14, 10, 0, 7) + 500)
    await submit($, clock, 'scheduled-trigger', 'tick')
    await clock.set(local(14, 10, 0, 40))
    await submit($, clock, 'scheduled-trigger', 'other')
    await clock.set(local(14, 10, 1, 7) + 500)
    await submit($, clock, 'scheduled-trigger', 'tick')
    expect(states(router)).toEqual([
      `state main parked scheduled ${local(14, 10, 0, 7) + 500}`,
      `state main parked scheduled ${local(14, 10, 1, 7) + 500}`,
      `state main parked scheduled ${local(14, 10, 2, 7) + 500}`,
    ])
  })

test('a one-shot on a half hour fires its early time, any other one-shot its own, each counted within five seconds',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on, local(14, 10, 0))
    await start($, clock)
    await submit($, clock, 'composer')
    // An id of 80000000 brings a half-hour one-shot forward by half of 90 seconds.
    await call($, clock, router, { tool: 'CronCreate', cron: '30 10 * * *', prompt: 'once', recurring: false },
      { id: '80000000', humanSchedule: 'At 10:30 AM', recurring: false })
    await call($, clock, router, { tool: 'CronCreate', cron: '45 10 * * *', prompt: 'later', recurring: false },
      { id: '80000001', humanSchedule: 'At 10:45 AM', recurring: false })
    await complete($, clock)
    await clock.set(local(14, 10, 29, 9) + 999)
    await submit($, clock, 'scheduled-trigger', 'once')
    expect(states(router)).toEqual([`state main parked scheduled ${local(14, 10, 29, 15)}`])
    await clock.set(local(14, 10, 29, 10))
    await submit($, clock, 'scheduled-trigger', 'once')
    await clock.set(local(14, 10, 45))
    await submit($, clock, 'scheduled-trigger', 'later')
    expect(states(router)).toEqual([
      `state main parked scheduled ${local(14, 10, 29, 15)}`,
      `state main parked scheduled ${local(14, 10, 45)}`,
      'state main idle',
    ])
  })

test('a wakeup on a half hour counts a trigger from the first time the client may fire it', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on, local(14, 10, 28, 10))
    await start($, clock)
    await submit($, clock, 'composer')
    // Ninety seconds from 10:28:10 rounds up to 10:30, and the client may fire it from 10:29:40 on.
    await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: 90, reason: 'waiting', prompt: 'go on' },
      { scheduledFor: local(14, 10, 30), clampedDelaySeconds: 90, wasClamped: false })
    await complete($, clock)
    await clock.set(local(14, 10, 29, 34) + 999)
    await submit($, clock, 'scheduled-trigger', 'other')
    await clock.set(local(14, 10, 29, 41))
    await submit($, clock, 'scheduled-trigger', 'go on')
    expect(states(router)).toEqual([`state main parked scheduled ${local(14, 10, 30)}`, 'state main idle'])
    const idle = router.requests.findIndex((body) => said(body) === 'state main idle')
    expect(router.times[idle]).toBe(local(14, 10, 29, 41))
  })

test('nextFireAt mirrors the client\'s scheduler for each kind of cron', () => {
  const now = local(14, 10, 3)
  expect(nextFireAt('*/5 * * * *', now, '00000000', true)).toBe(local(14, 10, 7, 45))
  expect(nextFireAt('*/5 * * * *', now, 'ffffffff', true)).toBe(local(14, 10, 7, 45))
  expect(nextFireAt('*/10 * * * *', now, '00000000', true)).toBe(local(14, 10, 10))
  expect(nextFireAt('*/10 * * * *', now, '80000000', true)).toBe(local(14, 10, 12, 30))
  expect(nextFireAt('0 * * * *', now, 'c0000000', true)).toBe(local(14, 11, 22, 30))
  // The delay stops at thirty minutes, and an id that is no hexadecimal number gives none.
  expect(nextFireAt('0 9 * * *', now, '80000000', true)).toBe(local(15, 9, 30))
  expect(nextFireAt('0 9 * * *', now, 'zz-cron', true)).toBe(local(15, 9, 0))
  // A one-shot fires no earlier than its creation.
  expect(nextFireAt('30 10 * * *', now, '80000000', false)).toBe(local(14, 10, 29, 15))
  expect(nextFireAt('30 10 * * *', local(14, 10, 29, 50), 'ffffffff', false)).toBe(local(14, 10, 29, 50))
  expect(nextFireAt('45 10 * * *', now, 'ffffffff', false)).toBe(local(14, 10, 45))
  // The search is bounded by the client's own walk, a leap year of minutes, so a fire months away is found.
  expect(nextFireAt('0 9 1 1 *', now, '00000000', true)).toBe(new Date(2027, 0, 1, 9, 0).getTime())
  expect(nextFireAt('0 9 * * MON', now, '00000000', true)).toBeUndefined()
})

test('the park kinds compose: background, scheduled, both and idle, and the deadline is sent only when every open ' +
  'task is a command', () => {
  const early: SavedTask = { id: 'bg-early', kind: 'command', deadline: T0 + 1000 }
  const late: SavedTask = { id: 'bg-late', kind: 'command', deadline: T0 + 5000 }
  const child: SavedTask = { id: 'agent-1', kind: 'subagent' }
  expect(parkOf(record([]), [])).toEqual({ state: 'idle' })
  expect(parkOf(record([early, late]), []))
    .toEqual({ state: 'parked', park_kind: 'background', deadline: T0 + 5000 })
  expect(parkOf(record([early, child]), [])).toEqual({ state: 'parked', park_kind: 'background' })
  expect(parkOf(record([child]), [])).toEqual({ state: 'parked', park_kind: 'background' })
  expect(parkOf(record([]), [cron('c-1', T0 + 9000), cron('c-2', T0 + 3000)]))
    .toEqual({ state: 'parked', park_kind: 'scheduled', wake_at: T0 + 3000 })
  expect(parkOf(record([late]), [cron('c-1', T0 + 9000)]))
    .toEqual({ state: 'parked', park_kind: 'both', wake_at: T0 + 9000, deadline: T0 + 5000 })
  expect(parkOf(record([late, child]), [cron('c-1', T0 + 9000)]))
    .toEqual({ state: 'parked', park_kind: 'both', wake_at: T0 + 9000 })
})

test('a command\'s deadline is its start plus its timeout or a default of at least thirty minutes, capped at two ' +
  'hours or more, and the variables only raise the bounds', () => {
  expect(commandDeadline(T0, undefined, {})).toBe(T0 + 1800000)
  expect(commandDeadline(T0, undefined, { defaultMs: 90000 })).toBe(T0 + 1800000)
  expect(commandDeadline(T0, undefined, { defaultMs: 3600000 })).toBe(T0 + 3600000)
  expect(commandDeadline(T0, undefined, { defaultMs: 9000000 })).toBe(T0 + 9000000)
  expect(commandDeadline(T0, undefined, { maxMs: 60000 })).toBe(T0 + 1800000)
  expect(commandDeadline(T0, 9000000, {})).toBe(T0 + 7200000)
  expect(commandDeadline(T0, 9000000, { maxMs: 60000 })).toBe(T0 + 7200000)
  expect(commandDeadline(T0, 9000000, { maxMs: 10800000 })).toBe(T0 + 9000000)
  expect(commandDeadline(T0, 120000, { defaultMs: 90000, maxMs: 3600000 })).toBe(T0 + 120000)
  expect(commandDeadline(T0, 3000000000, { maxMs: 3000000000 })).toBe(T0 + 2147483647)
})

test('a fractional timeout rounds the command\'s deadline up to a whole millisecond, so the router takes the park',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await call($, clock, router, ...bash('bg-1', 90000.25))
    await complete($, clock)
    expect(states(router)).toEqual([`state main parked background ${T0 + 90001}`])
    expect(router.refusals).toEqual([])
  })

describe('BASH_DEFAULT_TIMEOUT_MS and BASH_MAX_TIMEOUT_MS read at session start raise a background command\'s ' +
  'deadline and never lower it', () => {
    const loads = [
      ['ninety seconds and an hour', { BASH_DEFAULT_TIMEOUT_MS: '90000', BASH_MAX_TIMEOUT_MS: '3600000' },
        T0 + 1800000, T0 + 7200000],
      ['a default of two and a half hours', { BASH_DEFAULT_TIMEOUT_MS: '9000000' }, T0 + 9000000, T0 + 9000000],
      ['not a positive number', { BASH_DEFAULT_TIMEOUT_MS: 'soon', BASH_MAX_TIMEOUT_MS: '0' }, T0 + 1800000,
        T0 + 7200000],
    ] as const
    for (const [name, variables, first, second] of loads) {
      test(name, CONFIGURED, async ($, on) => {
        const { clock, router } = host(on, T0, variables)
        await start($, clock)
        await submit($, clock, 'composer')
        await call($, clock, router, ...bash('bg-1'))
        await complete($, clock)
        await submit($, clock, 'composer')
        await call($, clock, router, ...bash('bg-2', 9000000))
        await complete($, clock)
        expect(states(router)).toEqual([
          `state main parked background ${first}`,
          `state main parked background ${second}`,
        ])
      })
    }
  })

test('nextFireAt reads a five field expression in local time and answers nothing for one that never fires', () => {
  const now = local(14, 10, 0)
  expect(nextFireAt('0 9 * * 1', now, '00000000', false)).toBe(local(19, 9, 0))
  expect(nextFireAt('*/15 * * * *', now, '00000000', false)).toBe(local(14, 10, 15))
  expect(nextFireAt('*/15 * * * *', local(14, 10, 7, 30), '00000000', false)).toBe(local(14, 10, 15))
  expect(nextFireAt('* * * * *', now, '00000000', false)).toBe(local(14, 10, 1))
  expect(nextFireAt('* * * * *', local(14, 9, 59, 30), '00000000', false)).toBe(now)
  expect(nextFireAt('0 0 31 2 *', now, '00000000', false)).toBeUndefined()
  // Lists, ranges with steps, Sunday as 7, and a day of month or a day of week when both are given.
  expect(nextFireAt('30 14 1-3,20 * *', now, '00000000', false)).toBe(local(20, 14, 30))
  expect(nextFireAt('0 9-17/4 * * *', now, '00000000', false)).toBe(local(14, 13, 0))
  expect(nextFireAt('0 12 * * 7', now, '00000000', false)).toBe(local(18, 12, 0))
  expect(nextFireAt('0 12 16 * 1', now, '00000000', false)).toBe(local(16, 12, 0))
  expect(nextFireAt('0 12 20 * 1', now, '00000000', false)).toBe(local(19, 12, 0))
  // A fire months away is found, as the client's bounded walk finds it. A field out of range, a name and a short
  // expression answer nothing.
  expect(nextFireAt('0 9 1 1 *', now, '00000000', false)).toBe(new Date(2027, 0, 1, 9, 0).getTime())
  expect(nextFireAt('60 * * * *', now, '00000000', false)).toBeUndefined()
  expect(nextFireAt('0 9 * * MON', now, '00000000', false)).toBeUndefined()
  expect(nextFireAt('* * * *', now, '00000000', false)).toBeUndefined()
})

test('a stop event\'s task registry closes the commands it no longer runs wherever they are open, and a subagent ' +
  'with nothing left is released', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  await spawn($, clock)
  // Each subagent's own background commands, which its loop's tool calls carry.
  await call($, clock, router, { ...bash('bg-3', 60000)[0], agentId: 'agent-1' }, bash('bg-3')[1])
  await call($, clock, router, { ...bash('bg-4', 90000)[0], agentId: 'agent-2' }, bash('bg-4')[1])
  router.setAgents([{ id: 'agent-1', status: 'waiting' }, { id: 'agent-2', status: 'waiting' }])
  await complete($, clock, 'agent-1')
  await complete($, clock, 'agent-2')
  await call($, clock, router, ...bash('bg-1', 120000))
  await call($, clock, router, ...bash('bg-2', 180000))
  await complete($, clock)
  const settled = told(router).length
  // Each stop event's registry names what still runs, main's and a subagent's alike. A subagent whose last command
  // ended has nothing left of its own, so it is released.
  const live = (ids: string[]) => ids.map((id) => ({ id, type: 'shell', status: 'running' }))
  await stop($, clock, live(['bg-4', 'bg-1', 'bg-2']))
  await stop($, clock, live(['bg-1', 'bg-2']), 'agent-2')
  await stop($, clock, live(['bg-1']))
  await stop($, clock, [])
  expect(told(router).slice(settled - 3)).toEqual([
    `state agent-1 parked background ${T0 + 60000}`,
    `state agent-2 parked background ${T0 + 90000}`,
    'state main parked background',
    'state agent-1 released',
    'state agent-2 released',
    `state main parked background ${T0 + 180000}`,
    `state main parked background ${T0 + 120000}`,
    'state main idle',
  ])
})

// A stop event of main or of a subagent, with the task registry the client attaches to it.
async function stop($: Engine, clock: MockClock, tasks: { id: string; type: string; status: string }[],
  agentId?: string): Promise<void> {
  const classic = ($ as unknown as { classic: Record<string, (input: unknown) => Promise<unknown>> }).classic
  const payload = { background_tasks: tasks, session_crons: [] }
  if (agentId === undefined) await classic.Stop?.(payload)
  else await classic.SubagentStop?.({ agent_id: agentId, ...payload })
  await clock.settle()
}

test('a subagent parked on its own command stays parked through a notification naming it, and a stop whose task ' +
  'list no longer runs the command releases it', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await call($, clock, router, { ...bash('bg-3', 60000)[0], agentId: 'agent-1' }, bash('bg-3')[1])
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    const settled = told(router).length
    // The client notifies the parent at once when a subagent stops with background work of its own, and the mod
    // reads nothing from that text: the subagent stays parked on its command.
    await submit($, clock, 'task-notification', notification('agent-1', 'completed'))
    await stop($, clock, [
      { id: 'bg-3', type: 'shell', status: 'running' },
      { id: 'agent-1', type: 'subagent', status: 'running' },
    ])
    await complete($, clock)
    expect(told(router).slice(settled)).toEqual(['state main parked background'])
    // The next stop event's registry no longer runs the command, so the subagent has nothing open and is released.
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    expect(told(router).slice(settled)).toEqual([
      'state main parked background',
      'state agent-1 released',
      'state main idle',
    ])
  })

test('a subagent\'s own child joins its open set, it parks on it at its turn end, and the child\'s end releases it',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await spawn($, clock, 'agent-1')
    router.setAgents([{ id: 'agent-1', status: 'waiting' }, { id: 'agent-2', status: 'running', parentId: 'agent-1' }])
    await complete($, clock, 'agent-1')
    await complete($, clock)
    router.setAgents([
      { id: 'agent-1', status: 'waiting' },
      { id: 'agent-2', status: 'completed', parentId: 'agent-1' },
    ])
    await complete($, clock, 'agent-2')
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'agent_start agent-2',
      'state agent-1 parked background',
      'state main parked background',
      'state agent-2 released',
      'state agent-1 released',
      'state main idle',
    ])
  })

test('the heartbeat reconcile releases a subagent the list reads completed, failed, killed or absent and closes a ' +
  'command past its deadline', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1', 60000))
  for (let spawned = 0; spawned < 4; spawned += 1) await spawn($, clock)
  await complete($, clock)
  router.setAgents([
    { id: 'agent-1', status: 'completed' },
    { id: 'agent-2', status: 'failed' },
    { id: 'agent-3', status: 'killed' },
  ])
  const settled = told(router).length
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual([
    'state agent-1 released',
    'state agent-2 released',
    'state agent-3 released',
    'state agent-4 released',
    `state main parked background ${T0 + 60000}`,
  ])
  await clock.advance(25000)
  expect(told(router).slice(settled + 5)).toEqual([])
  await clock.advance(25000)
  expect(told(router).slice(settled + 5)).toEqual(['state main idle'])
  const idle = router.requests.findIndex((body) => said(body) === 'state main idle')
  expect(router.times[idle]).toBe(T0 + 75000)
})

// The two cases below run about a day and two days of heartbeats on the mock clock, each with its reads and a request.
const CONFIGURED_LONG = { ...CONFIGURED, timeoutMs: 30_000 }
test('a recurring cron leaves after the fire at which it is seven days old, as the client removes it, and no ' +
  'heartbeat drops it sooner', CONFIGURED_LONG, async ($, on) => {
  const { clock, router } = host(on, local(14, 10, 30))
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'CronCreate', cron: '0 10 * * *', prompt: 'daily' },
    { id: '00000000', humanSchedule: 'Every day at 10:00 AM', recurring: true })
  await complete($, clock)
  // The first heartbeat is dropped, so no timer runs while the week passes.
  router.answer(() => ({ status: 400, body: { code: 'invalid_event' } }))
  await clock.advance(25000)
  for (let day = 15; day <= 21; day += 1) {
    await clock.set(local(day, 10, 0))
    await submit($, clock, 'scheduled-trigger', 'daily')
  }
  // Seven days after its creation, between fires: a presence finds the session gone, the registration's answer arms
  // the heartbeat again, and its reconcile leaves the cron for its final fire.
  await clock.set(local(21, 11, 0))
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  await edit($, clock)
  await clock.advance(25000)
  await clock.set(local(22, 10, 0))
  await submit($, clock, 'scheduled-trigger', 'daily')
  const parkedOn = (day: number): string => `state main parked scheduled ${local(day, 10, 0)}`
  expect(states(router)).toEqual([
    ...[15, 16, 17, 18, 19, 20, 21, 22].map(parkedOn),
    parkedOn(22),
    'state main idle',
  ])
  const idle = router.requests.findIndex((body) => said(body) === 'state main idle')
  expect(router.times[idle]).toBe(local(22, 10, 0))
})

test('a one-shot due in nine days parks main until it fires, past any age limit', CONFIGURED_LONG, async ($, on) => {
  const { clock, router } = host(on, local(14, 10, 0))
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'CronCreate', cron: '0 10 23 * *', prompt: 'once', recurring: false },
    { id: '00000000', humanSchedule: 'At 10:00 AM on the 23rd', recurring: false })
  await complete($, clock)
  const parked = `state main parked scheduled ${local(23, 10, 0)}`
  expect(states(router)).toEqual([parked])
  router.answer(() => ({ status: 400, body: { code: 'invalid_event' } }))
  await clock.advance(25000)
  // A week later the session is re-registered, and the heartbeat's reconcile keeps the one-shot.
  await clock.set(local(21, 12, 0))
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  await edit($, clock)
  await clock.advance(25000)
  await clock.set(local(23, 10, 0))
  await submit($, clock, 'scheduled-trigger', 'once')
  expect(states(router)).toEqual([parked, parked, 'state main idle'])
  const idle = router.requests.findIndex((body) => said(body) === 'state main idle')
  expect(router.times[idle]).toBe(local(23, 10, 0))
})


test('the registration acknowledgment reconciles the mod\'s agents against the router\'s', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await call($, clock, router, ...bash('bg-1'))
    await spawn($, clock)
    await complete($, clock)
    router.setAgents([
      { id: 'agent-1', status: 'running' },
      { id: 'y', status: 'running', parentId: 'agent-1' },
    ])
    // The heartbeat finds the session gone, and the registration answers with the router's view of it.
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'idle', request_generation: 1 },
        { agent_id: 'x', state: 'busy', request_generation: 1 },
        { agent_id: 'y', state: 'idle', request_generation: 2 },
        { agent_id: 'z', state: 'released', request_generation: 1 },
      ],
    }))
    const settled = told(router).length
    await clock.advance(25000)
    expect(told(router).slice(settled)).toEqual([
      'session_start',
      'state main parked background',
      'state x released',
      'state y busy',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
    expect(router.requests.find((body) => said(body) === 'state y busy')?.request_generation).toBe(2)
    // The rebuilt agent is busy in the mod, so its next step reports nothing.
    await step($, clock, 'y')
    expect(told(router).slice(settled + 6)).toEqual([])
  })

test('a registration answer with a stale park is corrected by a state report', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1'))
  await complete($, clock)
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  router.answer((_body, ack) => ok({
    ...ack,
    agents: [
      { agent_id: 'main', state: 'parked', park_kind: 'background', deadline: T0 + 1740000, request_generation: 1 },
    ],
  }))
  const settled = told(router).length
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual(['session_start', `state main parked background ${T0 + 1800000}`])
})

test('a registration answer that parks main with no park is corrected by a state report', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1'))
  await complete($, clock)
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  router.answer((_body, ack) => ok({ ...ack, agents: [{ agent_id: 'main', state: 'parked', request_generation: 1 }] }))
  const settled = told(router).length
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual(['session_start', `state main parked background ${T0 + 1800000}`])
})

test('a registration answer with the same scheduled park sends nothing', CONFIGURED, async ($, on) => {
  const at = local(14, 10, 0)
  const { clock, router } = host(on, at)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: 90, reason: 'the build runs', prompt: 'go on' },
    { scheduledFor: at + 90000, clampedDelaySeconds: 90, wasClamped: false })
  await complete($, clock)
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  router.answer((_body, ack) => ok({
    ...ack,
    agents: [{ agent_id: 'main', state: 'parked', park_kind: 'scheduled', wake_at: at + 90000, request_generation: 1 }],
  }))
  const settled = told(router).length
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual(['session_start'])
})

test('an answer that omits a parked subagent the router last named released leaves it unannounced until its next ' +
  'turn', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await releasedByRouter($, clock, router)
    const settled = told(router).length
    // The released record left the engine since, so the next registration's answer omits it.
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [{ agent_id: 'main', state: 'parked', park_kind: 'background', request_generation: 1 }],
    }))
    await clock.advance(25000)
    expect(told(router).slice(settled)).toEqual(['session_start'])
    const saved = router.values.get('model') as { agents: { id: string }[] }
    expect(saved.agents.find((agent) => agent.id === 'main')).toEqual({
      id: 'main', state: 'parked', open: [{ id: 'agent-1', kind: 'subagent' }], lastPresence: 0,
    })
    await step($, clock, 'agent-1')
    expect(told(router).slice(settled + 1)).toEqual(['agent_start agent-1', 'state agent-1 busy'])
  })

test('a start the router accepts after an answer named the subagent released again leaves it out of what the router ' +
  'last named released, so the end of that run sends its release', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await releasedByRouter($, clock, router)
    const settled = told(router).length
    // The router restarted while the subagent's next start was out, and the registration that follows still names it
    // released, so the start goes out behind that answer.
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'parked', park_kind: 'background', request_generation: 1 },
        { agent_id: 'agent-1', state: 'released', request_generation: 2 },
      ],
    }))
    await step($, clock, 'agent-1')
    await complete($, clock, 'agent-1')
    // The next stop event's registry no longer runs the subagent's command, so the run the router took ends.
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    expect(told(router).slice(settled)).toEqual([
      'agent_start agent-1',
      'session_start',
      'agent_start agent-1',
      'state agent-1 busy',
      `state agent-1 parked background ${T0 + 1800000}`,
      'state agent-1 released',
      'state main idle',
    ])
    expect(router.values.get('model')).toMatchObject({
      agents: [{ id: 'main', state: 'idle', open: [], lastPresence: 0 }],
      routerReleased: [],
    })
  })

test('an answer that names a subagent released while its start waits in the queue leaves it out of what the router ' +
  'last named released, so a release before that start goes out follows it', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await releasedByRouter($, clock, router)
    const settled = told(router).length
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'parked', request_generation: 1 },
        { agent_id: 'agent-1', state: 'released', request_generation: 2 },
      ],
    }))
    // The restored start meets a 503, so it waits out the backoff while the run ends.
    router.answer(() => ({ status: 503, body: { code: 'quiesced' } }))
    await step($, clock, 'agent-1')
    // The registry no longer runs the subagent's command while its turn runs, and the turn then ends with nothing open.
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    await complete($, clock, 'agent-1')
    await clock.advance(1000)
    expect(told(router).slice(settled)).toEqual([
      'agent_start agent-1',
      'session_start',
      'agent_start agent-1',
      'agent_start agent-1',
      'state agent-1 released',
      'state main idle',
    ])
    expect(router.values.get('model')).toMatchObject({
      agents: [{ id: 'main', state: 'idle', open: [], lastPresence: 0 }],
      routerReleased: [],
    })
  })

test('a parked subagent that resumes while a registration is in flight stays out of what the router last named ' +
  'released, so its release before the recovery start is answered follows that start', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await call($, clock, router, { ...bash('bg-3')[0], agentId: 'agent-1' }, bash('bg-3')[1])
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await complete($, clock)
    const settled = told(router).length
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok({
        ...ack,
        agents: [
          { agent_id: 'main', state: 'parked', request_generation: 1 },
          { agent_id: 'agent-1', state: 'released', request_generation: 2 },
        ],
      })
    })
    await clock.advance(25000)
    // The run is still announced while the registration is out, so the resumed turn queues a busy state alone.
    await step($, clock, 'agent-1')
    // The refused heartbeat goes out again behind the registration. The released record left the engine since, so the
    // busy state meets unknown_agent, and the turn ends while the recovery start is out.
    router.answer((_body, ack) => ok(ack))
    router.answer(() => ({ status: 409, body: { code: 'unknown_agent' } }))
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await clock.advance(2000)
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    await complete($, clock, 'agent-1')
    await clock.advance(2000)
    expect(told(router).slice(settled)).toEqual([
      'session_start',
      'state agent-1 busy',
      'agent_start agent-1',
      'state agent-1 released',
      'state main idle',
    ])
    expect(router.values.get('model')).toMatchObject({ routerReleased: [] })
  })

test('a busy state queued before a delayed registration answer keeps the subagent out of what the router last named ' +
  'released, so a release while the recovery start waits out its backoff follows that start', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await call($, clock, router, { ...bash('bg-3')[0], agentId: 'agent-1' }, bash('bg-3')[1])
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await complete($, clock)
    const settled = told(router).length
    // The heartbeat's refusal is slow, so the resumed turn's busy state waits behind the registration it brings.
    router.answer(async () => {
      await clock.sleep(1000)
      return { status: 409, body: { code: 'unknown_instance' } }
    })
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok({
        ...ack,
        agents: [
          { agent_id: 'main', state: 'parked', request_generation: 1 },
          { agent_id: 'agent-1', state: 'released', request_generation: 2 },
        ],
      })
    })
    // The refused heartbeat goes out again behind the registration. The released record left the engine since, and
    // the recovery start meets a 503, so it waits out the backoff while the turn ends.
    router.answer((_body, ack) => ok(ack))
    router.answer(() => ({ status: 409, body: { code: 'unknown_agent' } }))
    router.answer(() => ({ status: 503, body: { code: 'quiesced' } }))
    await clock.advance(25000)
    await step($, clock, 'agent-1')
    await clock.advance(3000)
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    await complete($, clock, 'agent-1')
    await clock.advance(1000)
    expect(told(router).slice(settled)).toEqual([
      'session_start',
      'state agent-1 busy',
      'agent_start agent-1',
      'agent_start agent-1',
      'state agent-1 released',
      'state main idle',
    ])
    expect(router.values.get('model')).toMatchObject({ routerReleased: [] })
  })

test('an acknowledgment that omits main restates main without announcing it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer((_body, ack) => ok({ ...ack, agents: [] }))
  await start($, clock)
  expect(told(router)).toEqual(['session_start', 'state main busy'])
})

test('an agent the router holds and the client runs after a reload joins its parent\'s open set until it ends',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    // The registration of a reloaded module finds main parked on a child the earlier load announced.
    router.setAgents([{ id: 'agent-9', status: 'running' }])
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'parked', request_generation: 1 },
        { agent_id: 'agent-9', state: 'busy', request_generation: 3 },
      ],
    }))
    await start($, clock)
    await complete($, clock)
    router.setAgents([{ id: 'agent-9', status: 'completed' }])
    await complete($, clock, 'agent-9')
    expect(told(router)).toEqual([
      'session_start',
      'state main busy',
      'state agent-9 busy',
      'state main parked background',
      'state agent-9 released',
      'state main idle',
    ])
  })

test('a registration whose read of the client\'s agents fails releases no agent that only the router holds',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'busy', request_generation: 1 },
        { agent_id: 'agent-9', state: 'busy', request_generation: 3 },
      ],
    }))
    // Without the list nothing shows whether agent-9 still runs.
    router.denyList('another hook refuses the read')
    await start($, clock)
    expect(told(router)).toEqual(['session_start'])
  })

test('a registration whose list read the host refuses still schedules its heartbeat', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.denyList('another hook refuses the read')
  await start($, clock)
  // The heartbeat's interval is twenty five seconds under the rig's lease.
  await clock.advance(24_999)
  expect(router.requests.map((body) => body.event)).toEqual(['session_start'])
  await clock.advance(1)
  expect(router.requests.map((body) => body.event)).toEqual(['session_start', 'heartbeat'])
  expect(router.times).toEqual([T0, T0 + 25_000])
})

test('a loop the client\'s list never names counts for main and is never announced', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await complete($, clock)
  // A fork after main's turn: its request is main's work, and its end rests main again.
  await step($, clock, 'fork-1')
  await complete($, clock, 'fork-1')
  // A fork inside main's turn changes nothing while that turn runs.
  await submit($, clock, 'composer')
  await step($, clock)
  await step($, clock, 'fork-2')
  await complete($, clock, 'fork-2')
  // A workflow's agent is no router agent, and the command it starts is its parent's.
  await $.agent.spawn({
    prompt: '',
    description: '',
    subagentType: 'general-purpose',
    workflow: { runId: 'wf_1', agentIndex: 1 },
  } as Parameters<Engine['agent']['spawn']>[0])
  await clock.settle()
  await call($, clock, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
  await step($, clock, 'agent-1')
  await complete($, clock, 'agent-1')
  await complete($, clock)
  await clock.advance(25000)
  expect(told(router)).toEqual([
    'session_start',
    'state main idle',
    'state main busy',
    'state main idle',
    'activity main prompt',
    `state main parked background ${T0 + 1800000}`,
  ])
})

test('a real prompt closes the background commands whose notification never came', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1'))
  await complete($, clock)
  await submit($, clock, 'peer')
  await submit($, clock, 'composer')
  await complete($, clock)
  expect(states(router)).toEqual([`state main parked background ${T0 + 1800000}`, 'state main idle'])
})

// A plugin that raises a background command on the session's loop when a phone attaches.
const RAISER = {
  name: 'raiser',
  register: (on: On): void => {
    on('session.attach', async ($, e, next) => {
      await $.tool.call({ tool: 'Bash', command: 'sleep 600', run_in_background: true } as
        Parameters<Engine['tool']['call']>[0])
      return next(e)
    })
  },
}

test('a tool call another plugin raises is not the model\'s work, though what it starts is the session\'s',
  { ...CONFIGURED, plugins: [RAISER] }, async ($, on) => {
    const { clock, router } = host(on)
    on('session.attach', (_$, e) => ({ clientId: e.clientId }))
    await start($, clock)
    await complete($, clock)
    router.answerTool(() => bash('bg-1')[1])
    await $.session.attach({ surface: 'mobile', clientId: 'phone' } as Parameters<Engine['session']['attach']>[0])
    await clock.settle()
    expect(states(router)).toEqual(['state main idle', `state main parked background ${T0 + 1800000}`])
  })

test('a command leaves its open set only when a stop event\'s registry no longer runs it', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    for (const [task, timeout] of [['bg-1', 60000], ['bg-2', 120000], ['bg-3', 180000], ['bg-4', 240000],
      ['bg-5', 300000]] as const) {
      await call($, clock, router, ...bash(task, timeout))
    }
    await complete($, clock)
    const settled = states(router).length
    // A registry that still runs every command, pending or running, leaves the set as it is, whichever loop's stop
    // carries it.
    const all = (status: string) =>
      ['bg-1', 'bg-2', 'bg-3', 'bg-4', 'bg-5'].map((id) => ({ id, type: 'shell', status }))
    await stop($, clock, all('running'))
    await stop($, clock, all('pending'))
    await stop($, clock, all('running'), 'agent-9')
    expect(states(router).slice(settled)).toEqual([])
    // A command the registry lists as ended, whatever ended it, leaves the set, as does one it no longer lists.
    const remaining = ['bg-1', 'bg-2', 'bg-3', 'bg-4', 'bg-5']
    const ended = [['bg-5', 'completed'], ['bg-4', 'failed'], ['bg-3', 'killed'], ['bg-2', 'stopped']] as const
    for (const [task, status] of ended) {
      remaining.splice(remaining.indexOf(task), 1)
      await stop($, clock, [
        ...remaining.map((id) => ({ id, type: 'shell', status: 'running' })),
        { id: task, type: 'shell', status },
      ])
    }
    await stop($, clock, [])
    expect(states(router).slice(settled)).toEqual([
      `state main parked background ${T0 + 240000}`,
      `state main parked background ${T0 + 180000}`,
      `state main parked background ${T0 + 120000}`,
      `state main parked background ${T0 + 60000}`,
      'state main idle',
    ])
  })

test('a release still queued when the agent\'s next turn starts goes out before its new announcement', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await complete($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    await clock.advance(2000)
    expect(told(router).slice(3)).toEqual([
      'state main parked background',
      'state agent-1 released',
      'state main parked background',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

test('an agent released before its announcement went out is announced again for its next turn', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await submit($, clock, 'composer')
    await spawn($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    await clock.advance(2000)
    expect(told(router).slice(1)).toEqual([
      'activity main prompt',
      'agent_start agent-1',
      'state agent-1 released',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

test('a release refused once is sent again before the agent\'s new announcement', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  router.setAgents([{ id: 'agent-1', status: 'waiting' }])
  router.answer(async () => {
    await clock.sleep(1000)
    return { status: 503, body: { code: 'quiesced' } }
  })
  await complete($, clock, 'agent-1')
  await step($, clock, 'agent-1')
  await clock.advance(1000)
  await clock.advance(1000)
  expect(told(router).slice(2)).toEqual([
    'agent_start agent-1',
    'state agent-1 released',
    'state agent-1 released',
    'agent_start agent-1',
    'state agent-1 busy',
  ])
})

test('a second release of an agent drops the run it ended and keeps the first, with no second start', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await complete($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    await complete($, clock, 'agent-1')
    await clock.advance(2000)
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'state main parked background',
      'state agent-1 released',
      'state main idle',
    ])
  })

test('a release queued behind the agent\'s start in flight is followed by a new start for its next turn', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await spawn($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    await clock.advance(2000)
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'state agent-1 released',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

test('a start answered after the agent\'s release leaves it unannounced, so its next turn starts it again',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await spawn($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await clock.advance(2000)
    await clock.advance(1000)
    await step($, clock, 'agent-1')
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'state agent-1 released',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
    expect(router.refusals).toEqual([])
  })

// Main parked on a subagent that parks on its own commands, then a registration whose answer names the subagent
// released, as the router does once the park's ceiling released it.
async function releasedByRouter($: Engine, clock: MockClock, router: FakeRouter,
  commands = [bash('bg-3')]): Promise<void> {
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  for (const [input, result] of commands) await call($, clock, router, { ...input, agentId: 'agent-1' }, result)
  router.setAgents([{ id: 'agent-1', status: 'waiting' }])
  await complete($, clock, 'agent-1')
  await complete($, clock)
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  router.answer((_body, ack) => ok({
    ...ack,
    agents: [
      { agent_id: 'main', state: 'parked', request_generation: 1 },
      { agent_id: 'agent-1', state: 'released', request_generation: 2 },
    ],
  }))
  await clock.advance(25000)
}

const PARKED_ON_AGENT = [
  { id: 'main', state: 'parked', open: [{ id: 'agent-1', kind: 'subagent' }], lastPresence: 0 },
  {
    id: 'agent-1', parent: 'main', state: 'parked', open: [{ id: 'bg-3', kind: 'command', deadline: T0 + 1800000 }],
    lastPresence: 0,
  },
]

test('a subagent the router last named released is written with the tracked work', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await releasedByRouter($, clock, router)
  expect(router.values.get('model')).toEqual({
    id: 'session-a',
    agents: PARKED_ON_AGENT,
    crons: [],
    released: [],
    routerReleased: ['agent-1'],
  })
})

test('a reload keeps a subagent the router last named released unannounced when the registration\'s answer omits it',
  CONFIGURED, async ($, on) => {
    const saved = { id: 'session-a', agents: PARKED_ON_AGENT, crons: [], released: [], routerReleased: ['agent-1'] }
    const { clock, router } = reloaded(on, saved)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [{ agent_id: 'main', state: 'parked', park_kind: 'background', request_generation: 1 }],
    }))
    await start($, clock)
    expect(told(router)).toEqual(['session_start'])
    await step($, clock, 'agent-1')
    expect(told(router)).toEqual(['session_start', 'agent_start agent-1', 'state agent-1 busy'])
  })

test('a clear drops what the router last named released, so the subagent is announced afresh under the new id',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await releasedByRouter($, clock, router)
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [{ agent_id: 'main', state: 'parked', request_generation: 1 }],
    }))
    await clock.advance(25000)
    expect(router.values.get('model')).toMatchObject({ id: 'session-a', routerReleased: ['agent-1'] })
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    router.setAgents([{ id: 'agent-1', status: 'running' }])
    await submit($, clock, 'composer')
    expect(router.values.get('model')).toMatchObject({ id: 'session-b', routerReleased: [] })
    await step($, clock, 'agent-1')
    expect(under(router, 'session-b')).toEqual([
      'session_start',
      'activity main prompt',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

test('the end of the open work of a subagent the router last named released drops it with no report', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await releasedByRouter($, clock, router)
    const settled = told(router).length
    // The next stop event's registry no longer runs the subagent's command, so its work is done.
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    expect(told(router).slice(settled)).toEqual(['state main idle'])
    expect(router.values.get('model')).toEqual({
      id: 'session-a',
      agents: [{ id: 'main', state: 'idle', open: [], lastPresence: 0 }],
      crons: [],
      released: ['agent-1'],
      routerReleased: [],
    })
  })

test('one stop event that ends two commands of a released subagent reports main\'s idle alone', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    // The command the stop removes first holds the later deadline, so its removal alone would move the park.
    await releasedByRouter($, clock, router, [bash('bg-3'), bash('bg-4', 60000)])
    const settled = told(router).length
    await stop($, clock, [{ id: 'agent-1', type: 'subagent', status: 'running' }])
    expect(told(router).slice(settled)).toEqual(['state main idle'])
  })

test('a registration answered while the agent\'s release waits does not adopt it again from the client\'s list',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await complete($, clock)
    // The heartbeat finds the session gone, and the registration's answer, which still names the agent the router
    // holds, lands after the agent's run ended while the client still lists it as waiting.
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await clock.advance(25000)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    const settled = told(router).length
    await clock.advance(2000)
    // The queued release ends the run the answer names, so the worker stays released and main idle until the
    // client spawns the worker again or gives it a turn.
    expect(told(router).slice(settled)).toEqual(['state agent-1 released', 'state main idle'])
    await clock.advance(25000)
    expect(told(router).slice(settled)).toEqual(['state agent-1 released', 'state main idle'])
    await step($, clock, 'agent-1')
    expect(told(router).slice(settled + 2)).toEqual([
      'state main parked background',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

test('a start refused with a 503 while its run\'s release and the next run wait is sent again ahead of the release',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answer(async () => {
      await clock.sleep(2000)
      return { status: 503, body: { code: 'quiesced' } }
    })
    await spawn($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    await clock.advance(2000)
    await clock.advance(1000)
    // The router never took the first start, so the release that ends its run follows a start it did take.
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'agent_start agent-1',
      'state agent-1 released',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
    expect(router.refusals.map((answer) => answer.status)).toEqual([503])
  })

test('a release refused with a 503 while the next run and its release wait is sent again in place of that run',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    router.answer(async () => {
      await clock.sleep(2000)
      return { status: 503, body: { code: 'quiesced' } }
    })
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    await complete($, clock, 'agent-1')
    await clock.advance(2000)
    await clock.advance(1000)
    // The router still holds the agent from its first run, so a start for the second would meet agent_exists.
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'state agent-1 released',
      'state agent-1 released',
    ])
    expect(router.refusals.map((answer) => answer.status)).toEqual([503])
  })

test('a wakeup answered with no time, as for a loop that aged out, cancels the pending one and adds none',
  CONFIGURED, async ($, on) => {
    const at = local(14, 10, 0)
    const { clock, router } = host(on, at)
    await start($, clock)
    await submit($, clock, 'composer')
    await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: 90, reason: 'waiting', prompt: 'go on' },
      { scheduledFor: at + 90000, clampedDelaySeconds: 90, wasClamped: false })
    await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: 90, reason: 'waiting', prompt: 'go on' },
      { scheduledFor: 0, clampedDelaySeconds: 0, wasClamped: false })
    await complete($, clock)
    expect(states(router)).toEqual(['state main idle'])
  })

test('a prompt typed during main\'s turn keeps the commands that turn started', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1', 60000))
  await complete($, clock)
  await submit($, clock, 'composer')
  await step($, clock)
  await call($, clock, router, ...bash('bg-2', 120000))
  await clock.advance(3000)
  await submit($, clock, 'composer', 'and the tests too', 'turn-1')
  await complete($, clock)
  // A later turn that a notification started holds none of the earlier turn's commands as its own.
  await submit($, clock, 'task-notification', 'progress')
  await step($, clock)
  await submit($, clock, 'composer', 'stop the build', 'turn-2')
  await complete($, clock)
  expect(states(router)).toEqual([
    `state main parked background ${T0 + 60000}`,
    `state main parked background ${T0 + 120000}`,
    'state main busy',
    'state main idle',
  ])
})

test('a prompt a lower hook drops leaves main\'s state and commands as they were', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1', 60000))
  await complete($, clock)
  const settled = told(router).length
  router.answerSubmit(() => ({ drop: 'no' }))
  await submit($, clock, 'composer')
  // The router lost the session, so the tick registers again, and the mod restates main where the answer's busy
  // differs from what it holds.
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual(['session_start', `state main parked background ${T0 + 60000}`])
})

test('a prompt whose chain finishes after a clear changes nothing', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The hooks beneath hold the prompt for two seconds, and the person clears the conversation meanwhile.
  router.answerSubmit(async () => {
    await clock.sleep(2000)
    return { text: 'hi' }
  })
  const held = $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } as { kind: 'composer' }, wait: false })
  await clock.settle()
  await end($, clock, 'clear', 'session-a')
  router.setId('session-b')
  await clock.advance(2000)
  await held
  await clock.settle()
  expect(under(router, 'session-a')).toEqual(['session_start', 'session_end'])
  expect(under(router, 'session-b')).toEqual([])
  await submit($, clock, 'composer')
  expect(under(router, 'session-b')).toEqual(['session_start', 'activity main prompt'])
})

test('a prompt whose chain finishes after a start under the new id leaves the new session alone', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    router.answerSubmit(async () => {
      await clock.sleep(2000)
      return { text: 'hi' }
    })
    const held = $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } as { kind: 'composer' }, wait: false })
    await clock.settle()
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    // The clear itself raises no start. A later start, such as a reload, or a prompt typed under the new id builds
    // the new record, and here a reload's start does so while the prompt is still held.
    await start($, clock)
    await clock.advance(2000)
    await held
    await clock.settle()
    expect(under(router, 'session-b')).toEqual(['session_start'])
  })

test('an agent the list names only after its first step is judged again at its spawn and at the tick', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await step($, clock, 'agent-1')
    await spawn($, clock)
    await step($, clock, 'agent-1')
    await complete($, clock)
    router.setAgents([{ id: 'agent-1', status: 'completed' }])
    await complete($, clock, 'agent-1')
    // A loop first met unlisted that the list names by the next tick no longer counts for main at its turn end.
    await submit($, clock, 'composer')
    await step($, clock, 'agent-7')
    await complete($, clock)
    router.setAgents([{ id: 'agent-7', status: 'running' }])
    await clock.advance(25000)
    await complete($, clock, 'agent-7')
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      'agent_start agent-1',
      'state main parked background',
      'state agent-1 released',
      'state main idle',
      'activity main prompt',
      'state main idle',
    ])
  })

test('the registration acknowledgment adopts a parent before its child, whatever the order it lists them in',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.setAgents([
      { id: 'agent-8', status: 'running', parentId: 'agent-7' },
      { id: 'agent-7', status: 'running' },
    ])
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'agent-8', state: 'busy', request_generation: 1 },
        { agent_id: 'main', state: 'busy', request_generation: 1 },
        { agent_id: 'agent-7', state: 'busy', request_generation: 1 },
      ],
    }))
    await start($, clock)
    await complete($, clock)
    router.setAgents([
      { id: 'agent-8', status: 'running', parentId: 'agent-7' },
      { id: 'agent-7', status: 'waiting' },
    ])
    await complete($, clock, 'agent-7')
    router.setAgents([
      { id: 'agent-8', status: 'completed', parentId: 'agent-7' },
      { id: 'agent-7', status: 'waiting' },
    ])
    await complete($, clock, 'agent-8')
    expect(told(router)).toEqual([
      'session_start',
      'state agent-7 busy',
      'state agent-8 busy',
      'state main parked background',
      'state agent-7 parked background',
      'state agent-8 released',
      'state agent-7 released',
      'state main idle',
    ])
  })

test('a subagent whose turn ends with the list reading it live and nothing open is released', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await complete($, clock)
    router.setAgents([{ id: 'agent-1', status: 'idle' }])
    await complete($, clock, 'agent-1')
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      'state main parked background',
      'state agent-1 released',
      'state main idle',
    ])
  })

// A plugin that raises a tool call on a subagent's loop when a phone attaches.
const LOOPER = {
  name: 'looper',
  register: (on: On): void => {
    on('session.attach', async ($, e, next) => {
      await $.tool.call({ tool: 'Read', file_path: '/tmp/x', agentId: 'agent-5' } as
        Parameters<Engine['tool']['call']>[0])
      return next(e)
    })
  },
}

test('a subagent the registration answer restates with nothing open is released', { ...CONFIGURED,
  plugins: [LOOPER] }, async ($, on) => {
  const { clock, router } = host(on)
  on('session.attach', (_$, e) => ({ clientId: e.clientId }))
  await start($, clock)
  await complete($, clock)
  // Another plugin's call on the loop of an agent the mod never met adopts it at rest, with nothing open.
  router.setAgents([{ id: 'agent-5', status: 'running' }])
  router.answerTool(() => ({ type: 'text', file: { content: '' } }))
  await $.session.attach({ surface: 'mobile', clientId: 'phone' } as Parameters<Engine['session']['attach']>[0])
  await clock.settle()
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  await clock.advance(25000)
  expect(told(router)).toEqual([
    'session_start',
    'state main idle',
    'state main parked background',
    'session_start',
    'agent_start agent-5',
    'state agent-5 released',
    'state main idle',
  ])
})

// A plugin that raises a tool call on a subagent's loop and then one on its parent's when a phone attaches.
const PAIR_LOOPER = {
  name: 'pair-looper',
  register: (on: On): void => {
    on('session.attach', async ($, e, next) => {
      for (const agentId of ['agent-6', 'agent-5']) {
        await $.tool.call({ tool: 'Read', file_path: '/tmp/x', agentId } as Parameters<Engine['tool']['call']>[0])
      }
      return next(e)
    })
  },
}

test('a subagent and its parent that the registration answer lacks get one start each, ahead of the release',
  { ...CONFIGURED, plugins: [PAIR_LOOPER] }, async ($, on) => {
    const { clock, router } = host(on)
    on('session.attach', (_$, e) => ({ clientId: e.clientId }))
    await start($, clock)
    await complete($, clock)
    // The calls adopt the child and then its parent at rest, so the parent rests on the child alone.
    router.setAgents([{ id: 'agent-5', status: 'running' }, { id: 'agent-6', status: 'running', parentId: 'agent-5' }])
    router.answerTool(() => ({ type: 'text', file: { content: '' } }))
    router.answerTool(() => ({ type: 'text', file: { content: '' } }))
    await $.session.attach({ surface: 'mobile', clientId: 'phone' } as Parameters<Engine['session']['attach']>[0])
    await clock.settle()
    router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
    await clock.advance(25000)
    expect(told(router)).toEqual([
      'session_start',
      'state main idle',
      'state main parked background',
      'session_start',
      'agent_start agent-6',
      'state agent-6 released',
      'agent_start agent-5',
      'state agent-5 released',
      'state main idle',
    ])
  })

test('a prompt from the composer, the sdk, the bridge or a Slack ping is an activity of kind prompt and other ' +
  'origins are not', CONFIGURED, async ($, on) => {
    expect(ORIGINS.filter((kind) => isRealPrompt({ kind }))).toEqual(['bridge', 'composer', 'sdk', 'slack-ping'])
    const { clock, router } = host(on)
    await start($, clock)
    await complete($, clock)
    for (const kind of ORIGINS) await submit($, clock, kind)
    expect(told(router)).toEqual([
      'session_start',
      'state main idle',
      'activity main prompt',
      'activity main prompt',
      'activity main prompt',
      'activity main prompt',
    ])
  })

test('a person editing the prompt is present at most once a minute and the presence leaves the state alone',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await complete($, clock)
    await edit($, clock)
    await clock.advance(30000)
    await edit($, clock)
    await clock.advance(60000 - 30001)
    await edit($, clock)
    await clock.advance(1)
    await edit($, clock)
    await step($, clock)
    expect(told(router)).toEqual([
      'session_start',
      'state main idle',
      'activity main presence',
      'activity main presence',
      'state main busy',
    ])
    const present = router.requests.flatMap((body, index) => body.event === 'activity' ? [router.times[index]] : [])
    expect(present).toEqual([T0, T0 + 60000])
  })

describe('unknown is never sent', () => {
  for (const [name, log] of Object.entries(LOGS)) {
    test(name, CONFIGURED, async ($, on) => {
      const { clock, router } = replayHost(on)
      await replay($, on, log, clock, router)
      expect(JSON.stringify(router.requests)).not.toContain('unknown')
      // The host refuses a body the router's decoder would, so none was refused.
      expect(router.refusals).toEqual([])
    })
  }
})

// A teammate of an agent team as Claude Code 2.1.332 names it: the client id that its loop's events and its list row
// carry, and the address `<name>@<team>` that its requests carry. A respawn under the name keeps the address.
const TEAMMATE = 'atwin-fd279390099a2a0d'
const RESPAWNED = 'atwin-5b0e3c19a7d24f86'
const ADDRESS = 'twin@session-22222222'
const AGENT_REPORTS = { options: { ...CONFIGURED.options, report_agents: true } }

test('each report of a spawned teammate names its address, which its requests carry', AGENT_REPORTS,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await $.agent.spawn({
      prompt: '',
      description: 'Review the retry loop',
      subagentType: 'general-purpose',
      name: 'twin',
      isTeammate: true,
    } as Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    await step($, clock, TEAMMATE)
    await call($, clock, router, { ...bash('bg-1')[0], agentId: TEAMMATE }, bash('bg-1')[1])
    router.setAgents([{
      id: TEAMMATE, teammateId: ADDRESS, status: 'idle', name: 'twin', description: 'Review the retry loop',
    }])
    await complete($, clock, TEAMMATE)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      'agent_facts',
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
    ])
    expect(router.requests.find((body) => body.event === 'agent_facts')).toMatchObject({ agent_id: ADDRESS })
  })

test('the tracked work keeps a teammate\'s client id beside its address for a reload', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  expect(router.values.get('model')).toMatchObject({
    agents: expect.arrayContaining([expect.objectContaining({ id: ADDRESS, clientId: TEAMMATE })]),
  })
})

test('a reload counts an event of a restored teammate\'s client id for its record ahead of any read of the list',
  CONFIGURED, async ($, on) => {
    const saved = {
      id: 'session-a',
      agents: [
        { id: 'main', state: 'parked', open: [{ id: ADDRESS, kind: 'subagent' }], lastPresence: 0 },
        {
          id: ADDRESS,
          clientId: TEAMMATE,
          parent: 'main',
          state: 'parked',
          open: [{ id: 'bg-1', kind: 'command', deadline: T0 + 60000 }],
          lastPresence: 0,
        },
      ],
      crons: [],
      released: [],
      routerReleased: [],
    }
    const { clock, router } = reloaded(on, saved)
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'parked', park_kind: 'background', request_generation: 1 },
        { agent_id: ADDRESS, state: 'parked', park_kind: 'background', deadline: T0 + 60000, request_generation: 1 },
      ],
    }))
    // The host refuses the registration's read of the client's list and the next one, so only the saved client id
    // ties the teammate's event to its record.
    router.denyList('another hook refuses the read')
    router.denyList('another hook refuses the read')
    await start($, clock)
    await step($, clock, TEAMMATE)
    expect(told(router)).toEqual(['session_start', `state ${ADDRESS} busy`])
  })

test('a registration adopts a teammate that the router holds under its address, with its child in its open set',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    // The client lists the teammate's child under the teammate's client id.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running' },
      { id: 'agent-7', status: 'running', parentId: TEAMMATE },
    ])
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'busy', request_generation: 1 },
        { agent_id: ADDRESS, state: 'busy', request_generation: 1 },
        { agent_id: 'agent-7', state: 'busy', request_generation: 1 },
      ],
    }))
    await start($, clock)
    await complete($, clock, TEAMMATE)
    expect(told(router)).toEqual([
      'session_start',
      `state ${ADDRESS} busy`,
      'state agent-7 busy',
      `state ${ADDRESS} parked background`,
    ])
  })

describe('the heartbeat keeps a respawned teammate while the list still shows the ended run beside it', () => {
  const ended = { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' }
  const running = { id: RESPAWNED, teammateId: ADDRESS, status: 'running' }
  const orders = { 'ended row first': [ended, running], 'running row first': [running, ended] }
  for (const [order, rows] of Object.entries(orders)) {
    test(order, CONFIGURED, async ($, on) => {
      const { clock, router } = host(on)
      await start($, clock)
      await submit($, clock, 'composer')
      router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
      await spawn($, clock)
      router.setAgents([ended])
      await complete($, clock, TEAMMATE)
      router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
      await spawn($, clock)
      await complete($, clock)
      router.setAgents(rows)
      await clock.advance(25000)
      expect(told(router)).toEqual([
        'session_start',
        'activity main prompt',
        `agent_start ${ADDRESS}`,
        `state ${ADDRESS} released`,
        `agent_start ${ADDRESS}`,
        'state main parked background',
      ])
    })
  }
})

// A teammate that main spawned, parked at its turn end on a background command of its own.
async function parkedTeammate($: Engine, clock: MockClock, router: FakeRouter): Promise<void> {
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  await call($, clock, router, { ...bash('bg-1')[0], agentId: TEAMMATE }, bash('bg-1')[1])
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
  await complete($, clock, TEAMMATE)
}

test('a spawn answer that moves an address to a new client id releases the earlier run ahead of the new start',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await parkedTeammate($, clock, router)
    // The client killed the parked run, and nothing of that end reached the mod before the spawn under the name.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} released`,
    ])
  })

test('a list read that moves an address to a new client id releases the earlier run ahead of the new start',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await parkedTeammate($, clock, router)
    // The new run's first step reaches the mod ahead of its spawn answer, while the list still shows the ended run.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await step($, clock, RESPAWNED)
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} released`,
    ])
  })

test('a run whose first step came ahead of its list row and that another loop\'s read adopts rests at its turn end',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await parkedTeammate($, clock, router)
    // The new run's first step reaches the mod ahead of its list row, so the step counts for main.
    await step($, clock, RESPAWNED)
    // A fork's step reads the list that names the new run at work, which moves the address to it, and the new run then
    // takes a step of its own turn and ends it with nothing open.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await step($, clock, 'fork-1')
    await step($, clock, RESPAWNED)
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} released`,
    ])
  })

test('a list read before a spawn answered leaves the address with the spawn\'s client id', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    // The first run's turn end reads a list that the client answered before the second spawn did, so it holds the
    // first run's row alone.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, TEAMMATE)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
    ])
  })

// A tool call that the host holds open, with the function that lands its result.
function heldCall($: Engine, router: FakeRouter, input: Record<string, unknown>, result: unknown):
  { land: () => void; ran: Promise<unknown> } {
  let give: (value: unknown) => void = () => undefined
  router.answerTool(() => new Promise((resolve) => {
    give = resolve
  }))
  const ran = $.tool.call({ tool_use_id: 'toolu_held', ...input } as Parameters<Engine['tool']['call']>[0])
  return { land: () => give(result), ran }
}

test('a background command of a teammate\'s call that returns behind a new run under the name is not the new run\'s',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    const { land, ran } = heldCall($, router, { ...bash('bg-1')[0], agentId: TEAMMATE }, bash('bg-1')[1])
    await clock.settle()
    // The client starts a new run under the name while the earlier run's call is out.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    land()
    await ran
    await clock.settle()
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} released`,
    ])
  })

test('a background command of a subagent\'s call that returns after a tick released it and a step adopted it again ' +
  'parks it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  const { land, ran } = heldCall($, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
  await clock.settle()
  // A tick reads a list without the subagent and releases it, and a step of its loop adopts it again.
  router.setAgents([])
  await clock.advance(25000)
  router.setAgents([{ id: 'agent-1', status: 'running' }])
  await step($, clock, 'agent-1')
  land()
  await ran
  await clock.settle()
  await complete($, clock, 'agent-1')
  expect(states(router).at(-1)).toBe(`state agent-1 parked background ${T0 + 25000 + 1800000}`)
})

test('a background command of a subagent\'s call that returns after a tick released it is filed for no agent',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    const { land, ran } = heldCall($, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
    await clock.settle()
    // A tick reads a list without the subagent and releases it, and nothing gives the id a record again.
    router.setAgents([])
    await clock.advance(25000)
    land()
    await ran
    await clock.settle()
    await complete($, clock)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      'agent_start agent-1',
      'state agent-1 released',
      'state main idle',
    ])
  })

test('a background command of a teammate\'s call whose result is filed while a new run takes the name ' +
  'is not the new run\'s', CONFIGURED, async ($, on) => {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const { clock, holdClock } = heldClock(on, { now: T0 })
  const router = fakeRouter(on, clock, { id: 'session-a' })
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  const { land, ran } = heldCall($, router, { ...bash('bg-1')[0], agentId: TEAMMATE }, bash('bg-1')[1])
  await clock.settle()
  const answer = holdClock()
  land()
  await clock.settle()
  // The client starts a new run under the name while the mod reads the clock to file the result.
  router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
  await spawn($, clock)
  answer()
  await ran
  await clock.settle()
  router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
  await complete($, clock, RESPAWNED)
  expect(told(router)).toEqual([
    'session_start',
    'activity main prompt',
    `agent_start ${ADDRESS}`,
    `state ${ADDRESS} released`,
    `agent_start ${ADDRESS}`,
    `state ${ADDRESS} released`,
  ])
})

test('a cron that a teammate\'s call creates while a new run takes the name stays the session\'s', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on, local(14, 10, 3))
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    const { land, ran } = heldCall($, router,
      { tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'tick', agentId: TEAMMATE },
      { id: '00000000', humanSchedule: 'Every 5 minutes', recurring: true })
    await clock.settle()
    // The client starts a new run under the name while the earlier run's call is out.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    land()
    await ran
    await clock.settle()
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, RESPAWNED)
    await complete($, clock)
    expect(states(router).at(-1)).toBe(`state main parked scheduled ${local(14, 10, 7, 45)}`)
  })

test('a teammate whose turn ends while the list read fails rests on what the mod holds', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.denyList('another hook refuses the read')
    await complete($, clock, TEAMMATE)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} released`,
    ])
  })

// The registration's answer for a router that holds main and each named agent as busy.
function heldBusy(router: FakeRouter, ...agents: string[]): void {
  router.answer((_body, ack) => ok({
    ...ack,
    agents: ['main', ...agents].map((id) => ({ agent_id: id, state: 'busy', request_generation: 1 })),
  }))
}

test('a registration adopts a resting teammate at rest and reports no busy for it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
  heldBusy(router, ADDRESS)
  await start($, clock)
  expect(told(router)).toEqual(['session_start', `state ${ADDRESS} released`])
})

test('a registration parks a resting teammate on its child that the answer holds', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setAgents([
    { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
    { id: 'agent-7', status: 'running', parentId: TEAMMATE },
  ])
  heldBusy(router, ADDRESS, 'agent-7')
  await start($, clock)
  expect(told(router)).toEqual(['session_start', 'state agent-7 busy', `state ${ADDRESS} parked background`])
})

test('a registration parks a resting subagent on its child that a step adopted while the registration\'s read was out',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.setAgents([
      { id: 'agent-6', status: 'idle' },
      { id: 'agent-7', status: 'running', parentId: 'agent-6' },
    ])
    heldBusy(router, 'agent-6', 'agent-7')
    // The host holds the registration's list read, and a step of the child reads the list and adopts the child ahead
    // of its parent.
    const landRegistration = router.holdList()
    await start($, clock)
    await step($, clock, 'agent-7')
    landRegistration()
    await clock.settle()
    expect(told(router).filter((line) => line.includes('agent-6'))).toEqual(['state agent-6 parked background'])
  })

test('a subagent that a registration adopts at work parks at its turn end on its teammate that the same read adopted ' +
  'first', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    // The router holds a subagent, its teammate and the teammate's child, each at work, and no record stands for them.
    router.setAgents([
      { id: 'agent-6', status: 'running' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running', parentId: 'agent-6' },
      { id: 'agent-7', status: 'running', parentId: TEAMMATE },
    ])
    heldBusy(router, 'agent-6', ADDRESS, 'agent-7')
    await start($, clock)
    // The subagent ends its turn while its teammate works.
    router.setAgents([
      { id: 'agent-6', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running', parentId: 'agent-6' },
      { id: 'agent-7', status: 'running', parentId: TEAMMATE },
    ])
    const before = told(router).length
    await complete($, clock, 'agent-6')
    expect(told(router).slice(before)).toEqual(['state agent-6 parked background'])
  })

test('a subagent that its own step adopts parks at its turn end on its teammate that a registration\'s read adopted ' +
  'first', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    // A subagent, its teammate and the teammate's child work, no record stands for them, and the router holds main
    // alone, so the registration's read adopts the teammate for its child and the subagent's own step adopts it.
    router.setAgents([
      { id: 'agent-6', status: 'running' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running', parentId: 'agent-6' },
      { id: 'agent-7', status: 'running', parentId: TEAMMATE },
    ])
    heldBusy(router)
    await start($, clock)
    await step($, clock, 'agent-6')
    // The subagent ends its turn while its teammate works.
    router.setAgents([
      { id: 'agent-6', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running', parentId: 'agent-6' },
      { id: 'agent-7', status: 'running', parentId: TEAMMATE },
    ])
    const before = told(router).length
    await complete($, clock, 'agent-6')
    expect(told(router).slice(before)).toEqual(['state agent-6 parked background'])
  })

test('a failed turn-end read that returns behind the agent\'s next run rests nothing', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  // The subagent's turn ends, and the host holds that turn end's list read past the read's limit.
  router.delayList(70_000)
  const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
    agentId: 'agent-1' })
  await clock.settle()
  // The agent's next turn ends on a read that answers without its row, so the mod releases it, and a step of its loop
  // adopts it again.
  router.setAgents([])
  await complete($, clock, 'agent-1')
  router.setAgents([{ id: 'agent-1', status: 'running' }])
  await step($, clock, 'agent-1')
  // The held read ends at its limit, behind the record of the next run.
  await clock.advance(5000)
  await ending
  expect(told(router).slice(-2)).toEqual(['agent_start agent-1', 'state agent-1 busy'])
})

test('a subagent parked behind a failed turn-end read parks again at the end of its workflow agent\'s turn',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await step($, clock, 'agent-1')
    await call($, clock, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
    // A workflow's agent under the subagent: its steps and its turn end count for the subagent.
    await $.agent.spawn({
      prompt: '',
      description: '',
      subagentType: 'general-purpose',
      workflow: { runId: 'wf_1', agentIndex: 1 },
      parentAgentId: 'agent-1',
    } as Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    router.denyList('another hook refuses the read')
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-2')
    await complete($, clock, 'agent-2')
    expect(states(router).slice(-2)).toEqual([
      'state agent-1 busy',
      `state agent-1 parked background ${T0 + 1800000}`,
    ])
  })

test('a subagent parked at a listed turn end parks again at the end of its workflow agent\'s turn', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await step($, clock, 'agent-1')
    await call($, clock, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
    // A workflow's agent under the subagent: its steps and its turn end count for the subagent.
    await $.agent.spawn({
      prompt: '',
      description: '',
      subagentType: 'general-purpose',
      workflow: { runId: 'wf_1', agentIndex: 1 },
      parentAgentId: 'agent-1',
    } as Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    // The subagent's turn ends on a list that reads it at rest.
    router.setAgents([{ id: 'agent-1', status: 'idle' }])
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-2')
    await complete($, clock, 'agent-2')
    expect(states(router).slice(-2)).toEqual([
      'state agent-1 busy',
      `state agent-1 parked background ${T0 + 1800000}`,
    ])
  })

test('a turn-end list answer behind a step of the agent\'s next turn leaves it busy', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  // The mod meets a subagent at a step of its first turn.
  router.setAgents([{ id: 'agent-1', status: 'running' }])
  await step($, clock, 'agent-1')
  // That turn ends on a list that reads the subagent at rest, and the host holds the read.
  router.setAgents([{ id: 'agent-1', status: 'idle' }])
  const landEnd = router.holdList()
  const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
    agentId: 'agent-1' })
  await clock.settle()
  // A step of the subagent's next turn lands while the read is out.
  await step($, clock, 'agent-1')
  landEnd()
  await ending
  await clock.settle()
  expect(told(router)).toEqual(['session_start', 'activity main prompt', 'agent_start agent-1', 'state agent-1 busy'])
})

test('a failed turn-end read behind a step of the agent\'s next turn leaves it busy', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.setAgents([{ id: 'agent-1', status: 'running' }])
  await step($, clock, 'agent-1')
  // The subagent's turn ends, and the host holds that turn end's list read past the read's limit.
  router.delayList(70_000)
  const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
    agentId: 'agent-1' })
  await clock.settle()
  // A step of the subagent's next turn lands while the read is out, and the read ends at its limit with no list.
  await step($, clock, 'agent-1')
  await clock.advance(5000)
  await ending
  expect(told(router)).toEqual(['session_start', 'activity main prompt', 'agent_start agent-1', 'state agent-1 busy'])
})

test('a turn-end list answer behind a call that gave the agent a record again rests nothing', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    // The subagent's turn ends on a list that reads it at rest, and the host holds that read.
    router.setAgents([{ id: 'agent-1', status: 'idle' }])
    const landEnd = router.holdList()
    const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
      agentId: 'agent-1' })
    await clock.settle()
    // The agent's next turn ends on a read without its row, so the mod releases it, and a call of its loop gives it a
    // record again with a background command.
    router.setAgents([])
    await complete($, clock, 'agent-1')
    router.setAgents([{ id: 'agent-1', status: 'running' }])
    await call($, clock, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
    landEnd()
    await ending
    await clock.settle()
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      'agent_start agent-1',
      'state agent-1 released',
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

test('a turn-end list answer behind a step that gave the teammate its address leaves it busy', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The mod met no spawn answer of the teammate, so its turn end is the first event of it, and the client id stands
    // for no address yet. The list reads the teammate at rest, and the host holds the read.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
    const landEnd = router.holdList()
    const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
      agentId: TEAMMATE })
    await clock.settle()
    // A step of the teammate's next turn lands while the read is out. Its own read gives the client id the address.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    await step($, clock, TEAMMATE)
    landEnd()
    await ending
    await clock.settle()
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
    ])
  })

test('a turn-end list answer behind a new run under the teammate\'s name rests nothing', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The mod meets the teammate first at a turn end that reads it at rest, so its client id holds the address and no
    // record stands under it.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, TEAMMATE)
    // Its next turn ends with no step that the mod met, and the host holds that turn end's list read.
    router.delayList(2000)
    const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
      agentId: TEAMMATE })
    await clock.settle()
    // Main starts a new run under the name and ends its own turn, parked on that run.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    await complete($, clock)
    // The held read answers with the new run as its one row.
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
    const before = told(router).length
    await clock.advance(2000)
    await ending
    await clock.settle()
    expect(told(router).slice(before)).toEqual([])
  })

test('a call whose own list read the order held back is filed for its teammate behind one more read', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The mod never met a spawn's answer under the name. A loop that the list does not name asks for the list while the
    // earlier run is its one row, and the host holds that read.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    const landFirst = router.holdList()
    const first = heldStep($, 'fork-1')
    await clock.settle()
    // The earlier run left the list. The new run's call asks next, and the host holds that read with the new run as
    // its one row.
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
    const landOwn = router.holdList()
    router.answerTool(() => bash('bg-1')[1])
    const ran = $.tool.call({ tool_use_id: 'toolu_held_back', ...bash('bg-1')[0], agentId: RESPAWNED } as
      Parameters<Engine['tool']['call']>[0])
    await clock.settle()
    // The first read lands and gives the address to the earlier run, and the call's read lands behind it.
    landFirst()
    await first
    landOwn()
    await ran
    await clock.settle()
    await step($, clock, RESPAWNED)
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
    ])
  })

test('a call whose second list read does not answer counts for no agent', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
  const landFirst = router.holdList()
  const first = heldStep($, 'fork-1')
  await clock.settle()
  router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
  const landOwn = router.holdList()
  router.answerTool(() => bash('bg-1')[1])
  const ran = $.tool.call({ tool_use_id: 'toolu_unread', ...bash('bg-1')[0], agentId: RESPAWNED } as
    Parameters<Engine['tool']['call']>[0])
  await clock.settle()
  landFirst()
  await first
  // The host refuses the read that the mod asks behind the held one.
  router.denyList('another hook refuses the read')
  landOwn()
  await ran
  await clock.settle()
  await complete($, clock)
  expect(told(router)).toEqual(['session_start', 'activity main prompt', 'state main idle'])
})

test('a call\'s second list answer for a session that a clear replaced starts no agent', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    const landFirst = router.holdList()
    const first = heldStep($, 'fork-1')
    await clock.settle()
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
    const landOwn = router.holdList()
    router.answerTool(() => bash('bg-1')[1])
    const ran = $.tool.call({ tool_use_id: 'toolu_cleared', ...bash('bg-1')[0], agentId: RESPAWNED } as
      Parameters<Engine['tool']['call']>[0])
    await clock.settle()
    landFirst()
    await first
    // The host holds the read that the mod asks behind the held one, and a clear puts another session in place.
    const landAgain = router.holdList()
    landOwn()
    await clock.settle()
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    await submit($, clock, 'composer')
    landAgain()
    await ran
    await clock.settle()
    expect(under(router, 'session-b')).toEqual(['session_start', 'activity main prompt'])
  })

test('a call whose second list answer lacks its row counts for no agent', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
  const landFirst = router.holdList()
  const first = heldStep($, 'fork-1')
  await clock.settle()
  router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
  const landOwn = router.holdList()
  router.answerTool(() => bash('bg-1')[1])
  const ran = $.tool.call({ tool_use_id: 'toolu_gone', ...bash('bg-1')[0], agentId: RESPAWNED } as
    Parameters<Engine['tool']['call']>[0])
  await clock.settle()
  landFirst()
  await first
  // The read that the mod asks behind the held one answers a list that holds no row.
  router.setAgents([])
  landOwn()
  await ran
  await clock.settle()
  await complete($, clock)
  expect(told(router)).toEqual(['session_start', 'activity main prompt', 'state main idle'])
})

test('a list read gives a released teammate\'s address to a new run under its name', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  // No list read has named the run's row, and a tick's read lacks it, so the mod releases the run.
  router.setAgents([])
  await clock.advance(25000)
  // The mod met no spawn answer of the new run. Its first step reads a list that names it at work under the name.
  router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
  await step($, clock, RESPAWNED)
  expect(told(router)).toEqual([
    'session_start',
    'activity main prompt',
    `agent_start ${ADDRESS}`,
    `state ${ADDRESS} released`,
    `agent_start ${ADDRESS}`,
    `state ${ADDRESS} busy`,
  ])
})

test('a spawn answer that arrives behind its run\'s end takes no address from the run in its place', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The client answers the first run's spawn a second later. Meanwhile a step of that run meets its address in the
    // list.
    router.answerSpawn(async () => {
      await clock.sleep(1000)
      return { agentId: TEAMMATE, teammateId: ADDRESS }
    })
    const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore' } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    await step($, clock, TEAMMATE)
    // The first run ends, and a new run under the name takes a step and starts a background command.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await step($, clock, RESPAWNED)
    await call($, clock, router, { ...bash('bg-1')[0], agentId: RESPAWNED }, bash('bg-1')[1])
    // The first run's spawn answer lands behind its run's end.
    await clock.advance(1000)
    await spawning
    await clock.settle()
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
    ])
  })

test('a workflow agent of a teammate\'s earlier run rests nothing of the run that took the name', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    // The teammate starts a workflow's agent, whose events count for it. The host names that agent `agent-2`.
    await $.agent.spawn({
      prompt: '',
      description: '',
      subagentType: 'general-purpose',
      workflow: { runId: 'wf_1', agentIndex: 1 },
      parentAgentId: TEAMMATE,
    } as Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    // A new run takes the name, and the earlier run's workflow agent ends its turn.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    await complete($, clock, 'agent-2')
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
    ])
  })

test('a teammate\'s own late spawn answer leaves its workflow agent with it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  // The client answers the teammate's spawn a second later. Meanwhile a step of the run meets its address in the list.
  router.answerSpawn(async () => {
    await clock.sleep(1000)
    return { agentId: TEAMMATE, teammateId: ADDRESS }
  })
  const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore' } as
    Parameters<Engine['agent']['spawn']>[0])
  await clock.settle()
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
  await step($, clock, TEAMMATE)
  // The teammate starts a workflow's agent, whose events count for it. The host numbers a spawn when it answers, so it
  // names that agent `agent-1` while the teammate's own spawn waits.
  await $.agent.spawn({
    prompt: '',
    description: '',
    subagentType: 'general-purpose',
    workflow: { runId: 'wf_1', agentIndex: 1 },
    parentAgentId: TEAMMATE,
  } as Parameters<Engine['agent']['spawn']>[0])
  await clock.settle()
  // The held answer names the address's holder again, and the workflow agent then starts a background command.
  await clock.advance(1000)
  await spawning
  await clock.settle()
  await call($, clock, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
  await complete($, clock, TEAMMATE)
  expect(told(router)).toEqual([
    'session_start',
    'activity main prompt',
    `agent_start ${ADDRESS}`,
    `state ${ADDRESS} busy`,
    `state ${ADDRESS} parked background ${T0 + 1000 + 1800000}`,
  ])
})

test('a list read that moves a teammate\'s address to a resting run parks that run on a child that the read names ' +
  'first', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The teammate is started again under its name and rests, and its new run starts a teammate of its own. No spawn
    // answer of that child reached the mod, so the heartbeat's read is the first that names it.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
    ])
    await clock.advance(25000)
    expect(told(router)).toEqual([
      ...RESTING_PARENT,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `agent_start ${SECOND_ADDRESS}`,
      `state ${SECOND_ADDRESS} busy`,
      `state ${ADDRESS} parked background`,
    ])
  })

test('a list read that moves a teammate\'s address to a resting run whose child rests too gives that run no record',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The teammate is started again under its name and rests, and so does the teammate that its new run started. No
    // spawn answer of that child reached the mod.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: RESPAWNED },
      // The client lists a subagent for a while behind its end, and an ended child holds nothing open.
      { id: 'agent-2', status: 'completed', parentId: RESPAWNED },
    ])
    await clock.advance(25000)
    expect(told(router)).toEqual([
      ...RESTING_PARENT,
      `state ${ADDRESS} released`,
      'state agent-1 released',
    ])
  })

test('a list read that moves a teammate\'s address to a resting run leaves a child that holds its record with its ' +
  'open command', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The teammate's new run spawns a teammate of its own ahead of any read that names the run, and that child starts a
    // background command.
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, RESPAWNED)
    await call($, clock, router, { ...bash('bg-1')[0], agentId: SECOND }, bash('bg-1')[1])
    // A heartbeat reads the new run at rest under the earlier one's name while its child works.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
    ])
    await clock.advance(25000)
    // The child's turn ends while its command runs.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: RESPAWNED },
    ])
    await complete($, clock, SECOND)
    expect(states(router).filter((line) => line.includes(SECOND_ADDRESS)).slice(-1)).toEqual([
      `state ${SECOND_ADDRESS} parked background ${T0 + 1800000}`,
    ])
  })

test('a child spawn that lands behind the start that turns the reports on leaves its resting parent run parked on it',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The router refuses the next prompt's report, which turns the reports off. The teammate is started again under its
    // name while they are off, so its spawn answer gives it nothing, and the new run spawns a teammate of its own whose
    // answer the client holds for a second.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock, 'agent-1')
    router.answerSpawn(async () => {
      await clock.sleep(1000)
      return { agentId: SECOND, teammateId: SECOND_ADDRESS }
    })
    const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore', parentAgentId: RESPAWNED } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    // A start turns the reports on again while the child's spawn is out, so the child's answer lands while the new run
    // holds no address, and the child then starts a background command.
    await start($, clock)
    await clock.advance(1000)
    await spawning
    await clock.settle()
    await call($, clock, router, { ...bash('bg-1')[0], agentId: SECOND }, bash('bg-1')[1])
    // The new run ends its turn at rest while its child works.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
    ])
    const before = told(router).length
    await complete($, clock, RESPAWNED)
    expect(told(router).slice(before)).toEqual([
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} parked background`,
    ])
  })

// Behind `restingParent`: the router refuses the next prompt's report, which turns the reports off. The teammate is
// started again under its name while they are off, so its spawn answer gives it nothing, and the new run spawns a
// teammate of its own whose answer the client holds for a second. A start turns the reports on again while the child's
// spawn is out, so the child's answer files it under main, and the child then starts a background command. A
// heartbeat's read is the first that names the new run, at work while its child works.
async function respawnedAtWork($: Engine, clock: MockClock, router: FakeRouter): Promise<void> {
  router.answer(() => ({ status: 401 }))
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
  await spawn($, clock, 'agent-1')
  router.answerSpawn(async () => {
    await clock.sleep(1000)
    return { agentId: SECOND, teammateId: SECOND_ADDRESS }
  })
  const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore', parentAgentId: RESPAWNED } as
    Parameters<Engine['agent']['spawn']>[0])
  await clock.settle()
  await start($, clock)
  await clock.advance(1000)
  await spawning
  await clock.settle()
  await call($, clock, router, { ...bash('bg-1')[0], agentId: SECOND }, bash('bg-1')[1])
  router.setAgents([
    { id: 'agent-1', status: 'idle' },
    { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
    { id: RESPAWNED, teammateId: ADDRESS, status: 'running', parentId: 'agent-1' },
    { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
  ])
  await clock.advance(25000)
}

test('a child spawn that lands behind the start that turns the reports on leaves its parent run adopted at work ' +
  'parked on it', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    await respawnedAtWork($, clock, router)
    // The read leaves the new run busy, with the child moved under it and in its open set.
    expect(router.values.get('model')).toMatchObject({
      agents: expect.arrayContaining([
        expect.objectContaining({ id: ADDRESS, state: 'busy', open: [{ id: SECOND_ADDRESS, kind: 'subagent' }] }),
        expect.objectContaining({ id: SECOND_ADDRESS, parent: ADDRESS }),
      ]),
    })
    // The new run ends its turn while its child works.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
    ])
    const before = told(router).length
    await complete($, clock, RESPAWNED)
    expect(told(router).slice(before)).toEqual([`state ${ADDRESS} parked background`])
  })

test('a child spawn that lands behind the start that turns the reports on leaves its parent run adopted at work ' +
  'parked on it where the earlier run under the name was released', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The earlier run ends while the reports are on, so it and its resting parent, which held nothing else open, are
    // released.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
    ])
    await complete($, clock, TEAMMATE)
    await respawnedAtWork($, clock, router)
    // The new run ends its turn while its child works.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
    ])
    const before = told(router).length
    await complete($, clock, RESPAWNED)
    expect(told(router).slice(before)).toEqual([`state ${ADDRESS} parked background`])
  })

test('a run adopted at work under a parent with no record keeps a resting main parked once its moved child ends',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The earlier run ends while the reports are on, so it and its resting parent, which held nothing else open, are
    // released.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
    ])
    await complete($, clock, TEAMMATE)
    await respawnedAtWork($, clock, router)
    // Main ends its turn, and the child ends ahead of the new run's turn end.
    await complete($, clock)
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'completed', parentId: RESPAWNED },
    ])
    const before = told(router).length
    await complete($, clock, SECOND)
    expect(told(router).slice(before)).toEqual([`state ${SECOND_ADDRESS} released`])
  })

test('a teammate first started while the reports are off parks at its turn end on a teammate of its own that the ' +
  'registration\'s read names at work', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The router refuses the next prompt's report, which turns the reports off. Main starts a teammate while they are
    // off, so its spawn answer gives it nothing, and the teammate starts a teammate of its own.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, TEAMMATE)
    // A start turns the reports on again, and its registration's read is the first that names the two, both at work.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    await start($, clock)
    // The teammate ends its turn while its child works.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    const before = told(router).length
    await complete($, clock, TEAMMATE)
    expect(told(router).slice(before)).toEqual([`state ${ADDRESS} parked background`])
  })

test('a teammate first started while the reports are off parks at its turn end on a resting teammate of its own ' +
  'whose spawn answer lands behind the registration\'s read', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The router refuses the next prompt's report, which turns the reports off. Main starts a teammate while they are
    // off, and the teammate starts a teammate of its own whose answer the client holds for a second.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(async () => {
      await clock.sleep(1000)
      return { agentId: SECOND, teammateId: SECOND_ADDRESS }
    })
    const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore', parentAgentId: TEAMMATE } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    // A start turns the reports on again while the child's spawn is out. Its registration's read names the teammate at
    // work with no child, so the teammate takes its address and no record, and the child's answer files it under main.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    await start($, clock)
    await clock.advance(1000)
    await spawning
    await clock.settle()
    // The child starts a background command and ends its turn on it. The read of that turn end lists the child at rest
    // beside the teammate at work.
    await call($, clock, router, { ...bash('bg-1')[0], agentId: SECOND }, bash('bg-1')[1])
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: TEAMMATE },
    ])
    await complete($, clock, SECOND)
    // The teammate ends its turn while its child's command runs.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: TEAMMATE },
    ])
    const before = told(router).length
    await complete($, clock, TEAMMATE)
    expect(told(router).slice(before)).toEqual([`state ${ADDRESS} parked background`])
  })

// A third teammate, which the second one spawns: its client id and its address.
const THIRD = 'ctwin-7a1e4c9b2d6f8035'
const THIRD_ADDRESS = 'third@session-22222222'

test('a teammate first started while the reports are off parks at its turn end on a resting teammate of its own that ' +
  'a third keeps parked', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The router refuses the next prompt's report, which turns the reports off. Main starts a teammate while they are
    // off, the teammate starts a second, and the second starts a third.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, TEAMMATE)
    router.answerSpawn(() => ({ agentId: THIRD, teammateId: THIRD_ADDRESS }))
    await spawn($, clock, SECOND)
    // A start turns the reports on again. While the host holds its registration's read, a step of the first teammate
    // reads the list, the first read that names the three, with the second at rest while the third works.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: TEAMMATE },
      { id: THIRD, teammateId: THIRD_ADDRESS, status: 'running', parentId: SECOND },
    ])
    const landRegistration = router.holdList()
    await start($, clock)
    await step($, clock, TEAMMATE)
    landRegistration()
    await clock.settle()
    // The first teammate ends its turn while the third works.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: TEAMMATE },
      { id: THIRD, teammateId: THIRD_ADDRESS, status: 'running', parentId: SECOND },
    ])
    const before = told(router).length
    await complete($, clock, TEAMMATE)
    expect(told(router).slice(before)).toEqual([`state ${ADDRESS} parked background`])
  })

test('a teammate released behind its subagent stays released at a heartbeat whose read still lists that subagent as ' +
  'waiting', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    await spawn($, clock, TEAMMATE)
    // The teammate rests, parked on its subagent, which the kit's spawn answer names `agent-2`.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: 'agent-2', status: 'running', parentId: TEAMMATE },
    ])
    await complete($, clock, TEAMMATE)
    // The subagent ends its turn with nothing open while the client lists it as waiting, so it is released, and the
    // teammate, parked on it alone, with it.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: 'agent-2', status: 'waiting', parentId: TEAMMATE },
    ])
    await complete($, clock, 'agent-2')
    expect(told(router).slice(-2)).toEqual(['state agent-2 released', `state ${ADDRESS} released`])
    const before = told(router).length
    // A heartbeat's read lists both rows as they stand.
    await clock.advance(25000)
    expect(told(router).slice(before)).toEqual([])
  })

test('a teammate released at rest stays released while a teammate of its own takes a later turn', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, TEAMMATE)
    // The first teammate rests, parked on the second.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    await complete($, clock, TEAMMATE)
    // The second ends its turn with nothing open, so it is released, and the first, parked on it alone, with it.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: TEAMMATE },
    ])
    await complete($, clock, SECOND)
    expect(told(router).slice(-2)).toEqual([`state ${SECOND_ADDRESS} released`, `state ${ADDRESS} released`])
    const before = told(router).length
    // The second takes a later turn while the first rests, and ends it.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    await step($, clock, SECOND)
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: TEAMMATE },
    ])
    await complete($, clock, SECOND)
    expect(told(router).slice(before).filter((line) => line.includes(ADDRESS))).toEqual([])
  })

test('a released subagent that the client still lists as waiting stays released where a read adopts its teammate ' +
  'through another subagent at work', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    await spawn($, clock, TEAMMATE)
    // The teammate rests, parked on its subagent `agent-2`, and the subagent ends its turn with nothing open while the
    // client lists it as waiting, so both are released.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: 'agent-2', status: 'running', parentId: TEAMMATE },
    ])
    await complete($, clock, TEAMMATE)
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: 'agent-2', status: 'waiting', parentId: TEAMMATE },
    ])
    await complete($, clock, 'agent-2')
    // The router refuses the next prompt's report, which turns the reports off. The teammate works again while they are
    // off and starts a second subagent, which the kit's spawn answer names `agent-3`.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    await spawn($, clock, TEAMMATE)
    // A start turns the reports on again. Its registration's read lists the teammate at work beside both subagents, and
    // the router names the teammate and `agent-2` released, as their releases left them.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'running' },
      { id: 'agent-2', status: 'waiting', parentId: TEAMMATE },
      { id: 'agent-3', status: 'running', parentId: TEAMMATE },
    ])
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'busy', request_generation: 1 },
        { agent_id: ADDRESS, state: 'released', request_generation: 1 },
        { agent_id: 'agent-2', state: 'released', request_generation: 1 },
      ],
    }))
    const before = told(router).length
    await start($, clock)
    // The teammate ends its turn while its second subagent works.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: 'agent-2', status: 'waiting', parentId: TEAMMATE },
      { id: 'agent-3', status: 'running', parentId: TEAMMATE },
    ])
    await complete($, clock, TEAMMATE)
    expect(told(router).slice(before).filter((line) => line.includes('agent-2'))).toEqual([])
    expect(told(router).at(-1)).toBe(`state ${ADDRESS} parked background`)
  })

test('a subagent that the child pass adopts under a run started again while the reports are off parks on a teammate ' +
  'of its own whose spawn answer lands behind the start', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The router refuses the next prompt's report, which turns the reports off. The teammate is started again under its
    // name while they are off, and its new run starts a subagent, which gets no address and starts a teammate whose
    // answer the client holds for a second. The kit's spawn answer names the subagent `agent-4`.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock, 'agent-1')
    await spawn($, clock, RESPAWNED)
    router.answerSpawn(async () => {
      await clock.sleep(1000)
      return { agentId: SECOND, teammateId: SECOND_ADDRESS }
    })
    const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore', parentAgentId: 'agent-4' } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    // A start turns the reports on again while the grandchild's spawn is out, so its answer files it under main.
    await start($, clock)
    await clock.advance(1000)
    await spawning
    await clock.settle()
    // A heartbeat's read is the first that names the new run and its subagent, each at work beside the grandchild.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running', parentId: 'agent-1' },
      { id: 'agent-4', status: 'running', parentId: RESPAWNED },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: 'agent-4' },
    ])
    await clock.advance(25000)
    // The subagent holds the grandchild open, and nothing else.
    expect(router.values.get('model')).toMatchObject({
      agents: expect.arrayContaining([
        expect.objectContaining({ id: 'agent-4', open: [{ id: SECOND_ADDRESS, kind: 'subagent' }] }),
      ]),
    })
    // The subagent ends its turn while the grandchild works.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running', parentId: 'agent-1' },
      { id: 'agent-4', status: 'idle', parentId: RESPAWNED },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: 'agent-4' },
    ])
    const before = told(router).length
    await complete($, clock, 'agent-4')
    expect(told(router).slice(before)).toEqual(['state agent-4 parked background'])
  })

test('a child that moves under a run adopted at rest keeps a resting main parked where the run\'s parent holds no ' +
  'record', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The earlier run ends while the reports are on, so its resting parent, which held nothing else open, is released.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
    ])
    await complete($, clock, TEAMMATE)
    // The router refuses the next prompt's report, which turns the reports off. The parent wakes and starts the
    // teammate again under its name while they are off, so neither holds a record, and the new run spawns a teammate of
    // its own whose answer the client holds for a second.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock, 'agent-1')
    router.answerSpawn(async () => {
      await clock.sleep(1000)
      return { agentId: SECOND, teammateId: SECOND_ADDRESS }
    })
    const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore', parentAgentId: RESPAWNED } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    // A start turns the reports on again while the child's spawn is out, so the child's answer files it under main, and
    // the child then starts a background command. Main ends its turn parked on the child alone.
    await start($, clock)
    await clock.advance(1000)
    await spawning
    await clock.settle()
    await call($, clock, router, { ...bash('bg-1')[0], agentId: SECOND }, bash('bg-1')[1])
    await complete($, clock)
    // The new run ends its turn at rest while its child works.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
    ])
    const before = told(router).length
    await complete($, clock, RESPAWNED)
    expect(told(router).slice(before)).toEqual([`agent_start ${ADDRESS}`, `state ${ADDRESS} parked background`])
  })

test('a list read that moves a teammate\'s address to a resting run parks that run on a resting child that holds its ' +
  'record', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The teammate's new run spawns a teammate of its own ahead of any read that names the run, and that child starts a
    // background command.
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, RESPAWNED)
    await call($, clock, router, { ...bash('bg-1')[0], agentId: SECOND }, bash('bg-1')[1])
    // The child's turn ends while its command runs, and its read is the first that names the new run, at rest under the
    // earlier one's name.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'idle', parentId: RESPAWNED },
    ])
    const before = told(router).length
    await complete($, clock, SECOND)
    expect(told(router).slice(before).filter((line) => line.includes(ADDRESS))).toEqual([
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} parked background`,
    ])
  })

test('a subagent\'s call that starts while the reports are off parks no agent once they are on again', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    // The router refuses the next prompt's report, which turns the reports off for the process.
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    const { land, ran } = heldCall($, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
    await clock.settle()
    // A start under the same id finds the key accepted and turns the reports on again while the call is out.
    await start($, clock)
    land()
    await ran
    await clock.settle()
    router.setAgents([{ id: 'agent-1', status: 'idle' }])
    await complete($, clock, 'agent-1')
    await complete($, clock)
    expect(states(router).slice(-2)).toEqual(['state agent-1 released', 'state main idle'])
  })

test('main\'s own call that starts while the reports are off parks main once they are on again', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answer(() => ({ status: 401 }))
    await submit($, clock, 'composer')
    const { land, ran } = heldCall($, router, bash('bg-1')[0], bash('bg-1')[1])
    await clock.settle()
    await start($, clock)
    land()
    await ran
    await clock.settle()
    await complete($, clock)
    expect(states(router).at(-1)).toBe(`state main parked background ${T0 + 1800000}`)
  })

// A subagent of main that spawned a teammate and rests, parked on that teammate as its one open entry.
async function restingParent($: Engine, clock: MockClock, router: FakeRouter): Promise<void> {
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock, 'agent-1')
  router.setAgents([
    { id: 'agent-1', status: 'idle' },
    { id: TEAMMATE, teammateId: ADDRESS, status: 'running', parentId: 'agent-1' },
  ])
  await complete($, clock, 'agent-1')
}
const RESTING_PARENT = [
  'session_start',
  'activity main prompt',
  'agent_start agent-1',
  `agent_start ${ADDRESS}`,
  'state agent-1 parked background',
]

test('a teammate started again under its resting parent leaves that parent parked on it', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock, 'agent-1')
    expect(told(router)).toEqual([...RESTING_PARENT, `state ${ADDRESS} released`, `agent_start ${ADDRESS}`])
  })

// A second teammate, which the first one spawns: its two client ids and its address.
const SECOND = 'btwin-3c5d7e9f1a2b4c6d'
const SECOND_RESPAWNED = 'btwin-8e6f4a2c0b1d3f5e'
const SECOND_ADDRESS = 'second@session-22222222'

test('a list read that moves a teammate\'s address leaves its resting parent parked on it, and a later read that ' +
  'shows the new run ended releases that parent', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, TEAMMATE)
    // The first teammate rests, parked on the second.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    await complete($, clock, TEAMMATE)
    // The first teammate starts the second again under its name, and a heartbeat reads the list ahead of each event of
    // the new run, while the list shows the ended run too.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'completed', parentId: TEAMMATE },
      { id: SECOND_RESPAWNED, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    await clock.advance(25000)
    // The new run ends before any event of its own reaches the mod, and the next heartbeat reads its row.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND_RESPAWNED, teammateId: SECOND_ADDRESS, status: 'completed', parentId: TEAMMATE },
    ])
    await clock.advance(25000)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `agent_start ${SECOND_ADDRESS}`,
      `state ${ADDRESS} parked background`,
      `state ${SECOND_ADDRESS} released`,
      `agent_start ${SECOND_ADDRESS}`,
      `state ${SECOND_ADDRESS} busy`,
      `state ${SECOND_ADDRESS} released`,
      `state ${ADDRESS} released`,
    ])
  })

test('a teammate started again under another parent releases its earlier resting parent', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // Main starts the new run, so the earlier parent has nothing left open.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    expect(told(router)).toEqual([
      ...RESTING_PARENT, `state ${ADDRESS} released`, 'state agent-1 released', `agent_start ${ADDRESS}`,
    ])
  })

test('a list read that moves a teammate\'s address to a resting run gives that run no record', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // The new run already rests with nothing open when a heartbeat first reads its row.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'idle', parentId: 'agent-1' },
    ])
    await clock.advance(25000)
    expect(told(router)).toEqual([...RESTING_PARENT, `state ${ADDRESS} released`, 'state agent-1 released'])
  })

test('a list read that names a child\'s run ahead of its parent\'s keeps both under their addresses', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.answerSpawn(() => ({ agentId: SECOND, teammateId: SECOND_ADDRESS }))
    await spawn($, clock, TEAMMATE)
    // The first teammate rests, parked on the second.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'idle' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'running', parentId: TEAMMATE },
    ])
    await complete($, clock, TEAMMATE)
    // Both are started again under their names. The list names the child's run first, with the two ended rows behind,
    // and a heartbeat reads it.
    router.setAgents([
      { id: SECOND_RESPAWNED, teammateId: SECOND_ADDRESS, status: 'running', parentId: RESPAWNED },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: SECOND, teammateId: SECOND_ADDRESS, status: 'completed', parentId: TEAMMATE },
    ])
    await clock.advance(25000)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `agent_start ${SECOND_ADDRESS}`,
      `state ${ADDRESS} parked background`,
      `state ${ADDRESS} released`,
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${SECOND_ADDRESS} released`,
      `agent_start ${SECOND_ADDRESS}`,
      `state ${SECOND_ADDRESS} busy`,
    ])
  })

test('a list answer older than a teammate\'s new run moves its address nowhere', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
  // The tick asks for the list while the earlier run is its one row, and the host holds that read.
  const landOlder = router.holdList()
  await clock.advance(25000)
  router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
  await spawn($, clock)
  // A newer read, asked at the earlier run's turn end, answers first and names the new run.
  router.setAgents([
    { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
    { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
  ])
  await complete($, clock, TEAMMATE)
  const before = told(router).length
  landOlder()
  await clock.settle()
  expect(told(router).slice(before)).toEqual([])
  router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
  await complete($, clock, RESPAWNED)
  expect(told(router).slice(before)).toEqual([`state ${ADDRESS} released`])
})

test('a list read moves an address that a reload restored', CONFIGURED, async ($, on) => {
  const saved = {
    id: 'session-a',
    agents: [
      { id: 'main', state: 'parked', open: [{ id: ADDRESS, kind: 'subagent' }], lastPresence: 0 },
      {
        id: ADDRESS,
        clientId: TEAMMATE,
        parent: 'main',
        state: 'parked',
        open: [{ id: 'bg-1', kind: 'command', deadline: T0 + 60000 }],
        lastPresence: 0,
      },
    ],
    crons: [],
    released: [],
    routerReleased: [],
  }
  const { clock, router } = reloaded(on, saved)
  router.answer((_body, ack) => ok({
    ...ack,
    agents: [
      { agent_id: 'main', state: 'parked', park_kind: 'background', request_generation: 1 },
      { agent_id: ADDRESS, state: 'parked', park_kind: 'background', deadline: T0 + 60000, request_generation: 1 },
    ],
  }))
  // The client started the teammate again under its name, and the client id of the earlier load reads ended.
  router.setAgents([
    { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
    { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
  ])
  await start($, clock)
  expect(told(router)).toEqual([
    'session_start', `state ${ADDRESS} released`, `agent_start ${ADDRESS}`, `state ${ADDRESS} busy`,
  ])
})

test('a turn-end list answer for a session that a clear replaced moves no address', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
  // The teammate's turn ends, and the host holds that turn end's list read with the earlier run's row live.
  const landEarlier = router.holdList()
  const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
    agentId: TEAMMATE })
  await clock.settle()
  // A clear puts another session in place, and a spawn there gives the address to another client id.
  await end($, clock, 'clear', 'session-a')
  router.setId('session-b')
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
  await spawn($, clock)
  // A step of a loop that the list does not name asks for a list that names that run.
  router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
  await step($, clock, 'fork-1')
  const before = told(router).length
  landEarlier()
  await ending
  await clock.settle()
  expect(told(router).slice(before)).toEqual([])
})

// A step of a loop, read to its end, as a promise that the case awaits behind a held list read.
async function heldStep($: Engine, agentId: string): Promise<void> {
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'claude-haiku-4-5', messageCount: 1, agentId })
  for await (const _chunk of stream) {
    // Read to the end, as the engine reads a step.
  }
}

test('a list answer that was asked later with older rows moves no address', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
  await spawn($, clock)
  router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
  // Two loops that the list does not name each ask for the list. The first read answers the rows that stand when its
  // hold ends, and the second, asked later, answers the rows that stood when it was asked.
  router.delayList(2000)
  const first = heldStep($, 'fork-1')
  await clock.settle()
  const landSecond = router.holdList()
  const second = heldStep($, 'fork-2')
  await clock.settle()
  // The client starts a new run under the name, and the earlier run's row ends.
  router.setAgents([
    { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
    { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
  ])
  // The first read lands and moves the address to the new run.
  await clock.advance(2000)
  await first
  const before = told(router).length
  // The second read lands with the earlier run's row live and alone.
  landSecond()
  await second
  await clock.settle()
  expect(told(router).slice(before)).toEqual([])
})

test('a turn-end list answer older than a teammate\'s first sight moves its address nowhere', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // An earlier run under the name ends its turn while it is the list's one row, and the host holds that read.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
    const landOlder = router.holdList()
    const ending = $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
      agentId: TEAMMATE })
    await clock.settle()
    // The new run's first step reads a list that names it alone, so the mod meets the address there first.
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'running' }])
    await step($, clock, RESPAWNED)
    const before = told(router).length
    landOlder()
    await ending
    await clock.settle()
    expect(told(router).slice(before)).toEqual([])
  })

test('a teammate whose call is the first event of its loop parks on the call\'s background command', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The client lists a teammate whose spawn answer the mod never met, so its call reads the list to judge the loop.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    await call($, clock, router, { ...bash('bg-1')[0], agentId: TEAMMATE }, bash('bg-1')[1])
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, TEAMMATE)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} parked background ${T0 + 1800000}`,
    ])
  })

test('a list read that meets an address first on an ended row gives it to the live row listed behind', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The mod never met a spawn's answer under the name, and the client lists the ended run ahead of the live one, so
    // the live run's first step reads the list to judge the loop.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await step($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
    ])
  })

test('a registration\'s list answer older than a teammate\'s new run moves its address nowhere', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    // The registration asks while an earlier run under the name is the list's one row, and the host holds that read.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    const landRegistration = router.holdList()
    await start($, clock)
    await submit($, clock, 'composer')
    // A loop that the list does not name meets the address first, so the earlier run holds it with no record.
    await step($, clock, 'fork-0')
    // The client starts a new run under the name, and a newer read names it.
    router.answerSpawn(() => ({ agentId: RESPAWNED, teammateId: ADDRESS }))
    await spawn($, clock)
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await step($, clock, 'fork-1')
    // The registration's answer lands with the earlier run live, and the reports that waited behind it go out.
    landRegistration()
    await clock.settle()
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
    ])
  })

test('a list answer asked while a teammate\'s new run spawns moves its address nowhere', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    router.answerSpawn(() => ({ agentId: TEAMMATE, teammateId: ADDRESS }))
    await spawn($, clock)
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    // The client answers the spawn of a new run under the name a second later, and meanwhile a loop that the list does
    // not name asks for the list, which the host holds with the earlier run as its one row.
    router.answerSpawn(async () => {
      await clock.sleep(1000)
      return { agentId: RESPAWNED, teammateId: ADDRESS }
    })
    const respawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore' } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    const landOlder = router.holdList()
    const older = heldStep($, 'fork-1')
    await clock.settle()
    await clock.advance(1000)
    await respawning
    // A newer read names the new run.
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await step($, clock, 'fork-2')
    const before = told(router).length
    landOlder()
    await older
    await clock.settle()
    expect(told(router).slice(before)).toEqual([])
  })

test('a list answer asked ahead of its holder\'s arrival moves the address where it lists that holder ended',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The mod never met a spawn's answer under the name. A loop that the list does not name asks for the list while the
    // earlier run is its one row, and the host holds that read.
    router.setAgents([{ id: TEAMMATE, teammateId: ADDRESS, status: 'running' }])
    const landFirst = router.holdList()
    const first = heldStep($, 'fork-1')
    await clock.settle()
    // The new run's call asks for the list next, and the host answers that read a second later with the rows that
    // stand then.
    router.delayList(1000)
    router.answerTool(() => bash('bg-1')[1])
    const ran = $.tool.call({ tool_use_id: 'toolu_later', ...bash('bg-1')[0], agentId: RESPAWNED } as
      Parameters<Engine['tool']['call']>[0])
    await clock.settle()
    router.setAgents([
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    // The first read lands and gives the address to the earlier run, and the second lands behind it with that run's
    // row ended.
    landFirst()
    await first
    await clock.advance(1000)
    await ran
    await clock.settle()
    router.setAgents([{ id: RESPAWNED, teammateId: ADDRESS, status: 'idle' }])
    await complete($, clock, RESPAWNED)
    expect(told(router)).toEqual([
      'session_start',
      'activity main prompt',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
      `state ${ADDRESS} parked background ${T0 + 1000 + 1800000}`,
    ])
  })

test('a list read that moves a teammate\'s address to a run under another parent releases its earlier resting parent',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await restingParent($, clock, router)
    // A heartbeat reads the new run, which main started, ahead of each event of that run.
    router.setAgents([
      { id: 'agent-1', status: 'idle' },
      { id: TEAMMATE, teammateId: ADDRESS, status: 'completed', parentId: 'agent-1' },
      { id: RESPAWNED, teammateId: ADDRESS, status: 'running' },
    ])
    await clock.advance(25000)
    expect(told(router)).toEqual([
      ...RESTING_PARENT,
      `state ${ADDRESS} released`,
      'state agent-1 released',
      `agent_start ${ADDRESS}`,
      `state ${ADDRESS} busy`,
    ])
  })

test('an unknown_agent answer takes the agent out of the announced set so its next report announces it again',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await call($, clock, router, { ...bash('bg-1')[0], agentId: 'agent-1' }, bash('bg-1')[1])
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    router.answer(() => ({ status: 409, body: { code: 'unknown_agent' } }))
    router.answer(() => ({ status: 400, body: { code: 'invalid_event' } }))
    await complete($, clock, 'agent-1')
    await step($, clock, 'agent-1')
    const parked = `state agent-1 parked background ${T0 + 1800000}`
    expect(told(router).slice(2)).toEqual([
      'agent_start agent-1',
      parked,
      'agent_start agent-1',
      parked,
      'agent_start agent-1',
      'state agent-1 busy',
    ])
  })

async function end($: Engine, clock: MockClock, reason: 'clear' | 'resume' | 'other', id: string): Promise<void> {
  await $.session.end({ reason, sessionId: id, resume: { id } })
  await clock.settle()
}

function under(router: FakeRouter, id: string): string[] {
  return router.requests.filter((body) => body.session_id === id && body.event !== 'heartbeat').map(said)
}

function timesOf(router: FakeRouter, what: (body: Body) => boolean): number[] {
  return router.requests.flatMap((body, index) => what(body) ? [router.times[index] as number] : [])
}

test('a start refused for the agent limit is retried under its own deadline while the heartbeats and the other ' +
  'agents\' reports go on', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  // Every start of the second agent meets the router's agent limit for longer than a lease.
  for (let answers = 0; answers < 60; answers += 1) {
    router.answer((body, ack) => body.event === 'agent_start' && body.agent_id === 'agent-2'
      ? { status: 429, body: { code: 'agent_limit' } }
      : ok(ack))
  }
  await spawn($, clock)
  await complete($, clock)
  await clock.advance(20000)
  // The first agent's run ends while the second's start is still refused.
  router.setAgents([{ id: 'agent-1', status: 'waiting' }, { id: 'agent-2', status: 'running' }])
  await complete($, clock, 'agent-1')
  await clock.advance(LEASE_MS + 10000)
  const beats = timesOf(router, (body) => body.event === 'heartbeat')
  expect(beats).toEqual([T0 + 25000, T0 + 50000, T0 + 75000, T0 + 100000])
  const starts = timesOf(router, (body) => body.event === 'agent_start' && body.agent_id === 'agent-2')
  expect(starts).toEqual([T0, T0 + 1000, T0 + 3000, T0 + 7000, T0 + 15000, T0 + 31000, T0 + 61000, T0 + 91000])
  // Main stays parked on the second agent, so the first one's release moves no park of main.
  expect(told(router).filter((line) => !line.includes('agent-2'))).toEqual([
    'session_start',
    'activity main prompt',
    'agent_start agent-1',
    'state main parked background',
    'state agent-1 released',
  ])
  const released = router.requests.findIndex((body) => said(body) === 'state agent-1 released')
  expect(router.times[released]).toBe(T0 + 20000)
  expect(router.refusals.map((answer) => answer.code)).toEqual(Array(8).fill('agent_limit'))
})

test('a tool result or a spawn that lands after a clear replaced the session is not the new session\'s work',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    // The command's result and the spawn's answer arrive two seconds later, after the clear.
    router.answerTool(async () => {
      await clock.sleep(2000)
      return bash('bg-1')[1]
    })
    router.answerSpawn(async () => {
      await clock.sleep(2000)
      return { agentId: 'agent-9' }
    })
    const call = $.tool.call({ tool_use_id: 'toolu_late', ...bash('bg-1')[0] } as
      Parameters<Engine['tool']['call']>[0])
    const spawning = $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore' } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    await submit($, clock, 'composer')
    await clock.advance(2000)
    await call
    await spawning
    await complete($, clock)
    expect(under(router, 'session-b')).toEqual(['session_start', 'activity main prompt', 'state main idle'])
  })

// A call of session-a's main whose result the mod files behind a clock read that the host holds while a clear puts
// session-b in place and a prompt starts session-b's turn. The function it answers lets the read answer.
async function clearDuringClockRead($: Engine, on: On, input: Record<string, unknown>, result: unknown):
  Promise<{ clock: MockClock; router: FakeRouter; answer: () => void; ran: Promise<unknown> }> {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const { clock, holdClock } = heldClock(on, { now: T0 })
  const router = fakeRouter(on, clock, { id: 'session-a' })
  await start($, clock)
  await submit($, clock, 'composer')
  const { land, ran } = heldCall($, router, input, result)
  await clock.settle()
  const answer = holdClock()
  land()
  await clock.settle()
  await end($, clock, 'clear', 'session-a')
  router.setId('session-b')
  await submit($, clock, 'composer')
  return { clock, router, answer, ran }
}

test('a background command whose clock read outlasts a clear is not the new session\'s', CONFIGURED,
  async ($, on) => {
    const { clock, router, answer, ran } = await clearDuringClockRead($, on, bash('bg-1')[0], bash('bg-1')[1])
    answer()
    await ran
    await clock.settle()
    await complete($, clock)
    expect(under(router, 'session-b')).toEqual(['session_start', 'activity main prompt', 'state main idle'])
  })

test('a cron whose clock read outlasts a clear is not the new session\'s', CONFIGURED, async ($, on) => {
  const { clock, router, answer, ran } = await clearDuringClockRead($, on,
    { tool: 'CronCreate', cron: '*/5 * * * *', prompt: 'tick' },
    { id: 'cron-1', humanSchedule: 'Every 5 minutes', recurring: true })
  answer()
  await ran
  await clock.settle()
  await complete($, clock)
  expect(under(router, 'session-b')).toEqual(['session_start', 'activity main prompt', 'state main idle'])
})

test('a wakeup whose clock read outlasts a clear leaves the new session\'s own wakeup', CONFIGURED, async ($, on) => {
  const { clock, router, answer, ran } = await clearDuringClockRead($, on,
    { tool: 'ScheduleWakeup', delaySeconds: 90, reason: 'waiting', prompt: 'go on' },
    { scheduledFor: T0 + 90000, clampedDelaySeconds: 90, wasClamped: false })
  await call($, clock, router, { tool: 'ScheduleWakeup', delaySeconds: 120, reason: 'waiting', prompt: 'go on' },
    { scheduledFor: T0 + 120000, clampedDelaySeconds: 120, wasClamped: false })
  answer()
  await ran
  await clock.settle()
  await complete($, clock)
  expect(under(router, 'session-b')).toEqual([
    'session_start', 'activity main prompt', `state main parked scheduled ${T0 + 120000}`,
  ])
})

test('a reload in the same session restores the tracked work before the registration is reconciled, and a new id ' +
  'starts fresh', CONFIGURED, async ($, on) => {
  // The module that loaded before this one left main parked on a command, and the router still holds that park.
  const saved = {
    id: 'session-a',
    agents: [{
      id: 'main', state: 'parked', open: [{ id: 'bg-1', kind: 'command', deadline: T0 + 60000 }], lastPresence: 0,
    }],
    crons: [],
    released: [],
    routerReleased: [],
  }
  const { clock, router } = reloaded(on, saved)
  router.answer((_body, ack) => ok({
    ...ack,
    agents: [
      { agent_id: 'main', state: 'parked', park_kind: 'background', deadline: T0 + 60000, request_generation: 1 },
    ],
  }))
  await start($, clock)
  expect(told(router)).toEqual(['session_start'])
  // The restored open set is what the registry closes, so main rests idle.
  await stop($, clock, [])
  expect(told(router)).toEqual(['session_start', 'state main idle'])
  // A new id is a new conversation: nothing the saved model held carries over.
  router.setId('session-b')
  await submit($, clock, 'composer')
  await stop($, clock, [])
  await complete($, clock)
  expect(under(router, 'session-b')).toEqual(['session_start', 'activity main prompt', 'state main idle'])
})

test('the tracked work is written to the host\'s state as it changes', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await call($, clock, router, ...bash('bg-1', 60000))
  await complete($, clock)
  expect(router.values.get('model')).toEqual({
    id: 'session-a',
    agents: [{
      id: 'main', state: 'parked', open: [{ id: 'bg-1', kind: 'command', deadline: T0 + 60000 }], lastPresence: 0,
    }],
    crons: [],
    released: [],
    routerReleased: [],
  })
  await stop($, clock, [])
  expect(router.values.get('model')).toEqual({
    id: 'session-a',
    agents: [{ id: 'main', state: 'idle', open: [], lastPresence: 0 }],
    crons: [],
    released: [],
    routerReleased: [],
  })
  // A subagent the mod released is remembered as such, for a reload's registration to answer with its release.
  await submit($, clock, 'composer')
  await spawn($, clock)
  router.setAgents([{ id: 'agent-1', status: 'waiting' }])
  await complete($, clock, 'agent-1')
  expect(router.values.get('model')).toMatchObject({ released: ['agent-1'] })
})

// The host of a module reloaded in the same process: it holds the instance the earlier load minted and the work it
// tracked.
function reloaded(on: On, saved: unknown): { clock: MockClock; router: FakeRouter } {
  mock.env(on, {
    ANTHROPIC_AUTH_TOKEN: KEY,
    ANTHROPIC_BASE_URL: ROUTER_URL,
    ANTHROPIC_CUSTOM_HEADERS: 'X-Phoebis-Instance-Id: i-1',
  })
  const clock = mock.clock(on, { now: T0 })
  const router = fakeRouter(on, clock, {
    id: 'session-a', state: { instance: 'i-1' }, values: { model: saved },
  })
  return { clock, router }
}

test('a registration answered after the worker\'s release was acknowledged re-sends the release when the answer ' +
  'still names it busy', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await submit($, clock, 'composer')
  await spawn($, clock)
  await complete($, clock)
  router.setAgents([{ id: 'agent-1', status: 'waiting' }])
  await complete($, clock, 'agent-1')
  expect(told(router).slice(-2)).toEqual(['state agent-1 released', 'state main idle'])
  // The router restarted from a save older than the release: the heartbeat finds the session gone, and the
  // registration's answer still holds the worker busy.
  router.answer(() => ({ status: 409, body: { code: 'unknown_instance' } }))
  router.answer((_body, ack) => ok({
    ...ack,
    agents: [
      { agent_id: 'main', state: 'idle', request_generation: 1 },
      { agent_id: 'agent-1', state: 'busy', request_generation: 1 },
    ],
  }))
  const settled = told(router).length
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual(['session_start', 'state agent-1 released'])
  await clock.advance(25000)
  expect(told(router).slice(settled)).toEqual(['session_start', 'state agent-1 released'])
  await step($, clock, 'agent-1')
  expect(told(router).slice(settled + 2)).toEqual([
    'state main parked background',
    'agent_start agent-1',
    'state agent-1 busy',
  ])
  expect(router.refusals.map((answer) => answer.code)).toEqual(['unknown_instance'])
})

test('the released set survives a reload, so a registration that still names the worker re-sends its release',
  CONFIGURED, async ($, on) => {
    const saved = {
      id: 'session-a',
      agents: [{ id: 'main', state: 'idle', open: [], lastPresence: 0 }],
      crons: [],
      released: ['agent-1'],
      routerReleased: [],
    }
    const { clock, router } = reloaded(on, saved)
    router.setAgents([{ id: 'agent-1', status: 'waiting' }])
    router.answer((_body, ack) => ok({
      ...ack,
      agents: [
        { agent_id: 'main', state: 'idle', request_generation: 1 },
        { agent_id: 'agent-1', state: 'busy', request_generation: 1 },
      ],
    }))
    await start($, clock)
    expect(told(router)).toEqual(['session_start', 'state agent-1 released'])
  })

test('a presence during the new id\'s registration read never writes the old session\'s work under the new id',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await submit($, clock, 'composer')
    await call($, clock, router, ...bash('bg-1', 60000))
    await complete($, clock)
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    // The new id's registration reads the held work two seconds late, and the person types meanwhile.
    router.delayModel(2000)
    const registering = $.prompt.submit({
      text: 'hi', origin: { kind: 'composer' } as { kind: 'composer' }, wait: false,
    })
    await clock.settle()
    await edit($, clock)
    expect(router.values.get('model')).toMatchObject({ id: 'session-a' })
    await clock.advance(2000)
    await registering
    await clock.settle()
    expect(router.values.get('model')).toEqual({
      id: 'session-b',
      agents: [{ id: 'main', state: 'busy', open: [], lastPresence: 0 }],
      crons: [],
      released: [],
      routerReleased: [],
    })
  })

test('an agent spawned while the heartbeat\'s list is pending is not released against that list', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await complete($, clock)
    // The heartbeat's list answers two seconds late, and the spawn lands in between.
    router.delayList(2000)
    await clock.advance(25000)
    await submit($, clock, 'composer')
    await spawn($, clock)
    await complete($, clock)
    await clock.advance(2000)
    router.setAgents([{ id: 'agent-1', status: 'running' }])
    await clock.advance(25000)
    expect(told(router)).toEqual([
      'session_start',
      'state main idle',
      'activity main prompt',
      'agent_start agent-1',
      'state main parked background',
    ])
  })

test('a tick whose list read never answers sends its heartbeat once five seconds have passed', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    router.delayList(70_000)
    // The tick falls due twenty five seconds behind the registration under the rig's lease.
    await clock.advance(25_000)
    await clock.advance(4_999)
    expect(router.requests.map((body) => body.event)).toEqual(['session_start'])
    await clock.advance(1)
    expect(router.requests.map((body) => body.event)).toEqual(['session_start', 'heartbeat'])
    expect(router.times).toEqual([T0, T0 + 30_000])
  })
