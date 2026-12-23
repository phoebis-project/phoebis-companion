import type {
  AgentInfo,
  EngineInterface,
  Frozen,
  HttpResponse,
  On,
  Timer,
  ToolCallInput,
} from 'claude-code'
import type {
  Identity,
  SavedAgent,
  SavedCursor,
  SavedFacts,
  SavedModel,
  SavedTask,
} from '../types'
import {
  agentJoined,
  agentLeft,
  agentListed,
  agentRefused,
  agentReport,
  agentSpawned,
  closingReport,
  installFacts,
  readSession,
  registrationAcknowledged,
  reportedKinds,
  resetFacts,
  restoreFacts,
  savedFacts,
  sessionReport,
  settled,
} from './facts'
import {
  agentOf,
  collapse,
  commandDeadline,
  earliest,
  heartbeatInterval,
  instanceHeaderLines,
  instanceOf,
  isFacts,
  isParkKind,
  isRealPrompt,
  isRelease,
  isRun,
  nextFireAt,
  nextSequence,
  parkOf,
  restore,
  reusable,
  sameAgent,
  samePark,
} from './rules'
import type { AgentRecord, Body, Cron, Park, Report } from './rules'
import {
  followSession,
  leaveSession,
  mainTurnEnded,
  reportFailed,
  resetSession,
  savedCursor,
  sessionAcknowledged,
} from './session'
import type { Acknowledged } from './session'
import {
  answerWithin,
  bearer,
  errorText,
  guarded,
  limitWait,
  noAnswerWithin,
  parsed,
  redactSecrets,
  say,
} from './settings'
import type { FactOptions, Settings } from './settings'

const MAIN = 'main'
// The router's codes are snake_case words, so anything else an answer carries stays out of the log.
const CODE = /^[a-z_]{1,64}$/
// The codes that the router's events route answers. The spelling alone does not tell them from the error code of
// something in front of the router, such as `not_found`.
const ROUTER_CODES: ReadonlySet<string> = new Set([
  'agent_exists',
  'agent_limit',
  'agent_released',
  'event_too_large',
  'instance_conflict',
  'instance_ended',
  'invalid_event',
  'invalid_identity',
  'invalid_state',
  'quiesced',
  'session_limit',
  'stale_request_generation',
  'stale_sequence',
  'unknown_agent',
  'unknown_event',
  'unknown_instance',
  'unknown_previous_instance',
  'unsupported_protocol',
])
const EVENTS_PATH = '/v0/companion/events'
// The loader lists what a $.state call names only from a reference no importer can change.
const IDENTITY_REF = { plugin: 'phoebis-companion', key: 'identity' } as const
const MODEL_REF = { plugin: 'phoebis-companion', key: 'model' } as const
const FACTS_REF = { plugin: 'phoebis-companion', key: 'facts' } as const
const CURSOR_REF = { plugin: 'phoebis-companion', key: 'cursor' } as const
// The plugin's store outlives the session the host's state belongs to, so it keeps each client process's instance for
// a reload under a later session id of that process. An ended process's entry is never read again, so the store keeps
// the newest alone.
const IDENTITY_PREFIX = 'identity:'
const KEPT_IDENTITIES = 64
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
// A request with no answer by then counts as a failed send. Ten seconds leave five tries of a heartbeat inside one
// lease of 90 seconds, four behind a tick whose two reads take their five seconds each, and a shorter limit would send
// a report twice that was only slow.
const REQUEST_LIMIT_MS = 10000
// A write of a saved value that has not landed by then is abandoned. A link starts its writes together, three at most,
// and a pump waits for the link that runs and for the one behind it, so a hung state call holds the pump ten seconds at
// most and, with the tick's two reads ahead of it and a hung request behind it, a due heartbeat thirty.
const WRITE_LIMIT_MS = 5000
// A read of the client's agent list, or of the session id at a heartbeat, with no answer by then counts as a failed
// read, as one the host refuses does. With the request's ten seconds ahead of it, a registration's answer is handled
// inside fifteen seconds of a lease of 90, and a tick queues its heartbeat ten seconds late at most, behind the session
// id's read and the agent list's.
const READ_LIMIT_MS = 5000

type SessionRecord = {
  id: string
  instance: string
  sequence: number
  generations: Map<string, number>
  announced: Set<string>
  // The ids the router last named released for a subagent this mod still holds: a later answer that omits one does
  // not announce it again, since the router's record left and the agent's next report starts it anew.
  routerReleased: Set<string>
  stopped: boolean
  // A start refused for a live holder told the person it waits, so the takeover that ends the wait is told once too.
  conflicted?: boolean
  heartbeatAt?: number
  // The wait the acknowledgment set ahead of `heartbeatAt`, which a tick whose id read failed waits again.
  heartbeatWait?: number
}

type Backoff = { attempt: number; retryAt?: number }

type Queue = {
  reports: Report[]
  inFlight?: { report: Report }
}

const PRESENCE_THROTTLE_MS = 60000
// The client removes a recurring cron after the fire at which it is this old. A one-shot has no age limit.
const CRON_LIFETIME_MS = 604800000

type Model = {
  agents: Map<string, AgentRecord>
  crons: Map<string, Cron>
  // Loops the client's list never names (a workflow's agents, the engine's forks), by the agent their events count for.
  unlisted: Map<string, string>
  // The agents whose own turn runs, so an unlisted loop's turn end does not rest one in the middle of it.
  turning: Set<string>
  // The background commands main started in its running turn, which a prompt typed into that turn leaves open.
  current: Set<string>
  // The subagents this run released, until the client spawns one again or gives it a turn: a registration's answer
  // that still names one of them describes the run the release ends, so the client's list does not re-adopt it.
  released: Set<string>
  // Each teammate's address with the client id that holds it. A teammate's events and list row name it by the client
  // id, while its requests carry the address, so the router files it under the address and the model keys it there too.
  addresses: Map<string, string>
  // The client ids that a spawn answer gave an address, that no read of the client's list has named since and whose run
  // the mod has not released. A list the client answered before the spawn holds no row of the new run, and that is no
  // sign the run left, so such a list leaves the address with it.
  spawnedHolders: Set<string>
  // The client ids that held an address in this load and lost it to another client id. A spawn answer for one of them
  // arrives behind its run's end, so it names no holder.
  displaced: Set<string>
  // Counts the asks and the arrivals of the list reads and the spawn answers of this load, in the order in which the
  // mod asked or was answered.
  order: number
  // The number that the counter gave to the arrival that gave each address to its holder last, a list answer or a
  // spawn's answer. A list answer that lists the holder's own row and moves nothing records none, and an address that a
  // reload restored has none.
  given: Map<string, number>
}

// The client's list as a registration read it, with the subagents the mod held when it asked. The answer arrives later,
// and an agent can end and start again under its id meanwhile, so a row counts only for a record the list was asked
// for.
type Listed = { rows: AgentInfo[]; asked: AgentRecord[]; order: number }

const ENDED = new Set(['completed', 'failed', 'killed'])
const LIVE = new Set(['idle', 'pending', 'running', 'waiting'])
const WAKEUP = 'wakeup:'
// The statuses under which the client's task registry still runs a task.
const LIVE_TASK = new Set(['pending', 'running'])
// A trigger reaches the mod a moment after the client fired, and the mod's reading of a cron's creation trails the
// client's by as much, so a fire due this soon counts as the one that happened.
const TRIGGER_DELAY_MS = 5000

// Minted or re-adopted at session start, before the settings are in place, so every report names it.
let identity: Identity | undefined
// Read at the load's first fence: every session id of the process shares it, and a reload reads it again.
let hostProcess: { id: string | undefined } | undefined
// A call on `$` runs the host's hook chain, which states no order across calls, so each fence's writes settle before
// the next fence's begin, or a superseded start's header write that the host completes late could land after the
// current start's and name the wrong instance. The reads stay outside the chain, so a start that waits on a slow read
// holds no later start.
let fenceWrites: Promise<unknown> = Promise.resolve()
let settings: Settings | undefined
let bashBounds: { defaultMs?: number; maxMs?: number } = {}
// The code of the registration's last refusal, while nothing else has been answered since.
let startRefusal: unknown
let session: SessionRecord | undefined
const queue: Queue = { reports: [] }
const lifecycleTrack: Backoff = { attempt: 0 }
// A facts report that failed waits under a backoff of its own, so the lifecycle's reports go on meanwhile.
const factsTrack: Backoff = { attempt: 0 }
// The agents whose start the router refused for its agent limit, each with its own retry time and attempt count:
// their reports wait in order while the heartbeats and the other agents' reports go on.
let deferredTracks = new Map<string, Backoff>()
let timer: Timer | undefined
type RefusalHandler = (under: Settings) => void

// The start hook holds the settings the allowance tool reads under, so it decides what a refusal does to them.
let onRefused: RefusalHandler = () => undefined

// The Cache warming option, which each registration carries. Nothing else in the mod reads it: the router decides
// what it warms.
let cacheWarming = true
// The tracked work as the host last took it, so a pump writes it only when it changed.
let savedModel: string | undefined
// The saved sets and the saved cursor as the host last took them. Each value has a text of its own, so a write of one
// value that fails or is abandoned leaves the other values' texts as they are.
let savedSets: string | undefined
let savedCursorText: string | undefined
let modelWrites: Promise<unknown> = Promise.resolve()
// The link that waits to start. Each pump that asks meanwhile joins it.
let nextWrite: Promise<void> | undefined
// The reports already sent again under a generation the router named, so a second refusal drops them.
const resent = new WeakSet<Report>()
// The agents' sets sent once. A set that failed as an ordinary one stands at the queue's head, where its agent's
// release can queue right behind it, so it counts as tried as a closing set does.
const agentFactsTried = new WeakSet<Report>()
const model: Model = freshModel()
// Counts the transitions of the session record that began, with the id the newest one read, so one that another
// session's transition overtook while it read the held work moves nothing.
let transitions = 0
let newestTransition: string | undefined

// A start or a state of the agent's still queued carries a run the router takes after any answer that named the
// agent released, so that answer no longer says the router ended what the mod holds.
function holdsRun(agent: string): boolean {
  return queue.reports.some((queued) => isRun(queued, agent))
}

function releaseQueued(agent: string): boolean {
  return queue.reports.some((queued) => isRelease(queued, agent))
}

function queued(): readonly Report[] {
  return queue.reports
}

function queuedRelease(agent: string): Report | undefined {
  return queue.reports.find((queued) => isRelease(queued, agent))
}

function enqueue(report: Report): void {
  queue.reports = collapse(queue.reports, report)
}

function requeue(report: Report): void {
  queue.reports = restore(queue.reports, report)
}

function requeueBehindStart(report: Report, agent: string): void {
  queue.reports = ahead(restore(queue.reports, report), agent)
}

function restart(report: Report): void {
  queue.reports = collapse([], report)
}

function insert(at: number, report: Report): void {
  queue.reports.splice(at, 0, report)
}

function take(at: number): Report {
  const [report] = queue.reports.splice(at, 1) as [Report]
  return report
}

function fly(report: Report): void {
  queue.inFlight = { report }
}

