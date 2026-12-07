import type {
  AgentInfo,
  AgentStatus,
  ConfigSetResult,
  ConfigValue,
  HttpResponse,
  On,
  OpEventOf,
  OpEventResult,
  PromptEditResult,
  PromptSubmitResult,
  RegisteredToolSpec,
} from 'claude-code'
import { mock } from 'claude-code/testing'
import type { Engine, MockClock, MockClockOptions } from 'claude-code/testing'
import type { Identity } from '../types'
import type { Body } from './rules'

// The recorded host beneath every mod test: the router behind `$.http.fetch` (the posted reports and the GETs of the
// allowance and session routes), the session's id and place, the environment writes, the state the host holds for the
// plugin, the plugin's own store, the commands that read the client process and the branch, the log, the toasts, the
// tools the mod registers, the agent list, and the engine's own answers to the events a replay or a settings change
// raises, so no bottom hook throws for an event the mod passes on.

type Ack = {
  session_id: string
  instance_id: string
  sequence: number
  lease_expires_ms: number
  agent_id?: string
  request_generation?: number
  agents?: { agent_id: string; state: string; request_generation: number }[]
  action_sequence?: number
}

type Refusal = { code: string; instance_id?: string; request_generation?: number }

/** The values the mod saves in the host's state beside its identity. */
type SavedKey = 'cursor' | 'facts' | 'model'

const SESSION_PATH = '/v0/companion/session'

/**
 * What the router answers one request with: a status and a body, or a transport failure. A body that is a string is
 * sent as it is, for a page that is no JSON, such as the console page the admin listener serves for an unknown path.
 */
export type Reply = { status: number; body?: unknown } | { fail: string }

/** A scripted answer, handed the request's body and the acknowledgment the router would send by default. */
export type Answer = (body: Body, ack: Ack) => Reply | Promise<Reply>

/** A scripted answer to a GET, handed its URL and its headers with lower-cased names. */
export type GetAnswer = (url: string, headers: Record<string, string>) => Reply | Promise<Reply>

/** Where the fake host says the session stands. A member left out answers undefined. */
export type FakePlace = {
  /** The branch git prints in this place. Left out, git answers exit code 1 with no output, as on a detached HEAD. */
  branch?: string
  cwd?: string
  /** `null` outside a repository, and `'rejects'` for a call that fails. */
  repo?: { remote: string | null; root: string } | null | 'rejects'
  root?: string
}

/** One answer of git: what it printed with its exit code, or the reason the host ran no process. */
export type GitAnswer = { exitCode: number; stdout: string } | { reject: string }

export type FakeOptions = {
  /** What `$.session.id()` answers until `setId` changes it. */
  id?: string
  /**
   * The identity the host already holds for the plugin under the starting id, as it does across a hot reload of the
   * module.
   */
  state?: Identity
  /**
   * The other values the host already holds for the plugin under the starting id, by key, as it does across a hot
   * reload of the module.
   */
  values?: Record<string, unknown>
  /**
   * What `$.process.run` prints for the client process's identity. Absent, the host runs no command, as a surface
   * without process access answers.
   */
  process?: string
  /** What the plugin's own store holds at the start, by key, as the file it keeps across processes does. */
  store?: Record<string, unknown>
  /** Where the session stands until `setPlace` moves it. */
  place?: FakePlace
}

export type LogLine = { text: string; to: string }

export type EnvWrite = { name: string; value: string | undefined }

export type ConfigWrite = { key: string; value: ConfigValue }

export type ConfigChange = { key: string; value: ConfigValue; previous: ConfigValue }

