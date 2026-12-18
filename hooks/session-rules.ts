import { parsed } from './settings'

// The rules of the session line. Nothing here holds state.

/** An action of the session route, with the members of its kind as the route answers them. */
export type Action = { seq: number; at: string; kind: string } & Record<string, unknown>

/** The bind of a pin: what keeps it on its account, or what a move to another account drops. */
export type Bind = { class: string; cause: string | null; block_type: string | null; message_index: number | null;
  since: string | null; request_id: string | null }

/** The members of a read with a pin that the line and the dialog show. */
export type SessionFacts = {
  pin: { account: string; funding: string; tier: string | null; slow_down: { factor: number } | null;
    hold: { until: string } | null; agents: number; agents_elsewhere: number } &
    ({ state: 'lapsed'; placed_at: null } | { state: 'live'; placed_at: string })
  cache: { cold_at: string; next_probe_at: string | null; last_probe_at: string | null;
    final_probe_at: string | null; stop: { reason: string; limit_seconds: number | null; break_even: boolean } | null }
  runway: { session_minutes: number | null; cut_by_bind: boolean;
    own: ({ minutes: number | null; reset_at: string | null } &
      ({ window: null; utilization: null; ceiling: null } | { window: string; utilization: number; ceiling: number }))
      | null
    best_move_minutes: number | null; moves: { account: string; minutes: number | null }[] }
  bind: Bind | null
  last_request: { cache_read_share: number } | null
}

/** The members of the session route's body that the mod reads. Each member of the facts is null without a pin. */
export type SessionRead = { now: string; action_sequence: number; actions: Action[] } &
  (SessionFacts | { [Member in keyof SessionFacts]: null })

/** Why the companion's last report or read failed: no answer, or an answer that refused it. */
export type Mark = 'refused' | 'silent'

/** One chip of the line, drawn behind its separator. */
export type Chip = {
  key: 'cache' | 'cold' | 'companion' | 'hold' | 'more' | 'runway' | 'slow'
  text: string
  sep: '' | ', ' | ' · '
  color?: 'error' | 'success' | 'warning'
  dim?: true
}

/** What a dialog shows: the cache chip's facts, the runway chip's, or each section. */
export type Topic = 'all' | 'cache' | 'runway'

export type Row = { label: string; value: string; note?: string; color?: 'error' | 'success' | 'warning' }

type Section = { id: 'bind' | 'cache' | 'pin' | 'runway'; title: string; rows: Row[] }

/** One line of the dialog's body. */
export type PaneLine =
  | { kind: 'blank' }
  | { kind: 'button' }
  | { kind: 'note'; text: string; mark?: Chip }
  | { kind: 'row'; row: Row }
  | { kind: 'title'; text: string }

export const PANE_COLUMNS = 72

const MINUTE_MS = 60_000

// The cells of a row's label, its indent included, and the fewest cells of a value that stands beside a note. A value
// of that width or more takes one blank behind it, so it never touches its note.
const LABEL_CELLS = 16
const VALUE_CELLS = 14

const CAUSES: Record<string, string> = {
  container: 'its requests carry a container',
  file: 'a block names an uploaded file',
}

const DROPS: Record<string, string> = {
  advisor_tool_result: 'the advisor results',
  web_search_tool_result: 'the search results',
}

// The chips that leave a narrow band, in turn. The cache chip and the runway chip stay at each width.
const LEAVING: Chip['key'][] = ['hold', 'slow', 'companion', 'cold']

const MARKS: Record<Mark, string> = {
  refused: 'companion: refused by the router',
  silent: 'companion: no answer from the router',
}

function markChip(mark: Mark): Chip {
  return { key: 'companion', text: MARKS[mark], sep: ' · ', color: 'error' }
}

const RESULTS: Record<string, string> = {
  advisor_tool_result: 'advisor results',
  web_search_tool_result: 'web search results',
}

const RULES: Record<string, string> = {
  at_ceiling: 'its account reached the pool\'s weekly ceiling',
  drain: 'its account is winding down',
  expired: 'the earlier pin had expired',
  fable_reserved: 'its account keeps its 7-day room for Fable',
  overage: 'its account ran into overage',
  return_to_plan: 'it returned to plan quota',
  shed: 'a shedding round moved it',
  spent: 'a window of its account was spent',
}