function landed(): void {
  queue.inFlight = undefined
}

function dropAgentFacts(agent: string): void {
  queue.reports = queue.reports.filter((queued) => !sameAgent(queued, 'agent_facts', agent))
}

function dropFacts(): void {
  queue.reports = queue.reports.filter((queued) => !isFacts(queued))
}

function heldIdentity(): Identity | undefined {
  return identity
}

function holdIdentity(own: Identity): void {
  identity = own
}

function heldSettings(): Settings | undefined {
  return settings
}

function holdSettings(resolved: Settings): void {
  settings = resolved
}

function heldRecord(): SessionRecord | undefined {
  return session
}

// The caller opens a record only behind a start that held an instance, and nothing takes the instance back.
function openRecord(id: string): void {
  session = {
    id,
    instance: (identity as Identity).instance,
    sequence: 0,
    generations: new Map(),
    announced: new Set(),
    routerReleased: new Set(),
    stopped: false,
  }
}

function stopRecord(): void {
  if (session !== undefined) session.stopped = true
}

function leaseRenewed(at: number, wait: number): void {
  if (session === undefined) return
  session.heartbeatAt = at
  session.heartbeatWait = wait
}

function setGeneration(agent: string, generation: number): void {
  session?.generations.set(agent, generation)
}

function markAnnounced(agent: string): void {
  session?.announced.add(agent)
}

function forgetAnnounced(agent: string): void {
  session?.announced.delete(agent)
}

function markRouterReleased(agent: string): void {
  session?.routerReleased.add(agent)
}

function takeRouterRelease(agent: string): boolean {
  return session?.routerReleased.delete(agent) === true
}

function restoreRouterReleased(agents: readonly string[]): void {
  if (session !== undefined) session.routerReleased = new Set(agents)
}

function conflictTold(): void {
  if (session !== undefined) session.conflicted = true
}

function conflictOver(): void {
  if (session !== undefined) session.conflicted = undefined
}

function backoff(attempt: number): number {
  return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] as number
}

function buildBody(session: SessionRecord, report: Report, nowMs: number): Body {
  session.sequence = nextSequence(session.sequence, nowMs)
  const body: Body = {
    ...report,
    protocol: 1,
    session_id: session.id,
    instance_id: session.instance,
    sequence: session.sequence,
  }
  const agent = agentOf(report)
  const generation = agent === undefined ? undefined : session.generations.get(agent)
  if (generation !== undefined) body.request_generation = generation
  return body
}

function active(): boolean {
  return settings !== undefined && identity !== undefined
}

// The pair itself, so a caller sends with the values this checked rather than reading the module's variables again.
function reporting(): { config: Settings; record: SessionRecord } | undefined {
  if (!active() || settings === undefined || session === undefined || session.stopped) return undefined
  return { config: settings, record: session }
}

function sameReporting(still: ReturnType<typeof reporting>, record: SessionRecord, config: Settings): boolean {
  return still?.record === record && still.config.url === config.url && still.config.key === config.key
}

function live(): boolean {
  return reporting() !== undefined
}

function freshRecord(id: string, state: AgentRecord['state'], parent?: string): AgentRecord {
  const record: AgentRecord = {
    id, state, open: new Map(), lastPresence: 0,
  }
  if (parent !== undefined) record.parent = parent
  agentJoined(id)
  return record
}

// The router creates main busy with the registration, so the mod starts it the same way.
function freshAgents(): Map<string, AgentRecord> {
  return new Map([[MAIN, freshRecord(MAIN, 'busy')]])
}

function freshModel(): Model {
  return {
    agents: freshAgents(),
    crons: new Map(),
    unlisted: new Map(),
    turning: new Set(),
    current: new Set(),
    released: new Set(),
    addresses: new Map(),
    spawnedHolders: new Set(),
    displaced: new Set(),
    order: 0,
    given: new Map(),
  }
}

function mainAgent(): AgentRecord {
  let main = model.agents.get(MAIN)
  if (main === undefined) {
    main = freshRecord(MAIN, 'busy')
    model.agents.set(MAIN, main)
  }
  return main
}

// The crons belong to the session, and the session's loop is main's.
function parkNow(agent: AgentRecord): Park {
  return parkOf(agent, agent.id === MAIN ? model.crons.values() : [])
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}

function milliseconds(text: string | undefined): number | undefined {
  const value = text === undefined ? Number.NaN : Number.parseInt(text, 10)
  // The client ignores a value that is not a positive number, so the deadline does as well.
  return Number.isFinite(value) && value > 0 ? value : undefined
}

// The router must know an agent before any report names it. One announced or on its way is not announced again,
// since a second start answers agent_exists and costs a registration.
function announce(agentId: string): void {
  if (agentId === MAIN || session === undefined || session.announced.has(agentId)) return
  const flying = queue.inFlight?.report
  // A start in flight announces the run a queued release ends, so the next run needs a start of its own.
  const releasing = releaseQueued(agentId)
  if (flying !== undefined && sameAgent(flying, 'agent_start', agentId) && !releasing) return
  enqueue({ event: 'agent_start', agent_id: agentId })
  session.routerReleased.delete(agentId)
}

function queueState(agentId: string, state: AgentRecord['state'], park: Park | undefined): void {
  if (!live()) return
  announce(agentId)
  const body: Extract<Report, { event: 'state' }> = { event: 'state', agent_id: agentId, ...park, state }
  enqueue(body)
}

function report(agentId: string, state: AgentRecord['state'], park?: Park): void {
  const agent = model.agents.get(agentId)
  if (agent !== undefined) agent.state = state
  queueState(agentId, state, park)
}

// A subagent rests parked on its own open work or not at all: with nothing open, its work went back to its parent.
function rest(agent: AgentRecord): void {
  const park = parkNow(agent)
  if (agent.id !== MAIN && park.state === 'idle') release(agent.id)
  else report(agent.id, park.state, park)
}

function busy(agentId: string): void {
  const agent = model.agents.get(agentId)
  if (agent !== undefined && agent.state !== 'busy') report(agentId, 'busy')
}

// Changes what an agent waits on. A busy agent's park is read at the end of its turn and a released one is gone, so
// only a resting agent is reported here, and only when the park the router holds moved.
function change(agent: AgentRecord, edit: () => void): void {
  const before = parkNow(agent)
  edit()
  if (model.agents.get(agent.id) !== agent || agent.state === 'busy') return
  const after = parkNow(agent)
  if (!samePark(before, after)) rest(agent)
}

// Inside one park change, so a subagent whose last commands end together goes straight to its release. A park
// reported between two removals would announce anew an agent the router already released.
function dropCommands(owner: AgentRecord, drop: (task: SavedTask) => boolean): void {
  const ended = [...owner.open.values()].filter((task) => task.kind === 'command' && drop(task))
  if (ended.length === 0) return
  change(owner, () => {
    for (const task of ended) owner.open.delete(task.id)
  })
}

function release(agentId: string, keptBy?: string): void {
  if (agentId === MAIN) return
  // The mod ends this run itself, so its client id is no holder that a list has yet to name: the row of a later run
  // under the name takes the address.
  const holder = model.addresses.get(agentId)
  if (holder !== undefined) model.spawnedHolders.delete(holder)
  const record = heldRecord()
  const unsent = record !== undefined && !record.announced.has(agentId)
  const earlier = releaseQueued(agentId)
  const known = model.agents.delete(agentId)
  model.turning.delete(agentId)
  model.released.add(agentId)
  // The router named this run released already, so a report would only announce the agent anew and hold its slot
  // for one more cache TTL. A start or a state still queued gives the router a run again, so the release follows it.
  const releasedByRouter = takeRouterRelease(agentId) && !holdsRun(agentId)
  if (!releasedByRouter && (known || record?.announced.has(agentId) === true)) report(agentId, 'released')
  // A run whose start the router has not acknowledged sent no set yet, so the set waits for that acknowledgment
  // beside the release this run queued. A release that collapsed into an earlier one ends a run whose start never
  // left, so the earlier release keeps what it holds.
  const ending = earlier ? undefined : queuedRelease(agentId)
  agentLeft(agentId, unsent ? ending : undefined)
  // A released agent that resumes under its id is announced again, which restarts it on the router.
  forgetAnnounced(agentId)
  for (const owner of [...model.agents.values()]) {
    if (owner.id !== keptBy && owner.open.has(agentId)) change(owner, () => owner.open.delete(agentId))
  }
}

// The id the router files an agent's requests under, which keys the model: a teammate's address, and the client's id
// for any other agent.
function wireOf(agentId: string): string {
  for (const [address, holder] of model.addresses) if (holder === agentId) return address
  return agentId
}

function parentOf(info: AgentInfo): string {
  return info.parentId === undefined ? MAIN : wireOf(info.parentId)
}

// A respawn under a name is a new run at the same address, so the earlier run's record ends first: the router reads
// its release ahead of the new run's start, and the new run holds nothing that the earlier one left open. A parent that
// both runs share keeps the address in its open set, so it stays parked on the address through the move.
function giveAddress(address: string, clientId: string, parent: string | undefined, arrived: number): void {
  const holder = model.addresses.get(address)
  if (holder !== undefined && holder !== clientId) {
    model.spawnedHolders.delete(holder)
    model.displaced.add(holder)
    // A workflow's agent that the earlier run started is no work of the run that takes the address, so it counts for
    // main from here, as a loop does whose starter is gone.
    for (const [loop, host] of model.unlisted) if (host === address) model.unlisted.set(loop, MAIN)
    const earlier = model.agents.get(address)
    if (earlier !== undefined) release(address, earlier.parent === parent ? parent : undefined)
  }
  model.addresses.set(address, clientId)
  model.given.set(address, arrived)
}

// Parents first, so a child listed ahead of its parent still joins the parent's open set. Each step takes the first
// entry whose parent no remaining entry is, or the first entry where a cycle leaves none.
function parentsFirst<T>(entries: readonly T[], infoOf: (entry: T) => AgentInfo): T[] {
  const waiting = [...entries]
  const ordered: T[] = []
  while (waiting.length > 0) {
    const at = waiting.findIndex((entry) =>
      !waiting.some((other) => infoOf(other).id === (infoOf(entry).parentId ?? MAIN)))
    ordered.push(...waiting.splice(at < 0 ? 0 : at, 1))
  }
  return ordered
}

