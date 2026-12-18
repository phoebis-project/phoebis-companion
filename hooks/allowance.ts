import type { EngineInterface } from 'claude-code'
import { answerWithin, bearer, errorText, noAnswerWithin, notPermitted, parsed, redactSecrets, say } from './settings'
import type { Settings } from './settings'

// The start check and the allowance tool: one GET of the allowance route at session start settles whether a router
// answers at the URL, whether the key is valid and whether the key may read the allowance, and the tool answers the
// route's body to the model from a short cache.

const ALLOWANCE_PATH = '/v0/companion/allowance'
const TOOL_NAME = 'allowance'
export const TOOL_CALL = `mcp__phoebis-companion__${TOOL_NAME}` as const
const CACHE_MS = 10_000
// The start check and a call both wait this long for the router, inside the 10 s a hook has per dispatch: a router
// that accepts the connection and never answers would otherwise hold the session start or the model's call with it.
const WAIT_MS = 3_000

const DESCRIPTION = [
  'Reads what this session\'s router key has left in its Phoebis Router pool: the active accounts under pseudonyms ' +
  'with their plan windows and spend, and this session\'s pins. Takes no input and answers the router\'s JSON body ' +
  'as text, at most ten seconds old.',
  'The body: `protocol` (1), `now` (the router\'s clock, RFC 3339), `pool` (`pinning`, `strategy`), `accounts` and ' +
  '`pins`. Each account: `id` (an 8-character pseudonym, stable on one router, naming no real account), `funding` ' +
  '(plan, usage_based or api_key), `tier`, `obstacle` (budget, budget_unknown, cooldown, overage or spent for a hold ' +
  'on the whole account, else null), `slow_down` (the slow-down in force, or null), `fable_line` (the 7-day room ' +
  'kept for Fable, or null), `windows` keyed by window id (five_hour, seven_day or a model\'s own week, empty for an ' +
  'API-key account) and `spend`, one row per spend budget with `period`, `spent_usd`, `budget_usd` and `period_end`.',
  'Each window: `utilization`, the share used now, from 0 to 1. `burn_per_hour`, the share the account\'s sessions ' +
  'burn in an hour, and `demand_per_hour`, what they would burn with no slow-down. `horizon_at`, the earlier of the ' +
  'window\'s reset and the subscription\'s end. `ceiling`, the share the pool fills the window to: its 5-hour ' +
  'ceiling on five_hour, its weekly ceiling on the others. `projected_at_horizon`, the predicted share at horizon_at ' +
  'or in five hours, whichever is first. `fit`, the word a fresh placement reads on the window: fits (a fresh ' +
  'session at the pool\'s usual burn stays under the ceiling until that instant), rewrite_only (a request still ' +
  'lands under the ceiling, and the usual burn after it reaches the ceiling before then), least_bad (at or over the ' +
  'ceiling), ending (allowance left, the account inside its wind-down), fable_reserved (seven_day whose room left ' +
  'is down to `fable_line`: closed to models other than Fable), at_ceiling (a weekly window at a ceiling under 1: ' +
  'closed to work that draws it) or spent (the share at 1 or more, so nothing is left until horizon_at). ' +
  '`runway_minutes`, the whole minutes until the share reaches `ceiling` at the current burn: 0 at or above it, null ' +
  'for unbounded.',
  'Each pin: `agent` (main, a subagent id or a teammate\'s address), `model`, `account` (a pseudonym), `placed_at`, ' +
  '`last_used_at`, `warm` and `warm_until` for its cache entry, `runway_minutes` on the window that binds it ' +
  '(`binding_window`), both null where no window binds the pin, `slow_down` and `bind`. `bind` is null where the pin ' +
  'can move to another account, else its `class` (hold or release) and its `cause`, what started the bind ' +
  '(container, file, tool_result or web_search, with the block\'s `block_type`). A null `cause` marks a bind stored ' +
  'before the router kept causes, and a missing `bind` a router that answers none.',
  'Read it for pace alone. A window whose fit is fits and whose runway is long or null has room for a long run or a ' +
  'fan-out. A short runway on a pin\'s account means the pool is close to its ceiling on that window at the current ' +
  'burn: finish the work before then, wait for the reset at horizon_at, or spread the work out. Work that an account ' +
  'is closed to lands on another account until horizon_at, and where none is open the router can refuse it (429 ' +
  'accounts_protected). A window\'s `fits` and runway read its ceiling alone. A pin\'s runway reads 0 on the window ' +
  'that closes its account to it (`binding_window`) where the router would move the pin or refuse its next ' +
  'request. The router has the final say: this tool steers no placement, no pin and no shedding round.',
  'A pin under a hold bind stays on its account, so the other accounts\' room does not count and its ' +
  '`runway_minutes` is all it has until the bind ends. A release bind lets the pin move at the cost of the ' +
  'conversation\'s web search or advisor results. A bind ends with the conversation\'s first request that holds ' +
  'nothing of its class, which a compaction can bring.',
  'A call pays before a long autonomous run, before a fan-out of subagents, and after a turn that felt slow. With no ' +
  'router in reach, the answer is an error text naming the failure.',
].join('\n\n')

