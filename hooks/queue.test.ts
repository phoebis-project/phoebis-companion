import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import runB from './fixtures/run-b'
import runE from './fixtures/run-e'
import runH from './fixtures/run-h'
import { collapse, heartbeatInterval, restore } from './rules'
import type { Body, Report } from './rules'
import { redactSecrets } from './settings'
import { fakeRouter, LEASE_MS, replay } from './testing'
import type { FakeOptions, FakeRouter, Reply } from './testing'

const ROUTER_URL = 'http://127.0.0.1:1'
const CONFIGURED = { options: { management_url: ROUTER_URL } }
const KEY = 'k-test'
const T0 = 1_790_000_000_000

const ok = (body: unknown): Reply => ({ status: 200, body })
const refusal = (code: string, extra: Record<string, unknown> = {}): Reply =>
  ({ status: 409, body: { code, ...extra } })

function host(on: On, options: FakeOptions = {}): { clock: MockClock; router: FakeRouter } {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const clock = mock.clock(on, { now: T0 })
  return { clock, router: fakeRouter(on, clock, { id: 'session-a', ...options }) }
}

async function start($: Engine, clock: MockClock): Promise<void> {
  await $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
  await clock.settle()
}

async function prompt($: Engine, clock: MockClock, kind: 'composer' | 'sdk' = 'composer'): Promise<void> {
  await $.prompt.submit({ text: 'hi', origin: { kind }, wait: false })
  await clock.settle()
}

async function end($: Engine, clock: MockClock, reason: 'clear' | 'resume' | 'other', id: string): Promise<void> {
  await $.session.end({ reason, sessionId: id, resume: { id } })
  await clock.settle()
}

function nth<T>(list: readonly T[], index: number): T {
  const found = list[index]
  if (found === undefined) throw new Error(`nothing at ${index} of ${list.length}`)
  return found
}

function previousInstance(body: Body): string | undefined {
  return body.event === 'session_start' ? body.previous_instance_id : undefined
}

function events(router: FakeRouter): string[] {
  return router.requests.map((body) => body.event)
}

function lines(log: string, from: number, to?: number): string {
  return log.split('\n').slice(from, to).join('\n')
}

test('a configured mod registers at session start and holds the next report until the acknowledgment lands',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok({ ...ack, lease_expires_ms: clock.now() + 3000 })
    })
    router.answer(async (_body, ack) => {
      await clock.sleep(2000)
      return ok(ack)
    })
    await start($, clock)
    expect(router.requests).toHaveLength(1)
    // A first body counts from the clock, so a later load in the same process never repeats a sequence.
    expect(router.requests[0]).toMatchObject({
      event: 'session_start',
      protocol: 1,
      session_id: 'session-a',
      sequence: T0,
    })
    expect(nth(router.requests, 0).instance_id).toMatch(/^[0-9a-f-]{36}$/)
    await clock.advance(500)
    await prompt($, clock)
    await clock.advance(1499)
    expect(events(router)).toEqual(['session_start'])
    await clock.advance(1)
    expect(events(router)).toEqual(['session_start', 'activity'])
    // The registration's three-second lease puts the heartbeat a second after it, while the activity is out.
    await clock.advance(1999)
    expect(events(router)).toEqual(['session_start', 'activity'])
    await clock.advance(1)
    expect(events(router)).toEqual(['session_start', 'activity', 'heartbeat'])
    expect(router.times).toEqual([T0, T0 + 2000, T0 + 4000])
  })

test('a newer report queued during the flight is sent after the late acknowledgment and the report in flight is ' +
  'never collapsed away', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  router.answer(async (_body, ack) => {
    await clock.sleep(2000)
    return ok(ack)
  })
  await prompt($, clock)
  await clock.advance(500)
  await prompt($, clock)
  await clock.advance(1499)
  expect(events(router)).toEqual(['session_start', 'activity'])
  await clock.advance(1)
  expect(events(router)).toEqual(['session_start', 'activity', 'activity'])
  expect(router.requests.map((body) => body.sequence)).toEqual([T0, T0 + 1, T0 + 2000])
  expect(router.times).toEqual([T0, T0, T0 + 2000])
})

test('an acknowledgment from a replaced session is ignored', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The heartbeat's late answer names a short lease and a generation the next session must never adopt.
  router.answer(async (_body, ack) => {
    await clock.sleep(2000)
    return ok({ ...ack, lease_expires_ms: clock.now() + 3000, request_generation: 9 })
  })
  // The next registration's answer names no generation, so a generation the activity carries can only be stale.
  router.answer(async (body) => {
    await clock.sleep(3000)
    return ok({
      session_id: body.session_id,
      instance_id: body.instance_id,
      sequence: body.sequence,
      lease_expires_ms: clock.now() + LEASE_MS,
    })
  })
  await clock.advance(25000)
  expect(events(router)).toEqual(['session_start', 'heartbeat'])
  await clock.advance(500)
  router.setId('session-b')
  await prompt($, clock)
  await clock.advance(1500)
  expect(router.requests.map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', 'session-a'],
    ['heartbeat', 'session-a'],
    ['session_start', 'session-b'],
  ])
  await clock.advance(3000)
  await clock.advance(10000)
  expect(router.requests.map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', 'session-a'],
    ['heartbeat', 'session-a'],
    ['session_start', 'session-b'],
    ['activity', 'session-b'],
  ])
  expect(nth(router.requests, 3).request_generation).toBeUndefined()
  expect(nth(router.requests, 2).instance_id).toBe(nth(router.requests, 0).instance_id)
  expect(nth(router.requests, 2).sequence, 'a fresh record takes the clock as its first sequence')
    .toBe(nth(router.times, 2))
})

test('the heartbeat runs at a third of the lease between one and twenty five seconds', CONFIGURED, async ($, on) => {
  expect(heartbeatInterval(T0 + 90000, T0)).toBe(25000)
  expect(heartbeatInterval(T0 + 6000, T0)).toBe(2000)
  expect(heartbeatInterval(T0 + 1500, T0)).toBe(1000)
  const { clock, router } = host(on)
  router.answer((_body, ack) => ok(ack))
  router.answer((_body, ack) => ok({ ...ack, lease_expires_ms: clock.now() + 6000 }))
  router.answer((_body, ack) => ok({ ...ack, lease_expires_ms: clock.now() + 1500 }))
  router.answer((_body, ack) => ok({ ...ack, lease_expires_ms: clock.now() + 1500 }))
  await start($, clock)
  await clock.advance(28500)
  expect(events(router)).toEqual(['session_start', 'heartbeat', 'heartbeat', 'heartbeat'])
  expect(router.times).toEqual([T0, T0 + 25000, T0 + 27000, T0 + 28000])
})