// A read of the client's list hands each teammate's address to a row. A row takes an address that another client id
// holds only while the row is live and the holder's row ended or left the list, since a respawn under the name keeps
// the address and an ended teammate's row can stay listed for seconds beside the new run's. A holder that only its
// spawn answer has named yet has not left a list that lacks its row. The rows go parents first, since a move reads a
// row's parent as an address and the parent's own row gives that address. The host answers its list reads in no stated
// order, so a read that was asked ahead of the arrival that gave an address to its holder and that holds no row of that
// holder says nothing about it. A read that lists the holder's own row shows whether the holder ended, whatever the
// read's number, so a live row takes the address from an ended holder that the same read lists. A live row that takes
// an address which no client id held, or that holds its own address, leaves the loop with its address. Where no record
// stands under that address, the run takes its record behind the loop once the read lists a child that the pass moves,
// so the run parks on that child at its turn end, but a run that the mod released takes none while its row rests. The
// step answers the client ids of the rows that the compare held back, so a caller that judges one of them asks again.
function noteTeammates(rows: AgentInfo[], order: number): Set<string> {
  const heldBack = new Set<string>()
  const arrived = ++model.order
  const byId = new Map(rows.map((agent) => [agent.id, agent]))
  for (const id of byId.keys()) model.spawnedHolders.delete(id)
  if (!rows.some((row) => row.teammateId !== undefined)) return heldBack
  const resting: AgentRecord[] = []
  const working: AgentRecord[] = []
  const take = (address: string, row: AgentInfo): void => {
    if (row.status === 'idle') resting.push(adopt(address, row, 'idle'))
    else working.push(adopt(address, row, 'busy'))
  }
  const unrecorded: { address: string; row: AgentInfo }[] = []
  for (const row of parentsFirst(rows, (row) => row)) {
    const address = row.teammateId
    if (address === undefined) continue
    const holder = model.addresses.get(address)
    if (holder === undefined) giveAddress(address, row.id, undefined, arrived)
    if (holder === undefined || holder === row.id) {
      // The mod's release ended the run on the router, and a row at rest shows no turn after it, so an adoption
      // would start the ended run again. A row at work shows a turn that the client gave it.
      const restsReleased = row.status === 'idle' && model.released.has(address)
      if (LIVE.has(row.status) && !model.agents.has(address) && !restsReleased) unrecorded.push({ address, row })
      continue
    }
    const holderRow = byId.get(holder)
    const left = holderRow === undefined ? !model.spawnedHolders.has(holder) : ENDED.has(holderRow.status)
    if (!LIVE.has(row.status) || !left) continue
    const given = model.given.get(address)
    if (holderRow === undefined && given !== undefined && given > order) {
      heldBack.add(row.id)
      continue
    }
    const hasLiveChild = rows.some((child) => child.parentId === row.id && LIVE.has(child.status))
    if (!hasLiveChild && (row.status === 'idle' || !model.agents.has(address))) {
      // A run at rest with nothing open holds no record, so no parent keeps an entry for it, and a move with no record
      // releases nothing. A run at work with a listed live child goes on to take its record, so the pass below can move
      // that child under it. A later read meets this run at the exit of its own address, and adopts it once that read
      // lists a child that the pass moves.
      giveAddress(address, row.id, undefined, arrived)
      continue
    }
    // A run at rest whose child the same read lists as live can have that child open. It takes its record at rest in
    // this step, as a registration adopts such a pair, so the record of a child at work finds its parent and the parent
    // stays parked. A run at work takes the place of the record under the address in this step, busy and announced
    // behind the earlier run's release, as a registration adopts a live row, so its parent's entry never stands without
    // a record. A run at work with a listed live child and no record under the address takes its record here too, with
    // no earlier record to release.
    giveAddress(address, row.id, parentOf(row), arrived)
    take(address, row)
  }
  // The marking runs children first, since a collected child that takes its record counts as a child that the pass
  // moves for its collected parent. The adoption runs parents first, so the record of a collected child finds its
  // parent's.
  const adopting = new Set<string>()
  for (const { address, row } of [...unrecorded].reverse()) {
    const moves = rows.some((child) => {
      const wire = childWire(child, row.id)
      return wire !== undefined && (model.agents.has(wire) || adopting.has(wire) || adoptsAtWork(child, wire))
    })
    if (moves) adopting.add(address)
  }
  for (const { address, row } of unrecorded) if (adopting.has(address)) take(address, row)
  // A child at work that the read names under a run adopted in this step, by the tail or behind the loop, at rest or at
  // work, has no record where the read named it first or it has no address, so it is adopted here, as a moved run at
  // work is. A child that the mod released as ended stays released while the client still lists it as `waiting`, since
  // an adoption would start the ended run again on the router. A child whose own event made its record while the run
  // held no address names main or the run's client id as its parent, so it moves under the run with what it holds open.
  // Main keeps its entry for a child that named it until the child's release, as it keeps the entry that `adopt` gives
  // it for a run whose listed parent holds no record, so a main at rest stays parked where no record joins it to the
  // run. Either way the child joins the run's open set, which `rest` reads at the run's turn end, so the run parks on
  // it: a run at rest reaches that end in this step, and a run at work at the end of the turn that it runs. A child
  // that the pass adopts held no record either, so its own listed children can hold records that name main as well, and
  // it gets a turn of the pass. The rows name a run by the client id that holds its address, and a run with no address
  // by its own id, which is its client id.
  const adopted = [...resting, ...working]
  for (const agent of adopted) {
    const rowId = model.addresses.get(agent.id) ?? agent.id
    for (const child of rows) {
      const wire = childWire(child, rowId)
      if (wire === undefined) continue
      const held = model.agents.get(wire)
      if (held === undefined) {
        if (adoptsAtWork(child, wire)) adopted.push(adopt(wire, child, 'busy'))
        continue
      }
      held.parent = agent.id
      agent.open.set(wire, { id: wire, kind: 'subagent' })
    }
  }
  restAdopted(resting)
  return heldBack
}

// The agent a list row stands for. A row whose address another client id holds stands for none, so it starts, rests
// and ends nothing.
function rowWire(info: AgentInfo): string | undefined {
  if (info.teammateId !== undefined && model.addresses.get(info.teammateId) !== info.id) return undefined
  return wireOf(info.id)
}

function childWire(child: AgentInfo, rowId: string): string | undefined {
  return child.parentId === rowId && LIVE.has(child.status) ? rowWire(child) : undefined
}

function adoptsAtWork(child: AgentInfo, wire: string): boolean {
  return child.status !== 'idle' && !model.released.has(wire)
}

// The rows of a list read by the agent each stands for, so a teammate's record meets the row of the client id that
// holds its address.
function rowsByWire(rows: AgentInfo[], order: number): Map<string, AgentInfo> {
  noteTeammates(rows, order)
  const listed = new Map<string, AgentInfo>()
  for (const info of rows) {
    const agentId = rowWire(info)
    if (agentId !== undefined) listed.set(agentId, info)
  }
  return listed
}

// A live agent the mod meets first in the client's list or the router's answer (one that ran before this load, or one
// resumed after its release) joins its parent's open set, so the parent stays parked on it until it ends. A run whose
// listed parent holds no record joins main's open set, since no other agent holds that run open, so a main at rest
// stays parked while the run works. A run that is adopted at work is announced by the adoption, so no caller can leave
// the report out.
function adopt(agentId: string, info: AgentInfo, state: AgentRecord['state']): AgentRecord {
  const parent = parentOf(info)
  const agent = freshRecord(agentId, state, parent)
  agentListed(agentId, info)
  // A step that reached the mod before the client's list named the agent counted it for main until now.
  model.unlisted.delete(info.id)
  model.released.delete(agentId)
  takeRouterRelease(agentId)
  model.agents.set(agentId, agent)
  const owner = model.agents.get(parent) ?? mainAgent()
  change(owner, () => owner.open.set(agentId, { id: agentId, kind: 'subagent' }))
  if (state === 'busy') report(agentId, 'busy')
  return agent
}

// The agent an event of this loop counts for, once the mod has judged the loop.
function holder(agentId: string | undefined): string | undefined {
  if (agentId === undefined) return MAIN
  const wire = wireOf(agentId)
  if (model.agents.has(wire)) return wire
  const host = model.unlisted.get(agentId)
  if (host === undefined) return undefined
  return model.agents.has(host) ? host : MAIN
}

// The agent that an event counts for, with the client id that held its id as an address in the step that named the
// agent, since a spawn's answer or a list read can move the address before the caller resumes. An id that is no
// address has no holder.
type Counted = { agentId: string; heldBy: string | undefined }

// Judges a loop the mod meets first. An agent the client lists is adopted, and a loop it never names (a workflow's
// agent, one of the engine's forks) counts for main and never becomes a router agent, so no tick releases it.
async function attribute($: EngineInterface, agentId: string | undefined): Promise<Counted | undefined> {
  const held = holder(agentId)
  if (held !== undefined || agentId === undefined) {
    const id = held ?? MAIN
    return { agentId: id, heldBy: model.addresses.get(id) }
  }
  const record = heldRecord()
  const first = await agentList($)
  // The list answers for the session that asked. Under a session a clear or a resume put in its place, an adoption
  // would start the earlier session's agent on the router, so the event counts for no agent.
  if (heldRecord() !== record) return undefined
  let listed = first.rows
  // An answer that was asked ahead of the arrival which gave the address says nothing about the holder, so the compare
  // holds the move of the event's own live row back. One more read, asked behind that arrival, settles the row in this
  // step, so a call's result is filed for the run that made it. A second read that does not answer judges nothing, and
  // the event counts for no agent.
  if (listed !== undefined && noteTeammates(listed, first.order).has(agentId)) {
    const second = await agentList($)
    if (heldRecord() !== record || second.rows === undefined) return undefined
    noteTeammates(second.rows, second.order)
    listed = second.rows
    // A second answer without the event's row says nothing of the run that the first answer listed live, so the event
    // counts for no agent, as it does where the second read does not answer.
    if (!listed.some((agent) => agent.id === agentId)) return undefined
  }
  const info = listed?.find((agent) => agent.id === agentId)
  if (info !== undefined) {
    const wire = rowWire(info)
    // Another event of this loop, or its spawn's answer, can have made the record while this read was out, and that
    // record keeps its open set. A list read can have adopted a teammate of this run ahead of it, and that teammate's
    // record found no open set of its parent to join.
    if (wire !== undefined && !model.agents.has(wire)) joinChildren(adopt(wire, info, 'idle'))
    return wire === undefined ? undefined : { agentId: wire, heldBy: model.addresses.get(wire) }
  }
  // An unreadable list judges nothing, so the loop's next event asks again.
  if (listed !== undefined) model.unlisted.set(agentId, MAIN)
  return { agentId: MAIN, heldBy: model.addresses.get(MAIN) }
}

// The task registry the client attaches to a stop event. An open command the registry no longer runs has ended,
// whatever ended it, and one the registry never held cannot wake its loop, so both leave their owner's open set. A
// subagent's life is the agent list's to tell, so the registry's subagent rows are left to it. An entry goes through
// `field`, which skips one that is no object, where a typed read would throw and lose the whole registry.
function tasksStopped($: EngineInterface, listed: unknown): void {
  if (!live()) return
  if (Array.isArray(listed)) {
    const running = new Set<string>()
    for (const entry of listed) {
      const id = field(entry, 'id')
      const status = field(entry, 'status')
      if (typeof id === 'string' && typeof status === 'string' && LIVE_TASK.has(status)) running.add(id)
    }
    for (const owner of [...model.agents.values()]) dropCommands(owner, (task) => !running.has(task.id))
  }
  void pump($)
}

