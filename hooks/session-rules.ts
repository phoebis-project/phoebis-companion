import { parsed } from './settings'

// The rules of the session line. Nothing here holds state.

/** An action of the session route, with the members of its kind as the route answers them. */
export type Action = { seq: number; at: string; kind: string } & Record<string, unknown>

/** The members of the session route's body that the mod reads. */
export type SessionRead = { now: string; action_sequence: number; actions: Action[]; pin: object | null }

const MINUTE_MS = 60_000

const CAUSES: Record<string, string> = {
  container: 'its requests carry a container',
  file: 'a block names an uploaded file',
}

const RESULTS: Record<string, string> = {
  advisor_tool_result: 'advisor results',
  web_search_tool_result: 'web search results',
}

const RULES: Record<string, string> = {
  drain: 'its account is winding down',
  expired: 'the earlier pin had expired',
  overage: 'its account ran into overage',
  return_to_plan: 'it returned to plan quota',
  shed: 'a shedding round moved it',
  spent: 'a window of its account was spent',
}

// The keepalive's other two reasons, `idle_limit` and `parked_limit`, read as their words.
const STOPS: Record<string, string> = { horizon: 'wake horizon' }

const WINDOWS: Record<string, string> = { five_hour: '5-hour window', seven_day: '7-day window' }

/** The body of the session route, or undefined for a text that is none. */
export function readOf(text: string): SessionRead | undefined {
  const body = parsed(text)
  if (body.protocol !== 1 || typeof body.action_sequence !== 'number' || !Array.isArray(body.actions)) return undefined
  return body as SessionRead
}

/** A length of time in its two largest units, rounded to the minute. */
export function span(ms: number): string {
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
export function clockTime(at: number, now: number): string {
  const local = new Date(at)
  const time = `${twoDigits(local.getHours())}:${twoDigits(local.getMinutes())}`
  if (local.toDateString() === new Date(now).toDateString()) return time
  return `${twoDigits(local.getMonth() + 1)}-${twoDigits(local.getDate())} ${time}`
}

function words(word: string): string {
  return word.replaceAll('_', ' ')
}

function windowName(id: string): string {
  return WINDOWS[id] ?? `${words(id)} window`
}

function runway(minutes: number | null): string {
  if (minutes === null) return 'unbounded'
  return minutes === 0 ? 'none' : span(minutes * MINUTE_MS)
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
  const line = `the session is bound to its account: ${cause}. Its runway is now ${runway(own)}`
  if (own === null) return line
  if (best === null) return `${line}, and the unbounded runway that a move gives no longer counts`
  return best > own ? `${line}, and the ${runway(best)} that a move gives no longer count` : line
}

function accountFull(action: Action, now: number): string {
  const window = windowName(action.window as string)
  const resetAt = action.reset_at as string | null
  const line = action.state === 'spent'
    ? `the bound account spent its ${window}`
    : `the bound account reached the pool's ceiling on the ${window}`
  return resetAt === null ? line : `${line}, reset at ${clockTime(Date.parse(resetAt), now)}`
}

function holdReason(word: string, window: string): string {
  if (word === 'slow_down') return `slow-down on the ${window}`
  return word === 'reset' ? `reset of the ${window}` : `${words(word)} on the ${window}`
}

function holdEnded(action: Action, now: number): string | undefined {
  const requests = action.requests as number
  if (requests === 0) return undefined
  const reason = holdReason(action.reason as string, windowName(action.window as string))
  const period = `${reason}, ${clockTime(Date.parse(action.from as string), now)} to ` +
    `${clockTime(Date.parse(action.to as string), now)}`
  const waited = wait(action.waited_ms as number)
  return requests === 1
    ? `the router held 1 request for ${waited} (${period})`
    : `the router held ${requests} requests for ${waited} in total (${period})`
}

function keepaliveStopped(action: Action, now: number): string {
  const word = action.reason as string
  const reason = action.break_even === true ? 'break-even' : (STOPS[word] ?? words(word))
  return `the keepalive stopped at ${clockTime(Date.parse(action.at), now)} (${reason}). The cache goes cold at ` +
    `${clockTime(Date.parse(action.cold_at as string), now)}, and the next turn after that writes the prefix again`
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