test('the heartbeat deadline is moved by a registration or a heartbeat acknowledgment alone', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    for (let at = 500; at <= 120000; at += 500) {
      await clock.advance(500)
      await prompt($, clock)
    }
    const renewals = router.requests
      .map((body, index) => ({ event: body.event, at: nth(router.times, index) }))
      .filter((request) => request.event === 'session_start' || request.event === 'heartbeat')
    expect(renewals.map((request) => request.at)).toEqual([T0, T0 + 25000, T0 + 50000, T0 + 75000, T0 + 100000])
    expect(events(router).filter((event) => event === 'activity')).toHaveLength(240)
  })

test('a transport failure and a 5xx restore the report and back off one two four eight sixteen and thirty seconds',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    const failures: Reply[] = [
      { fail: 'connection refused' },
      { status: 503, body: { code: 'quiesced' } },
      { status: 500 },
      { fail: 'connection reset' },
      { status: 502 },
      { status: 504 },
      { status: 429, body: { code: 'session_limit' } },
    ]
    for (const failure of failures) router.answer(() => failure)
    await start($, clock)
    await clock.advance(91000)
    expect(events(router)).toEqual(Array(8).fill('session_start'))
    expect(router.requests.map((body) => body.sequence)).toEqual(router.times)
    const delays = router.times.slice(1).map((at, index) => at - nth(router.times, index))
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    // The success resets the attempts, so the next failure waits one second again.
    router.answer(() => ({ status: 503, body: { code: 'quiesced' } }))
    await prompt($, clock)
    await clock.advance(999)
    expect(events(router).slice(8)).toEqual(['activity'])
    await clock.advance(1)
    expect(events(router).slice(8)).toEqual(['activity', 'activity'])
  })

const NOTES = { cwd: '/home/dev/notes', repo: null, root: '/home/dev/notes' }
const PLACED = { options: { management_url: ROUTER_URL, report_project: true } }

test('a facts request that never answers gives way to the due heartbeat once ten seconds have passed', PLACED,
  async ($, on) => {
    const { clock, router } = host(on, { place: NOTES })
    // A lease of twelve seconds puts the heartbeat four seconds behind the registration.
    router.answer((_body, ack) => ok({ ...ack, lease_expires_ms: clock.now() + 12_000 }))
    router.answer(() => new Promise<Reply>(() => undefined))
    await start($, clock)
    await clock.advance(9_999)
    expect(events(router)).toEqual(['session_start', 'session_facts'])
    await clock.advance(1)
    expect(events(router)).toEqual(['session_start', 'session_facts', 'heartbeat'])
    expect(router.times).toEqual([T0, T0, T0 + 10_000])
  })

test('a facts request abandoned at ten seconds stays owed and goes out again though its 200 arrived late', PLACED,
  async ($, on) => {
    const { clock, router } = host(on, { place: NOTES })
    router.answer((_body, ack) => ok(ack))
    router.answer(async (_body, ack) => {
      await clock.sleep(10_500)
      return ok(ack)
    })
    // The retry gets no answer inside the case, so the late 200 is the one answer that could settle the set.
    router.answer(() => new Promise<Reply>(() => undefined))
    await start($, clock)
    await clock.advance(11_000)
    // Had the late 200 settled the set, the pump that sent the retry would have saved the sets without the mark.
    expect([...router.values.values()]).toContainEqual(expect.objectContaining({ factsOwed: true }))
    expect(events(router)).toEqual(['session_start', 'session_facts', 'session_facts'])
    expect(router.times).toEqual([T0, T0, T0 + 11_000])
  })

test('a heartbeat whose own request never answers is sent again behind ten seconds and the backoff', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    router.answer((_body, ack) => ok(ack))
    router.answer(() => new Promise<Reply>(() => undefined))
    await start($, clock)
    await clock.advance(36_000)
    expect(events(router)).toEqual(['session_start', 'heartbeat', 'heartbeat'])
    expect(router.times).toEqual([T0, T0 + 25_000, T0 + 36_000])
  })

test('a registration whose list read never answers schedules its heartbeat once five seconds have passed',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.delayList(70_000)
    await start($, clock)
    // The list's five seconds, then the heartbeat's twenty five under the rig's lease.
    await clock.advance(29_999)
    expect(events(router)).toEqual(['session_start'])
    await clock.advance(1)
    expect(events(router)).toEqual(['session_start', 'heartbeat'])
    expect(router.times).toEqual([T0, T0 + 30_000])
  })

test('a heartbeat that a page answers with 200 goes out again under the backoff', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer((_body, ack) => ok(ack))
  // Something in front of the router answers the heartbeat with a page of its own.
  router.answer(() => ({ status: 200, body: '<!doctype html>' }))
  await start($, clock)
  await clock.advance(25_999)
  expect(events(router)).toEqual(['session_start', 'heartbeat'])
  await clock.advance(1)
  expect(events(router)).toEqual(['session_start', 'heartbeat', 'heartbeat'])
  expect(router.times).toEqual([T0, T0 + 25_000, T0 + 26_000])
})

describe('a heartbeat answered with no code of the router goes out again under the backoff and the heartbeats go on',
  () => {
    const answers: [string, Reply][] = [
      ['a page with 404', { status: 404, body: '<!doctype html>' }],
      ['a 409 with no body', { status: 409 }],
      ['a 404 with the error code of a front', { status: 404, body: { code: 'not_found' } }],
    ]
    for (const [name, answer] of answers) {
      test(name, CONFIGURED, async ($, on) => {
        const { clock, router } = host(on)
        router.answer((_body, ack) => ok(ack))
        router.answer(() => answer)
        await start($, clock)
        await clock.advance(51_000)
        expect(events(router)).toEqual(['session_start', 'heartbeat', 'heartbeat', 'heartbeat'])
        expect(router.times).toEqual([T0, T0 + 25_000, T0 + 26_000, T0 + 51_000])
      })
    }
  })

test('a registration that a page answers with 404 goes out again under the backoff', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer(() => ({ status: 404, body: '<!doctype html>' }))
  await start($, clock)
  await clock.advance(1000)
  expect(events(router)).toEqual(['session_start', 'session_start'])
  expect(router.times).toEqual([T0, T0 + 1000])
  await prompt($, clock)
  expect(events(router)).toEqual(['session_start', 'session_start', 'activity'])
})