function fired(now: number): void {
  change(mainAgent(), () => {
    for (const cron of [...model.crons.values()]) {
      if (earliest(cron) > now + TRIGGER_DELAY_MS) continue
      // The client counts the next fire from the time it fired, which is never before the time it computed, and
      // removes a recurring cron after the fire at which it is seven days old.
      const from = Math.max(now, cron.wakeAt)
      const aged = now - cron.createdAt >= CRON_LIFETIME_MS
      const next = cron.recurring && cron.expression !== undefined && !aged
        ? nextFireAt(cron.expression, from, cron.id, true)
        : undefined
      if (next === undefined) model.crons.delete(cron.id)
      else cron.wakeAt = next
    }
  })
}

// The event's members are read as the engine declares them. The result is what `next(e)` resolved to, which another
// plugin's hook can shape, so its members go through `field`: a typed read throws on a result that is null or
// undefined, and the throw skips the rest of the mod's step for a call that ran. `record` is the session that started
// the call: a clear or a resume can put another session in place while an arm reads the clock, and the work belongs to
// the session that started it.
async function toolRan($: EngineInterface, agentId: string, e: Frozen<ToolCallInput>, result: unknown,
  startedBy: string | undefined, record: SessionRecord | undefined): Promise<void> {
  switch (e.tool) {
    case 'Bash': {
      const task = field(result, 'backgroundTaskId')
      if (typeof task !== 'string') return
      const now = await $.clock.now()
      if (heldRecord() !== record) return
      const owner = model.agents.get(agentId)
      if (owner === undefined) return
      // A new run under a teammate's name takes the address, and the earlier run's command is not its work.
      if (model.addresses.get(agentId) !== startedBy) return
      const timeout = e.timeout
      const deadline = commandDeadline(now, typeof timeout === 'number' ? timeout : undefined, bashBounds)
      change(owner, () => owner.open.set(task, { id: task, kind: 'command', deadline }))
      if (owner.id === MAIN && model.turning.has(MAIN)) model.current.add(task)
      return
    }
    case 'CronCreate': {
      const id = field(result, 'id')
      const expression = e.cron
      const recurring = e.recurring
      if (typeof id !== 'string' || typeof expression !== 'string') return
      const repeats = typeof recurring === 'boolean' ? recurring : true
      const now = await $.clock.now()
      if (heldRecord() !== record) return
      const wakeAt = nextFireAt(expression, now, id, repeats)
      if (wakeAt === undefined) return
      const cron: Cron = { id, wakeAt, recurring: repeats, expression, createdAt: now }
      change(mainAgent(), () => model.crons.set(id, cron))
      return
    }
    case 'ScheduleWakeup': {
      const stop = e.stop === true
      const wakeAt = field(result, 'scheduledFor')
      const delay = field(result, 'clampedDelaySeconds')
      if (!stop && typeof wakeAt !== 'number') return
      const now = await $.clock.now()
      if (heldRecord() !== record) return
      change(mainAgent(), () => {
        // The client cancels every pending wakeup when the model reschedules the loop or stops it.
        for (const id of [...model.crons.keys()]) if (id.startsWith(WAKEUP)) model.crons.delete(id)
        // An answer with no time is a loop that aged out, which the client ends with its pending wakeups.
        if (stop || typeof wakeAt !== 'number' || wakeAt <= 0) return
        const id = WAKEUP + e.tool_use_id
        // The client records the wakeup as created at the asked time, or just before the minute it rounded to.
        const createdAt = typeof delay === 'number' ? Math.min(now + delay * 1000, wakeAt - 1) : now
        model.crons.set(id, { id, wakeAt, recurring: false, createdAt })
      })
      return
    }
    case 'CronDelete': {
      const id = e.id
      if (typeof id === 'string') change(mainAgent(), () => model.crons.delete(id))
      return
    }
  }
}

function spawned(clientId: string, agentId: string, parentId: string): void {
  // A step that reached the mod before the client's list named the agent counted it for main until now.
  model.unlisted.delete(clientId)
  model.released.delete(agentId)
  const agent = model.agents.get(agentId)
  if (agent === undefined) {
    model.agents.set(agentId, freshRecord(agentId, 'busy', parentId))
    announce(agentId)
  } else {
    // A step of the run's own loop, a list read that moved its address, a call that another plugin raised, a
    // registration's answer, a list read that named it at work under a run that the read adopted, or a list read that
    // met it with its address and no record and adopted it for a listed child that the pass moves gave the run its
    // record before its spawn answered. The first two also gave it its start, the third adopted it at rest, the fourth
    // adopted a run that the router held, busy or at rest as the client's list read it, the fifth adopted it with its
    // start, and the sixth gave it its start, at work or at rest as the list read it.
    agent.parent = parentId
  }
  const parent = model.agents.get(parentId)
  if (parent !== undefined) change(parent, () => parent.open.set(agentId, { id: agentId, kind: 'subagent' }))
}

// An unlisted loop's turn end rests the agent it counts for, unless that agent's own turn still runs.
function restHost(agentId: string): void {
  const agent = model.agents.get(agentId)
  if (agent !== undefined && !model.turning.has(agentId)) rest(agent)
}

async function turnEnded($: EngineInterface, clientId: string): Promise<void> {
  if (model.unlisted.has(clientId)) {
    restHost(holder(clientId) ?? MAIN)
    return
  }
  // Without the list the turn ends on the work that the mod holds for the record that stood under the id when the turn
  // ended, since a release or a move of the address can put another run there while the read is out. A loop that the
  // mod does not know keeps its judgment for a read that answers. The turn leaves the set of running turns in the step
  // of its end, so a step that adds the id while the read is out belongs to the agent's next turn.
  const wire = wireOf(clientId)
  const ended = model.agents.get(wire)
  model.turning.delete(wire)
  const record = heldRecord()
  const { order, rows: listed } = await agentList($)
  // The list answers for the session that asked. Under a session that a clear or a resume put in its place, the answer
  // would move that session's addresses and end its turns.
  if (heldRecord() !== record) return
  // An answer that arrives behind a step of the agent's next turn, or behind another record under the id, describes a
  // turn that is over. It rests and releases nothing, since a release ends the pins of an agent that runs. A step or a
  // registration can give the client id its address while the read is out, and the agent's next turn then runs under
  // that address. A new run can also take the address from the client id, and its record then stands under the id of
  // the turn's end. So the test reads both ids.
  const atAnswer = wireOf(clientId)
  const late = [wire, atAnswer].some((id) => model.turning.has(id) || model.agents.get(id) !== ended)
  if (listed === undefined) {
    if (ended !== undefined && !late) rest(ended)
    return
  }
  const rows = rowsByWire(listed, order)
  if (late) return
  const own = listed.find((agent) => agent.id === clientId)
  const agentId = own === undefined ? wireOf(clientId) : rowWire(own)
  if (agentId === undefined) return
  const info = rows.get(agentId)
  const agent = model.agents.get(agentId)
  if (info === undefined && agent === undefined) {
    model.unlisted.set(clientId, MAIN)
    restHost(MAIN)
    return
  }
  if (info === undefined || ENDED.has(info.status)) {
    release(agentId)
    return
  }
  // An agent the mod never held has nothing open of its own and was never announced, so there is nothing to report.
  if (agent === undefined) return
  // A subagent with work of its own still open has a turn to come, so it parks on that work as main does.
  rest(agent)
}

async function reconcile($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  // The list describes the agents the mod held when it asked: one spawned or resumed while the answer was out is
  // not in it, and a session replaced meanwhile is not the one it describes.
  const record = heldRecord()
  const candidates = [...model.agents.values()].filter((agent) => agent.id !== MAIN)
  const { order, rows } = await agentList($)
  // An unreadable list judges nothing, so each agent stays as held until a later tick reads the list.
  if (rows === undefined || heldRecord() !== record) return
  const listed = rowsByWire(rows, order)
  // A loop judged unlisted that the list names now is an agent, so its next event is judged again.
  for (const id of [...model.unlisted.keys()]) if (rows.some((agent) => agent.id === id)) model.unlisted.delete(id)
  for (const agent of candidates) {
    if (model.agents.get(agent.id) !== agent) continue
    const info = listed.get(agent.id)
    if (info === undefined || ENDED.has(info.status)) {
      release(agent.id)
      continue
    }
    agentListed(agent.id, info)
    if (record !== undefined) sendAgentFacts(record, agent.id, false)
  }
  // A command is stopped at its deadline, so the first tick past it closes the task when no notification did.
  for (const owner of [...model.agents.values()]) {
    dropCommands(owner, (task) => task.deadline !== undefined && task.deadline <= now)
  }
}

function restate(agent: AgentRecord): void {
  if (agent.state === 'busy') report(agent.id, 'busy')
  else rest(agent)
}

// The registration's answer names every agent the router holds. Each side learns what the other lacks: an agent
// only the router holds is rebuilt from the client's list or released, a state or a park the router holds wrongly
// is sent again, and an agent only the mod holds is announced with its state.
function reconcileAck(entries: AnsweredAgent[], listed: Listed | undefined): void {
  const held = new Map(entries.map((entry) => [entry.agent_id, entry]))
  const client = listed === undefined ? undefined : rowsByWire(listed.rows, listed.order)
  // A reload holds each agent's set as the earlier load saved it, and no spawn fires again. The list's row is the
  // present source, as at a tick, so the whole sends behind this answer carry it. A record that took the place of
  // one the list was asked for is another run, which the row does not describe.
  for (const agent of listed?.asked ?? []) {
    const info = model.agents.get(agent.id) === agent ? client?.get(agent.id) : undefined
    if (info !== undefined) agentListed(agent.id, info)
  }
  const live: { id: string; info: AgentInfo }[] = []
  for (const [id, { state, park }] of held) {
    if (state === 'released') continue
    const agent = model.agents.get(id)
    if (agent !== undefined) {
      // The router lists a parked agent with no park kind once it no longer holds its park.
      const differs = state === 'parked' && agent.state === 'parked'
        ? park === undefined || !samePark(parkNow(agent), park)
        : state !== agent.state
      if (differs) restate(agent)
      continue
    }
    // The answer names the run this mod released. The release ends it on the router, so the agent is not adopted
    // again until a spawn or a turn starts a new run, and a router restored from a save older than the release
    // learns of it here, when no release of it is still queued.
    if (model.released.has(id)) {
      if (!releaseQueued(id)) {
        report(id, 'released')
        forgetAnnounced(id)
      }
      continue
    }
    // Without the client's list a live agent cannot be told from an ended one, so the router's stays as it is.
    if (id === MAIN || client === undefined) continue
    const info = client.get(id)
    if (info !== undefined && LIVE.has(info.status)) {
      live.push({ id, info })
    } else {
      report(id, 'released')
      forgetAnnounced(id)
    }
  }
  const resting: AgentRecord[] = []
  for (const next of parentsFirst(live, (entry) => entry.info)) {
    if (next.info.status === 'idle') {
      resting.push(adopt(next.id, next.info, 'idle'))
      continue
    }
    // The list read above can have adopted a teammate of this run ahead of it, and that teammate's record found no
    // open set of its parent to join.
    joinChildren(adopt(next.id, next.info, 'busy'))
  }
  restAdopted(resting)
  for (const agent of [...model.agents.values()]) {
    if (held.has(agent.id)) continue
    // The router released this run and its record left the engine, so announcing the agent again would hold a slot
    // for a run the router already ended. Its next report starts it anew.
    if (heldRecord()?.routerReleased.has(agent.id) === true) continue
    // The router creates main with the registration, so an answer without it only needs main's state.
    if (agent.id !== MAIN) {
      forgetAnnounced(agent.id)
      enqueue({ event: 'agent_start', agent_id: agent.id })
    }
    restate(agent)
  }
}

