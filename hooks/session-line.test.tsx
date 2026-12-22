import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock, Mounted, MountTarget } from 'claude-code/testing'
import type { On, PaneOpenArgs } from 'claude-code'
import { BOUND_SESSION, fakeRouter, SAMPLE_SESSION } from './testing'
import type { FakeRouter } from './testing'

const ROUTER_URL = 'http://127.0.0.1:1'
const CONFIGURED = { options: { management_url: ROUTER_URL } }
const LINE_OFF = { options: { management_url: ROUTER_URL, session_line: false } }
const KEY = 'k-a'
const SESSION_PATH = '/v0/companion/session'
// The client's clock agrees with the route's at the start, so a read counts no offset.
const T0 = Date.parse(SAMPLE_SESSION.now)
const DAY_MS = 86_400_000
// The session route's answer at the sequence 7, with no action behind the cursor.
const STANDING = { ...SAMPLE_SESSION, action_sequence: 7, actions: [] }
const NOT_PERMITTED = { status: 403, body: { code: 'companion_not_permitted' } }
const NO_ANSWER = 'companion: no answer from the router'
const REFUSED = 'companion: refused by the router'

// The members of the band that the test kit of Claude Code 2.1.299, the oldest client that the companion supports,
// takes. The declarations of a later build ask for more, so the mount casts.
const BAND = {
  plugin: 'phoebis-companion',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 },
    view: {} },
} as const

type Band = Mounted<'terminal', 'AbovePrompt'>

// The dialog seated above the prompt, with a body as wide as the open asks for.
const PANE = {
  plugin: 'phoebis-companion',
  component: 'Pane',
  surface: 'terminal',
  requestId: 'session-line',
  props: { title: 'Runway', isFocused: true, bodyColumns: 72, placement: 'inline', scroll: { offset: 0, bodyRows: 40 },
    view: {} },
} as const

type Pane = Mounted<'terminal', 'Pane'>

type Host = { clock: MockClock; router: FakeRouter; variables: Map<string, string>; opened: PaneOpenArgs[] }

// The host's variables stay open to a case, which changes the key between two starts as the person does in the
// `/plugin` menu. The host draws a text of its own beneath the mod, since the kit of 2.1.299 holds nothing beneath a
// render hook that passes, and it places each pane that the mod opens.
function host(on: On, now = T0): Host {
  const variables = new Map([['ANTHROPIC_AUTH_TOKEN', KEY], ['ANTHROPIC_BASE_URL', ROUTER_URL]])
  on('env.get', (_$, e) => ({ value: variables.get(e.name) }))
  const clock = mock.clock(on, { now })
  const router = fakeRouter(on, clock, { id: 'session-a' })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>beneath</Text>
  })
  const opened: PaneOpenArgs[] = []
  on('ui.open', (_$, e) => {
    opened.push(e)
    return { value: { isPlaced: true } }
  })
  router.setActionSequence(7)
  router.setSession(STANDING)
  return { clock, router, variables, opened }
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

function mount($: Engine, props: { bodyColumns?: number; hasSurvey?: boolean } = {}): Promise<Band> {
  return $.ui.mount({ ...BAND, props: { ...BAND.props, ...props } } as unknown as
    MountTarget<'terminal', 'AbovePrompt'>)
}

function mountPane($: Engine, title: string): Promise<Pane> {
  return $.ui.mount({ ...PANE, props: { ...PANE.props, title } })
}

// The text of each Text of the band, in order. Where the mod's hook passes, the band holds the host's text alone.
async function shown(band: Band): Promise<string[]> {
  return (await band.findAll({ type: 'Text' })).map((found) => found.text)
}

// The text of each Text of the pane without the blanks that pad a cell.
async function cells(pane: Pane): Promise<string[]> {
  return (await pane.findAll({ type: 'Text' })).map((found) => found.text.trim())
}

// The bearer of each read of the session route, in order.
function bearers(router: FakeRouter): (string | undefined)[] {
  return router.gets.filter((get) => new URL(get.url).pathname.endsWith(SESSION_PATH))
    .map((get) => get.headers.authorization)
}

test('the band draws the line of the last read, counted on the route\'s clock', CONFIGURED, async ($, on) => {
  const { clock } = host(on, T0 - DAY_MS)
  await start($, clock)
  expect(await shown(await mount($))).toEqual(
    expect.arrayContaining(['cache warm', 'cold in 3 h 41 min', 'runway 6 h 20 min']))
})

test('the row counts down between two reads', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  await clock.advance(60_000)
  expect(await shown(band)).toEqual(expect.arrayContaining(['cold in 3 h 40 min', 'runway 6 h 19 min']))
  expect(bearers(router)).toHaveLength(1)
})

