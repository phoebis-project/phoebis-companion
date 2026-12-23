import type {
  AgentInfo,
  AgentSpawnInput,
  EngineInterface,
  Frozen,
  ToolCallInput,
} from 'claude-code'
import type { SavedAgent, SavedModel, SavedTask } from '../types'
import { agentJoined, agentLeft, agentListed, agentSpawned } from './facts'
import {
  announce,
  enqueue,
  field,
  forgetAnnounced,
  heldRecord,
  holdsRun,
  MAIN,
  queuedRelease,
  queueState,
  releaseQueued,
  restoreRouterReleased,
  sendAgentFacts,
  takeRouterRelease,
} from './queue'
import type { SessionRecord } from './queue'
import {
  commandDeadline,
  earliest,
  nextFireAt,
  parkOf,
  samePark,
} from './rules'
import type { AgentRecord, Cron, Park } from './rules'
import { answerWithin, guarded } from './settings'

// The tracked work: the agents with what each one waits on, the crons and the teammates' addresses. Each write to them
// is made here. A change queues its reports through queue.ts in the same step, because the next decision reads what the
// queue and the session record then hold. The module sends nothing, so its caller starts the pump. `mainAgent` and
// `subagents` hand out records of the model, which a caller reads and compares and does not write.

// A read of the client's agent list, or of the session id at a heartbeat, with no answer by then counts as a failed
// read, as one the host refuses does. With the request's ten seconds ahead of it, a registration's answer is handled
// inside fifteen seconds of a lease of 90, and a tick queues its heartbeat ten seconds late at most, behind the session
// id's read and the agent list's.
const READ_LIMIT_MS = 5000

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
export type Listed = { rows: AgentInfo[]; asked: AgentRecord[]; order: number }

const ENDED = new Set(['completed', 'failed', 'killed'])
const LIVE = new Set(['idle', 'pending', 'running', 'waiting'])
const WAKEUP = 'wakeup:'
// The statuses under which the client's task registry still runs a task.
const LIVE_TASK = new Set(['pending', 'running'])
// A trigger reaches the mod a moment after the client fired, and the mod's reading of a cron's creation trails the
// client's by as much, so a fire due this soon counts as the one that happened.
const TRIGGER_DELAY_MS = 5000

let bashBounds: { defaultMs?: number; maxMs?: number } = {}
const model: Model = freshModel()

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

export function mainAgent(): AgentRecord {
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

function milliseconds(text: string | undefined): number | undefined {
  const value = text === undefined ? Number.NaN : Number.parseInt(text, 10)
  // The client ignores a value that is not a positive number, so the deadline does as well.
  return Number.isFinite(value) && value > 0 ? value : undefined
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

export function busy(agentId: string): void {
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

export function holdsAgent(agent: string): boolean {
  return model.agents.has(agent)
}

export function subagents(): AgentRecord[] {
  return [...model.agents.values()].filter((agent) => agent.id !== MAIN)
}

export function mainBusy(): boolean {
  return model.agents.get(MAIN)?.state === 'busy'
}

export function mainTurning(): boolean {
  return model.turning.has(MAIN)
}

export function resetModel(): void {
  Object.assign(model, freshModel())
}

export function holdBashBounds(defaultMs: string | undefined, maxMs: string | undefined): void {
  bashBounds = { defaultMs: milliseconds(defaultMs), maxMs: milliseconds(maxMs) }
}

export function presenceDue(main: AgentRecord, now: number): boolean {
  const due = now - main.lastPresence >= PRESENCE_THROTTLE_MS
  if (due) main.lastPresence = now
  return due
}

export function mainTurnOver(): void {
  model.turning.delete(MAIN)
  model.current.clear()
  rest(mainAgent())
}

// Only a loop's own step starts its agent's turn: a fork working for main neither starts nor ends main's.
export function turnStepped(agentId: string, clientId: string | undefined): void {
  if (agentId === (clientId === undefined ? MAIN : wireOf(clientId))) model.turning.add(agentId)
  busy(agentId)
}

export function promptStarted(inTurn: boolean): void {
  const main = mainAgent()
  main.state = 'busy'
  model.turning.add(MAIN)
  // The person's return ends main's wait on every command its earlier turns started, still running or not, so a
  // long-running one such as a dev server parks main only until then. A prompt typed into the running turn keeps
  // the commands that turn started, since they are seconds old.
  const keep = inTurn ? model.current : new Set<string>()
  dropCommands(main, (task) => !keep.has(task.id))
}

export function spawnAnswered(record: SessionRecord | undefined, e: Frozen<AgentSpawnInput>, result: unknown,
  agentId: string): void {
  const parent = holder(e.parentAgentId) ?? MAIN
  // A workflow's agent is a loop the client's list never names, so it works for its parent.
  if (e.workflow !== undefined) {
    model.unlisted.set(agentId, parent)
  } else if (!model.displaced.has(agentId)) {
    // A client id that lost its address in this load gets its spawn answer behind its run's end. The address
    // belongs to the run that took it, so the late answer gives nothing and starts no run.
    const address = field(result, 'teammateId')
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
export type Counted = { agentId: string; heldBy: string | undefined }

// Judges a loop the mod meets first. An agent the client lists is adopted, and a loop it never names (a workflow's
// agent, one of the engine's forks) counts for main and never becomes a router agent, so no tick releases it.
export async function attribute($: EngineInterface, agentId: string | undefined): Promise<Counted | undefined> {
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
export function commandsListed(listed: readonly unknown[]): void {
  const running = new Set<string>()
  for (const entry of listed) {
    const id = field(entry, 'id')
    const status = field(entry, 'status')
    if (typeof id === 'string' && typeof status === 'string' && LIVE_TASK.has(status)) running.add(id)
  }
  for (const owner of [...model.agents.values()]) dropCommands(owner, (task) => !running.has(task.id))
}

export function fired(now: number): void {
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
export async function toolRan($: EngineInterface, agentId: string, e: Frozen<ToolCallInput>, result: unknown,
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

export async function turnEnded($: EngineInterface, clientId: string): Promise<void> {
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

export async function reconcile($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  // The list describes the agents the mod held when it asked: one spawned or resumed while the answer was out is
  // not in it, and a session replaced meanwhile is not the one it describes.
  const record = heldRecord()
  const candidates = subagents()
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

export type AnsweredAgent = { agent_id: string; state: unknown; request_generation?: number; park?: Park }

// The registration's answer names every agent the router holds. Each side learns what the other lacks: an agent
// only the router holds is rebuilt from the client's list or released, a state or a park the router holds wrongly
// is sent again, and an agent only the mod holds is announced with its state.
export function reconcileAck(entries: AnsweredAgent[], listed: Listed | undefined): void {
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

export function limitedRead<T>($: EngineInterface, call: () => Promise<T>): Promise<T | undefined> {
  return guarded(async () => await answerWithin($, READ_LIMIT_MS, call(), () => undefined))
}

export async function agentList($: EngineInterface): Promise<{ order: number; rows: AgentInfo[] | undefined }> {
  const order = ++model.order
  return { order, rows: await limitedRead($, () => $.agent.list()) }
}

// The tracked work as the host holds it: a reload of the module in the same session reads it back before the
// registration's answer is reconciled, so the park the router holds is not overwritten with a fresh busy main.
export function snapshotModel(record: SessionRecord): SavedModel {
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

export function restoreModel(saved: SavedModel): void {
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