// A resting agent parks on each child that has its record once the pass that adopted it is through. A child that one of
// its events adopted while a read was out has its record ahead of its parent's, so it joins the parent's open set here.
// A resting agent that no child joined holds nothing open, so `rest` releases it.
function restAdopted(resting: AgentRecord[]): void {
  for (const agent of resting) {
    if (model.agents.get(agent.id) !== agent) continue
    joinChildren(agent)
    rest(agent)
  }
}

function joinChildren(agent: AgentRecord): void {
  for (const child of model.agents.values()) {
    if (child.parent === agent.id) agent.open.set(child.id, { id: child.id, kind: 'subagent' })
  }
}

function limitedRead<T>($: EngineInterface, call: () => Promise<T>): Promise<T | undefined> {
  return guarded(async () => await answerWithin($, READ_LIMIT_MS, call(), () => undefined))
}

async function agentList($: EngineInterface): Promise<{ order: number; rows: AgentInfo[] | undefined }> {
  const order = ++model.order
  return { order, rows: await limitedRead($, () => $.agent.list()) }
}

function startReport(previousInstance?: string): Report {
  const start: Report = { event: 'session_start', reported_facts: reportedKinds(), cache_warming: cacheWarming }
  return previousInstance === undefined ? start : { ...start, previous_instance_id: previousInstance }
}

function reregister(): void {
  if (!queued().some((queued) => queued.event === 'session_start')) {
    enqueue(startReport())
  }
}