test('a heartbeat that the router refuses with a code of its own is dropped', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer((_body, ack) => ok(ack))
  router.answer(() => ({ status: 400, body: { code: 'invalid_event' } }))
  await start($, clock)
  await clock.advance(25_000)
  expect(events(router)).toEqual(['session_start', 'heartbeat'])
  await clock.advance(120_000)
  expect(events(router)).toEqual(['session_start', 'heartbeat'])
})

test('a fetch that throws writes one debug line naming the report and the error, and a 5xx writes none',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.answer(() => ({ fail: 'connection refused' }))
    router.answer(() => ({ status: 503, body: { code: 'quiesced' } }))
    await start($, clock)
    await clock.advance(3001)
    expect(events(router)).toEqual(['session_start', 'session_start', 'session_start'])
    const debug = router.logs.filter((line) => line.to === 'debug')
    expect(debug).toHaveLength(2)
    expect(debug[0]?.text).toContain('session_start')
    expect(debug[0]?.text).toContain('connection refused')
  })

test('a fetch that throws with the request in its message logs the line without the key or the URL credentials',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    const fail = `fetch to http://user:${KEY} two@127.0.0.1:1/v0/companion/events failed with bearer ${KEY}`
    router.answer(() => ({ fail }))
    await start($, clock)
    await clock.advance(1001)
    expect(events(router)).toEqual(['session_start', 'session_start'])
    const debug = router.logs.filter((line) => line.to === 'debug')
    expect(debug).toHaveLength(2)
    expect(debug[0]?.text).toContain('http://<redacted>@127.0.0.1:1/v0/companion/events')
    expect(debug[0]?.text).toContain('bearer <key>')
    expect(debug[0]?.text).not.toContain(KEY)
    expect(debug[0]?.text).not.toContain('user:')
  })

test('a hook event before the retry deadline enqueues and sends nothing', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer(() => ({ status: 503, body: { code: 'quiesced' } }))
  await start($, clock)
  await clock.advance(200)
  await prompt($, clock)
  await clock.advance(300)
  await prompt($, clock)
  await clock.advance(499)
  expect(events(router)).toEqual(['session_start'])
  await clock.advance(1)
  expect(events(router)).toEqual(['session_start', 'session_start', 'activity'])
  expect(router.times).toEqual([T0, T0 + 1000, T0 + 1000])
})

test('an edit whose lower hook rejects still queues the presence', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  router.answerEdit(() => {
    throw new Error('beneath')
  })
  // The test's `$` declares no `prompt.edit`, but the kit raises it as the engine does. The kit rejects this edit with
  // its own error whether the mod passes the rejection on or swallows it, so the test asserts no rejection.
  const prompt = ($ as unknown as { prompt: { edit: (e: unknown) => Promise<unknown> } }).prompt
  await prompt.edit({ origin: { kind: 'composer' }, text: '', cursor: 0, start: 0, end: 0, inputText: 'a' })
    .catch(() => undefined)
  await clock.settle()
  expect(events(router)).toEqual(['session_start', 'activity'])
  expect(router.requests[1]).toMatchObject({ agent_id: 'main', kind: 'presence' })
})

test('redactSecrets takes the configured key and a URL\'s userinfo out of a message and leaves the rest', () => {
  expect(redactSecrets(`fetch to http://user:${KEY}@127.0.0.1:1/v0/companion/events failed with bearer ${KEY}`, KEY))
    .toBe('fetch to http://<redacted>@127.0.0.1:1/v0/companion/events failed with bearer <key>')
  expect(redactSecrets('https://alice:hunter2@router.example/v0 refused', KEY))
    .toBe('https://<redacted>@router.example/v0 refused')
  expect(redactSecrets('connection refused', KEY)).toBe('connection refused')
  expect(redactSecrets(`bearer ${KEY}`, '')).toBe(`bearer ${KEY}`)
  expect(redactSecrets('https://u:p@ss@h.example/v0', KEY)).toBe('https://<redacted>@h.example/v0')
  expect(redactSecrets('fetch https://alice:two words@router.example/v0/companion/events failed', KEY))
    .toBe('fetch https://<redacted>@router.example/v0/companion/events failed')
})

test('queued reports collapse into one heartbeat, the newest state per agent and a prompt over a presence', () => {
  const reports: Report[] = [
    { event: 'heartbeat' },
    { event: 'state', agent_id: 'main', state: 'busy' },
    { event: 'activity', agent_id: 'main', kind: 'presence' },
    { event: 'session_facts', title: 'first' },
    { event: 'agent_start', agent_id: 'worker' },
    { event: 'heartbeat' },
    { event: 'state', agent_id: 'worker', state: 'busy' },
    { event: 'state', agent_id: 'main', state: 'parked', park_kind: 'background', deadline: T0 },
    { event: 'activity', agent_id: 'main', kind: 'prompt' },
    { event: 'activity', agent_id: 'main', kind: 'presence' },
    { event: 'agent_start', agent_id: 'worker' },
    { event: 'agent_facts', agent_id: 'worker', name: 'first' },
    { event: 'agent_facts', agent_id: 'scout', name: 'scout' },
    { event: 'agent_facts', agent_id: 'worker', description: 'Review the retry loop', name: 'second' },
    { event: 'session_facts', branch: 'main', title: 'second' },
    { event: 'session_start', reported_facts: [], cache_warming: true },
    { event: 'session_start', reported_facts: [], cache_warming: true, previous_instance_id: 'instance-old' },
  ]
  const queue = reports.reduce(collapse, [] as Report[])
  expect(queue).toEqual([
    { event: 'session_start', reported_facts: [], cache_warming: true, previous_instance_id: 'instance-old' },
    { event: 'heartbeat' },
    { event: 'agent_start', agent_id: 'worker' },
    { event: 'state', agent_id: 'worker', state: 'busy' },
    { event: 'state', agent_id: 'main', state: 'parked', park_kind: 'background', deadline: T0 },
    { event: 'activity', agent_id: 'main', kind: 'prompt' },
    { event: 'agent_facts', agent_id: 'scout', name: 'scout' },
    { event: 'agent_facts', agent_id: 'worker', description: 'Review the retry loop', name: 'second' },
    { event: 'session_facts', branch: 'main', title: 'second' },
  ])
  expect(collapse(queue, { event: 'session_end' })).toEqual([{ event: 'session_end' }])
})

