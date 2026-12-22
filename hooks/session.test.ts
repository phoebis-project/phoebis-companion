import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { fakeRouter, SAMPLE_SESSION } from './testing'
import type { FakeOptions, FakeRouter, Reply } from './testing'

const ROUTER_URL = 'http://127.0.0.1:1'
const CONFIGURED = { options: { management_url: ROUTER_URL } }
const LINE_OFF = { options: { management_url: ROUTER_URL, session_line: false } }
const EVENTS_OFF = { options: { management_url: ROUTER_URL, session_events: false } }
const BOTH_OFF = { options: { management_url: ROUTER_URL, session_events: false, session_line: false } }
const KEY = 'k-test'
const T0 = 1_790_000_000_000
const SESSION_PATH = '/v0/companion/session'
// The route answers a cache and a runway with each pin. The mod reads whether it answered a pin, and no member of the
// three.
const PINNED = { pin: SAMPLE_SESSION.pin, cache: SAMPLE_SESSION.cache, runway: SAMPLE_SESSION.runway }
const BIND_ENDED = { seq: 8, at: '2026-11-30T14:06:00Z', kind: 'bind_ended', class: 'hold', cause: 'container' }
const BIND_ENDED_LINE = { text: 'the bind ended: the last request carries no container', to: 'transcript' }
// Behind the cursor 7: two actions that take a line, a kind that the mod does not know and one that the line shows.
const ACTIONS = [
  BIND_ENDED,
  { seq: 9, at: '2026-11-30T14:06:10Z', kind: 'some_new_kind' },
  { seq: 10, at: '2026-11-30T14:06:20Z', kind: 'hold_started', reason: 'slow_down', window: 'five_hour' },
  {
    seq: 11,
    at: '2026-11-30T14:06:30Z',
    kind: 'pin_moved',
    rule: 'shed',
    account: 'a81d0c2f',
    rewrite_tokens: 0,
    dropped_thinking_tokens: null,
  },
]

function host(on: On, options: FakeOptions = {}, now = T0): { clock: MockClock; router: FakeRouter } {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const clock = mock.clock(on, { now })
  return { clock, router: fakeRouter(on, clock, { id: 'session-a', ...options }) }
}

async function start($: Engine, clock: MockClock): Promise<void> {
  await $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
  await clock.settle()
}

async function prompt($: Engine, clock: MockClock): Promise<void> {
  await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' }, wait: false })
  await clock.settle()
}

async function complete($: Engine, clock: MockClock): Promise<void> {
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: '', durationMs: 0, isAborted: false })
  await clock.settle()
}

// A step of the main agent, or of the loop that `agentId` names.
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

// The test's `$` declares no `prompt.edit`, but the kit raises it as the engine does.
async function edit($: Engine, clock: MockClock): Promise<void> {
  const prompt = ($ as unknown as { prompt: { edit: (e: unknown) => Promise<unknown> } }).prompt
  await prompt.edit({ origin: { kind: 'composer' }, text: '', cursor: 0, start: 0, end: 0, inputText: 'a' })
  await clock.settle()
}