function post($: EngineInterface, config: Settings, body: Body): Promise<HttpResponse> {
  return $.http.fetch(config.url + EVENTS_PATH, {
    method: 'POST',
    headers: { ...bearer(config.key), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// The tracked work as the host holds it: a reload of the module in the same session reads it back before the
// registration's answer is reconciled, so the park the router holds is not overwritten with a fresh busy main.
function snapshotModel(record: SessionRecord): SavedModel {
  const agents: SavedAgent[] = [...model.agents.values()].map((agent) => {
    const clientId = model.addresses.get(agent.id)
    return {
      id: agent.id,
      ...(clientId === undefined ? {} : { clientId }),
      ...(agent.parent === undefined ? {} : { parent: agent.parent }),
      state: agent.state,
      open: [...agent.open.values()].map((task) => ({ ...task })),
      lastPresence: agent.lastPresence,
    }
  })
  return {
    id: record.id,
    agents,
    crons: [...model.crons.values()].map((cron) => ({ ...cron })),
    released: [...model.released],
    routerReleased: [...record.routerReleased],
  }
}

function restoreModel(saved: SavedModel): void {
  // A restored teammate's events then count for it ahead of the first read of the client's list.
  for (const agent of saved.agents) if (agent.clientId !== undefined) model.addresses.set(agent.id, agent.clientId)
  model.agents = new Map(saved.agents.map((agent) => {
    const record = freshRecord(agent.id, agent.state, agent.parent)
    record.open = new Map(agent.open.map((task) => [task.id, { ...task }]))
    record.lastPresence = agent.lastPresence
    return [agent.id, record]
  }))
  model.crons = new Map(saved.crons.map((cron) => [cron.id, { ...cron }]))
  model.released = new Set(saved.released)
  restoreRouterReleased(saved.routerReleased)
  mainAgent()
}

function heldFor<T>(held: unknown, id: string, lists: readonly string[]): T | undefined {
  if (field(held, 'id') !== id || !lists.every((name) => Array.isArray(field(held, name)))) return undefined
  return held as T
}

/**
 * Follows one write of a saved value and answers once the host has answered it or the write limit has passed. The
 * write answers whether the host took one, since the link withholds it for a session the host left. The limit abandons
 * a write and does not end it, so the host can land it behind a newer one. `landed` therefore runs in the handler on
 * the host's own promise, for a landing in time and for a late one alike, so the saved texts change in the order of the
 * host's answers. Where a write that the limit abandoned has landed, the host can hold a text that is not the present
 * snapshot's, so one more pump runs behind `landed` and writes the snapshot again. The pump's own link skips a value
 * whose text is the saved one and writes nothing for a session that the host or the module has left. A write that the
 * host refuses or the link withholds changes nothing, in time or late.
 */
function followWrite($: EngineInterface, write: Promise<boolean>, landed: () => void): Promise<void> {
  let abandoned = false
  const answered = write.then((wrote) => {
    if (!wrote) return
    landed()
    if (abandoned) void pump($)
  }, () => undefined)
  return Promise.race([answered, limitWait($, WRITE_LIMIT_MS, answered).then(() => {
    abandoned = true
  }, () => undefined)])
}

async function writeLink($: EngineInterface): Promise<void> {
  const record = heldRecord()
  if (record === undefined) return
  // The three snapshots are taken in one step, so the values describe one moment.
  const work = snapshotModel(record)
  const sets = savedFacts(record.id)
  const cursor = savedCursor(record.id)
  const workText = JSON.stringify(work)
  const setsText = JSON.stringify(sets)
  const cursorText = cursor === undefined ? undefined : JSON.stringify(cursor)
  const workChanged = workText !== savedModel
  const setsChanged = setsText !== savedSets
  const cursorChanged = cursor !== undefined && cursorText !== savedCursorText
  if (!workChanged && !setsChanged && !cursorChanged) return
  // The host keeps its state per session, and a clear or a resume moves it with no start, so a pump can run for a
  // record that the host or the module has left. Its values then stay out of the state of the session the host is in,
  // where they would replace that session's own. The one read serves each write and runs inside their limit.
  const here = guarded(() => $.session.id()).then((id) => id === record.id && heldRecord() === record)
  const writeHere = async (write: () => Promise<unknown>): Promise<boolean> => {
    if (!await here) return false
    await write()
    return true
  }
  const writes: Promise<void>[] = []
  if (workChanged) {
    writes.push(followWrite($, writeHere(() => $.state.set(MODEL_REF, work)), () => {
      savedModel = workText
    }))
  }
  if (setsChanged) {
    writes.push(followWrite($, writeHere(() => $.state.set(FACTS_REF, sets)), () => {
      savedSets = setsText
    }))
  }
  if (cursorChanged) {
    writes.push(followWrite($, writeHere(() => $.state.set(CURSOR_REF, cursor)), () => {
      savedCursorText = cursorText
    }))
  }
  // The writes are out together, so the link ends within one write limit, and a refused write of one value leaves
  // the others their time.
  await Promise.all(writes)
}

// The host completes its calls in no stated order, so one link of the chain runs at a time, and the next one takes its
// snapshot when it starts. An older snapshot that landed last would hold work since withdrawn. A pump that asks while a
// link waits joins it, so a pump waits for two links at most, whatever the count of pumps ahead.
function persistModel($: EngineInterface): Promise<void> {
  if (nextWrite !== undefined) return nextWrite
  const link = modelWrites.then(() => {
    nextWrite = undefined
    return writeLink($)
  })
  nextWrite = link
  // A link that rejects must not stall the ones after it.
  modelWrites = link.catch(() => undefined)
  return link
}

// The host keeps its state per session, and a clear or a resume raises no start, so no fence writes the instance under
// an id the process adopts at a prompt. Held there, it serves a reload under that id once the store no longer holds the
// process's key. The step waits its turn behind the fence's writes, so it never lands inside them, and guarded keeps a
// refused call from stalling the chain or reaching the caller.
function keepIdentity($: EngineInterface, isCurrent: () => boolean): void {
  fenceWrites = fenceWrites.then(() => guarded(async () => {
    const { value: held } = await $.state.get(IDENTITY_REF)
    // Taken behind the read, so the instance a start assigned meanwhile is the one written.
    const own = heldIdentity()
    if (own === undefined || (held !== undefined && held.instance === own.instance)) return
    if (isCurrent()) await $.state.set(IDENTITY_REF, own)
  }))
}

/**
 * Answers whether the session this caller read is one the host left: the host moved to another id while the held work
 * was read, or a transition of another session overtook this caller's.
 */
async function ensureSession($: EngineInterface, isCurrent: () => boolean): Promise<boolean> {
  const id = await $.session.id()
  // The record moves only for a prompt or a start that is still current at each decision, since a start can lose its
  // currency while it waits. A stopped record under the current id is a conversation resumed after the session_end
  // closed it, so a current caller revives it.
  const kept = (): boolean => {
    const record = heldRecord()
    return !isCurrent() || (record?.id === id && !record.stopped)
  }
  if (kept() || heldIdentity() === undefined) return false
  const mine = ++transitions
  newestTransition = id
  // The same id in the same process is a reload of the module or a resume after its end, and the host still holds
  // its tracked work. A new id is a new conversation, so nothing the old one had open or scheduled carries over. Read
  // before the session moves, so a pump during the read never writes the old session's work under the new id.
  const [work, sets, cursor] = await Promise.all([
    $.state.get(MODEL_REF),
    $.state.get(FACTS_REF),
    $.state.get(CURSOR_REF),
  ])
  const held = heldFor<SavedModel>(work.value, id, ['agents', 'crons', 'released', 'routerReleased'])
  const heldFacts = heldFor<SavedFacts>(sets.value, id, ['agents'])
  const heldCursor = heldFor<SavedCursor>(cursor.value, id, [])
  // The host can leave the session while the read above is out and begin no transition, since a clear or a resume
  // raises no start. The session this caller read is then one the host left, so it installs nothing.
  if (await $.session.id() !== id) return true
  // The host answers its calls in no stated order, so a transition of another id that began behind this one read the
  // host's id later and holds the session the host is in, whichever read of the held work lands last. One of the same
  // id moves the record as this one does, so the first to land installs it and the other finds it kept.
  if (mine !== transitions && newestTransition !== id) return true
  if (kept()) return false
  openRecord(id)
  restart(startReport())
  deferredTracks = new Map()
  savedModel = undefined
  savedSets = undefined
  savedCursorText = undefined
  resetFacts(id)
  followSession(id, heldCursor?.seq)
  Object.assign(model, freshModel())
  if (held !== undefined) restoreModel(held)
  if (heldFacts !== undefined) restoreFacts(heldFacts)
  keepIdentity($, isCurrent)
  return false
}

// The set a run left stands right ahead of the run's release and goes in the lifecycle's order, since the router
// holds the run only until that release.
function closingAt(reports: readonly Report[], at: number): boolean {
  const report = reports[at]
  const next = reports[at + 1]
  return report?.event === 'agent_facts' && next !== undefined && isRelease(next, report.agent_id)
}

// The first queued report that may go out now. A lifecycle report goes ahead of each facts report other than the set
// a run left right ahead of its release, wherever the two stand in the queue, so a lease and an agent's run never
// wait for a facts retry. A facts report waits for its own retry time. A report of an agent whose start the router
// refused for its limit waits for that agent's retry time, so the agent's reports keep their order while everything
// else proceeds.
function nextReport(now: number): number {
  const reports = queued()
  const waits = (report: Report): boolean => {
    const agent = agentOf(report)
    return agent !== undefined && waiting(deferredTracks.get(agent), now)
  }
  const factsWait = waiting(factsTrack, now)
  // A closing set's one try comes whatever another facts report's retry time, since the release behind it ends
  // what it describes. A set sent once already waits under the facts backoff, so the release passes it.
  const first = reports.findIndex((report, at) => !waits(report) &&
    (!isFacts(report) || (closingAt(reports, at) && (!factsWait || !agentFactsTried.has(report)))))
  if (first >= 0 || factsWait) return first
  // An agent's facts go out only once the router acknowledged the agent on this registration, so a report restored
  // behind a new registration waits for its agent's start as a new one does.
  return reports.findIndex((report) => isFacts(report) && !waits(report) &&
    (report.event !== 'agent_facts' || heldRecord()?.announced.has(report.agent_id) === true))
}

function ready(): { config: Settings; record: SessionRecord } | undefined {
  return queue.inFlight === undefined && queue.reports.length > 0 ? reporting() : undefined
}

async function pump($: EngineInterface): Promise<void> {
  try {
    await persistModel($)
    if (ready() === undefined) return
    const sentAt = await $.clock.now()
    if (waiting(lifecycleTrack, sentAt)) return
    const held = ready()
    if (held === undefined) return
    const at = nextReport(sentAt)
    if (at < 0) return
    // A session.start can replace or clear the settings while the request is out, so the catch reads the key this
    // request carried from here and cannot throw on a cleared one.
    const { config, record } = held
    const report = take(at)
    if (report.event === 'agent_facts') agentFactsTried.add(report)
    fly(report)
    const body = buildBody(record, report, sentAt)
    let response: HttpResponse | undefined
    try {
      response = await answerWithin($, REQUEST_LIMIT_MS, post($, config, body), () => undefined)
      if (response === undefined) throw new Error(noAnswerWithin(REQUEST_LIMIT_MS))
    } catch (error) {
      // The client refuses a plugin's fetch inside the process when its policy check failed, and a refused host
      // throws the same way, so the one sign of either is this line: the backoff below retries all the same. The
      // message is the mod's own where the request limit passed, and otherwise the host's, which may quote the request,
      // so the key and any URL credentials leave it first.
      response = undefined
      try {
        const reason = redactSecrets(errorText(error), config.key)
        say($, `the ${report.event} report could not be sent (${reason}), so the mod retries under its backoff ` +
          'unless the session ends first', { to: 'debug' })
      } catch {
        // A host that refuses the log call, or an error value that cannot become a string, must not stop the pump,
        // since a throw here would leave the report in flight for the process.
      }
    }
    let now: number
    let listed: Listed | undefined
    try {
      now = await $.clock.now()
      // The registration's answer is reconciled against the client's agents, read while nothing else can be sent.
      if (report.event === 'session_start' && response?.ok === true) {
        const asked = [...model.agents.values()].filter((agent) => agent.id !== MAIN)
        const { order, rows } = await agentList($)
        if (rows !== undefined) listed = { rows, asked, order }
      }
    } finally {
      landed()
    }
    // A /clear or a /resume replaced the session while the request was out, so the answer speaks for a session
    // the mod no longer reports. A start that cleared the settings or set other values meanwhile abandoned the report
    // with them, so its answer restores, schedules or refuses nothing, while a start with the same values, such as a
    // reload, keeps it. A 401 under such a start answers a request sent under the settings the start replaced, so the
    // refusal drops and the registration the start queued asks again. The registration a later start queues
    // with its own settings schedules the heartbeat again.
    const still = reporting()
    const kept = sameReporting(still, record, config)
    const stale = still?.config !== config && response?.status === 401
    if (kept && !stale) settle($, config, record, report, response, now, listed)
  } catch {
    return
  }
  await pump($)
}

/** Drops every queued report, as a refused key leaves nothing to send. */
export function emptyQueue(): void {
  queue.reports = []
}

// One read of the session's set. No hook awaits it.
async function readSessionFacts($: EngineInterface): Promise<void> {
  const held = reporting()
  if (held === undefined) return
  const { config, record } = held
  // A read of a title alone answers at once, so its set enters the queue in the caller's own step. A read of the
  // project is the one that waits.
  const pending = readSession($, record.id)
  const read = pending instanceof Promise ? await pending : pending
  // The read speaks for the reporting it started under. A clear, a resume, a session's end, a refused key or
  // another URL or key since then means its result describes nothing the mod reports now.
  if (!sameReporting(reporting(), record, config)) return
  const report = sessionReport(read)
  if (report === undefined) return
  enqueue(report)
  void pump($)
}

// Queues the agent's set where the facts module hands one back. Only an agent the router acknowledged gets one, since
// the router answers facts ahead of a start as it answers any report of an agent it does not hold. The record's own
// `announced` says whether the router acknowledged the agent, and main reports no set.
function sendAgentFacts(record: SessionRecord, id: string, whole: boolean): void {
  if (id === MAIN || !record.announced.has(id)) return
  const report = agentReport(id, whole)
  if (report !== undefined) enqueue(report)
}

type AnsweredAgent = { agent_id: string; state: unknown; request_generation?: number; park?: Park }

type Answer = {
  code?: string
  lease_expires_ms?: number
  request_generation?: number
  agent_id?: string
  instance_id?: string
  session_id?: string
  sequence?: number
  agents?: AnsweredAgent[]
  action_sequence?: number
}

function answeredPark(entry: unknown): Park | undefined {
  const kind = field(entry, 'park_kind')
  if (!isParkKind(kind)) return undefined
  const park: Park = { state: 'parked', park_kind: kind }
  const wakeAt = field(entry, 'wake_at')
  if (typeof wakeAt === 'number') park.wake_at = wakeAt
  const deadline = field(entry, 'deadline')
  if (typeof deadline === 'number') park.deadline = deadline
  return park
}

// An agents entry is kept with a string agent_id alone: the generations skip one without a number, but the
// registration's reconcile still reads its state.
function answerOf(text: string): Answer {
  const value = parsed(text)
  const answer: Answer = {}
  if (typeof value.code === 'string') answer.code = value.code
  if (typeof value.lease_expires_ms === 'number') answer.lease_expires_ms = value.lease_expires_ms
  if (typeof value.request_generation === 'number') answer.request_generation = value.request_generation
  if (typeof value.agent_id === 'string') answer.agent_id = value.agent_id
  if (typeof value.instance_id === 'string') answer.instance_id = value.instance_id
  if (typeof value.session_id === 'string') answer.session_id = value.session_id
  if (typeof value.sequence === 'number') answer.sequence = value.sequence
  if (typeof value.action_sequence === 'number') answer.action_sequence = value.action_sequence
  if (Array.isArray(value.agents)) {
    answer.agents = []
    for (const entry of value.agents) {
      const id = field(entry, 'agent_id')
      if (typeof id !== 'string') continue
      const agent: AnsweredAgent = { agent_id: id, state: field(entry, 'state') }
      const generation = field(entry, 'request_generation')
      if (typeof generation === 'number') agent.request_generation = generation
      const park = answeredPark(entry)
      if (park !== undefined) agent.park = park
      answer.agents.push(agent)
    }
  }
  return answer
}

function settle($: EngineInterface, config: Settings, record: SessionRecord, report: Report,
  response: HttpResponse | undefined, now: number, listed: Listed | undefined): void {
  const repeated = startRefusal
  startRefusal = undefined
  // The router's agent limit refuses one agent's start, not the session: that agent waits under its own retry time
  // while the lease is renewed and the other agents report.
  if (response !== undefined && response.status === 429 && report.event === 'agent_start' &&
    answerOf(response.text).code === 'agent_limit') {
    requeue(report)
    deferAgent($, report.agent_id, now)
    return
  }
  const answer = response?.ok === true ? answerOf(response.text) : undefined
  // A report settles on the router's acknowledgment alone, which names the session and the report's sequence, the
  // record's while the report is out. A 2xx page from something in front of the router would otherwise schedule no
  // heartbeat behind a registration or a heartbeat, count an agent as announced, or drop the owed mark of a clear for
  // good.
  const unacknowledged = answer !== undefined &&
    (answer.session_id !== record.id || answer.sequence !== record.sequence)
  if (response === undefined || response.status === 429 || response.status >= 500 || unacknowledged) {
    retryLater($, report, now, 'silent')
    return
  }
  if (answer !== undefined) {
    acknowledged($, record, report, answer, now, listed)
    sessionAcknowledged($, config, {
      actionSequence: answer.action_sequence,
      busy: model.agents.get(MAIN)?.state === 'busy',
      now,
      report: acknowledgedKind(report),
      turning: model.turning.has(MAIN),
    }, () => void pump($))
    return
  }
  if (response.status === 401) {
    // A report refused with a 401 stops every session of the process until a later start's check no longer refuses the
    // key, since a retry would only fill the router's log.
    clearSettings()
    emptyQueue()
    timer?.cancel()
    // The handler runs ahead of the line: a log call that throws would otherwise leave the allowance tool reading
    // under a key the router refused.
    onRefused(config)
    reportFailed($, 'refused')
    say($, 'a report was refused with status 401, so this process reports nothing until a ' +
      'start\'s check no longer refuses the key', { to: 'debug' })
    return
  }
  const refusal = answerOf(response.text)
  const byRouter = refusal.code !== undefined && ROUTER_CODES.has(refusal.code)
  if (response.status === 403 || (renewsLease(report) && !byRouter)) {
    // The router answers this route no 403 of its own, so a 403 comes from something in front of the router, as an
    // answer with no router code does. It refuses the request and not the key, so a report of each kind goes out again.
    // Behind another status with no router code a registration and a heartbeat alone do, since their acknowledgment
    // alone arms the next heartbeat and a dropped one would let the lease lapse.
    retryLater($, report, now, 'refused')
    return
  }
  if (response.status === 409) {
    refusedReport($, record, report, refusal, now, repeated)
    return
  }
  // A log call that throws below would otherwise leave the owed mark on a report the router refused, and each later
  // registration would send the refused set again.
  settled(report)
  reportFailed($, 'refused')
  // The router never takes a report that it refused with a code, and behind a report of another kind the next report
  // of a session at work registers it again, so the mod drops both rather than retrying. The router keeps no trace of
  // the report, which leaves this line as the one sign of a body the mod built wrong.
  const { code } = refusal
  const named = code !== undefined && CODE.test(code) ? `with code ${code}` : 'with no code'
  say($, `the router answered status ${response.status} ${named} to the ${report.event} report, so the mod drops it`,
    { to: 'debug' })
}

// The kind of an acknowledged report that paces the reads of the session route.
function acknowledgedKind(report: Report): Acknowledged['report'] {
  if (report.event === 'heartbeat') return 'heartbeat'
  return report.event === 'state' && report.agent_id === MAIN && report.state !== 'busy' ? 'rest' : 'other'
}

function delay($: EngineInterface, track: Backoff, now: number): void {
  track.retryAt = now + backoff(track.attempt)
  track.attempt += 1
  $.clock.after(track.retryAt - now, () => void pump($))
}

// A facts report waits under a backoff of its own, so the lifecycle's reports go on meanwhile.
function trackOf(report: Report): Backoff {
  return isFacts(report) ? factsTrack : lifecycleTrack
}

function retryLater($: EngineInterface, report: Report, now: number, mark: Parameters<typeof reportFailed>[1]): void {
  requeue(report)
  delay($, trackOf(report), now)
  reportFailed($, mark)
}

// Only these two reports renew the router's lease, so only their answers move the heartbeat.
function renewsLease(report: Report): boolean {
  return report.event === 'session_start' || report.event === 'heartbeat'
}

function waiting(track: Backoff | undefined, now: number): boolean {
  return track?.retryAt !== undefined && now < track.retryAt
}

function deferAgent($: EngineInterface, agent: string, now: number): void {
  const track = deferredTracks.get(agent) ?? { attempt: 0 }
  deferredTracks.set(agent, track)
  delay($, track, now)
}

function acknowledged($: EngineInterface, record: SessionRecord, report: Report, ack: Answer,
  now: number, listed: Listed | undefined): void {
  if (renewsLease(report) && ack.lease_expires_ms !== undefined) {
    const at = now + heartbeatInterval(ack.lease_expires_ms, now)
    leaseRenewed(at, at - now)
    timer?.cancel()
    timer = $.clock.after(at - now, () => tick($))
  }
  if (ack.request_generation !== undefined) setGeneration(ack.agent_id ?? MAIN, ack.request_generation)
  for (const { agent_id: id, request_generation: generation, state } of ack.agents ?? []) {
    if (generation === undefined) continue
    setGeneration(id, generation)
    if (state === 'released') {
      forgetAnnounced(id)
      // announce skips main, and an answer that omits main restates it, so only a subagent the mod holds joins. A
      // queued start or state means the mod holds a run that the answer's release predates, so the id stays out and
      // its release takes the ordinary path, behind that report.
      if (id !== MAIN && model.agents.has(id) && !holdsRun(id)) markRouterReleased(id)
    } else {
      takeRouterRelease(id)
      // The answer names the run a queued release ends, so the next run needs a start of its own, as for a start's
      // answer below.
      if (!releaseQueued(id)) markAnnounced(id)
    }
  }
  // A start answered after its run ended leaves the agent unannounced, so the next run starts it again once the
  // queued release went out.
  if (report.event === 'agent_start') {
    deferredTracks.delete(report.agent_id)
    // An accepted start means the router holds the run live again, whatever answer named it released after the start
    // was queued.
    takeRouterRelease(report.agent_id)
    const at = queued().findIndex((queued) => isRelease(queued, report.agent_id))
    if (at < 0) {
      markAnnounced(report.agent_id)
      sendAgentFacts(record, report.agent_id, true)
    } else {
      // The run ended while its start was out, so the agent stays out of `announced` and its record is gone. The
      // router holds the run until the queued release arrives, and the set the run left goes right ahead of it.
      const last = closingReport(queued()[at] as Report)
      if (last !== undefined) insert(at, last)
    }
  }
  if (report.event === 'state' && report.state === 'released') {
    // The router ended the run, so it could only refuse what is still queued for it.
    dropAgentFacts(report.agent_id)
  }
  if (report.event === 'session_start') {
    if (record.conflicted === true && report.previous_instance_id !== undefined) {
      say($, `took over session ${record.id} from a silent instance`)
    }
    conflictOver()
  }
  // An acknowledgment resets the backoff of the kind it answers and leaves the other's.
  const track = trackOf(report)
  track.attempt = 0
  track.retryAt = undefined
  settled(report)
  if (report.event === 'session_start') {
    // An answer without the member says nothing about the router's agents, so nothing is reconciled against it.
    if (ack.agents !== undefined) reconcileAck(ack.agents, listed)
    for (const id of record.announced) sendAgentFacts(record, id, true)
    registrationAcknowledged()
    void readSessionFacts($)
  }
}

function refusedReport($: EngineInterface, record: SessionRecord, report: Report, refusal: Answer, now: number,
  repeated: unknown): void {
  const agent = agentOf(report)
  const generation = refusal.request_generation
  switch (refusal.code) {
    case 'unknown_instance':
    case 'instance_ended':
    case 'stale_sequence':
      requeue(report)
      reregister()
      if (report.event === 'session_start') {
        // A registration the router refuses again for the same reason would otherwise go out at once, round after
        // round, so the repeat waits the backoff.
        if (repeated === refusal.code) delay($, lifecycleTrack, now)
        startRefusal = refusal.code
      }
      return
    case 'instance_conflict':
      // The router names a holder that ended or went silent, the one a takeover start replaces, so a holder named
      // after a takeover start already went out is the newer one to take over from.
      if (refusal.instance_id !== undefined) {
        enqueue(startReport(refusal.instance_id))
        return
      }
      // A live holder's lease lapses unless it reports, and the router names it from then on, so the start waits
      // under the backoff rather than ending the session. No acknowledgment and no read arrive meanwhile, so the mark
      // tells that the line's figures age.
      requeue(report)
      delay($, lifecycleTrack, now)
      reportFailed($, 'refused')
      if (record.conflicted !== true) {
        conflictTold()
        say($, `another instance reports session ${record.id}, so the start is retried once its lease lapses`)
      }
      return
    case 'unknown_previous_instance':
      enqueue(startReport())
      return
    case 'agent_exists':
      if (agent !== undefined) {
        markAnnounced(agent)
        deferredTracks.delete(agent)
      }
      reregister()
      return
    case 'unknown_agent':
      if (agent === undefined) return
      if (report.event === 'agent_facts') {
        // A facts report never registers an agent. The router does not hold this one, so it counts as not acknowledged
        // from here on and what is queued for it goes. Its set goes out whole behind its next acknowledged start, which
        // the agent's next lifecycle report brings.
        forgetAnnounced(agent)
        dropAgentFacts(agent)
        agentRefused(agent)
        return
      }
      forgetAnnounced(agent)
      // The recovery start gives the router a run again, as announce's start does.
      takeRouterRelease(agent)
      requeueBehindStart(report, agent)
      return
    case 'stale_request_generation':
      if (agent === undefined || generation === undefined) {
        reregister()
        return
      }
      setGeneration(agent, generation)
      if (!resent.has(report)) {
        resent.add(report)
        requeue(report)
      }
      return
    case 'agent_released':
      if (agent === undefined || generation === undefined) {
        reregister()
        return
      }
      setGeneration(agent, generation)
      forgetAnnounced(agent)
      return
  }
}

// The router must know an agent before its first queued report, so the announcement goes right before that one.
function ahead(reports: Report[], agent: string): Report[] {
  const rest = reports.filter((queued) => !sameAgent(queued, 'agent_start', agent))
  const start: Report = { event: 'agent_start', agent_id: agent }
  const at = rest.findIndex((queued) => agentOf(queued) === agent)
  return at < 0 ? [...rest, start] : [...rest.slice(0, at), start, ...rest.slice(at)]
}

function tick($: EngineInterface): void {
  void (async () => {
    try {
      if (!active()) return
      const record = heldRecord()
      const due = record?.heartbeatAt
      const id = await limitedRead($, () => $.session.id())
      if (id === undefined) {
        // The mod cannot tell which session the host holds, so the tick sends nothing and reads the id again one
        // interval later. An acknowledgment that moved the heartbeat while the read was out set a newer timer, which
        // stands.
        const wait = record?.heartbeatWait
        if (record !== undefined && heldRecord() === record && !record.stopped && record.heartbeatAt === due &&
          wait !== undefined) {
          timer?.cancel()
          timer = $.clock.after(wait, () => tick($))
        }
        return
      }
      // A tick serves the record the host still holds. An id that is not the record's was read across a clear or a
      // resume, and neither raises a start, so the tick leaves the new conversation to its first prompt.
      if (heldRecord()?.id !== id) return
      // A failed reconcile must not cost the lease, so the heartbeat goes out either way.
      if (live()) await reconcile($).catch(() => undefined)
      // A heartbeat renews a lease the router granted, so a session still waiting for its registration sends none.
      const present = heldRecord()
      if (present !== undefined && !present.stopped && present.heartbeatAt !== undefined) {
        enqueue({ event: 'heartbeat' })
      }
    } catch {
      return
    }
    await pump($)
  })()
}

/** The host process's identity, read once per load, or `undefined` where the host cannot run the command. */
async function processIdentity($: EngineInterface): Promise<string | undefined> {
  if (hostProcess !== undefined) return hostProcess.id
  // The API leaves nothing scoped to the process, so the shell's parent, the client process, names it.
  const id = await guarded(async () => {
    const { exitCode, stdout } = await $.process.run(['sh', '-c', 'echo $PPID'])
    const text = stdout.trim()
    return exitCode === 0 && /^\d+$/.test(text) ? text : undefined
  })
  hostProcess = { id }
  // Whether that parent is the client process rests on how the host spawns the shell, so the read shows in the log.
  if (id !== undefined) {
    say($, `the client process reads as ${id}, which keys the instance the mod reuses across a clear`, { to: 'debug' })
  }
  return id
}

// A key of its own for each process, so no write of one process can drop the entry of another. The prefix keeps the
// key from reading as an integer, which the host orders by value ahead of the insertion order.
function identityKey(processId: string): string {
  return IDENTITY_PREFIX + processId
}

// Any process of the user's can write the store, so a value of another shape reads as none.
async function storedIdentity($: EngineInterface, processId: string): Promise<Identity | undefined> {
  const instance = field(await guarded(() => $.store.get(identityKey(processId))), 'instance')
  return typeof instance === 'string' ? { instance } : undefined
}

// A store the host refuses to read or to write costs the reuse after a clear alone, never the fence.
async function storeIdentity($: EngineInterface, isCurrent: () => boolean, processId: string, own: Identity,
  stored: Identity | undefined): Promise<void> {
  const key = identityKey(processId)
  const keys = ((await guarded(() => $.store.keys())) ?? []).filter((name) => name.startsWith(IDENTITY_PREFIX))
  if (stored?.instance === own.instance && keys[keys.length - 1] === key) return
  // The host answers the keys in insertion order, and a set of a key that exists keeps its place, so the key takes
  // the newest place through a delete and a set.
  if (keys.includes(key) && isCurrent()) await guarded(() => $.store.delete(key))
  if (!isCurrent()) return
  await guarded(() => $.store.set(key, { instance: own.instance }))
  // The prune deletes only keys the one read named, so a key another process set meanwhile stays.
  const older = keys.filter((name) => name !== key)
  for (const name of older.slice(0, Math.max(0, older.length - (KEPT_IDENTITIES - 1)))) {
    if (isCurrent()) await guarded(() => $.store.delete(name))
  }
}

// A later start owns the identity the relay must read, so each write goes out only while this start is current,
// checked in the step that issues it.
async function writeIdentity($: EngineInterface, isCurrent: () => boolean, own: Identity, held: Identity | undefined,
  existing: string | undefined, stored: Identity | undefined, processId: string | undefined): Promise<void> {
  // An instance the fence reused from the host's state is there already.
  if (own !== held && isCurrent()) await $.state.set(IDENTITY_REF, own)
  if (processId !== undefined && isCurrent()) await storeIdentity($, isCurrent, processId, own, stored)
  // The line replaces any line of the header before it, so the relay reads one instance whatever the variable
  // inherited.
  if (isCurrent()) await $.env.set('ANTHROPIC_CUSTOM_HEADERS', instanceHeaderLines(existing, own.instance))
}

// The instance the router tells this process's requests by. A reload of the module, an enable or a worker respawn in
// the same process keeps it under any session id of the process, and any other process mints its own.
async function fence($: EngineInterface, isCurrent: () => boolean): Promise<Identity> {
  const [existing, { value: held }] = await Promise.all([
    $.env.get('ANTHROPIC_CUSTOM_HEADERS'),
    $.state.get(IDENTITY_REF),
  ])
  const named = instanceOf(existing)
  const processId = await processIdentity($)
  const stored = processId === undefined ? undefined : await storedIdentity($, processId)
  let own: Identity
  if (held !== undefined && reusable(held, named)) {
    own = held
  } else {
    // The host's state belongs to the session, so after a clear it holds nothing under the new id until the first
    // prompt there, and the store's entry for this process is what still shows the instance was minted here.
    own = stored !== undefined && reusable(stored, named) ? stored : { instance: crypto.randomUUID() }
  }
  const run = fenceWrites.then(() => writeIdentity($, isCurrent, own, held, existing, stored, processId))
  // A fence whose writes reject must not stall the ones after it.
  fenceWrites = run.catch(() => undefined)
  await run
  return own
}

/**
 * Starts the lifecycle: the fence, the registration, the pump. Idempotent per session start. `isCurrent` answers
 * whether the start that resolved these settings still holds the configuration.
 */
export async function startReporting($: EngineInterface, resolved: Settings, isCurrent: () => boolean):
  Promise<void> {
  // The earlier settings hold through every await here. Replaced sooner, they would let a pump register the record of
  // an older id that ensureSession is about to replace.
  const [own, defaultMs, maxMs] = await Promise.all([
    fence($, isCurrent),
    $.env.get('BASH_DEFAULT_TIMEOUT_MS'),
    $.env.get('BASH_MAX_TIMEOUT_MS'),
  ])
  // A later start that landed during the fence owns the identity, the bounds and the session it moves.
  if (!isCurrent()) return
  holdIdentity(own)
  bashBounds = { defaultMs: milliseconds(defaultMs), maxMs: milliseconds(maxMs) }
  // An overtaken call read a session that the host has left, and the module can still hold the record of an
  // earlier one, which the registration below would send under these settings. So the start reads the session
  // again until a call installs or keeps a record. Each overtaken answer takes a move of the host, so this ends.
  let overtaken = await ensureSession($, isCurrent)
  while (overtaken) overtaken = await ensureSession($, isCurrent)
  // A later session start can land during these awaits, and the settings it set or cleared must stand.
  if (!isCurrent()) return
  // One step with no await, so no report goes out under these settings ahead of the registration. Its acknowledgment
  // is what schedules the heartbeat, so the session registers again whatever ended the previous settings, and a
  // registered session's repeat is idempotent on the router.
  const earlier = heldSettings()
  const replaced = earlier !== undefined && (earlier.url !== resolved.url || earlier.key !== resolved.key)
  if (replaced) {
    // A set queued for the earlier router would reach this one ahead of the set its registration reads. Each dropped
    // set stays owed, so the registration's whole sends state the present sets.
    dropFacts()
  }
  // The session route's refusal of the earlier key, the kept read and a read that is out belong to the settings before.
  // A report refused with a 401 clears the settings and keeps the record, so a start behind it, with nothing to
  // compare, reads the session anew too.
  if (replaced || earlier === undefined) resetSession($)
  holdSettings(resolved)
  reregister()
  void pump($)
}

/** Drops the held settings, so the lifecycle reports nothing until a later start resolves them again. */
export function clearSettings(): void {
  settings = undefined
}

export function installReporting(on: On, refused: RefusalHandler, facts: FactOptions, warming: boolean): void {
  onRefused = refused
  cacheWarming = warming
  on('prompt.submit', async ($, e, next) => {
    if (!active()) return next(e)
    // A prompt typed into a session the host left while the prompt's read of the held work was out belongs to that
    // session, which no record stands for, so it counts for none.
    if (await ensureSession($, () => true)) return next(e)
    // The client fired the cron whatever a hook beneath does with the prompt the fire raised.
    if (live() && e.origin.kind === 'scheduled-trigger') fired(await $.clock.now())
    void pump($)
    // A prompt a hook beneath drops never starts a turn, and one whose chain finishes after a clear or a resume
    // replaced the session belongs to the session it was typed into.
    const record = heldRecord()
    const r = await next(e)
    if (r.drop === undefined && live() && heldRecord() === record && isRealPrompt(e.origin)) {
      // The router marks main busy on the prompt itself, so no state report goes with it.
      enqueue({ event: 'activity', agent_id: MAIN, kind: 'prompt' })
      const main = mainAgent()
      main.state = 'busy'
      model.turning.add(MAIN)
      // The person's return ends main's wait on every command its earlier turns started, still running or not, so a
      // long-running one such as a dev server parks main only until then. A prompt typed into the running turn keeps
      // the commands that turn started, since they are seconds old.
      const keep = e.turnId === undefined ? new Set<string>() : model.current
      dropCommands(main, (task) => !keep.has(task.id))
      void pump($)
    }
    if (live() && heldRecord() === record) void readSessionFacts($)
    return r
  }).catch(($, e, next) => next(e))

  // Presence resets the router's idle clock and nothing else. The hook's budget is short, so it only queues.
  on('prompt.edit', async ($, e, next) => {
    if (!live()) return next(e)
    const main = mainAgent()
    // The edit runs beneath while the clock is read. The handler only keeps a rejection from going unhandled meanwhile:
    // the returned promise still carries it, and the presence is queued either way.
    const pending = next(e)
    pending.catch(() => undefined)
    const now = await $.clock.now()
    if (now - main.lastPresence >= PRESENCE_THROTTLE_MS) {
      main.lastPresence = now
      enqueue({ event: 'activity', agent_id: MAIN, kind: 'presence' })
    }
    void pump($)
    return pending
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    if (live()) {
      const agentId = (await attribute($, e.agentId))?.agentId
      if (agentId !== undefined) {
        // Only a loop's own step starts its agent's turn: a fork working for main neither starts nor ends main's.
        if (agentId === (e.agentId === undefined ? MAIN : wireOf(e.agentId))) model.turning.add(agentId)
        busy(agentId)
      }
      void pump($)
    }
    return yield* next(e)
  }).catch(async function* ($, e, next) {
    return yield* next(e)
  })

  on('tool.call', async ($, e, next) => {
    // A call another plugin raised is not the model's work, though what it starts belongs to the session.
    const raised = next.origin.plugin !== 'engine'
    // A call that starts while reporting is off is judged by no list read. One with no agent id is main's own, and one
    // that names an agent counts for none, since main did not start it.
    let counted: Counted | undefined = e.agentId === undefined ? { agentId: MAIN, heldBy: undefined } : undefined
    if (live()) {
      counted = await attribute($, e.agentId)
      if (!raised && counted !== undefined) busy(counted.agentId)
      void pump($)
    }
    // A clear or a resume while the tool runs replaces the session, and the result then belongs to the one that
    // started it, not to the session reporting now.
    const record = heldRecord()
    const r = await next(e)
    if (live() && heldRecord() === record && r.deny === undefined && counted !== undefined) {
      await toolRan($, counted.agentId, e, r.result, counted.heldBy, record)
      void pump($)
    }
    return r
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const record = heldRecord()
    const r = await next(e)
    // Read through `field`, since a typed read throws on a result that is null or undefined, behind a spawn that ran.
    const agentId = field(r, 'agentId')
    if (live() && heldRecord() === record && typeof agentId === 'string') {
      const parent = holder(e.parentAgentId) ?? MAIN
      // A workflow's agent is a loop the client's list never names, so it works for its parent.
      if (e.workflow !== undefined) {
        model.unlisted.set(agentId, parent)
      } else if (!model.displaced.has(agentId)) {
        // A client id that lost its address in this load gets its spawn answer behind its run's end. The address
        // belongs to the run that took it, so the late answer gives nothing and starts no run.
        const address = field(r, 'teammateId')
        if (typeof address === 'string') {
          giveAddress(address, agentId, parent, ++model.order)
          model.spawnedHolders.add(agentId)
        }
        const wire = wireOf(agentId)
        spawned(agentId, wire, parent)
        if (record !== undefined) {
          // Claude Code picks a teammate's name, and the spawn's answer carries it ahead of the address's last `@`. The
          // three facts that the set reads go on alone, so the mod copies no other member of the call, its prompt among
          // them.
          const at = typeof address === 'string' ? address.lastIndexOf('@') : -1
          agentSpawned(wire, {
            description: e.description,
            name: at > 0 ? String(address).slice(0, at) : e.name,
            subagentType: e.subagentType,
          })
          // An agent whose start is on its way gets its set at the start's acknowledgment. One whose own step reached
          // the mod ahead of this answer, and which the router acknowledged since, gets the spawn's set as a change.
          sendAgentFacts(record, wire, false)
        }
      }
      void pump($)
    }
    return r
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (live()) {
      if (e.agentId === undefined) {
        model.turning.delete(MAIN)
        model.current.clear()
        rest(mainAgent())
        mainTurnEnded()
        void readSessionFacts($)
      } else {
        await turnEnded($, e.agentId)
      }
      void pump($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The client's task registry rides every stop event, of main and of each subagent, so a command's end is read
  // there and never from the text of the notification that reported it.
  on('classic.Stop', async ($, e, next) => {
    tasksStopped($, e.background_tasks)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.SubagentStop', async ($, e, next) => {
    tasksStopped($, e.background_tasks)
    return next(e)
  }).catch(($, e, next) => next(e))

  installFacts(on, facts)

  // The end goes out past a request in flight: every session.end hook shares one short budget, and the lease
  // covers whatever this one request does not reach.
  on('session.end', async ($, e, next) => {
    // No tick follows the end: the conversation that resumes or replaces this one registers at its first prompt or
    // start, and that registration's acknowledgment schedules the timer again.
    timer?.cancel()
    // A /clear starts the next conversation with no start, so the ended one's line would stand above its prompt.
    leaveSession($)
    const held = reporting()
    // The record stops also where no settings stand, as behind a report refused with a 401, so a start under the same
    // id revives it and follows the session again.
    stopRecord()
    if (held !== undefined) {
      const { config, record } = held
      emptyQueue()
      const body = buildBody(record, { event: 'session_end' }, await $.clock.now())
      void post($, config, body).catch(() => undefined)
    }
    return next(e)
  }).catch(($, e, next) => next(e))
}