export type FakeRouter = {
  /** Every body the mod posted, in order. */
  requests: Body[]
  /** Every answer other than a 2xx, with its status. */
  refusals: (Refusal & { status: number })[]
  /** Every `$.ui.log` line with its sink. */
  logs: LogLine[]
  /** The headers of every posted report, in order. */
  headers: Record<string, string>[]
  /** The method and URL of every posted report, in order. */
  targets: { method: string; url: string }[]
  /** The clock's time as each posted report arrived, in order. */
  times: number[]
  /** The op stubs the mod reached, by event name, in order. */
  reached: string[]
  /**
   * Every GET with its URL and its headers, the names lower-cased as a server reads them, apart from the posted
   * reports the lists above record.
   */
  gets: { url: string; headers: Record<string, string> }[]
  /** Every spec the mod registered through `$.tool.register`, in order. */
  tools: RegisteredToolSpec[]
  /** The text of every `$.ui.toast`, in order. */
  toasts: string[]
  /** Every `$.env.set` with its name and value, in order. */
  envWrites: EnvWrite[]
  /** The identity the mod last wrote through `$.state.set`, under any session id, absent until it writes one. */
  state?: Identity
  /** The other values the mod wrote through `$.state.set`, by key, each the last write. */
  values: Map<string, unknown>
  /**
   * The plugin's store as the mod left it, by key: the start's contents with every `$.store.set` and `$.store.delete`
   * over them.
   */
  store: Map<string, unknown>
  /** The argument vector of every `$.process.run`, in order. */
  commands: (readonly string[])[]
  /** Every `config.set` that reached the writer beneath the hooks, with the value the last `next` carried, in order. */
  configWrites: ConfigWrite[]
  /**
   * Changes one of the plugin's rows as the person does in the `/config` menu: the `config.set` event runs through
   * the hooks, and the fake writes what reaches the bottom, as the engine's writer does.
   */
  setConfig: ($: Engine, change: ConfigChange) => Promise<ConfigSetResult>
  setId: (id: string) => void
  setAgents: (list: readonly {
    id: string
    status: string
    type?: string
    description?: string
    name?: string
    parentId?: string
    teammateId?: string
  }[]) => void
  /** Moves the session's place for the reads that follow. */
  setPlace: (place: FakePlace) => void
  /** Posts a body to the router as the mod's reports reach it, and answers the router's status. */
  post: (body: Record<string, unknown>) => Promise<{ status: number }>
  /** Replaces the default answer for the next request, and several calls answer the next requests in turn. */
  answer: (fn: Answer) => void
  /**
   * Replaces the default answer, a `200` with `SAMPLE_ALLOWANCE`, for the next GET of the allowance route, and several
   * calls queue up.
   */
  answerGet: (fn: GetAnswer) => void
  /** Scripts the next GET of the session route, and several calls answer the next ones in turn. */
  answerSession: (fn: GetAnswer) => void
  /**
   * Sets the `action_sequence` of each acknowledgment from here on and of the standing session. Unset, the
   * acknowledgments carry none, as those of a router without the session route.
   */
  setActionSequence: (sequence: number | undefined) => void
  /** Replaces the members of the standing session, which the session route answers where no script stands. */
  setSession: (members: Record<string, unknown>) => void
  /**
   * Scripts the result of the next hand-built `tool.call`, and several calls answer the next calls in turn. A
   * function that answers a promise holds the call until it settles, as a tool that runs for a while does.
   */
  answerTool: (fn: (e: { tool: string }) => unknown) => void
  /**
   * Scripts the next `agent.spawn`'s answer the same way, with the id the client gives the agent and, for a teammate,
   * its address.
   */
  answerSpawn: (fn: () => SpawnAnswer | Promise<SpawnAnswer>) => void
  /**
   * Scripts the next `$.process.run` whose vector starts with `git`, and several calls answer the next ones in turn.
   * A function that answers a promise holds the call open until it settles. Without a script git answers the branch
   * of the place whose `cwd` the call names, or of the present place where the call names none. It answers exit code 1
   * with no output where that place holds no branch, and where the call names a directory that no place given to the
   * rig has as its `cwd`.
   */
  answerGit: (fn: () => GitAnswer | Promise<GitAnswer>) => void
  /**
   * Scripts what the next `prompt.edit` resolves to beneath the mod, and several calls answer the next edits in turn.
   * A function that throws stands for a lower hook that rejects the edit.
   */
  answerEdit: (fn: () => PromptEditResult) => void
  /**
   * Scripts what the next `prompt.submit` resolves to beneath the mod, and several calls answer the next prompts in
   * turn. A `{ drop }` stands for a lower hook that stops the prompt, and a function that answers a promise holds the
   * prompt until it settles, as a settings hook that runs for a while does.
   */
  answerSubmit: (fn: () => PromptSubmitResult | Promise<PromptSubmitResult>) => void
  /**
   * Holds the next `$.env.set` of the instance header (`ANTHROPIC_CUSTOM_HEADERS`) for this long on the clock before
   * the write lands, as a host whose hook on the write runs for a while does.
   */
  delayEnvSet: (ms: number) => void
  /**
   * Holds the next `$.process.run` whose vector starts with `git` for this long on the clock. It then answers for
   * the place that the call names, as a host answers a call after a move the person made meanwhile.
   */
  delayGit: (ms: number) => void
  /** Holds the next `$.session.id()` for this long on the clock before it answers. */
  delayId: (ms: number) => void
  /** Holds the next `$.agent.list()` for this long on the clock before it answers. */
  delayList: (ms: number) => void
  /** Holds the next `$.state.get` of the plugin's tracked work for this long on the clock before it answers. */
  delayModel: (ms: number) => void
  /**
   * Holds the next `$.tool.register` for this long on the clock before it answers. A denial of `denyRegister` is taken
   * ahead of the hold and uses none of it.
   */
  delayRegister: (ms: number) => void
  /** Holds the fence's next read of its key (`$.store.get`) for this long on the clock before it answers. */
  delayStore: (ms: number) => void
  /**
   * Holds the next write of an identity key (`$.store.set`) for this long on the clock, so a case can change the store
   * between a fence's read of the keys and its write.
   */
  delayStoreWrite: (ms: number) => void
  /** Holds the next `$.state.set` of that value for this long on the clock before the write lands. */
  delayWrite: (key: SavedKey, ms: number) => void
  /** Holds each `$.state.set` of that value from here on for this long on the clock before it lands. */
  delayWrites: (key: SavedKey, ms: number) => void
  /**
   * Denies the next `$.env.set` of the instance header (`ANTHROPIC_CUSTOM_HEADERS`) with the reason, as another
   * plugin's hook on the variable does, which rejects the call.
   */
  denyEnvSet: (reason: string) => void
  /**
   * Denies the next `$.session.id()` with the reason, as a host whose hook on the read refuses it, which rejects the
   * call.
   */
  denyId: (reason: string) => void
  /**
   * Denies the next `$.state.set` of the plugin's identity with the reason, as a host whose hook on the write refuses
   * it, which rejects the call.
   */
  denyIdentityWrite: (reason: string) => void
  /**
   * Denies the next `$.agent.list()` with the reason, as a host whose hook on the read refuses it, which rejects the
   * call.
   */
  denyList: (reason: string) => void
  /** Denies the next `$.tool.register` with the reason, as an engine that refuses the spec does. */
  denyRegister: (reason: string) => void
  /** Denies the next `$.state.set` of that value with the reason, which rejects the call. */
  denyWrite: (key: SavedKey, reason: string) => void
  /** Denies each `$.state.set` of that value from here on with the reason. */
  denyWrites: (key: SavedKey, reason: string) => void
  /**
   * Holds the next `$.agent.list()` and answers the function that lands it. The held read answers the rows that stood
   * when the mod asked, as a list that the client built ahead of a later change does. The function throws where the
   * read that it holds never started.
   */
  holdList: () => () => void
  /**
   * Holds the next `$.state.set` of that value and answers the function that lands it. The function throws where the
   * write it holds never started.
   */
  holdWrite: (key: SavedKey) => () => void
}

type SpawnAnswer = { agentId: string; teammateId?: string }

type Replayed = { tool?: unknown; spawn?: { model?: string; agentId?: string; teammateId?: string } }

const replayed = new WeakMap<FakeRouter, Replayed>()

export const LEASE_MS = 90000