// A background command of the main agent, which parks it at the end of its turn.
async function command($: Engine, clock: MockClock, router: FakeRouter): Promise<void> {
  router.answerTool(() => ({ stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-1' }))
  await $.tool.call({ tool: 'Bash', tool_use_id: 'toolu_1', command: 'sleep 600', run_in_background: true } as
    Parameters<Engine['tool']['call']>[0])
  await clock.settle()
}

// A stop event of the main agent, with the task registry the client attaches to it.
async function stop($: Engine, clock: MockClock, tasks: { id: string; type: string; status: string }[]):
  Promise<void> {
  const classic = ($ as unknown as { classic: Record<string, (input: unknown) => Promise<unknown>> }).classic
  await classic.Stop?.({ background_tasks: tasks, session_crons: [] })
  await clock.settle()
}

function sessionGets(router: FakeRouter): FakeRouter['gets'] {
  return router.gets.filter((get) => new URL(get.url).pathname.endsWith(SESSION_PATH))
}

// The cursor that each read of the session route sent.
function afters(router: FakeRouter): (string | null)[] {
  return sessionGets(router).map((get) => new URL(get.url).searchParams.get('after'))
}

// Holds the session route's next answer, which carries the action `BIND_ENDED`, and answers the function that lands it.
function holdBindEnded(router: FakeRouter): () => void {
  let land = (): void => undefined
  router.answerSession(() => new Promise<Reply>((resolve) => {
    land = () => resolve({
      status: 200,
      body: { protocol: 1, now: '2026-11-30T14:07:00Z', action_sequence: 8, actions: [BIND_ENDED], pin: null },
    })
  }))
  return () => land()
}

test('the first acknowledgment with an action sequence starts one read, and an equal sequence starts no second one',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    await start($, clock)
    await prompt($, clock)
    expect(sessionGets(router)).toEqual([{
      url: `${ROUTER_URL}/v0/companion/session?session_id=session-a&after=7`,
      headers: { authorization: `Bearer ${KEY}` },
    }])
  })

test('a reload sends the cursor that the host holds', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on, { values: { cursor: { id: 'session-a', seq: 5 } } })
  router.setActionSequence(9)
  await start($, clock)
  expect(afters(router)).toEqual(['5'])
})

test('the cursor reaches the host\'s state under its session', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  router.setSession({ actions: [{ seq: 9, kind: 'hold_started' }] })
  router.setActionSequence(9)
  await prompt($, clock)
  expect(router.values.get('cursor')).toEqual({ id: 'session-a', seq: 9 })
})

test('a key without the permission gets one read and one debug line', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answerSession(() => ({ status: 403, body: { code: 'companion_not_permitted' } }))
  router.setActionSequence(7)
  await start($, clock)
  router.setActionSequence(8)
  await prompt($, clock)
  expect(afters(router)).toEqual(['7'])
  expect(router.logs.map((line) => line.to)).toEqual(['debug'])
})

test('a refusal that lands while another read falls due starts no read behind it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  const refused: Reply = { status: 403, body: { code: 'companion_not_permitted' } }
  let land = (): void => undefined
  router.answerSession(() => new Promise<Reply>((resolve) => {
    land = () => resolve(refused)
  }))
  router.answerSession(() => refused)
  router.setActionSequence(7)
  await start($, clock)
  router.setActionSequence(8)
  await prompt($, clock)
  land()
  await clock.settle()
  expect(afters(router)).toEqual(['7'])
  expect(router.logs.map((line) => line.to)).toEqual(['debug'])
})

test('a 200 that is no session body counts as no read', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  await prompt($, clock)
  // Something in front of the router answers its own page to the read at the turn's end.
  router.answerSession(() => ({ status: 200, body: '<!doctype html><title>Sign in</title>' }))
  await complete($, clock)
  // The registration's read still stands, so the presence's acknowledgment finds no moved sequence.
  await edit($, clock)
  expect(afters(router)).toEqual(['7', '7'])
})

test('with the session line off, a turn\'s end and a heartbeat start no read', LINE_OFF, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  await prompt($, clock)
  await complete($, clock)
  await clock.advance(660_000)
  expect(afters(router)).toEqual(['7'])
})

test('a park change of the resting main agent starts no read', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  await prompt($, clock)
  await command($, clock, router)
  await complete($, clock)
  // The registry no longer runs the command, so the main agent's park moves to idle.
  await stop($, clock, [])
  expect(afters(router)).toEqual(['7', '7'])
})