type Fetched = { status: number; text: string } | { failure: string }

/**
 * What the start check does with the answer, or `stale` when a later start began while its clock read, its GET or its
 * registration was out.
 */
type StartOutcome = 'register' | 'not_permitted' | 'refused' | 'stale' | 'unreachable'

// The engine refuses a registered tool's result that is neither a string nor a list of content blocks, so an MCP
// envelope never reaches the model. A failure goes out as a deny, which the model reads as an error result.
type ToolAnswer = { result: string } | { deny: string }

const NOT_PERMITTED = 'this key may not read the allowance'
// The tail of the unreachable line behind a registration that the engine refused. The transcript line and the toast
// both take it through `tell`. It claims what this start knows, since a tool that an earlier start registered outlives
// a later start.
const TOOL_REFUSED = 'and the engine refused the allowance tool, so this start registered none'

// The entry names its session, since a /clear starts a new session id with no session.start to clear the cache.
let cache: { at: number; sessionId: string; text: string } | undefined
// An earlier start's GET can land after a later start refilled the cache or left no configuration, so a GET's answer
// counts only while no later start has retired it.
let generation = 0

/** True for a text that parses as a JSON object with `protocol: 1`, which is what the allowance route answers. */
function isAllowance(text: string): boolean {
  return parsed(text).protocol === 1
}

/** One GET of the allowance, the failure text for a transport error. */
async function fetchAllowance($: EngineInterface, settings: Settings, sessionId: string): Promise<Fetched> {
  const url = `${settings.url}${ALLOWANCE_PATH}?session_id=${encodeURIComponent(sessionId)}`
  try {
    const response = await $.http.fetch(url, { headers: bearer(settings.key) })
    return { status: response.status, text: response.text }
  } catch (error) {
    // The host's message may quote the request, bearer included.
    return { failure: redactSecrets(errorText(error), settings.key) }
  }
}

/** The GET bounded by WAIT_MS: its answer, or a failure when the wait ends first and the answer is dropped. */
function fetchWithin($: EngineInterface, settings: Settings, sessionId: string): Promise<Fetched> {
  return answerWithin($, WAIT_MS, fetchAllowance($, settings, sessionId),
    (): Fetched => ({ failure: noAnswerWithin(WAIT_MS) }))
}

/** The body of a `200` that is the allowance, which is the one answer the cache may hold. */
function allowanceOf(fetched: Fetched): string | undefined {
  if ('failure' in fetched) return undefined
  return fetched.status === 200 && isAllowance(fetched.text) ? fetched.text : undefined
}

function outcomeOf(fetched: Fetched, body: string | undefined): StartOutcome {
  if (body !== undefined) return 'register'
  if ('failure' in fetched) return 'unreachable'
  if (fetched.status === 401) return 'refused'
  if (notPermitted(fetched)) return 'not_permitted'
  return 'unreachable'
}

/** The parenthesis of the unreachable line and of the tool's error text. */
function reasonOf(fetched: Fetched): string {
  if ('failure' in fetched) return fetched.failure
  return fetched.status === 200 ? 'not the allowance' : String(fetched.status)
}