const SHOWN: Record<Topic, Section['id'][]> = {
  all: ['runway', 'bind', 'cache', 'pin'],
  cache: ['cache'],
  runway: ['runway', 'bind'],
}

// `spent` also holds a probe on an account at the pool's weekly ceiling or one that keeps its 7-day room for Fable,
// whose window is not spent, so it reads as the router's Keepalive page labels it. A reason with no entry, `idle_limit`
// and `parked_limit` among them, reads as its words.
const STOPS: Record<string, string> = { horizon: 'wake horizon', spent: 'no allowance left' }

const TITLES: Record<Topic, string> = { all: 'Session', cache: 'Cache', runway: 'Runway' }

const WINDOWS: Record<string, string> = { five_hour: '5-hour window', seven_day: '7-day window' }

/** The body of the session route, or undefined for a text that is none. */
export function readOf(text: string): SessionRead | undefined {
  const body = parsed(text)
  if (body.protocol !== 1 || typeof body.action_sequence !== 'number' || !Array.isArray(body.actions)) return undefined
  return body as SessionRead
}

/** The facts of a read, or undefined for a read without a pin. */
export function factsOf(read: SessionRead): SessionFacts | undefined {
  if (read.pin === null) return undefined
  const { pin, cache, runway, bind, last_request } = read
  return { pin, cache, runway, bind, last_request }
}