test('while the main agent is busy, the first heartbeat 60 seconds after the last read starts a read', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    router.setSession(PINNED)
    // The prompt leaves the main agent busy, and the lease of 90 seconds puts the heartbeats 25 seconds apart.
    await start($, clock)
    await prompt($, clock)
    await clock.advance(61_000)
    await edit($, clock)
    expect(afters(router)).toHaveLength(1)
    await clock.advance(14_000)
    expect(afters(router)).toHaveLength(2)
  })

test('a session that waits for its first prompt counts as idle for the heartbeats\' reads', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    // The main agent is busy from the registration, and the route answers no pin before the first request.
    await start($, clock)
    await clock.advance(75_000)
    expect(afters(router)).toEqual(['7'])
  })

test('a turn that starts with no prompt report reads at the busy pace from the main agent\'s first step', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    router.setSession(PINNED)
    // A turn that a cron fire starts, and one that a reload of the plugin follows anew, send no prompt report.
    await start($, clock)
    await step($, clock)
    // The heartbeat at 75 seconds is the first that comes 60 seconds after the registration's read.
    await clock.advance(75_000)
    expect(afters(router)).toHaveLength(2)
  })

test('a prompt whose report the router acknowledges behind the turn\'s end and a fork\'s step reads at the busy pace',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    router.setSession(PINNED)
    await start($, clock)
    // The router answers the prompt's report with a 503, so the report waits a second while main ends its turn and a
    // fork's step takes main's queued rest report out of the queue.
    router.answer(() => ({ status: 503, body: { code: 'quiesced' } }))
    await prompt($, clock)
    await complete($, clock)
    await step($, clock, 'fork-1')
    // The heartbeat at 75 seconds is the first that comes 60 seconds after the registration's read.
    await clock.advance(75_000)
    expect(afters(router)).toHaveLength(2)
  })

test('a resumed session whose main rests reads at the busy pace behind a fork\'s step once main\'s rest report is ' +
  'acknowledged', CONFIGURED, async ($, on) => {
    // The host holds the work of the session with main at rest, as it does for a conversation resumed behind its end,
    // and the registration's answer names main busy, so the registration reports main at rest again.
    const { clock, router } = host(on, {
      values: {
        model: {
          id: 'session-a',
          agents: [{ id: 'main', state: 'idle', open: [], lastPresence: 0 }],
          crons: [],
          released: [],
          routerReleased: [],
        },
      },
    })
    router.setActionSequence(7)
    router.setSession(PINNED)
    await start($, clock)
    // A fork that works for main leaves main busy and starts no turn of main.
    await step($, clock, 'fork-1')
    // The heartbeat at 75 seconds is the first that comes 60 seconds after the registration's read.
    await clock.advance(75_000)
    expect(afters(router)).toHaveLength(2)
  })

test('while the main agent rests, the first heartbeat 10 minutes after the last read starts a read', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    await start($, clock)
    await prompt($, clock)
    await complete($, clock)
    // The 23rd heartbeat, then the 24th.
    await clock.advance(575_000)
    expect(afters(router)).toHaveLength(2)
    await clock.advance(25_000)
    expect(afters(router)).toHaveLength(3)
  })

test('a turn\'s end acknowledged while a read is out starts one more read behind it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  router.setSession(PINNED)
  await start($, clock)
  await prompt($, clock)
  let land = (): void => undefined
  router.answerSession(() => new Promise<Reply>((resolve) => {
    land = () => resolve({ status: 200, body: { protocol: 1, action_sequence: 7, actions: [], ...PINNED } })
  }))
  await clock.advance(75_000)
  expect(afters(router)).toHaveLength(2)
  await complete($, clock)
  expect(afters(router)).toHaveLength(2)
  land()
  await clock.settle()
  expect(afters(router)).toHaveLength(3)
})

test('a read without a pin is read again at the first busy heartbeat', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  await prompt($, clock)
  router.setSession(PINNED)
  await clock.advance(25_000)
  expect(afters(router)).toHaveLength(2)
  await clock.advance(25_000)
  expect(afters(router)).toHaveLength(2)
})