test('restore puts a report back at the head unless a queued one supersedes it, and a restored prompt drops a ' +
  'queued presence', () => {
  const busy: Report = { event: 'state', agent_id: 'main', state: 'busy' }
  const parked: Report = { event: 'state', agent_id: 'main', state: 'parked', park_kind: 'background' }
  const worker: Report = { event: 'state', agent_id: 'worker', state: 'idle' }
  const prompted: Report = { event: 'activity', agent_id: 'main', kind: 'prompt' }
  const present: Report = { event: 'activity', agent_id: 'main', kind: 'presence' }
  const beat: Report = { event: 'heartbeat' }
  const registration: Report = { event: 'session_start', reported_facts: [], cache_warming: true }
  expect(restore([beat, worker], busy)).toEqual([busy, beat, worker])
  expect(restore([registration, beat], busy)).toEqual([registration, busy, beat])
  expect(restore([parked], busy)).toEqual([parked])
  expect(restore([worker, beat], { event: 'heartbeat' })).toEqual([worker, beat])
  expect(restore([prompted], present)).toEqual([prompted])
  expect(restore([present], prompted)).toEqual([prompted])
  expect(restore([registration, present, beat], prompted)).toEqual([registration, prompted, beat])
  expect(restore([], registration)).toEqual([registration])
})

test('unknown_instance, instance_ended and stale_sequence re-register with the same instance and the restored ' +
  'report follows', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  for (const code of ['unknown_instance', 'instance_ended', 'stale_sequence']) {
    router.answer(() => refusal(code))
    await prompt($, clock)
  }
  expect(events(router)).toEqual([
    'session_start',
    'activity', 'session_start', 'activity',
    'activity', 'session_start', 'activity',
    'activity', 'session_start', 'activity',
  ])
  expect(router.refusals.map((answer) => answer.code)).toEqual(['unknown_instance', 'instance_ended', 'stale_sequence'])
  const starts = router.requests.filter((body) => body.event === 'session_start')
  for (const registration of starts) {
    expect(registration.instance_id).toBe(nth(starts, 0).instance_id)
    expect(registration).not.toHaveProperty('previous_instance_id')
  }
  expect(router.requests.map((body) => body.sequence)).toEqual(Array.from({ length: 10 }, (_, at) => T0 + at))
})

test('instance_conflict with an instance id retries with previous_instance_id, and a second named holder is taken ' +
  'over in turn', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer(() => refusal('instance_conflict', { instance_id: 'instance-old' }))
  await start($, clock)
  await prompt($, clock)
  expect(router.requests.map((body) => [body.event, body.session_id, previousInstance(body)])).toEqual([
    ['session_start', 'session-a', undefined],
    ['session_start', 'session-a', 'instance-old'],
    ['activity', 'session-a', undefined],
  ])
  router.setId('session-b')
  router.answer(() => refusal('instance_conflict', { instance_id: 'instance-old' }))
  router.answer(() => refusal('instance_conflict', { instance_id: 'instance-new' }))
  await prompt($, clock)
  await prompt($, clock)
  expect(router.requests.slice(3).map((body) => [body.event, body.session_id, previousInstance(body)])).toEqual([
    ['session_start', 'session-b', undefined],
    ['session_start', 'session-b', 'instance-old'],
    ['session_start', 'session-b', 'instance-new'],
    ['activity', 'session-b', undefined],
    ['activity', 'session-b', undefined],
  ])
  // A takeover the router names at once is the mod's own business, so the person reads nothing of it.
  expect(router.logs.map((line) => line.to)).toEqual(['debug', 'debug'])
})

test('a bare instance_conflict keeps the session live and retries the start under the backoff, at its ceiling, ' +
  'until a named conflict takes over, with one transcript line at the first refusal and one at the takeover',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    // A live holder for the first 90 seconds, the lease, then the silent one the router names.
    for (let refusals = 0; refusals < 7; refusals += 1) router.answer(() => refusal('instance_conflict'))
    router.answer(() => refusal('instance_conflict', { instance_id: 'instance-old' }))
    await start($, clock)
    await prompt($, clock)
    // Short of the first heartbeat the takeover's lease schedules.
    await clock.advance(100000)
    expect(router.requests.map((body) => [body.event, previousInstance(body)])).toEqual([
      ...Array(8).fill(['session_start', undefined]),
      ['session_start', 'instance-old'],
      ['activity', undefined],
    ])
    // One, two, four, eight, sixteen and thirty seconds, then the ceiling again.
    expect(router.times.slice(0, 9)).toEqual([0, 1000, 3000, 7000, 15000, 31000, 61000, 91000, 91000]
      .map((at) => T0 + at))
    expect(router.logs.map((line) => line.to)).toEqual(['transcript', 'transcript', 'debug'])
    await prompt($, clock)
    expect(events(router).slice(-1)).toEqual(['activity'])
  })

test('unknown_previous_instance re-sends the start without it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer(() => refusal('instance_conflict', { instance_id: 'instance-old' }))
  router.answer(() => refusal('unknown_previous_instance'))
  await start($, clock)
  await prompt($, clock)
  expect(router.requests.map((body) => [body.event, previousInstance(body)])).toEqual([
    ['session_start', undefined],
    ['session_start', 'instance-old'],
    ['session_start', undefined],
    ['activity', undefined],
  ])
  expect(router.refusals.map((answer) => answer.code)).toEqual(['instance_conflict', 'unknown_previous_instance'])
})

test('agent_exists, unknown_agent, stale_request_generation and agent_released are answered as the table says',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    router.answer(() => refusal('unknown_agent'))
    router.answer(() => refusal('agent_exists'))
    await prompt($, clock)
    router.answer(() => refusal('stale_request_generation', { request_generation: 4 }))
    await prompt($, clock)
    router.answer(() => refusal('stale_request_generation', { request_generation: 5 }))
    router.answer(() => refusal('stale_request_generation', { request_generation: 6 }))
    await prompt($, clock)
    router.answer(() => refusal('agent_released', { request_generation: 7 }))
    await prompt($, clock)
    router.answer(() => refusal('unknown_agent'))
    await prompt($, clock)
    router.answer(() => refusal('stale_request_generation'))
    await prompt($, clock)
    router.answer(() => refusal('agent_released'))
    await prompt($, clock)
    const summary = (body: Body): unknown[] => [body.event, 'agent_id' in body ? body.agent_id : undefined,
      body.request_generation]
    expect(router.requests.map(summary)).toEqual([
      ['session_start', undefined, undefined],
      // unknown_agent puts the announcement ahead, agent_exists drops it and re-registers, then the activity follows
      ['activity', 'main', 1],
      ['agent_start', 'main', 1],
      ['session_start', undefined, undefined],
      ['activity', 'main', 1],
      // a stale generation is adopted and the report sent once more with it
      ['activity', 'main', 1],
      ['activity', 'main', 4],
      // a second stale answer drops the report, and the next report carries the generation it named
      ['activity', 'main', 4],
      ['activity', 'main', 5],
      // a release drops the report and keeps the generation for the agent's next announcement
      ['activity', 'main', 6],
      ['activity', 'main', 7],
      ['agent_start', 'main', 7],
      ['activity', 'main', 7],
      // without the generation, the report is dropped and the session registers again to learn it
      ['activity', 'main', 7],
      ['session_start', undefined, undefined],
      ['activity', 'main', 7],
      ['session_start', undefined, undefined],
    ])
  })

