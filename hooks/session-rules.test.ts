import { expect, test } from 'claude-code/testing'
import { actionLine, clockTime, span } from './session-rules'
import type { Action } from './session-rules'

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
