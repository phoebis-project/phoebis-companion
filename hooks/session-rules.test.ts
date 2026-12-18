import { expect, test } from 'claude-code/testing'
import { actionLine, cellsOf, chipsOf, factsOf, fit, paneLines, readOf } from './session-rules'
import type { Action, Chip, PaneLine, Row, SessionFacts, SessionRead } from './session-rules'
import { BOUND_SESSION, LAPSED_SESSION, SAMPLE_SESSION } from './testing'

// A clock time reads local time, so each instant is built from local parts of a day in November or December 2026.
function local(month: number, day: number, hour: number, minute: number): number {
  return new Date(2026, month - 1, day, hour, minute).getTime()
}

function iso(month: number, day: number, hour: number, minute: number): string {
  return new Date(local(month, day, hour, minute)).toISOString()
}

// The route's `now` of the reads below, where a case names no instant of its own.
const NOW = local(11, 30, 14, 7)

function action(kind: string, members: Record<string, unknown>): Action {
  return { seq: 8, at: iso(11, 30, 14, 6), kind, ...members }
}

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
  expect(line(chipsOf(facts, READ, Date.parse('2026-11-30T17:49:00Z'), undefined)))
    .toStartWith('cache cold for 1 min · ')
})

test('a chip shows a span in its two largest units, rounded to the minute', () => {
  // The sample's cache goes cold at 17:48, 59,999 ms, 60,000 ms and 59 minutes and 30 seconds after the clocks below.
  const facts = factsFrom(SAMPLE_SESSION)
  expect(line(chipsOf(facts, READ, Date.parse('2026-11-30T17:47:00.001Z'), undefined)))
    .toStartWith('cache warm, cold in under 1 min · ')
  expect(line(chipsOf(facts, READ, Date.parse('2026-11-30T17:47:00Z'), undefined)))
    .toStartWith('cache warm, cold in 1 min · ')
  expect(line(chipsOf(facts, READ, Date.parse('2026-11-30T16:48:30Z'), undefined)))
    .toStartWith('cache warm, cold in 1 h 0 min · ')
  // 4,300 minutes are 2 days, 23 hours and 40 minutes.
  const long = factsFrom({ ...SAMPLE_SESSION, runway: { ...SAMPLE_SESSION.runway, session_minutes: 4300 } })
  expect(runway(chipsOf(long, READ, READ, undefined))?.text).toBe('runway 2 d 23 h')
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

// The topic `all` holds each section, and each label stands in one section alone. The read is at `now`, so no time
// counts down.
function rowOf(body: object, label: string, now = READ): Row | undefined {
  return paneLines({ facts: factsFrom(body), at: now, mark: undefined }, 'all', now)
    .flatMap((line) => (line.kind === 'row' ? [line.row] : []))
    .find((row) => row.label === label)
}

test('after a move reads closed under a hold, the longest runway else, and none with no other account', () => {
  expect(rowOf(BOUND_SESSION, 'after a move')?.value).toBe('closed')
  expect(rowOf(SAMPLE_SESSION, 'after a move')?.value).toBe('6 h 20 min')
  const alone = { ...SAMPLE_SESSION, runway: { ...SAMPLE_SESSION.runway, best_move_minutes: 0, moves: [] } }
  expect(rowOf(alone, 'after a move')).toEqual({ label: 'after a move', value: 'none', note: 'no other account' })
})

test('the runways after a move list the longest first, an unbounded one ahead', () => {
  const moves = [
    { account: '5be07a93', minutes: 130 },
    { account: 'a81d0c2f', minutes: 380 },
    { account: 'c40e61d8', minutes: 0 },
    { account: 'e7d3b5a1', minutes: null },
  ]
  const body = { ...SAMPLE_SESSION, runway: { ...SAMPLE_SESSION.runway, best_move_minutes: null, moves } }
  expect(rowOf(body, 'after a move')?.note).toBe('4 accounts: unbounded, 6 h 20 min, 2 h 10 min, none')
})

test('a window whose reset the router does not know shows no row for it', () => {
  const own = { ...BOUND_SESSION.runway.own, reset_at: iso(11, 30, 18, 40) }
  const known = { ...BOUND_SESSION, runway: { ...BOUND_SESSION.runway, own } }
  expect(rowOf(known, 'window reset', NOW)?.value).toBe('18:40')
  const unknown = { ...BOUND_SESSION, runway: { ...BOUND_SESSION.runway, own: { ...own, reset_at: null } } }
  expect(rowOf(unknown, 'window reset', NOW)).toBeUndefined()
  expect(rowOf(unknown, 'own account', NOW)?.note).toBe('5-hour window at 74 %, ceiling 90 %')
})

test('a bind that the router stored without a cause shows no row that it cannot fill', () => {
  const bind = { class: 'hold', cause: null, block_type: null, message_index: null, since: null, request_id: null }
  const lines = paneLines({ facts: factsFrom({ ...BOUND_SESSION, bind }), at: READ, mark: undefined }, 'runway', READ)
  expect(lines.slice(lines.findIndex((line) => line.kind === 'title' && line.text === 'Bind'))).toEqual([
    { kind: 'title', text: 'Bind' },
    { kind: 'row', row: { label: 'class', value: 'hold', note: 'the pin stays on its account' } },
    { kind: 'row', row: { label: 'cause', value: 'unknown', note: 'stored before the router kept causes' } },
    { kind: 'blank' },
    { kind: 'button' },
  ])
})

test('a release bind names what a move drops from the block type', () => {
  const advisor = { ...BOUND_SESSION.bind, class: 'release', cause: 'tool_result', block_type: 'advisor_tool_result',
    message_index: 3 }
  expect(rowOf({ ...BOUND_SESSION, bind: advisor }, 'class')?.note).toBe('a move drops the advisor results')
  const search = { ...advisor, cause: 'web_search', block_type: 'web_search_tool_result' }
  expect(rowOf({ ...BOUND_SESSION, bind: search }, 'class')?.note).toBe('a move drops the search results')
})

test('a plan that stopped reads stopped at, with the newest probe sent', () => {
  const working = { ...SAMPLE_SESSION, cache: { ...SAMPLE_SESSION.cache, final_probe_at: iso(11, 30, 16, 48) } }
  expect(rowOf(working, 'last probe', NOW)).toEqual({ label: 'last probe', value: '16:48', note: 'planned' })
  const lapsed = { ...LAPSED_SESSION, cache: { ...LAPSED_SESSION.cache, last_probe_at: iso(11, 29, 11, 7) } }
  expect(rowOf(lapsed, 'stopped at', NOW)?.value).toBe('idle limit')
  const held = { ...lapsed, cache: { ...lapsed.cache, stop: { ...lapsed.cache.stop, reason: 'spent' } } }
  expect(rowOf(held, 'stopped at', NOW)?.value).toBe('no allowance left')
  expect(rowOf(lapsed, 'last probe', NOW)).toEqual({ label: 'last probe', value: '11-29 11:07' })
})

test('a next probe that the clock reached reads passed, at its clock time', () => {
  const due = local(11, 30, 14, 58)
  const body = { ...SAMPLE_SESSION, cache: { ...SAMPLE_SESSION.cache, next_probe_at: iso(11, 30, 14, 58) } }
  expect(rowOf(body, 'next probe', due - 1000))
    .toEqual({ label: 'next probe', value: 'in under 1 min', note: 'at 14:58' })
  expect(rowOf(body, 'next probe', due)).toEqual({ label: 'next probe', value: 'passed', note: 'at 14:58' })
})

test('a final probe that the clock reached reads stopped at', () => {
  const final = local(11, 30, 16, 48)
  const body = { ...SAMPLE_SESSION, cache: { ...SAMPLE_SESSION.cache, final_probe_at: iso(11, 30, 16, 48) } }
  expect(rowOf(body, 'stops at', final - 1000)?.value).toBe('idle limit')
  expect(rowOf(body, 'stopped at', final)?.value).toBe('idle limit')
})

test('a stop names its limit only where the router knows one', () => {
  // The sample's plan stops at an idle limit of 12,600 seconds.
  expect(rowOf(SAMPLE_SESSION, 'stops at')?.note).toBe('3 h 30 min without a turn')
  const stop = { ...SAMPLE_SESSION.cache.stop, limit_seconds: null }
  expect(rowOf({ ...SAMPLE_SESSION, cache: { ...SAMPLE_SESSION.cache, stop } }, 'stops at'))
    .toEqual({ label: 'stops at', value: 'idle limit' })
})

test('a hold shows held until behind placed until the clock reaches its until', () => {
  const hold = { reason: 'reset', until: iso(11, 30, 14, 8) }
  const pin = { ...SAMPLE_SESSION.pin, placed_at: iso(11, 30, 13, 2), hold }
  const facts = factsFrom({ ...SAMPLE_SESSION, pin })
  // The rows of the Pin section from `placed` on, which the topic `all` shows last.
  const rows = (now: number): PaneLine[] => {
    const lines = paneLines({ facts, at: NOW, mark: undefined }, 'all', now)
    return lines.slice(lines.findIndex((line) => line.kind === 'row' && line.row.label === 'placed'))
  }
  expect(rows(local(11, 30, 14, 7)).slice(0, 3)).toEqual([
    { kind: 'row', row: { label: 'placed', value: '13:02' } },
    { kind: 'row', row: { label: 'held until', value: '14:08', color: 'warning' } },
    { kind: 'row', row: { label: 'slow-down', value: 'none' } },
  ])
  expect(rows(local(11, 30, 14, 8)).slice(0, 2)).toEqual([
    { kind: 'row', row: { label: 'placed', value: '13:02' } },
    { kind: 'row', row: { label: 'slow-down', value: 'none' } },
  ])
})

test('the note of the account leaves out a tier that the router does not name', () => {
  expect(rowOf(SAMPLE_SESSION, 'account')?.note).toBe('plan, default_claude_max_20x')
  const keyed = { ...SAMPLE_SESSION, pin: { ...SAMPLE_SESSION.pin, funding: 'api_key', tier: null } }
  expect(rowOf(keyed, 'account')?.note).toBe('api_key')
})

test('a cell that does not fit is cut with an ellipsis, and a value keeps a blank ahead of its note', () => {
  // The label takes 16 cells with its indent, the value 14 and the note 20, so the row fills 50.
  const agents = { label: 'agents', value: '5', note: '2 on another account' }
  expect(cellsOf(agents, 50).note).toBe('2 on another account')
  expect(cellsOf(agents, 49).note).toBe('2 on another accou…')
  const request = { label: 'request', value: 'req_phoebis_5c1f0a9e37d24b6c8e1a2f3b4c5d' }
  expect(cellsOf(request, 72).value).toBe('req_phoebis_5c1f0a9e37d24b6c8e1a2f3b4c5d')
  const probe = { label: 'next probe', value: 'in under 1 min', note: 'at 14:08' }
  expect(cellsOf(probe, 72)).toEqual({ label: '  next probe    ', value: 'in under 1 min ', note: 'at 14:08' })
  expect(cellsOf(probe, 24)).toEqual({ label: '  next probe    ', value: 'in unde…', note: '' })
})