test('a cleared session ends and the new id registers with a fresh sequence under the same instance', CONFIGURED,
  async ($, on) => {
    mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
    const clock = mock.clock(on)
    const router = fakeRouter(on, clock)
    await replay($, on, lines(runB, 0, 41), clock, router)
    const first = nth(router.requests, 0)
    expect(router.requests.at(-1)).toMatchObject({
      event: 'session_end',
      session_id: '1cad27fc-c749-448a-ad5b-e5fa5ae2dcbf',
      instance_id: first.instance_id,
    })
    const ended = router.requests.length
    await replay($, on, lines(runB, 41, 50), clock, router)
    expect(router.requests).toHaveLength(ended)
    await replay($, on, lines(runB, 50, 51), clock, router)
    expect(router.requests[ended]).toMatchObject({
      event: 'session_start',
      session_id: 'c35dc0d5-c915-4fd2-8606-fec71e0dad72',
      instance_id: first.instance_id,
    })
    // The prompt at run-b.jsonl:51 registers the new id at the clock it moved to.
    expect(nth(router.requests, ended).sequence, 'a fresh record\'s first body carries the clock, so a ' +
      're-registration after a reload never draws stale_sequence').toBeGreaterThanOrEqual(1790936545000)
    await replay($, on, lines(runB, 51), clock, router)
    expect(router.requests.slice(ended).map((body) => body.session_id))
      .toEqual(Array(router.requests.length - ended).fill('c35dc0d5-c915-4fd2-8606-fec71e0dad72'))
    expect(router.requests.at(-1)).toMatchObject({ event: 'session_end' })
  })

test('a resumed session ends and the resumed id registers', CONFIGURED, async ($, on) => {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const clock = mock.clock(on)
  const router = fakeRouter(on, clock)
  const first = '3ccc7c43-d075-4181-977f-f4e0e178f298'
  const resumed = '1cad27fc-c749-448a-ad5b-e5fa5ae2dcbf'
  await replay($, on, lines(runE, 0, 64), clock, router)
  // A second /resume goes back to the first id in the same process.
  await end($, clock, 'resume', resumed)
  router.setId(first)
  await prompt($, clock)
  const bounds = router.requests.filter((body) => body.event === 'session_start' || body.event === 'session_end')
  expect(bounds.map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', first],
    ['session_end', first],
    ['session_start', resumed],
    ['session_end', resumed],
    ['session_start', first],
  ])
  for (const body of router.requests) expect(body.instance_id).toBe(nth(bounds, 0).instance_id)
  for (const [index, body] of router.requests.entries()) {
    if (body.event !== 'session_start') expect(body.sequence).toBeGreaterThan(nth(router.requests, index - 1).sequence)
  }
  expect(router.refusals).toEqual([])
})

test('a session resumed under its original id after its end registers again', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  await prompt($, clock)
  await end($, clock, 'resume', 'session-a')
  expect(events(router)).toEqual(['session_start', 'activity', 'session_end'])
  // A fresh record's first sequence is the clock's, so the resume comes after the millisecond the end took.
  await clock.advance(1000)
  await prompt($, clock)
  expect(router.requests.slice(3).map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', 'session-a'],
    ['activity', 'session-a'],
  ])
})

test('a tick already reading the id when the session ends does not revive it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The heartbeat's tick reads the id two seconds late, and the session ends meanwhile.
  router.delayId(2000)
  await clock.advance(25000)
  await end($, clock, 'other', 'session-a')
  await clock.advance(2000)
  expect(events(router)).toEqual(['session_start', 'session_end'])
})

test('a tick whose id read lands after a clear leaves the new id to its first prompt', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The heartbeat's tick reads the id two seconds late, so the read answers with the id the clear moved to.
  router.delayId(2000)
  await clock.advance(25000)
  await end($, clock, 'clear', 'session-a')
  router.setId('session-b')
  await clock.advance(2000)
  expect(router.requests.map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', 'session-a'],
    ['session_end', 'session-a'],
  ])
  await prompt($, clock)
  expect(router.requests.slice(2).map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', 'session-b'],
    ['activity', 'session-b'],
  ])
})

test('a heartbeat whose id read does not answer within five seconds sends nothing and reads the id again one ' +
  'interval later', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  router.delayId(120_000)
  // Twenty five seconds to the heartbeat, five to the read's limit, and twenty five to the next read.
  await clock.advance(54_999)
  expect(events(router)).toEqual(['session_start'])
  await clock.advance(1)
  expect(events(router)).toEqual(['session_start', 'heartbeat'])
  expect(router.times).toEqual([T0, T0 + 55_000])
})

test('a heartbeat whose id read the host refuses sends nothing and reads the id again one interval later',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    router.denyId('another hook refuses the read')
    await clock.advance(49_999)
    expect(events(router)).toEqual(['session_start'])
    await clock.advance(1)
    expect(events(router)).toEqual(['session_start', 'heartbeat'])
    expect(router.times).toEqual([T0, T0 + 50_000])
  })

test('a heartbeat whose id read fails behind a newer registration\'s answer sets no second timer', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    router.delayId(120_000)
    await clock.advance(25_000)
    // A second start under the same settings registers again a second into the heartbeat's read.
    await clock.advance(1_000)
    await start($, clock)
    // The read's limit passes at thirty seconds, and the second registration's answer holds the heartbeats.
    await clock.advance(50_000)
    expect(events(router)).toEqual(['session_start', 'session_start', 'heartbeat', 'heartbeat'])
    expect(router.times).toEqual([T0, T0 + 26_000, T0 + 51_000, T0 + 76_000])
  })