test('a survey holds the band', CONFIGURED, async ($, on) => {
  const { clock } = host(on)
  await start($, clock)
  expect(await shown(await mount($, { hasSurvey: true }))).toEqual(['beneath'])
})

test('a read without a pin takes the row away', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  router.setSession({ ...STANDING, action_sequence: 8, pin: null })
  router.setActionSequence(8)
  await prompt($, clock)
  expect(await shown(band)).toEqual(['beneath'])
})

test('a failed read keeps the facts and raises the mark, and a good read takes it down', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    const band = await mount($)
    router.answerSession(() => ({ status: 503 }))
    router.setSession({ ...STANDING, action_sequence: 8 })
    router.setActionSequence(8)
    await prompt($, clock)
    expect(await shown(band)).toEqual(expect.arrayContaining(['runway 6 h 20 min', NO_ANSWER]))
    // The acknowledgment of the turn's end reads the standing session.
    await complete($, clock)
    expect(await shown(band)).not.toContain(NO_ANSWER)
  })

test('a refused report raises the mark', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  router.answer(() => ({ status: 401 }))
  await prompt($, clock)
  expect(await shown(band)).toEqual(expect.arrayContaining(['runway 6 h 20 min', REFUSED]))
})

test('a report with no answer raises the mark until an acknowledgment', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  router.answer(() => ({ fail: 'connection refused' }))
  await prompt($, clock)
  expect(await shown(band)).toContain(NO_ANSWER)
  // The retry under the backoff goes out one second later.
  await clock.advance(1000)
  expect(await shown(band)).not.toContain(NO_ANSWER)
})

test('a withdrawn permission takes the row away', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  router.answerSession(() => NOT_PERMITTED)
  router.setActionSequence(8)
  await prompt($, clock)
  expect(await shown(band)).toEqual(['beneath'])
})

test('with the session line off the band draws nothing', LINE_OFF, async ($, on) => {
  const { clock } = host(on)
  await start($, clock)
  expect(await shown(await mount($))).toEqual(['beneath'])
})

test('a narrow band gets the row that fits it', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setSession({ ...BOUND_SESSION, action_sequence: 7, actions: [] })
  await start($, clock)
  // The row `cache warm, cold in 3 h 41 min · runway 48 min · slow-down` takes 58 columns.
  const texts = await shown(await mount($, { bodyColumns: 55 }))
  expect(texts).toContain('+1')
  expect(texts).not.toContain('slow-down')
})

test('a band that the surface gives no width keeps each chip', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setSession({ ...BOUND_SESSION, action_sequence: 7, actions: [] })
  await start($, clock)
  expect(await shown(await mount($, { bodyColumns: undefined }))).toEqual(
    expect.arrayContaining(['cache warm', 'cold in 3 h 41 min', 'runway 48 min', 'slow-down']))
})

test('the end of the session takes the row away', CONFIGURED, async ($, on) => {
  const { clock } = host(on)
  await start($, clock)
  const band = await mount($)
  await $.session.end({ reason: 'clear', sessionId: 'session-a', resume: { id: 'session-a' } })
  await clock.settle()
  expect(await shown(band)).toEqual(['beneath'])
})

test('a refused start takes the row away, and a start that succeeds brings it back', CONFIGURED, async ($, on) => {
  const { clock, router, variables } = host(on)
  await start($, clock)
  const band = await mount($)
  variables.set('ANTHROPIC_AUTH_TOKEN', 'k-b')
  router.answerGet(() => ({ status: 401 }))
  await start($, clock)
  expect(await shown(band)).toEqual(['beneath'])
  variables.set('ANTHROPIC_AUTH_TOKEN', 'k-c')
  await start($, clock)
  expect(await shown(band)).toContain('runway 6 h 20 min')
})

test('another key under the same session reads behind a key that the route refused', CONFIGURED, async ($, on) => {
  const { clock, router, variables } = host(on)
  router.answerSession(() => NOT_PERMITTED)
  await start($, clock)
  variables.set('ANTHROPIC_AUTH_TOKEN', 'k-b')
  await start($, clock)
  expect(bearers(router)).toEqual(['Bearer k-a', 'Bearer k-b'])
})

test('a start behind a refused report reads the session again', CONFIGURED, async ($, on) => {
  const { clock, router, variables } = host(on)
  await start($, clock)
  router.answer(() => ({ status: 401 }))
  await prompt($, clock)
  variables.set('ANTHROPIC_AUTH_TOKEN', 'k-b')
  await start($, clock)
  expect(bearers(router)).toEqual(['Bearer k-a', 'Bearer k-b'])
})

test('a start under the id of a session that ended behind a refused report reads the session again', CONFIGURED,
  async ($, on) => {
    const { clock, router, variables } = host(on)
    await start($, clock)
    router.answer(() => ({ status: 401 }))
    await prompt($, clock)
    await $.session.end({ reason: 'other', sessionId: 'session-a', resume: { id: 'session-a' } })
    await clock.settle()
    variables.set('ANTHROPIC_AUTH_TOKEN', 'k-b')
    await start($, clock)
    expect(bearers(router)).toEqual(['Bearer k-a', 'Bearer k-b'])
  })