/** The allowance route's answer with one account, one window and one pin, as the router's fixture shapes it. */
export const SAMPLE_ALLOWANCE = {
  protocol: 1,
  now: '2026-11-08T12:00:00Z',
  pool: { pinning: 'always', strategy: 'priority' },
  accounts: [{
    id: 'bbbbbbbb',
    funding: 'plan',
    tier: 'default_claude_max_20x',
    obstacle: null,
    slow_down: null,
    windows: {
      five_hour: {
        utilization: 0.25,
        horizon_at: '2026-11-08T14:00:00Z',
        burn_per_hour: 0.1,
        demand_per_hour: 0.1,
        projected_at_horizon: 0.45,
        ceiling: 0.95,
        fit: 'fits',
        // The runway would pass the window's reset two hours out, and the router answers null for such a runway.
        runway_minutes: null,
      },
    },
    spend: [],
  }],
  pins: [{
    agent: 'main',
    model: 'claude-sonnet-4-5',
    account: 'bbbbbbbb',
    placed_at: '2026-11-08T11:50:00Z',
    last_used_at: '2026-11-08T12:00:00Z',
    warm: true,
    warm_until: '2026-11-08T12:05:00Z',
    // No window bounds the pin's runway, and the router then answers both members as null.
    runway_minutes: null,
    binding_window: null,
    slow_down: null,
  }],
}

/** The session route's answer for a live pin that can move, with one action behind the cursor. */
export const SAMPLE_SESSION = {
  protocol: 1,
  now: '2026-11-30T14:07:00Z',
  action_sequence: 1796047560000,
  pin: {
    state: 'live',
    agent: 'main',
    model: 'claude-fable-5-2',
    account: '3fa94c1e',
    funding: 'plan',
    tier: 'default_claude_max_20x',
    placed_at: '2026-11-30T13:02:00Z',
    last_used_at: '2026-11-30T14:06:10Z',
    slow_down: null,
    hold: null,
    agents: 5,
    agents_elsewhere: 2,
  },
  cache: {
    state: 'warm',
    warm_until: '2026-11-30T15:06:10Z',
    cold_at: '2026-11-30T17:48:00Z',
    next_probe_at: '2026-11-30T14:58:00Z',
    last_probe_at: null,
    final_probe_at: '2026-11-30T16:48:00Z',
    stop: { reason: 'idle_limit', limit_seconds: 12600, break_even: false },
  },
  runway: {
    session_minutes: 380,
    cut_by_bind: false,
    own: { minutes: 95, window: 'five_hour', utilization: 0.62, ceiling: 0.9, reset_at: '2026-11-30T18:40:00Z' },
    best_move_minutes: 380,
    moves: [
      { account: '5be07a93', minutes: 130 },
      { account: 'a81d0c2f', minutes: 380 },
      { account: 'c40e61d8', minutes: 0 },
    ],
  },
  bind: null,
  last_request: { at: '2026-11-30T14:06:10Z', cache_read_share: 0.97 },
  actions: [{ seq: 1796047560000, at: '2026-11-30T14:06:00Z', kind: 'bind_ended', class: 'hold', cause: 'container' }],
}

/** `SAMPLE_SESSION` for a pin under a bind of the hold class, with a slow-down in force. */
export const BOUND_SESSION = {
  ...SAMPLE_SESSION,
  pin: { ...SAMPLE_SESSION.pin, slow_down: { factor: 0.5, speed: 0.62 }, hold: null },
  runway: {
    session_minutes: 48,
    cut_by_bind: true,
    own: { minutes: 48, window: 'five_hour', utilization: 0.74, ceiling: 0.9, reset_at: '2026-11-30T18:40:00Z' },
    best_move_minutes: 330,
    moves: [
      { account: '5be07a93', minutes: 110 },
      { account: 'a81d0c2f', minutes: 330 },
      { account: 'c40e61d8', minutes: 0 },
    ],
  },
  bind: {
    class: 'hold',
    cause: 'container',
    block_type: null,
    message_index: null,
    since: '2026-11-30T14:05:00Z',
    request_id: 'req_phoebis_5c1f0a9e37d24b6c8e1a2f3b4c5d6e7f',
  },
}

/**
 * `SAMPLE_SESSION` for the record of a lapsed pin, read a day after its cache went cold. The route answers no last
 * request for a lapsed pin.
 */
export const LAPSED_SESSION = {
  ...SAMPLE_SESSION,
  pin: {
    ...SAMPLE_SESSION.pin,
    state: 'lapsed',
    placed_at: null,
    last_used_at: '2026-11-29T11:07:00Z',
    slow_down: null,
    hold: null,
  },
  cache: {
    state: 'cold',
    warm_until: '2026-11-29T12:07:00Z',
    cold_at: '2026-11-29T12:07:00Z',
    next_probe_at: null,
    last_probe_at: '2026-11-29T11:07:00Z',
    final_probe_at: null,
    stop: { reason: 'idle_limit', limit_seconds: 12600, break_even: false },
  },
  last_request: null,
}

function response(reply: { status: number; body?: unknown }): HttpResponse {
  const { status, body } = reply
  return {
    status,
    ok: status >= 200 && status <= 299,
    headers: { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' },
    text: typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body),
  }
}

const EVENT_FIELDS: Record<string, { required: string[]; optional: string[] }> = {
  activity: { required: ['agent_id', 'kind'], optional: ['request_generation'] },
  agent_facts: { required: ['agent_id'], optional: ['agent_type', 'description', 'name', 'request_generation'] },
  agent_start: { required: ['agent_id'], optional: ['request_generation'] },
  heartbeat: { required: [], optional: [] },
  session_end: { required: [], optional: [] },
  session_facts: { required: [], optional: ['branch', 'cwd', 'project', 'repository', 'repository_root', 'title'] },
  session_start: { required: ['cache_warming', 'reported_facts'], optional: ['previous_instance_id'] },
  state: { required: ['agent_id', 'state'], optional: ['deadline', 'park_kind', 'request_generation', 'wake_at'] },
}

const COMMON_FIELDS = ['event', 'instance_id', 'protocol', 'sequence', 'session_id']