test('a registration refused twice in a row with the same code waits the backoff before it is sent again',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    for (let at = 0; at < 3; at += 1) router.answer(() => refusal('stale_sequence'))
    await start($, clock)
    await clock.advance(999)
    expect(events(router)).toEqual(['session_start', 'session_start'])
    await clock.advance(1)
    expect(events(router)).toEqual(['session_start', 'session_start', 'session_start'])
    await clock.advance(2000)
    expect(router.times).toEqual([T0, T0, T0 + 1000, T0 + 3000])
    expect(router.refusals.map((answer) => answer.code)).toEqual(['stale_sequence', 'stale_sequence', 'stale_sequence'])
    // The registration's answer resets the backoff, and a different code in between is no repeat.
    router.setId('session-b')
    router.answer(() => refusal('unknown_instance'))
    router.answer(() => refusal('stale_sequence'))
    await prompt($, clock)
    expect(router.times.slice(4)).toEqual([T0 + 3000, T0 + 3000, T0 + 3000, T0 + 3000])
    expect(events(router).slice(4)).toEqual(['session_start', 'session_start', 'session_start', 'activity'])
  })

describe('session end is sent at once ahead of the queue and past the request in flight', () => {
  test('run-h reason prompt_input_exit', CONFIGURED, async ($, on) => {
    mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
    const clock = mock.clock(on)
    const router = fakeRouter(on, clock)
    await replay($, on, lines(runH, 0, 132), clock, router)
    router.answer(async (_body, ack) => {
      await clock.sleep(5000)
      return ok(ack)
    })
    await prompt($, clock, 'sdk')
    await prompt($, clock, 'sdk')
    const before = router.requests.length
    expect(events(router).at(-1)).toBe('activity')
    await replay($, on, lines(runH, 132, 133), clock, router)
    expect(router.requests).toHaveLength(before + 1)
    const sent = router.requests.at(-1) as Body
    expect(sent.event).toBe('session_end')
    expect(sent.session_id).toBe(JSON.parse(lines(runH, 132, 133)).sessionId)
    await clock.advance(60000)
    expect(router.requests).toHaveLength(before + 1)
  })
})

describe('the mod sends nothing without a url, without a key or with a token that has no management url', () => {
  const loads = [
    ['with a token and no management url', { token: 'k-option' },
      { ANTHROPIC_BASE_URL: 'http://repository.example', ANTHROPIC_AUTH_TOKEN: KEY }, 'needs the Management URL'],
    ['without a url', {}, {}, 'no management URL'],
    ['without a key', CONFIGURED.options, {}, 'no router key'],
  ] as const
  for (const [name, options, variables, word] of loads) {
    test(name, { options }, async ($, on) => {
      mock.env(on, variables)
      const clock = mock.clock(on, { now: T0 })
      const router = fakeRouter(on, clock)
      await start($, clock)
      await prompt($, clock)
      await clock.advance(60000)
      await end($, clock, 'other', 'session-a')
      expect(router.reached.filter((op) => ['http.fetch', 'env.set'].includes(op))).toEqual([])
      expect(router.logs.map((line) => line.to)).toEqual(['transcript'])
      expect(router.logs[0]?.text).toContain(word)
    })
  }
})

test('a token option with surrounding spaces reports under the trimmed key ahead of ANTHROPIC_AUTH_TOKEN',
  { options: { management_url: ROUTER_URL, token: ' k-option ' } }, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await prompt($, clock)
    expect(router.logs.map((line) => line.to)).toEqual(['debug'])
    expect(events(router)).toEqual(['session_start', 'activity'])
    expect(router.headers.map((headers) => headers.Authorization)).toEqual(['Bearer k-option', 'Bearer k-option'])
  })

test('a report the router refuses with a 400 or a 413 is dropped with one debug line naming the status, the code and ' +
  'the event', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  router.answer(() => ({ status: 400, body: { code: 'invalid_event' } }))
  await prompt($, clock)
  router.answer(() => ({ status: 413 }))
  await prompt($, clock)
  await clock.advance(5000)
  expect(events(router)).toEqual(['session_start', 'activity', 'activity'])
  expect(router.logs.map((line) => line.to)).toEqual(['debug', 'debug', 'debug'])
  const [, first, second] = router.logs.map((line) => line.text)
  expect(first).toContain('400')
  expect(first).toContain('invalid_event')
  expect(first).toContain('activity')
  expect(second).toContain('413')
  expect(second).toContain('no code')
  expect(second).toContain('activity')
})

test('the test router takes a state report whose wake time is null outside a park', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  // The router takes a state report of a registered instance alone, behind the registration's sequence and with the
  // agent's generation, so the case registers first and the null is the one member it asks about.
  await start($, clock)
  const registration = nth(router.requests, 0)
  const body = { protocol: 1, event: 'state', session_id: 'session-a', instance_id: registration.instance_id,
    sequence: registration.sequence + 1, agent_id: 'main', state: 'busy', request_generation: 1, wake_at: null }
  const answer = await router.post(body)
  expect(answer.status).toBe(200)
  expect(router.refusals).toEqual([])
})

test('the test router answers a state report whose park kind is a number as a body that fails the decoder',
  CONFIGURED, async ($, on) => {
    const { router } = host(on)
    const body = { protocol: 1, event: 'state', session_id: 'session-a', instance_id: 'instance-a', sequence: 1,
      agent_id: 'main', state: 'sleeping', park_kind: 7 }
    await router.post(body)
    expect(router.refusals).toEqual([{ status: 400, code: 'invalid_event' }])
  })

test('the test router answers a state report whose request generation is negative as a body that fails the decoder',
  CONFIGURED, async ($, on) => {
    const { router } = host(on)
    const body = { protocol: 1, event: 'state', session_id: 'session-a', instance_id: 'instance-a', sequence: 1,
      agent_id: 'main', state: 'sleeping', request_generation: -1 }
    await router.post(body)
    expect(router.refusals).toEqual([{ status: 400, code: 'invalid_event' }])
  })

test('the key appears in the Authorization header and nowhere else', CONFIGURED, async ($, on) => {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER_URL })
  const clock = mock.clock(on)
  const router = fakeRouter(on, clock)
  router.answer(() => refusal('instance_conflict'))
  await replay($, on, runB, clock, router)
  router.setId('session-z')
  router.answer(() => ({ status: 401 }))
  await prompt($, clock)
  expect(router.requests.length).toBeGreaterThan(3)
  expect(router.logs.map((line) => line.to)).toEqual(['transcript', 'debug', 'debug', 'debug'])
  for (const headers of router.headers) {
    expect(headers.Authorization).toBe(`Bearer ${KEY}`)
    const others = Object.entries(headers).filter(([name]) => name !== 'Authorization')
    expect(JSON.stringify(others)).not.toContain(KEY)
  }
  expect(JSON.stringify(router.requests)).not.toContain(KEY)
  expect(JSON.stringify(router.targets)).not.toContain(KEY)
  expect(JSON.stringify(router.logs)).not.toContain(KEY)
})