test('an acknowledgment without the action sequence takes the row away', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  router.setActionSequence(undefined)
  await prompt($, clock)
  expect(await shown(band)).toEqual(['beneath'])
})

test('a registration that another live instance holds raises the mark', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  router.answer(() => ({ status: 409, body: { code: 'instance_conflict' } }))
  await start($, clock)
  expect(await shown(band)).toEqual(expect.arrayContaining(['runway 6 h 20 min', REFUSED]))
  // The retry under the backoff goes out one second later.
  await clock.advance(1000)
  expect(await shown(band)).not.toContain(REFUSED)
})

describe('a heartbeat that something in front of the router refuses raises the mark until an acknowledgment', () => {
  const answers = [
    ['a 403', 403],
    ['a 409 with no code', 409],
  ] as const
  for (const [name, status] of answers) {
    test(name, CONFIGURED, async ($, on) => {
      const { clock, router } = host(on)
      await start($, clock)
      const band = await mount($)
      router.answer(() => ({ status }))
      await clock.advance(25_000)
      expect(await shown(band)).toContain(REFUSED)
      // The retry under the backoff goes out one second later.
      await clock.advance(1000)
      expect(await shown(band)).not.toContain(REFUSED)
    })
  }
})

// The session route's answer for a bound pin at the sequence 7, with no action behind the cursor.
const BOUND = { ...BOUND_SESSION, action_sequence: 7, actions: [] }

test('a press on a chip opens the pane on its topic, as high as its lines', CONFIGURED, async ($, on) => {
  const { clock, router, opened } = host(on)
  router.setSession(BOUND)
  await start($, clock)
  const band = await mount($)
  await band.press({ key: 'runway' })
  await band.press({ key: 'cache' })
  await band.press({ key: 'slow' })
  const dialog = { id: 'session-line', focus: true, closeOnEscape: true, columns: 72 }
  expect(opened).toMatchObject([
    { ...dialog, title: 'Runway', rows: 16 },
    { ...dialog, title: 'Cache', rows: 9 },
    { ...dialog, title: 'Session', rows: 27 },
  ])
})

test('the pane draws the topic of its title, and All detail opens each section', CONFIGURED, async ($, on) => {
  const { clock, router, opened } = host(on)
  router.setSession(BOUND)
  await start($, clock)
  const pane = await mountPane($, 'Runway')
  expect(await cells(pane)).toContain('Runway')
  expect(await cells(pane)).not.toContain('Cache')
  expect((await pane.find({ type: 'Button', key: 'all' }))?.text).toBe('All detail')
  await pane.press({ key: 'all' })
  expect(opened.map((open) => open.title)).toEqual(['Session'])
  // The kit leaves the title of a mounted pane as the case mounted it, where the client gives it the second open's.
  await pane.redraw({ ...PANE.props, title: 'Session' })
  expect(await cells(pane)).toContain('Cache')
  expect(await pane.find({ type: 'Button', key: 'all' })).toBeUndefined()
})

test('the pane\'s first line carries the mark of a failed read, and a good read takes it down', CONFIGURED,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    const pane = await mountPane($, 'Runway')
    router.answerSession(() => ({ status: 503 }))
    router.setSession({ ...STANDING, action_sequence: 8 })
    router.setActionSequence(8)
    await prompt($, clock)
    const marked = await cells(pane)
    expect(marked[0]).toStartWith('read at ')
    expect(marked.slice(1, 3)).toEqual(['·', NO_ANSWER])
    // The acknowledgment of the turn's end reads the standing session.
    await complete($, clock)
    const cleared = await cells(pane)
    expect(cleared[0]).toStartWith('read at ')
    // The blank line that stands ahead of the first section.
    expect(cleared[1]).toBe('')
  })

test('an open reads the route where the last read is more than 10 seconds back', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  await start($, clock)
  const band = await mount($)
  await clock.advance(10_000)
  await band.press({ key: 'runway' })
  expect(bearers(router)).toHaveLength(1)
  await clock.advance(1000)
  await band.press({ key: 'runway' })
  await clock.settle()
  expect(bearers(router)).toHaveLength(2)
})

test('a press behind a refused report sends no read', CONFIGURED, async ($, on) => {
  const { clock, router } = host(on)
  router.setSession(BOUND)
  await start($, clock)
  const band = await mount($)
  router.answer(() => ({ status: 401 }))
  await prompt($, clock)
  await clock.advance(11_000)
  await band.press({ key: 'runway' })
  await clock.settle()
  expect(bearers(router)).toHaveLength(1)
})