/** A length of time in its two largest units, rounded to the minute. */
function span(ms: number): string {
  if (ms < MINUTE_MS) return 'under 1 min'
  const minutes = Math.round(ms / MINUTE_MS)
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return `${Math.floor(hours / 24)} d ${hours % 24} h`
  if (hours > 0) return `${hours} h ${minutes % 60} min`
  return `${minutes} min`
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

/** The local hours and minutes of `at`, led by the month and the day where `at` is on another day than `now`. */
function clockTime(at: number, now: number): string {
  const local = new Date(at)
  const time = `${twoDigits(local.getHours())}:${twoDigits(local.getMinutes())}`
  if (local.toDateString() === new Date(now).toDateString()) return time
  return `${twoDigits(local.getMonth() + 1)}-${twoDigits(local.getDate())} ${time}`
}

function timeOf(at: string, now: number): string {
  return clockTime(Date.parse(at), now)
}

function words(word: string): string {
  return word.replaceAll('_', ' ')
}

function windowName(id: string): string {
  return WINDOWS[id] ?? `${words(id)} window`
}

function stopWord(reason: string, breakEven: boolean): string {
  return breakEven ? 'break-even' : (STOPS[reason] ?? words(reason))
}

function wait(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`
  return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} min`
}

function bindEnded(action: Action): string {
  const cause = action.cause as string | null
  if (cause === null) return 'the bind ended'
  return cause === 'container'
    ? 'the bind ended: the last request carries no container'
    : 'the bind ended: the block left the conversation'
}

function bound(action: Action): string {
  const blockType = action.block_type as string
  if (action.class !== 'hold') {
    const results = RESULTS[blockType] ?? `results of the server tool ${blockType}`
    return `the session holds ${results}: a move to another account drops them. Its runway counts what a move gives`
  }
  const cause = CAUSES[action.cause as string] ?? `the conversation holds a result of the server tool ${blockType}`
  const own = action.own_minutes as number | null
  const best = action.best_move_minutes as number | null
  const line = `the session is bound to its account: ${cause}. Its runway is now ${countdown(own, 0)}`
  if (own === null) return line
  if (best === null) return `${line}, and the unbounded runway that a move gives no longer counts`
  return best > own ? `${line}, and the ${countdown(best, 0)} that a move gives no longer count` : line
}

function accountFull(action: Action, now: number): string {
  const window = windowName(action.window as string)
  const resetAt = action.reset_at as string | null
  const line = action.state === 'spent'
    ? `the bound account spent its ${window}`
    : `the bound account reached the pool's ceiling on the ${window}`
  return resetAt === null ? line : `${line}, reset at ${timeOf(resetAt, now)}`
}

function holdReason(word: string, window: string): string {
  if (word === 'slow_down') return `slow-down on the ${window}`
  return word === 'reset' ? `reset of the ${window}` : `${words(word)} on the ${window}`
}

function holdEnded(action: Action, now: number): string | undefined {
  const requests = action.requests as number
  if (requests === 0) return undefined
  const reason = holdReason(action.reason as string, windowName(action.window as string))
  const period = `${reason}, ${timeOf(action.from as string, now)} to ${timeOf(action.to as string, now)}`
  const waited = wait(action.waited_ms as number)
  return requests === 1
    ? `the router held 1 request for ${waited} (${period})`
    : `the router held ${requests} requests for ${waited} in total (${period})`
}

function keepaliveStopped(action: Action, now: number): string {
  const reason = stopWord(action.reason as string, action.break_even === true)
  return `the keepalive stopped at ${timeOf(action.at, now)} (${reason}). The cache goes cold at ` +
    `${timeOf(action.cold_at as string, now)}, and the next turn after that writes the prefix again`
}

function pinMoved(action: Action): string {
  const word = action.rule as string
  const line = `the pin moved to account ${action.account as string} (${RULES[word] ?? words(word)})`
  const rewrote = (action.rewrite_tokens as number) > 0
  // The router sends null where it does not know whether the two accounts drop thinking.
  const dropped = ((action.dropped_thinking_tokens as number | null) ?? 0) > 0
  if (rewrote && dropped) return `${line}: the move rewrote the cache and dropped the earlier thinking`
  if (rewrote) return `${line}: the move rewrote the cache`
  return dropped ? `${line}: the move dropped the earlier thinking` : line
}

/** The transcript line of an action, or undefined for an action that takes none. */
export function actionLine(action: Action, now: number): string | undefined {
  switch (action.kind) {
    case 'bind_ended':
      return bindEnded(action)
    case 'bound':
      return bound(action)
    case 'bound_account_full':
      return accountFull(action, now)
    case 'hold_ended':
      return holdEnded(action, now)
    case 'keepalive_stopped':
      return keepaliveStopped(action, now)
    case 'pin_moved':
      return pinMoved(action)
    default:
      // `hold_started` shows as the line's mark, and a kind that the mod does not know moves the cursor alone.
      return undefined
  }
}

/** A runway of the route counted down from the read's instant. */
function countdown(minutes: number | null, elapsed: number): string {
  if (minutes === null) return 'unbounded'
  const left = minutes * MINUTE_MS - elapsed
  return left <= 0 ? 'none' : span(left)
}

/** The session's runway counted down from the read's instant, with the paint of the runway chip. */
function sessionRunway(runway: SessionFacts['runway'], elapsed: number): Pick<Row, 'color' | 'value'> {
  if (runway.session_minutes === null) return { value: 'unbounded' }
  const left = runway.session_minutes * MINUTE_MS - elapsed
  if (left <= 0) return { value: 'none', color: 'error' }
  // The paint reads the minutes that the chip shows, so `30 min` takes none and `29 min` takes the warning color.
  const short = Math.round(left / MINUTE_MS) < 30
  return short || runway.cut_by_bind ? { value: span(left), color: 'warning' } : { value: span(left) }
}

function runwayChip(runway: SessionFacts['runway'], elapsed: number): Chip {
  const { value, ...paint } = sessionRunway(runway, elapsed)
  return { key: 'runway', text: `runway ${value}`, sep: ' · ', ...paint }
}

/** The instant of the pin's hold while it lies ahead of `now`, the corrected clock. */
function heldUntil(pin: SessionFacts['pin'], now: number): number | undefined {
  // The router records no end of a hold whose request the client abandoned, so the hold mark and the dialog's row
  // leave at its `until`.
  if (pin.hold === null) return undefined
  const until = Date.parse(pin.hold.until)
  return until > now ? until : undefined
}

/** The chips of the line. `at` is the route's instant of the read and `now` the corrected clock, both in ms. */
export function chipsOf(facts: SessionFacts, at: number, now: number, mark: Mark | undefined): Chip[] {
  // The chips decide by the corrected clock, since the route's `state` of the cache stays until the next read.
  const coldAt = Date.parse(facts.cache.cold_at)
  const chips: Chip[] = coldAt > now
    ? [
      { key: 'cache', text: 'cache warm', sep: '', color: 'success' },
      { key: 'cold', text: `cold in ${span(coldAt - now)}`, sep: ', ' },
    ]
    : [{ key: 'cache', text: `cache cold for ${span(now - coldAt)}`, sep: '', color: 'warning' }]
  chips.push(runwayChip(facts.runway, now - at))
  if (mark !== undefined) chips.push(markChip(mark))
  const until = heldUntil(facts.pin, now)
  if (until !== undefined) {
    chips.push({ key: 'hold', text: `held until ${clockTime(until, now)}`, sep: ' · ', color: 'warning' })
  }
  if (facts.pin.slow_down !== null) chips.push({ key: 'slow', text: 'slow-down', sep: ' · ', color: 'warning' })
  return chips
}

function width(chips: Chip[]): number {
  return chips.reduce((sum, chip) => sum + chip.sep.length + chip.text.length, 0)
}

function counted(chips: Chip[], left: number): Chip[] {
  return left === 0 ? chips : [...chips, { key: 'more', text: `+${left}`, sep: ' · ', dim: true }]
}

/** The chips that fit `columns`, with a count of the marks that left. */
export function fit(chips: Chip[], columns: number): Chip[] {
  let kept = chips
  let left = 0
  for (const key of LEAVING) {
    if (width(counted(kept, left)) <= columns) break
    const rest = kept.filter((chip) => chip.key !== key)
    // The cold chip is no mark, so the count leaves it out.
    if (rest.length < kept.length && key !== 'cold') left += 1
    kept = rest
  }
  return counted(kept, left)
}

export function titleOf(topic: Topic): string {
  return TITLES[topic]
}

/** The topic of a pane's title: `cache` for `Cache`, `runway` for `Runway`, else `all`. */
export function topicOf(title: string): Topic {
  if (title === TITLES.cache) return 'cache'
  return title === TITLES.runway ? 'runway' : 'all'
}

function percent(share: number): number {
  return Math.round(share * 100)
}

/** Each section of the dialog with its rows. `now` is the corrected clock. */
function sectionsOf(view: { facts: SessionFacts; at: number }, now: number): Section[] {
  const { pin, cache, runway, bind, last_request: last } = view.facts
  const elapsed = now - view.at
  const hold = bind?.class === 'hold'
  const own = runway.own
  // An unbounded runway is the longest, and the sort reads two of them as equal.
  const moves = runway.moves.map((move) => move.minutes)
    .toSorted((a, b) => (b ?? Infinity) - (a ?? Infinity))
    .map((minutes) => countdown(minutes, elapsed))
  const accounts = moves.length === 1 ? '1 account' : `${moves.length} accounts`
  const runwayRows: Row[] = [
    {
      label: 'session',
      ...sessionRunway(runway, elapsed),
      note: hold ? 'own account only (bound)' : 'best of own account and one move',
    },
    own === null
      ? { label: 'own account', value: 'none', note: 'the account is no longer eligible' }
      : {
        label: 'own account',
        value: countdown(own.minutes, elapsed),
        note: own.window === null
          ? undefined
          : `${windowName(own.window)} at ${percent(own.utilization)} %, ceiling ${percent(own.ceiling)} %`,
      },
    {
      label: 'after a move',
      ...(hold
        ? { value: 'closed', color: 'warning' as const }
        : { value: moves.length === 0 ? 'none' : countdown(runway.best_move_minutes, elapsed) }),
      note: moves.length === 0 ? 'no other account' : `${accounts}: ${moves.join(', ')}`,
    },
  ]
  if (own !== null && own.window !== null && own.reset_at !== null) {
    runwayRows.push({ label: 'window reset', value: timeOf(own.reset_at, now) })
  }
  const sections: Section[] = [{ id: 'runway', title: 'Runway', rows: runwayRows }]
  if (bind !== null) {
    const blockType = bind.block_type as string
    const bindRows: Row[] = [
      {
        label: 'class',
        value: bind.class,
        note: hold
          ? 'the pin stays on its account'
          : `a move drops ${DROPS[blockType] ?? `the results of ${blockType}`}`,
      },
      bind.cause === null
        ? { label: 'cause', value: 'unknown', note: 'stored before the router kept causes' }
        : {
          label: 'cause',
          value: words(bind.cause),
          note: bind.cause === 'container'
            ? 'top level of the request'
            : `${blockType} in message ${bind.message_index}`,
        },
    ]
    if (bind.since !== null) bindRows.push({ label: 'since', value: timeOf(bind.since, now) })
    if (bind.request_id !== null) bindRows.push({ label: 'request', value: bind.request_id })
    if (bind.cause !== null) {
      bindRows.push({
        label: 'ends',
        value: hold
          ? 'with a request that refers to no account state'
          : 'with a request that holds no search or advisor result',
      })
    }
    sections.push({ id: 'bind', title: 'Bind', rows: bindRows })
  }
  // The rows decide by the corrected clock, as the cache chip does, since an open pane redraws between two reads.
  const coldAt = Date.parse(cache.cold_at)
  const coldTime = timeOf(cache.cold_at, now)
  const nextAt = cache.next_probe_at === null ? null : Date.parse(cache.next_probe_at)
  const probe = cache.final_probe_at ?? cache.last_probe_at
  const cacheRows: Row[] = [
    coldAt > now
      ? { label: 'state', value: 'warm', color: 'success', note: `cold in ${span(coldAt - now)}, at ${coldTime}` }
      : { label: 'state', value: 'cold', color: 'warning', note: `for ${span(now - coldAt)}, since ${coldTime}` },
    nextAt === null
      ? { label: 'next probe', value: 'none' }
      : {
        label: 'next probe',
        value: nextAt > now ? `in ${span(nextAt - now)}` : 'passed',
        note: `at ${clockTime(nextAt, now)}`,
      },
    probe === null
      ? { label: 'last probe', value: 'none' }
      : { label: 'last probe', value: timeOf(probe, now), note: Date.parse(probe) > now ? 'planned' : undefined },
  ]
  const stop = cache.stop
  if (stop !== null) {
    const limit = stop.reason === 'idle_limit' && stop.limit_seconds !== null
      ? `${span(stop.limit_seconds * 1000)} without a turn`
      : undefined
    cacheRows.push({
      label: cache.final_probe_at !== null && Date.parse(cache.final_probe_at) > now ? 'stops at' : 'stopped at',
      value: stopWord(stop.reason, stop.break_even),
      note: stop.break_even ? 'a probe costs more than a cache write' : limit,
    })
  }
  sections.push({ id: 'cache', title: 'Cache', rows: cacheRows })
  const until = heldUntil(pin, now)
  const pinRows: Row[] = [
    { label: 'account', value: pin.account, note: pin.tier === null ? pin.funding : `${pin.funding}, ${pin.tier}` },
    { label: 'placed', value: pin.state === 'lapsed' ? 'lapsed' : timeOf(pin.placed_at, now) },
    ...(until === undefined ? [] : [{ label: 'held until', value: clockTime(until, now), color: 'warning' as const }]),
    { label: 'slow-down', value: pin.slow_down === null ? 'none' : `factor ${pin.slow_down.factor}` },
    {
      label: 'agents',
      value: String(pin.agents),
      note: pin.agents_elsewhere > 0 ? `${pin.agents_elsewhere} on another account` : undefined,
    },
  ]
  if (last !== null) {
    pinRows.push({
      label: 'last request',
      value: `${percent(last.cache_read_share)} %`,
      note: 'of the prompt read from the cache',
    })
  }
  sections.push({ id: 'pin', title: 'Pin', rows: pinRows })
  return sections
}

export function paneLines(
  view: { facts: SessionFacts; at: number; mark: Mark | undefined }, topic: Topic, now: number,
): PaneLine[] {
  const lines: PaneLine[] = [
    {
      kind: 'note',
      text: `read at ${clockTime(view.at, now)}`,
      mark: view.mark === undefined ? undefined : markChip(view.mark),
    },
  ]
  for (const section of sectionsOf(view, now)) {
    if (!SHOWN[topic].includes(section.id)) continue
    lines.push({ kind: 'blank' }, { kind: 'title', text: section.title })
    for (const row of section.rows) lines.push({ kind: 'row', row })
  }
  if (topic !== 'all') lines.push({ kind: 'blank' }, { kind: 'button' })
  return lines
}

function cut(text: string, room: number): string {
  if (text.length <= room) return text
  return room > 0 ? `${text.slice(0, room - 1)}…` : ''
}

/** The label, the value and the note of a row for a body of `columns` cells, each cut to its room. */
export function cellsOf(row: Row, columns: number): { label: string; value: string; note: string } {
  const label = `  ${row.label}`.padEnd(LABEL_CELLS)
  const room = columns - LABEL_CELLS
  if (row.note === undefined) return { label, value: cut(row.value, room), note: '' }
  const width = Math.min(Math.max(row.value.length + 1, VALUE_CELLS), room)
  return { label, value: cut(row.value, width).padEnd(width), note: cut(row.note, room - width) }
}