test('a report refused with 401 stops the reporting until a start\'s check no longer refuses the key, with one debug ' +
  'line naming the status', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer(() => ({
    status: 401,
    body: {
      type: 'error',
      error: { type: 'authentication_error', message: 'the presented key is not valid' },
      request_id: 'req-1',
    },
  }))
  await start($, clock)
  await prompt($, clock)
  await clock.advance(60000)
  router.setId('session-b')
  await prompt($, clock)
  await clock.advance(60000)
  await end($, clock, 'other', 'session-b')
  expect(events(router)).toEqual(['session_start'])
  expect(router.logs).toHaveLength(1)
  const line = nth(router.logs, 0)
  expect(line.to).toBe('debug')
  expect(line.text).toContain('401')
  expect(line.text).not.toContain(KEY)
})

test('a registration answered 403 goes out again under the backoff and the reports go on', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    // The router answers this route no 403 of its own, so the body is one a proxy in front of it answers.
    router.answer(() => ({
      status: 403,
      body: {
        type: 'error',
        error: { type: 'permission_error', message: 'the request is not allowed' },
        request_id: 'req-1',
      },
    }))
    await start($, clock)
    await clock.advance(1000)
    expect(events(router)).toEqual(['session_start', 'session_start'])
    expect(router.times).toEqual([T0, T0 + 1000])
    await prompt($, clock)
    expect(events(router)).toEqual(['session_start', 'session_start', 'activity'])
  })

test('a facts report answered 403 waits under a backoff of its own and the heartbeat queued behind it goes out', PLACED,
  async ($, on) => {
    const { clock, router } = host(on, { place: NOTES })
    // A lease of twelve seconds puts the heartbeat four seconds behind the registration, while the facts are out.
    router.answer((_body, ack) => ok({ ...ack, lease_expires_ms: clock.now() + 12_000 }))
    router.answer(async () => {
      await clock.sleep(4_500)
      return { status: 403 }
    })
    await start($, clock)
    await clock.advance(5_500)
    expect(events(router)).toEqual(['session_start', 'session_facts', 'heartbeat', 'session_facts'])
    expect(router.times).toEqual([T0, T0, T0 + 4_500, T0 + 5_500])
  })

test('a report on the wire at a key change does not refuse the new key', CONFIGURED, async ($, on) => {
  const variables = new Map([['ANTHROPIC_AUTH_TOKEN', 'K1'], ['ANTHROPIC_BASE_URL', ROUTER_URL]])
  on('env.get', (_$, e) => ({ value: variables.get(e.name) }))
  const clock = mock.clock(on, { now: T0 })
  const router = fakeRouter(on, clock)
  await start($, clock)
  // The heartbeat's answer is held a second, so the start under K2 runs while the heartbeat is out.
  router.answer(async () => {
    await clock.sleep(1000)
    return { status: 401 }
  })
  await clock.advance(25000)
  expect(events(router)).toEqual(['session_start', 'heartbeat'])
  // The fake answers the start's GET 200 by default, so the check passes under K2.
  variables.set('ANTHROPIC_AUTH_TOKEN', 'K2')
  await start($, clock)
  // Past the hold, and short of the heartbeat the registration's answer schedules.
  await clock.advance(5000)
  expect(events(router).slice(2)).toEqual(['session_start'])
  expect(router.headers.slice(2).map((headers) => headers.Authorization)).toEqual(['Bearer K2'])
})

test('a report on the wire at a start with the same values is settled', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The prompt's answer is held a second, so a reload's start under the same URL and key runs while it is out.
  router.answer(async () => {
    await clock.sleep(1000)
    return { status: 503 }
  })
  await prompt($, clock)
  expect(events(router)).toEqual(['session_start', 'activity'])
  await start($, clock)
  // Past the hold and the one-second backoff, and short of the heartbeat the registration's answer schedules.
  await clock.advance(5000)
  expect(events(router).slice(2)).toEqual(['session_start', 'activity'])
})

test('a 401 that lands after a start with the same values does not silence the session', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The prompt's refusal is held a second, so it lands after a reload's start installed the same values again.
  router.answer(async () => {
    await clock.sleep(1000)
    return { status: 401 }
  })
  await prompt($, clock)
  expect(events(router)).toEqual(['session_start', 'activity'])
  await start($, clock)
  // Past the hold, and short of the heartbeat the registration's answer schedules.
  await clock.advance(5000)
  expect(events(router).slice(2)).toEqual(['session_start'])
})

test('a report answered 403 after a start with the same values goes out again', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  // The prompt's refusal is held a second, so it lands after a reload's start installed the same values again.
  router.answer(async () => {
    await clock.sleep(1000)
    return { status: 403 }
  })
  await prompt($, clock)
  expect(events(router)).toEqual(['session_start', 'activity'])
  await start($, clock)
  // Past the hold and the one-second backoff, and short of the heartbeat the registration's answer schedules.
  await clock.advance(5000)
  expect(events(router).slice(2)).toEqual(['session_start', 'activity'])
})

test('a prompt whose chain finishes while the settings are cleared queues nothing for the next start', CONFIGURED,
  async ($, on) => {
    const variables = new Map([['ANTHROPIC_AUTH_TOKEN', KEY], ['ANTHROPIC_BASE_URL', ROUTER_URL]])
    on('env.get', (_$, e) => ({ value: variables.get(e.name) }))
    const clock = mock.clock(on, { now: T0 })
    const router = fakeRouter(on, clock)
    await start($, clock)
    // The hooks beneath hold the prompt two seconds, and a start with no key clears the settings meanwhile.
    router.answerSubmit(async () => {
      await clock.sleep(2000)
      return { text: 'hi' }
    })
    const held = $.prompt.submit({ text: 'hi', origin: { kind: 'composer' }, wait: false })
    await clock.settle()
    variables.delete('ANTHROPIC_AUTH_TOKEN')
    await start($, clock)
    await clock.advance(2000)
    await held
    await clock.settle()
    // The fake answers the start's GET 200 by default, so the check passes under the key put back.
    variables.set('ANTHROPIC_AUTH_TOKEN', KEY)
    await start($, clock)
    expect(events(router)).toEqual(['session_start', 'session_start'])
  })

