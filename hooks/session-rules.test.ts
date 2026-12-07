import { expect, test } from 'claude-code/testing'
import { actionLine, chipsOf, clockTime, factsOf, fit, readOf, span } from './session-rules'
import type { Action, Chip, SessionFacts, SessionRead } from './session-rules'
import { BOUND_SESSION, SAMPLE_SESSION } from './testing'

// A clock time reads local time, so each instant is built from local parts of a day in November or December 2026.
function local(month: number, day: number, hour: number, minute: number): number {
  return new Date(2026, month - 1, day, hour, minute).getTime()
}

function iso(month: number, day: number, hour: number, minute: number): string {
  return new Date(local(month, day, hour, minute)).toISOString()
}

// The route's `now` of each read below.
const NOW = local(11, 30, 14, 7)

function action(kind: string, members: Record<string, unknown>): Action {
  return { seq: 8, at: iso(11, 30, 14, 6), kind, ...members }
}

test('a span shows its two largest units, rounded to the minute', () => {
  expect(span(59_999)).toBe('under 1 min')
  expect(span(60_000)).toBe('1 min')
  // 59 minutes and 30 seconds.
  expect(span(3_570_000)).toBe('1 h 0 min')
  // 3 hours and 41 minutes.
  expect(span(13_260_000)).toBe('3 h 41 min')
  // 2 days, 23 hours and 40 minutes.
  expect(span(258_000_000)).toBe('2 d 23 h')
})

test('a clock time on another day leads with the month and the day', () => {
  expect(clockTime(local(11, 30, 18, 40), NOW)).toBe('18:40')
  expect(clockTime(local(12, 1, 2, 40), NOW)).toBe('12-01 02:40')
})

test('a bind of the hold class names the runway that is left and what a move no longer gives', () => {
  const bind = action('bound', {
    class: 'hold',
    cause: 'container',
    block_type: null,
    message_index: null,
    own_minutes: 48,
    best_move_minutes: 330,
  })
  expect(actionLine(bind, NOW)).toBe('the session is bound to its account: its requests carry a container. Its ' +
    'runway is now 48 min, and the 5 h 30 min that a move gives no longer count')
  expect(actionLine({ ...bind, best_move_minutes: 30 }, NOW))
    .toBe('the session is bound to its account: its requests carry a container. Its runway is now 48 min')
})

test('a bind of the release class names its results from the block type', () => {
  const search = action('bound', {
    class: 'release',
    cause: 'web_search',
    block_type: 'web_search_tool_result',
    message_index: 3,
    own_minutes: 48,
    best_move_minutes: 330,
  })
  expect(actionLine(search, NOW)).toBe('the session holds web search results: a move to another account drops ' +
    'them. Its runway counts what a move gives')
  expect(actionLine({ ...search, cause: 'tool_result', block_type: 'advisor_tool_result' }, NOW))
    .toBe('the session holds advisor results: a move to another account drops them. Its runway counts what a ' +
      'move gives')
})

test('a full bound account names its reset only where the router gives one', () => {
  const full = action('bound_account_full', { window: 'five_hour', state: 'ceiling', reset_at: iso(11, 30, 18, 40) })
  expect(actionLine(full, NOW))
    .toBe('the bound account reached the pool\'s ceiling on the 5-hour window, reset at 18:40')
  expect(actionLine({ ...full, reset_at: null }, NOW))
    .toBe('the bound account reached the pool\'s ceiling on the 5-hour window')
})

test('a hold that held no request gets no line, and one that did names its totals', () => {
  const hold = action('hold_ended', {
    at: iso(11, 30, 14, 31),
    reason: 'slow_down',
    window: 'five_hour',
    requests: 7,
    waited_ms: 250_000,
    from: iso(11, 30, 14, 2),
    to: iso(11, 30, 14, 31),
  })
  const read = local(11, 30, 14, 32)
  expect(actionLine(hold, read)).toBe('the router held 7 requests for 4 min 10 s in total (slow-down on the ' +
    '5-hour window, 14:02 to 14:31)')
  expect(actionLine({ ...hold, requests: 0 }, read)).toBeUndefined()
})

test('a stopped keepalive names break-even where the action says so', () => {
  const stopped = action('keepalive_stopped', {
    at: iso(11, 30, 1, 10),
    reason: 'idle_limit',
    break_even: false,
    cold_at: iso(11, 30, 2, 5),
  })
  expect(actionLine(stopped, NOW)).toBe('the keepalive stopped at 01:10 (idle limit). The cache goes cold at ' +
    '02:05, and the next turn after that writes the prefix again')
  expect(actionLine({ ...stopped, break_even: true }, NOW)).toBe('the keepalive stopped at 01:10 (break-even). The ' +
    'cache goes cold at 02:05, and the next turn after that writes the prefix again')
})

test('a moved pin names its rule, and the dropped thinking only where tokens were dropped', () => {
  const moved = action('pin_moved', {
    rule: 'spent',
    account: 'a81d0c2f',
    rewrite_tokens: 182_000,
    dropped_thinking_tokens: 9_400,
  })
  expect(actionLine(moved, NOW)).toBe('the pin moved to account a81d0c2f (a window of its account was spent): the ' +
    'move rewrote the cache and dropped the earlier thinking')
  const rewrote = 'the pin moved to account a81d0c2f (a window of its account was spent): the move rewrote the cache'
  expect(actionLine({ ...moved, dropped_thinking_tokens: 0 }, NOW)).toBe(rewrote)
  // The router does not know whether this pair of accounts drops thinking.
  expect(actionLine({ ...moved, dropped_thinking_tokens: null }, NOW)).toBe(rewrote)
  expect(actionLine({ ...moved, rule: 'some_new_rule' }, NOW)).toBe('the pin moved to account a81d0c2f (some new ' +
    'rule): the move rewrote the cache and dropped the earlier thinking')
})