// The type that the router's decoder reads each member as. The decoder reads a null of an optional member as an absent
// member, and a member of another type fails it before it tests a word.
const MEMBER_TYPES: Record<string, 'boolean' | 'signed' | 'string' | 'unsigned' | 'words'> = {
  agent_id: 'string', agent_type: 'string', branch: 'string', cache_warming: 'boolean', cwd: 'string',
  deadline: 'signed', description: 'string', kind: 'string', name: 'string', park_kind: 'string',
  previous_instance_id: 'string', project: 'string', reported_facts: 'words', repository: 'string',
  repository_root: 'string', request_generation: 'unsigned', state: 'string', title: 'string', wake_at: 'signed',
}

// Whether a value has the type that the router's decoder reads its member as. A member with no row is one of the five
// common members, whose own tests stand in `invalid`.
function ofType(type: string | undefined, value: unknown): boolean {
  const whole = (from: number, below: number): boolean =>
    Number.isInteger(value) && (value as number) >= from && (value as number) < below
  if (type === 'boolean') return typeof value === 'boolean'
  // The client writes `-(2 ** 63)` as a text that lies below the decoder's range, so the range leaves it out.
  if (type === 'signed') return Number.isInteger(value) && Math.abs(value as number) < 2 ** 63
  if (type === 'string') return typeof value === 'string'
  if (type === 'unsigned') return whole(0, 2 ** 64)
  if (type === 'words') return Array.isArray(value) && value.every((word) => typeof word === 'string')
  return true
}

// The router's decoder for the bodies that the mod writes: one of them that the router would refuse is refused here
// with the same code. For a body that the mod never writes, the answer can differ from the router's.
function invalid(body: Record<string, unknown>): string | undefined {
  if (body.protocol !== 1) return body.protocol === undefined ? 'invalid_event' : 'unsupported_protocol'
  const fields = EVENT_FIELDS[String(body.event)]
  if (fields === undefined) return typeof body.event === 'string' ? 'unknown_event' : 'invalid_event'
  const allowed = new Set([...COMMON_FIELDS, ...fields.required, ...fields.optional])
  if (Object.keys(body).some((key) => !allowed.has(key))) return 'invalid_event'
  if ([...COMMON_FIELDS, ...fields.required].some((key) => body[key] === undefined)) return 'invalid_event'
  if (fields.required.some((key) => body[key] === null)) return 'invalid_event'
  // The router's decoder reads a null of an optional member as an absent member, so each test below reads the body
  // without those members.
  const read = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null))
  // The router reads a repeated word once, so only a word that names no kind is refused.
  const kinds = read.reported_facts
  if (kinds !== undefined && (!Array.isArray(kinds) ||
    kinds.some((word) => typeof word !== 'string' || !['agents', 'project', 'title'].includes(word)))) {
    return 'invalid_event'
  }
  if (read.cache_warming !== undefined && typeof read.cache_warming !== 'boolean') return 'invalid_event'
  const ids = [read.session_id, read.instance_id, read.agent_id ?? 'main']
  if (ids.some((id) => typeof id !== 'string' || id === '')) return 'invalid_identity'
  if (!Number.isInteger(read.sequence) || (read.sequence as number) < 1) return 'invalid_identity'
  // The router's decoder reads each member into its type before it tests a word, so a member of another type fails it
  // ahead of the two words below.
  if (Object.entries(read).some(([key, value]) => !ofType(MEMBER_TYPES[key], value))) return 'invalid_event'
  if (read.kind !== undefined && read.kind !== 'prompt' && read.kind !== 'presence') return 'invalid_state'
  if (read.event === 'state') {
    if (!['busy', 'idle', 'parked', 'released', 'unknown'].includes(String(read.state))) return 'invalid_state'
    const parked = read.state === 'parked'
    if (!parked && (read.park_kind !== undefined || read.wake_at !== undefined || read.deadline !== undefined)) {
      return 'invalid_event'
    }
    // A kind of another type fails its decoder, and a parked report without a kind is refused with the same code.
    if (parked && read.park_kind === undefined) return 'invalid_event'
    if (parked && !['background', 'scheduled', 'both'].includes(String(read.park_kind))) return 'invalid_state'
    if (parked && read.park_kind !== 'background' && read.wake_at === undefined) return 'invalid_event'
    // A background park holds no wake time and a scheduled park no deadline, and the router refuses the spare one.
    if (parked && read.park_kind === 'background' && read.wake_at !== undefined) return 'invalid_event'
    if (parked && read.park_kind === 'scheduled' && read.deadline !== undefined) return 'invalid_event'
  }
  return undefined
}

/**
 * Starts the mock clock with a hold on its reads. `holdClock()` holds the next `$.clock.now()` and answers the
 * function that lets it answer, which throws where the read it holds never started.
 */
export function heldClock(on: On, options?: MockClockOptions): { clock: MockClock; holdClock: () => () => void } {
  type Hold = { started: boolean; answered: Promise<void> }
  let hold: Hold | undefined
  // The mock clock registers its hooks on the `on` that it is handed. A second hook on `clock.now` cannot stand beside
  // the clock's own, so each registration goes on to the test's `on` behind a wrapper that waits where a read is held.
  const wrapping = ((...registration: unknown[]) => {
    const hook = registration.pop() as (...args: unknown[]) => unknown
    const wrapped = async (...args: unknown[]): Promise<unknown> => {
      const held = hold
      if (held !== undefined && (args[2] as { event?: string } | undefined)?.event === 'clock.now') {
        hold = undefined
        held.started = true
        await held.answered
      }
      return hook(...args)
    }
    return (on as unknown as (...args: unknown[]) => unknown)(...registration, wrapped)
  }) as unknown as On
  const clock = mock.clock(wrapping, options)
  const holdClock = (): (() => void) => {
    let answer = (): void => undefined
    const held: Hold = { started: false, answered: new Promise<void>((resolve) => { answer = resolve }) }
    hold = held
    return () => {
      if (!held.started) throw new Error('the held clock read never started')
      answer()
    }
  }
  return { clock, holdClock }
}