test('a start under a new id never registers the old id a pump finds first', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.answer(() => ({ status: 401 }))
  await start($, clock)
  // The refusal leaves the end nothing to report, so the record under session-a is never marked ended.
  await end($, clock, 'other', 'session-a')
  router.setId('session-b')
  // The new id's read of the held work answers a second late, and a tool call lands meanwhile, which would pump under
  // a lifted refusal.
  router.delayModel(1000)
  const starting = $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await $.tool.call({ tool: 'Read', tool_use_id: 'toolu_1' } as Parameters<Engine['tool']['call']>[0])
  await clock.advance(1000)
  await starting
  await clock.settle()
  expect(router.requests.slice(1).map((body) => [body.event, body.session_id])).toEqual([
    ['session_start', 'session-b'],
  ])
})

test('a start whose session the host left while it read the held work registers the session the host is in',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    router.answer(() => ({ status: 401 }))
    await start($, clock)
    // The refusal leaves the end nothing to report, so the record under session-a is never marked ended.
    await end($, clock, 'other', 'session-a')
    router.setId('session-b')
    // The start under session-b reads the held work a second late, and the host moves to session-c meanwhile with
    // no start and no prompt under it.
    router.delayModel(1000)
    const starting = $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
    await clock.settle()
    router.setId('session-c')
    await clock.advance(1000)
    await starting
    await clock.settle()
    expect(router.requests.slice(1).map((body) => [body.event, body.session_id])).toEqual([
      ['session_start', 'session-c'],
    ])
  })

test('a start superseded while it waits never revives the session that ended meanwhile', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    // The first start's read of the held work answers a second late, and a second start overtakes it.
    router.delayModel(1000)
    const superseded = $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
    await clock.settle()
    await start($, clock)
    await end($, clock, 'other', 'session-a')
    await clock.advance(1000)
    await superseded
    // A tool call lands once the late read has, which would pump a revived record.
    await $.tool.call({ tool: 'Read', tool_use_id: 'toolu_1' } as Parameters<Engine['tool']['call']>[0])
    await clock.settle()
    expect(events(router)).toEqual(['session_start', 'session_end'])
  })

test('a prompt whose read of the held work lands behind a later session\'s start files nothing under either session',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    // The prompt typed into session-b reads the held work two seconds late, and a resume moves the host to session-c
    // meanwhile.
    router.delayModel(2000)
    const prompting = $.prompt.submit({ text: 'hi', origin: { kind: 'composer' }, wait: false })
    await clock.settle()
    router.setId('session-c')
    await start($, clock)
    await clock.advance(2000)
    await prompting
    await clock.settle()
    router.answerSpawn(() => ({ agentId: 'worker-1' }))
    await $.agent.spawn({ prompt: '', description: '', subagentType: 'Explore' } as
      Parameters<Engine['agent']['spawn']>[0])
    await clock.settle()
    expect(router.requests.filter((body) => body.session_id === 'session-b')).toEqual([])
    expect(router.requests.filter((body) => body.event === 'agent_start').map((body) => body.session_id))
      .toEqual(['session-c'])
    // The prompt was typed into session-b, so session-c gets no activity for it.
    expect(router.requests.filter((body) => body.session_id === 'session-c').map((body) => body.event))
      .toEqual(['session_start', 'agent_start'])
  })

test('a prompt and a start of one new id whose reads of the held work overlap file the prompt under that id',
  CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    // The prompt's read of the held work lands a second late, and a start of the same id begins meanwhile, whose read
    // lands a second behind the prompt's.
    router.delayModel(1000)
    const prompting = $.prompt.submit({ text: 'hi', origin: { kind: 'composer' }, wait: false })
    await clock.settle()
    router.delayModel(2000)
    const starting = $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
    await clock.settle()
    await clock.advance(2000)
    await prompting
    await starting
    await clock.settle()
    // The start's repeat of the registration is idempotent on the router.
    expect(router.requests.filter((body) => body.session_id === 'session-b').map((body) => body.event))
      .toEqual(['session_start', 'activity', 'session_start'])
  })

test('a start replaced while it waits in its fence registers no successor after a clear', CONFIGURED,
  async ($, on) => {
    const variables = new Map([['ANTHROPIC_AUTH_TOKEN', KEY], ['ANTHROPIC_BASE_URL', ROUTER_URL]])
    const clock = mock.clock(on, { now: T0 })
    // The first start's read of the command bounds answers two seconds late, so it waits in its fence while a
    // reload's start registers and a clear moves the host to a new id.
    let delayed = false
    on('env.get', async (_$, e) => {
      if (e.name === 'BASH_DEFAULT_TIMEOUT_MS' && !delayed) {
        delayed = true
        await clock.sleep(2000)
      }
      return { value: variables.get(e.name) }
    })
    const router = fakeRouter(on, clock)
    const held = $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
    await clock.settle()
    await start($, clock)
    await end($, clock, 'clear', 'session-a')
    router.setId('session-b')
    await clock.advance(2000)
    await held
    // A tool call lands once the held start has resolved, which would pump a record it built for the new id.
    await $.tool.call({ tool: 'Read', tool_use_id: 'toolu_1' } as Parameters<Engine['tool']['call']>[0])
    await clock.settle()
    expect(router.requests.map((body) => [body.event, body.session_id])).toEqual([
      ['session_start', 'session-a'],
      ['session_end', 'session-a'],
    ])
    await prompt($, clock)
    expect(router.requests.slice(2).map((body) => [body.event, body.session_id])).toEqual([
      ['session_start', 'session-b'],
      ['activity', 'session-b'],
    ])
  })

describe('the request is a POST of protocol 1 to the events path with a JSON content type', () => {
  test(`${ROUTER_URL}/r/`, { options: { management_url: `${ROUTER_URL}/r/` } }, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    await prompt($, clock)
    await end($, clock, 'other', 'session-a')
    expect(events(router)).toEqual(['session_start', 'activity', 'session_end'])
    expect(router.targets).toEqual(Array(3).fill({ method: 'POST', url: `${ROUTER_URL}/r/v0/companion/events` }))
    for (const headers of router.headers) expect(headers['Content-Type']).toBe('application/json')
    for (const body of router.requests) expect(body.protocol).toBe(1)
    expect(router.refusals).toEqual([])
  })
})