// The route's instant of a read of each sample body.
const READ = Date.parse(SAMPLE_SESSION.now)

// The facts pass the decoder that reads the route's text, so a member under another name than the route's shows.
function factsFrom(body: object): SessionFacts {
  return factsOf(readOf(JSON.stringify(body)) as SessionRead) as SessionFacts
}

function line(chips: Chip[]): string {
  return chips.map((chip) => chip.sep + chip.text).join('')
}

// The count of the marks that left reads by its text, so a case sees the count beside the chips.
function keys(chips: Chip[]): string[] {
  return chips.map((chip) => (chip.key === 'more' ? chip.text : chip.key))
}

function runway(chips: Chip[]): Chip | undefined {
  return chips.find((chip) => chip.key === 'runway')
}

test('a bound pin with a slow-down reads as its line, with its runway painted', () => {
  const bound = chipsOf(factsFrom(BOUND_SESSION), READ, READ, undefined)
  expect(line(bound)).toBe('cache warm, cold in 3 h 41 min · runway 48 min · slow-down')
  // 48 minutes alone take no paint, so the color is the line's one sign of the bind.
  expect(runway(bound)?.color).toBe('warning')
  expect(runway(chipsOf(factsFrom(SAMPLE_SESSION), READ, READ, undefined))?.color).toBeUndefined()
})

test('a cold instant behind the clock turns the cache chip cold', () => {
  // The sample's cache goes cold at 17:48, and the route still answers its state as warm.
  const facts = factsFrom(SAMPLE_SESSION)
  expect(line(chipsOf(facts, READ, Date.parse('2026-11-30T17:47:00Z'), undefined)))
    .toStartWith('cache warm, cold in 1 min · ')
  expect(line(chipsOf(facts, READ, Date.parse('2026-11-30T17:49:00Z'), undefined)))
    .toStartWith('cache cold for 1 min · ')
})

test('the runway counts down from the read and takes its paint by what is left', () => {
  const facts = factsFrom({ ...SAMPLE_SESSION, runway: { ...SAMPLE_SESSION.runway, session_minutes: 31 } })
  const at = (now: string): Chip | undefined => runway(chipsOf(facts, READ, Date.parse(now), undefined))
  expect(at('2026-11-30T14:07:00Z')).toEqual({ key: 'runway', text: 'runway 31 min', sep: ' · ' })
  expect(at('2026-11-30T14:08:00Z')).toEqual({ key: 'runway', text: 'runway 30 min', sep: ' · ' })
  expect(at('2026-11-30T14:09:00Z')).toEqual({ key: 'runway', text: 'runway 29 min', sep: ' · ', color: 'warning' })
  expect(at('2026-11-30T14:38:00Z')).toEqual({ key: 'runway', text: 'runway none', sep: ' · ', color: 'error' })
})

test('an unbounded runway reads unbounded', () => {
  const facts = factsFrom({ ...SAMPLE_SESSION, runway: { ...SAMPLE_SESSION.runway, session_minutes: null } })
  expect(runway(chipsOf(facts, READ, Date.parse('2026-11-30T14:17:00Z'), undefined)))
    .toEqual({ key: 'runway', text: 'runway unbounded', sep: ' · ' })
})

test('a hold past its until shows no hold chip', () => {
  const held = { ...SAMPLE_SESSION.pin, hold: { reason: 'reset', until: '2026-11-30T14:07:01Z' } }
  const facts = factsFrom({ ...SAMPLE_SESSION, pin: held })
  expect(keys(chipsOf(facts, READ, Date.parse('2026-11-30T14:07:00Z'), undefined)))
    .toEqual(['cache', 'cold', 'runway', 'hold'])
  expect(keys(chipsOf(facts, READ, Date.parse('2026-11-30T14:07:02Z'), undefined))).toEqual(['cache', 'cold', 'runway'])
})

test('a narrow band loses the hold, the slow-down, the companion mark and then the cold chip', () => {
  const held = { ...BOUND_SESSION.pin, hold: { reason: 'reset', until: '2026-11-30T14:08:00Z' } }
  const chips = chipsOf(factsFrom({ ...BOUND_SESSION, pin: held }), READ, READ, 'silent')
  // With their separators the cache chip takes 10 columns, the cold chip 20, the runway 16, the mark 39, the hold 19
  // and the slow-down 12, so the full row takes 116. A count takes 5. Each later width is one column short of the row
  // that the width before it leaves.
  expect(keys(fit(chips, 116))).toEqual(['cache', 'cold', 'runway', 'companion', 'hold', 'slow'])
  expect(keys(fit(chips, 115))).toEqual(['cache', 'cold', 'runway', 'companion', 'slow', '+1'])
  expect(keys(fit(chips, 101))).toEqual(['cache', 'cold', 'runway', 'companion', '+2'])
  expect(keys(fit(chips, 89))).toEqual(['cache', 'cold', 'runway', '+3'])
  expect(keys(fit(chips, 10))).toEqual(['cache', 'runway', '+3'])
})