export function fakeRouter(on: On, clock: MockClock, options: FakeOptions = {}): FakeRouter {
  // The engine answers these classic events itself, the two stops, the session's start and the prompt's submit. Under
  // test the fake host stands in, so the mod's hooks can pass each on.
  on('classic.Stop', async () => ({}))
  on('classic.SubagentStop', async () => ({}))
  on('classic.SessionStart', async () => ({}))
  on('classic.UserPromptSubmit', async () => ({}))
  let id = options.id ?? 'session-a'
  // The fields the fake builds for an agent, which cover what a hook reads. The client's AgentInfo gains required
  // fields between releases, so the list is cast once, where the fake answers agent.list.
  let agents: Pick<AgentInfo, 'description' | 'id' | 'name' | 'parentId' | 'status' | 'teammateId' | 'type'>[] = []
  const answers: Answer[] = []
  const getAnswers: GetAnswer[] = []
  const sessionAnswers: GetAnswer[] = []
  let actionSequence: number | undefined
  let standing: Record<string, unknown> = {}
  const tools: ((e: { tool: string }) => unknown)[] = []
  const spawns: (() => SpawnAnswer | Promise<SpawnAnswer>)[] = []
  const gits: (() => GitAnswer | Promise<GitAnswer>)[] = []
  let place: FakePlace = options.place ?? {}
  // Each place the session stood in, by its directory, so a git call that names one answers for it after a move.
  const places = new Map<string, FakePlace>()
  if (place.cwd !== undefined) places.set(place.cwd, place)
  const edits: (() => PromptEditResult)[] = []
  const submits: (() => PromptSubmitResult | Promise<PromptSubmitResult>)[] = []
  const envSetDenials: string[] = []
  const idDenials: string[] = []
  const identityWriteDenials: string[] = []
  const listDenials: string[] = []
  const listHolds: { land?: () => void }[] = []
  const registerDenials: string[] = []
  const writeDenials: Record<SavedKey, string[]> = { cursor: [], facts: [], model: [] }
  const writeHolds: Record<SavedKey, { land?: () => void }[]> = { cursor: [], facts: [], model: [] }
  const writesDenial: Partial<Record<SavedKey, string>> = {}
  let envSetDelayMs = 0
  let gitDelayMs = 0
  let idDelayMs = 0
  let listDelayMs = 0
  let modelDelayMs = 0
  let registerDelayMs = 0
  let storeDelayMs = 0
  let storeWriteDelayMs = 0
  const writeDelayMs: Record<SavedKey, number> = { cursor: 0, facts: 0, model: 0 }
  const writesDelayMs: Record<SavedKey, number> = { cursor: 0, facts: 0, model: 0 }
  // The agents the router holds per session, each with its generation.
  const held = new Map<string, Map<string, number>>()
  // The last sequence the router took per session and instance, so a report at or below it is refused as the router
  // refuses it.
  const sequences = new Map<string, number>()
  // The host keeps the plugin's state per session, so after a clear or a resume the new id reads nothing written under
  // the earlier one.
  const identities = new Map<string, Identity>()
  if (options.state !== undefined) identities.set(id, options.state)
  let stateVersion = options.state === undefined ? 0 : 1
  const values = new Map<string, Map<string, unknown>>()
  const valuesOf = (session: string): Map<string, unknown> => {
    let own = values.get(session)
    if (own === undefined) {
      own = new Map()
      values.set(session, own)
    }
    return own
  }
  for (const [key, value] of Object.entries(options.values ?? {})) valuesOf(id).set(key, value)
  let spawned = 0

  const router: FakeRouter = {
    requests: [],
    refusals: [],
    logs: [],
    headers: [],
    targets: [],
    times: [],
    reached: [],
    gets: [],
    tools: [],
    toasts: [],
    envWrites: [],
    values: new Map(),
    store: new Map(Object.entries(options.store ?? {})),
    commands: [],
    configWrites: [],
    setConfig: ($, change) => $.config.set({
      ...change,
      provider: { plugin: 'phoebis-companion', tier: 'user' },
      origin: { kind: 'composer' },
    }),
    setId: (next) => {
      id = next
    },
    setAgents: (list) => {
      agents = list.map((agent) => ({
        id: agent.id,
        status: agent.status as AgentStatus,
        type: agent.type ?? 'general-purpose',
        description: agent.description ?? '',
        ...(agent.name === undefined ? {} : { name: agent.name }),
        ...(agent.parentId === undefined ? {} : { parentId: agent.parentId }),
        ...(agent.teammateId === undefined ? {} : { teammateId: agent.teammateId }),
      }))
    },
    setPlace: (next) => {
      place = next
      if (next.cwd !== undefined) places.set(next.cwd, next)
    },
    post: async (body) => {
      const result = await fetched({
        url: 'http://127.0.0.1:1/v0/companion/events',
        init: { method: 'POST', body: JSON.stringify(body) },
      })
      if (result.deny !== undefined) throw new Error(result.deny)
      return { status: result.value.status }
    },
    answer: (fn) => {
      answers.push(fn)
    },
    answerGet: (fn) => {
      getAnswers.push(fn)
    },
    answerSession: (fn) => {
      sessionAnswers.push(fn)
    },
    setActionSequence: (sequence) => {
      actionSequence = sequence
    },
    setSession: (members) => {
      standing = members
    },
    answerTool: (fn) => {
      tools.push(fn)
    },
    answerSpawn: (fn) => {
      spawns.push(fn)
    },
    answerGit: (fn) => {
      gits.push(fn)
    },
    answerEdit: (fn) => {
      edits.push(fn)
    },
    answerSubmit: (fn) => {
      submits.push(fn)
    },
    delayEnvSet: (ms) => {
      envSetDelayMs = ms
    },
    delayGit: (ms) => {
      gitDelayMs = ms
    },
    delayId: (ms) => {
      idDelayMs = ms
    },
    delayList: (ms) => {
      listDelayMs = ms
    },
    delayModel: (ms) => {
      modelDelayMs = ms
    },
    delayRegister: (ms) => {
      registerDelayMs = ms
    },
    delayStore: (ms) => {
      storeDelayMs = ms
    },
    delayStoreWrite: (ms) => {
      storeWriteDelayMs = ms
    },
    delayWrite: (key, ms) => {
      writeDelayMs[key] = ms
    },
    delayWrites: (key, ms) => {
      writesDelayMs[key] = ms
    },
    denyEnvSet: (reason) => {
      envSetDenials.push(reason)
    },
    denyId: (reason) => {
      idDenials.push(reason)
    },
    denyIdentityWrite: (reason) => {
      identityWriteDenials.push(reason)
    },
    denyList: (reason) => {
      listDenials.push(reason)
    },
    denyRegister: (reason) => {
      registerDenials.push(reason)
    },
    denyWrite: (key, reason) => {
      writeDenials[key].push(reason)
    },
    denyWrites: (key, reason) => {
      writesDenial[key] = reason
    },
    holdList: () => {
      const hold: { land?: () => void } = {}
      listHolds.push(hold)
      return () => {
        if (hold.land === undefined) throw new Error('the held list read never started')
        hold.land()
      }
    },
    holdWrite: (key) => {
      const hold: { land?: () => void } = {}
      writeHolds[key].push(hold)
      return () => {
        if (hold.land === undefined) throw new Error('the held write never started')
        hold.land()
      }
    },
  }
  const slots: Replayed = {}
  replayed.set(router, slots)

  function agentsOf(session: string): Map<string, number> {
    let map = held.get(session)
    if (map === undefined) {
      map = new Map([['main', 1]])
      held.set(session, map)
    }
    return map
  }

  function acknowledgment(body: Body): Ack {
    const known = agentsOf(body.session_id)
    const agent = 'agent_id' in body ? body.agent_id : 'main'
    // A report the router takes carries the agent's current generation, so the default answer agrees with it.
    const ack: Ack = {
      session_id: body.session_id,
      instance_id: body.instance_id,
      sequence: body.sequence,
      lease_expires_ms: clock.now() + LEASE_MS,
      agent_id: agent,
      request_generation: body.request_generation ?? known.get(agent) ?? 1,
    }
    if (body.event === 'session_start') {
      ack.agents = [...known].map(([agentId, generation]) => ({
        agent_id: agentId,
        state: 'busy',
        request_generation: generation,
      }))
    }
    if (actionSequence !== undefined) ack.action_sequence = actionSequence
    return ack
  }

  // The session route's answer where no script stands: the refusals of a query in the order of the route's checks,
  // then the standing session with the actions above `after`, of which a query without `after` gets none.
  function sessionReply(url: URL): Reply {
    const after = url.searchParams.get('after')
    if (url.searchParams.get('session_id') === null) return { status: 400, body: { code: 'invalid_identity' } }
    if (after !== null && !/^\d+$/.test(after)) return { status: 400, body: { code: 'invalid_cursor' } }
    const actions = Array.isArray(standing.actions) ? (standing.actions as { seq: number }[]) : []
    return {
      status: 200,
      body: {
        protocol: 1,
        now: new Date(clock.now()).toISOString(),
        action_sequence: actionSequence ?? 0,
        pin: null,
        cache: null,
        runway: null,
        bind: null,
        last_request: null,
        ...standing,
        actions: actions.filter((action) => after !== null && action.seq > Number(after)),
      },
    }
  }

  async function fetched(e: OpEventOf['http.fetch']): Promise<OpEventResult<'http.fetch'>> {
    router.reached.push('http.fetch')
    const init = e.init ?? {}
    if (init.body === undefined) {
      const headers = Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
      )
      router.gets.push({ url: e.url, headers })
      const url = new URL(e.url)
      let reply: Reply
      if (url.pathname.endsWith(SESSION_PATH)) {
        const scripted = sessionAnswers.shift()
        reply = scripted === undefined ? sessionReply(url) : await scripted(e.url, headers)
      } else {
        const scripted = getAnswers.shift()
        reply = scripted === undefined ? { status: 200, body: SAMPLE_ALLOWANCE } : await scripted(e.url, headers)
      }
      return 'fail' in reply ? { deny: reply.fail } : { value: response(reply) }
    }
    router.targets.push({ method: init.method ?? 'GET', url: e.url })
    router.times.push(clock.now())
    router.headers.push({ ...(init.headers ?? {}) })
    let decoded: Record<string, unknown>
    try {
      decoded = JSON.parse(typeof init.body === 'string' ? init.body : '') as Record<string, unknown>
    } catch {
      decoded = { unparsed: init.body ?? '' }
    }
    const body = decoded as Body
    router.requests.push(body)
    const ack = acknowledgment(body)
    const stream = `${body.session_id} ${body.instance_id}`
    const scripted = answers.shift()
    let reply: Reply
    if (scripted !== undefined) {
      reply = await scripted(body, ack)
    } else {
      const code = invalid(decoded)
      if (code !== undefined) {
        reply = { status: 400, body: { code } }
      } else if (body.sequence <= (sequences.get(stream) ?? 0)) {
        reply = { status: 409, body: { code: 'stale_sequence' } }
      } else {
        agentsOf(body.session_id).set(ack.agent_id ?? 'main', ack.request_generation ?? 1)
        reply = { status: 200, body: ack }
      }
    }
    if ('fail' in reply) return { deny: reply.fail }
    if (reply.status >= 200 && reply.status <= 299 && typeof body.sequence === 'number') {
      sequences.set(stream, Math.max(sequences.get(stream) ?? 0, body.sequence))
    }
    if (reply.status < 200 || reply.status > 299) {
      router.refusals.push({ status: reply.status, ...(reply.body as Refusal) })
    }
    return { value: response(reply) }
  }

  on('http.fetch', (_$, e) => fetched(e))
  on('session.id', async () => {
    router.reached.push('session.id')
    const denial = idDenials.shift()
    if (denial !== undefined) return { deny: denial }
    if (idDelayMs > 0) {
      const ms = idDelayMs
      idDelayMs = 0
      await clock.sleep(ms)
    }
    return { value: id }
  })
  on('session.cwd', () => {
    router.reached.push('session.cwd')
    return { value: place.cwd as string }
  })
  on('session.root', () => {
    router.reached.push('session.root')
    return { value: place.root as string }
  })
  on('session.repo', () => {
    router.reached.push('session.repo')
    const repo = place.repo
    if (repo === 'rejects') return { deny: 'no repository read' }
    return { value: repo === undefined || repo === null ? repo as null : { ...repo, internal: false, name: null } }
  })
  on('env.set', async (_$, e) => {
    router.reached.push('env.set')
    if (e.name === 'ANTHROPIC_CUSTOM_HEADERS') {
      const denial = envSetDenials.shift()
      if (denial !== undefined) return { deny: denial }
    }
    if (e.name === 'ANTHROPIC_CUSTOM_HEADERS' && envSetDelayMs > 0) {
      const ms = envSetDelayMs
      envSetDelayMs = 0
      await clock.sleep(ms)
    }
    router.envWrites.push({ name: e.name, value: e.value })
    // The op answers an object whose deny field is absent when the write was made.
    return { value: {} }
  })
  on('state.get', async (_$, e) => {
    router.reached.push('state.get')
    // The host reads under the session the call was made in, as it writes, whatever id it moves to while the read is
    // held.
    const under = id
    if (e.key === 'model' && modelDelayMs > 0) {
      const ms = modelDelayMs
      modelDelayMs = 0
      await clock.sleep(ms)
    }
    if (e.key !== 'identity') {
      const own = valuesOf(under)
      return { value: { value: own.get(e.key), version: own.has(e.key) ? 1 : 0 } }
    }
    return { value: { value: identities.get(under), version: identities.has(under) ? stateVersion : 0 } }
  })
  on('state.set', (_$, e) => {
    router.reached.push('state.set')
    if (e.key !== 'identity') {
      const key = e.key
      // The host writes under the session the call was made in, whatever id it moves to while the write is held.
      const under = valuesOf(id)
      const denial = writesDenial[key] ?? writeDenials[key].shift()
      if (denial !== undefined) return { deny: denial }
      const write = (): { value: { isSet: boolean; version: number } } => {
        under.set(e.key, e.value)
        router.values.set(e.key, e.value)
        return { value: { isSet: true, version: 1 } }
      }
      const hold = writeHolds[key].shift()
      if (hold !== undefined) {
        return new Promise<ReturnType<typeof write>>((resolve) => {
          hold.land = () => resolve(write())
        })
      }
      const ms = writeDelayMs[key] > 0 ? writeDelayMs[key] : writesDelayMs[key]
      writeDelayMs[key] = 0
      if (ms === 0) return write()
      return clock.sleep(ms).then(write)
    }
    const denial = identityWriteDenials.shift()
    if (denial !== undefined) return { deny: denial }
    identities.set(id, e.value as Identity)
    stateVersion += 1
    router.state = e.value as Identity
    return { value: { isSet: true, version: stateVersion } }
  })
  on('store.get', async (_$, e) => {
    router.reached.push('store.get')
    if (e.key.startsWith('identity:') && storeDelayMs > 0) {
      const ms = storeDelayMs
      storeDelayMs = 0
      await clock.sleep(ms)
    }
    return { value: router.store.get(e.key) }
  })
  on('store.set', (_$, e) => {
    router.reached.push('store.set')
    const write = (): { value: undefined } => {
      // The host keeps JSON text, so a read gives back the value's JSON form.
      router.store.set(e.key, JSON.parse(JSON.stringify(e.value)))
      return { value: undefined }
    }
    if (!e.key.startsWith('identity:') || storeWriteDelayMs === 0) return write()
    const ms = storeWriteDelayMs
    storeWriteDelayMs = 0
    return clock.sleep(ms).then(write)
  })
  on('store.delete', (_$, e) => {
    router.reached.push('store.delete')
    router.store.delete(e.key)
    return { value: undefined }
  })
  // A map answers its keys as the host does: in insertion order, with a set of a key that exists keeping its place.
  on('store.keys', () => {
    router.reached.push('store.keys')
    return { value: [...router.store.keys()] }
  })
  on('process.run', async (_$, e) => {
    router.reached.push('process.run')
    router.commands.push([...e.argv])
    if (e.argv[0] === 'git') {
      if (gitDelayMs > 0) {
        const ms = gitDelayMs
        gitDelayMs = 0
        await clock.sleep(ms)
      }
      const scripted = gits.shift()
      let answer: GitAnswer
      if (scripted !== undefined) {
        answer = await scripted()
      } else {
        const at = e.init?.cwd === undefined ? place : places.get(e.init.cwd)
        answer = at?.branch === undefined ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: `${at.branch}\n` }
      }
      if ('reject' in answer) return { deny: answer.reject }
      return {
        value: {
          exitCode: answer.exitCode,
          stdout: answer.stdout,
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      }
    }
    if (options.process === undefined) return { deny: 'this host runs no command' }
    return {
      value: {
        exitCode: 0,
        stdout: `${options.process}\n`,
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('ui.log', (_$, e) => {
    router.reached.push('ui.log')
    router.logs.push({ text: e.text, to: e.to })
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    router.reached.push('ui.toast')
    router.toasts.push(e.text)
    return { value: undefined }
  })
  on('tool.register', async (_$, e) => {
    router.reached.push('tool.register')
    const denial = registerDenials.shift()
    if (denial !== undefined) return { deny: denial }
    if (registerDelayMs > 0) {
      const ms = registerDelayMs
      registerDelayMs = 0
      await clock.sleep(ms)
    }
    router.tools.push(e)
    return { value: { tool: `mcp__phoebis-companion__${e.name}` } }
  })
  on('agent.list', async () => {
    router.reached.push('agent.list')
    const denial = listDenials.shift()
    if (denial !== undefined) return { deny: denial }
    const hold = listHolds.shift()
    if (hold !== undefined) {
      // `setAgents` replaces the array and never changes it in place, so the held read keeps the rows of its ask.
      const rows = agents
      await new Promise<void>((resolve) => {
        hold.land = resolve
      })
      return { value: rows as AgentInfo[] }
    }
    if (listDelayMs > 0) {
      const ms = listDelayMs
      listDelayMs = 0
      await clock.sleep(ms)
    }
    return { value: agents as AgentInfo[] }
  })

  // The engine's own answers: what each event's bottom resolves to when nothing beneath the plugins rewrites it.
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_$, e) => {
    const scripted = submits.shift()
    return scripted === undefined ? { text: e.text, context: e.context } : scripted()
  })
  on('prompt.edit', (_$, e) => {
    const scripted = edits.shift()
    return scripted === undefined ? { text: e.text, cursor: e.cursor } : scripted()
  })
  on('turn.step', async function* (_$, e) {
    yield { kind: 'stop', stopReason: 'end_turn', usage: null }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('turn.complete', () => ({ text: '' }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('config.set', (_$, e) => {
    router.configWrites.push({ key: e.key, value: e.value })
    return { value: e.value }
  })
  on('tool.call', async (_$, e) => {
    const scripted = tools.shift()
    if (scripted !== undefined) return { result: await scripted(e) }
    const result = slots.tool ?? {}
    slots.tool = undefined
    return { result }
  })
  on('agent.spawn', async (_$, e) => {
    const scripted = spawns.shift()
    const recorded: Replayed['spawn'] = scripted === undefined ? slots.spawn : await scripted()
    slots.spawn = undefined
    spawned += 1
    return {
      model: recorded?.model ?? e.parentModel ?? 'claude-haiku-4-5',
      agentId: recorded?.agentId ?? `agent-${spawned}`,
      ...(recorded?.teammateId === undefined ? {} : { teammateId: recorded.teammateId }),
    }
  })
  return router
}

type Line = Record<string, unknown> & { t: number; kind: string }

// Lines the mod never hooks, or that the engine raises around the events it does.
const DROPPED = new Set(['session.append', 'session.receive', 'tick', 'tool.result', 'turn.start'])

// The classic events the mod hooks, for the task registry they carry.
const STOPS = new Set(['Stop', 'SubagentStop'])

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Replays a recorded event log through the test's `$`: the clock moves to each line's time, the session id follows
 * every line that names one, and each event the mod can hook fires in the shape the engine raises it.
 */
export async function replay($: Engine, _on: On, log: string, clock: MockClock, router: FakeRouter): Promise<void> {
  const slots = replayed.get(router) as Replayed
  const lines = log.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Line)
  const answered = new Set<number>()
  for (const [index, line] of lines.entries()) {
    await clock.set(Math.max(line.t, clock.now()))
    if (typeof line.id === 'string') router.setId(line.id)
    if (DROPPED.has(line.kind)) continue
    switch (line.kind) {
      case 'session.start':
        await $.session.start({
          cwd: text(line.cwd),
          surface: line.surface === 'terminal' ? 'terminal' : null,
          isInteractive: line.isInteractive === true,
        })
        break
      case 'prompt.submit':
        await $.prompt.submit({
          text: text(line.text),
          origin: line.origin as { kind: 'composer' },
          wait: false,
        })
        break
      case 'tool.call': {
        const result = lines.findIndex((later, at) =>
          at > index && !answered.has(at) && later.kind === 'tool.result' && later.tool === line.tool)
        if (result >= 0) {
          answered.add(result)
          const recorded = lines[result] as Line
          slots.tool = {
            ...(recorded.backgroundTaskId === undefined ? {} : { backgroundTaskId: recorded.backgroundTaskId }),
            ...(recorded.resultAgentId === undefined ? {} : { agentId: recorded.resultAgentId }),
          }
        }
        await $.tool.call({
          tool: text(line.tool),
          tool_use_id: text(line.toolUseId),
          run_in_background: line.bg === true,
          command: '',
          ...(typeof line.agentId === 'string' ? { agentId: line.agentId } : {}),
        } as Parameters<Engine['tool']['call']>[0])
        break
      }
      case 'agent.spawn':
        slots.spawn = line.result as Replayed['spawn']
        // The engine fills the spawn's identity (its tool use, provider, parent model and fork) as a session does.
        await $.agent.spawn(
          { prompt: '', description: '', subagentType: text(line.type) } as Parameters<Engine['agent']['spawn']>[0],
        )
        break
      case 'turn.step': {
        const stream = $.turn.step({
          turnId: text(line.turnId),
          index: typeof line.index === 'number' ? line.index : 0,
          model: text(line.model),
          messageCount: 1,
          ...(typeof line.agentId === 'string' ? { agentId: line.agentId } : {}),
        })
        for await (const _chunk of stream) {
          // Read to the end, as the engine reads a step.
        }
        break
      }
      case 'turn.complete':
        router.setAgents(Array.isArray(line.agents) ? (line.agents as { id: string; status: string }[]) : [])
        await $.turn.complete({
          turnId: text(line.turnId),
          ...(typeof line.agentId === 'string' ? { agentId: line.agentId } : {}),
          reason: (line.reason ?? 'answer') as 'answer',
          answer: '',
          durationMs: 0,
          isAborted: line.reason === 'aborted',
        })
        break
      case 'classic': {
        const name = text(line.name)
        if (!STOPS.has(name)) break
        const classic = ($ as unknown as { classic: Record<string, (input: unknown) => Promise<unknown>> }).classic
        await classic[name]?.({
          ...(typeof line.agentId === 'string' ? { agent_id: line.agentId } : {}),
          background_tasks: Array.isArray(line.backgroundTasks) ? line.backgroundTasks : [],
          session_crons: [],
        })
        break
      }
      case 'session.end':
        await $.session.end({
          reason: line.reason as 'other',
          sessionId: text(line.sessionId),
          resume: line.resume as { id: string },
        })
        break
    }
  }
  await clock.settle()
}