function unreachable(fetched: Fetched, settings: Settings): string {
  return redactSecrets(`no answer from the router at ${settings.url} (${reasonOf(fetched)})`, settings.key)
}

function answer(text: string): ToolAnswer {
  return { result: text }
}

export function errorAnswer(text: string): ToolAnswer {
  return { deny: text }
}

/**
 * The tool's answer: this session's cached body inside CACHE_MS, else one bounded GET, a failure as a deny.
 */
export async function answerCall($: EngineInterface, settings: Settings, sessionId: string, now: number):
  Promise<ToolAnswer> {
  if (cache !== undefined && cache.sessionId === sessionId && now - cache.at < CACHE_MS) return answer(cache.text)
  const sent = generation
  const fetched = await fetchWithin($, settings, sessionId)
  const body = allowanceOf(fetched)
  if (body === undefined) return errorAnswer(unreachable(fetched, settings))
  if (sent === generation) cache = { at: now, sessionId, text: body }
  return answer(body)
}

/** Registers the tool and answers whether the engine took it. A refusal goes to the debug log with its reason. */
async function registerTool($: EngineInterface): Promise<boolean> {
  try {
    await $.tool.register({
      name: TOOL_NAME,
      description: DESCRIPTION,
      inputSchema: { type: 'object', properties: {} },
      isDeferred: false,
    })
    return true
  } catch (error) {
    // A registration the engine refuses costs the tool alone, never the reporting start that follows it.
    say($, `the allowance tool could not be registered (${errorText(error)})`, { to: 'debug' })
    return false
  }
}

/**
 * Makes every start check whose clock read, GET or registration is still out stale, and keeps a pending call's answer
 * out of the cache.
 */
export function retireStarts(): void {
  generation += 1
}

/**
 * The start check: the cache cleared, one GET bounded by WAIT_MS, the transcript or debug line with its toast, and the
 * tool's registration on every outcome but a refused key and a withheld permission. A check that a later start retired
 * while it read the clock answers `stale` and sends no GET. A check whose GET a later start overtook answers `stale`
 * and does nothing after the GET. A refused key calls `clear` ahead of its line, so no earlier start installs its
 * settings between the two. The line of an unreachable router goes out behind the registration, whose answer picks its
 * tail, and a check that a later start overtook during the registration answers `stale` and tells no line.
 */
export async function startCheck($: EngineInterface, settings: Settings, sessionId: string,
  tell: (line: string) => void, clear: () => void): Promise<StartOutcome> {
  // A reload under a changed URL or key must never answer the earlier configuration's body.
  retireStarts()
  const sent = generation
  cache = undefined
  const now = await $.clock.now()
  // A later start can begin while the clock is read. A check that it retired sends no request, since the request would
  // leave under settings that the later start set aside.
  if (sent !== generation) return 'stale'
  const fetched = await fetchWithin($, settings, sessionId)
  if (sent !== generation) return 'stale'
  const body = allowanceOf(fetched)
  const outcome = outcomeOf(fetched, body)
  if (body !== undefined) cache = { at: now, sessionId, text: body }
  if (outcome === 'not_permitted') say($, NOT_PERMITTED, { to: 'debug' })
  if (outcome === 'refused') {
    // A refused key clears the configuration in this step, which accepts the 401, and ahead of its line. An earlier
    // start whose id read lands behind the line would otherwise find no clear and install its settings after the
    // user read that the session reports nothing. No await falls between the generation test above, the clear and
    // the line.
    clear()
    tell(redactSecrets(`the router at ${settings.url} refused the key (401), so this session reports nothing`,
      settings.key))
  }
  // The tool list sits at the front of the prompt's cached prefix, so the tool is registered while the router is
  // unreachable rather than appearing later and rewriting the whole prefix once.
  if (outcome === 'register' || outcome === 'unreachable') {
    const registered = await registerTool($)
    // A later start can begin while the registration is out, and a check that it retired tells no line.
    if (sent !== generation) return 'stale'
    if (outcome === 'unreachable') {
      const tail = registered ? 'the allowance tool answers once it is back' : TOOL_REFUSED
      tell(`${unreachable(fetched, settings)}, ${tail}`)
    }
  }
  return outcome
}