test('with both options off the cursor follows the acknowledged sequence', BOTH_OFF, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  router.setActionSequence(9)
  await prompt($, clock)
  expect(sessionGets(router)).toEqual([])
  expect(router.values.get('cursor')).toEqual({ id: 'session-a', seq: 9 })
})

test('the answered actions become transcript lines in their order, and a kind without a text moves the cursor alone',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    await start($, clock)
    router.setSession({ actions: ACTIONS })
    router.setActionSequence(11)
    await prompt($, clock)
    await complete($, clock)
    expect(router.logs).toEqual([
      BIND_ENDED_LINE,
      { text: 'the pin moved to account a81d0c2f (a shedding round moved it)', to: 'transcript' },
    ])
    expect(afters(router)).toEqual(['7', '7', '11'])
  })

test('with the event lines off the actions write no line and still move the cursor', EVENTS_OFF, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  router.setSession({ actions: ACTIONS })
  router.setActionSequence(11)
  await prompt($, clock)
  await complete($, clock)
  expect(router.logs).toEqual([])
  expect(afters(router)).toEqual(['7', '7', '11'])
})

test('an answer that lands after the host left the session writes no line', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setActionSequence(7)
  await start($, clock)
  const land = holdBindEnded(router)
  router.setActionSequence(8)
  await prompt($, clock)
  // A /clear moves the host with no start.
  router.setId('session-b')
  land()
  await clock.settle()
  expect(router.logs).toEqual([])
})

test('an answer that lands after the session ended and was revived writes its lines once', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    await start($, clock)
    const land = holdBindEnded(router)
    router.setActionSequence(8)
    await prompt($, clock)
    router.setSession({ actions: [BIND_ENDED] })
    await $.session.end({ reason: 'other', sessionId: 'session-a', resume: { id: 'session-a' } })
    await clock.settle()
    // A fresh record's first sequence is the clock's, so the revival comes after the millisecond the end took.
    await clock.advance(1000)
    await prompt($, clock)
    land()
    await clock.settle()
    expect(router.logs).toEqual([BIND_ENDED_LINE])
  })

test('an id read that does not answer behind the fetch leaves the next trigger its read', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.setActionSequence(7)
    await start($, clock)
    router.setActionSequence(8)
    router.answerSession(() => {
      // The read asks the host's id once this answer lands.
      router.delayId(120_000)
      return {
        status: 200,
        body: { protocol: 1, now: '2026-11-30T14:07:00Z', action_sequence: 8, actions: [], pin: null },
      }
    })
    await prompt($, clock)
    expect(afters(router)).toHaveLength(2)
    await clock.advance(25_000)
    expect(afters(router)).toHaveLength(3)
  })

test('a line decides the date of a clock time on the route\'s clock', CONFIGURED, async ($, on) => {
  // 00:00:20 of 1 December, local time.
  const { clock, router } = host(on, {}, new Date(2026, 11, 1, 0, 0, 20).getTime())
  router.setActionSequence(7)
  await start($, clock)
  router.answerSession(() => ({
    status: 200,
    body: {
      protocol: 1,
      // 30 seconds behind the client's clock, at 23:59:50 of 30 November.
      now: new Date(2026, 10, 30, 23, 59, 50).toISOString(),
      action_sequence: 8,
      actions: [{
        seq: 8,
        at: new Date(2026, 10, 30, 23, 59, 40).toISOString(),
        kind: 'bound_account_full',
        window: 'five_hour',
        state: 'ceiling',
        reset_at: new Date(2026, 11, 1, 0, 30).toISOString(),
      }],
      pin: null,
    },
  }))
  router.setActionSequence(8)
  await prompt($, clock)
  expect(router.logs).toEqual([{
    text: 'the bound account reached the pool\'s ceiling on the 5-hour window, reset at 12-01 00:30',
    to: 'transcript',
  }])
})
