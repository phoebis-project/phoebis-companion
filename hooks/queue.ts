import type { Identity } from '../types'
import { agentReport } from './facts'
import {
  agentOf,
  collapse,
  isFacts,
  isRelease,
  isRun,
  nextSequence,
  restore,
  sameAgent,
} from './rules'
import type { AgentRecord, Body, Park, Report, SessionEnd } from './rules'
import type { Settings } from './settings'

// What waits for the router and what it is sent under: the queued reports and the one that is out, the settings, the
// instance and the session record. Each write to them is made here. The module sends nothing and makes no call on `$`,
// so whoever queues a report starts the pump. `reporting` and `heldRecord` hand out the record itself, which a caller
// reads and compares and does not write.

export const MAIN = 'main'

export type SessionRecord = {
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

type Queue = {
  reports: Report[]
  inFlight?: { report: Report }
}

// Minted or re-adopted at session start, before the settings are in place, so every report names it.
let identity: Identity | undefined
let settings: Settings | undefined
let session: SessionRecord | undefined
const queue: Queue = { reports: [] }

// A start or a state of the agent's still queued carries a run the router takes after any answer that named the
// agent released, so that answer no longer says the router ended what the mod holds.
export function holdsRun(agent: string): boolean {
  return queue.reports.some((queued) => isRun(queued, agent))
}

export function releaseQueued(agent: string): boolean {
  return queuedRelease(agent) !== undefined
}

export function queued(): readonly Report[] {
  return queue.reports
}

export function queuedRelease(agent: string): Report | undefined {
  return queue.reports.find((queued) => isRelease(queued, agent))
}

export function enqueue(report: Report): void {
  queue.reports = collapse(queue.reports, report)
}

export function requeue(report: Report): void {
  queue.reports = restore(queue.reports, report)
}

export function requeueBehindStart(report: Report, agent: string): void {
  queue.reports = ahead(restore(queue.reports, report), agent)
}

export function restart(report: Report): void {
  queue.reports = collapse([], report)
}

export function insert(at: number, report: Report): void {
  queue.reports.splice(at, 0, report)
}

export function take(at: number): Report {
  const [report] = queue.reports.splice(at, 1) as [Report]
  return report
}

export function fly(report: Report): void {
  queue.inFlight = { report }
}

export function landed(): void {
  queue.inFlight = undefined
}

export function dropAgentFacts(agent: string): void {
  queue.reports = queue.reports.filter((queued) => !sameAgent(queued, 'agent_facts', agent))
}

export function dropFacts(): void {
  queue.reports = queue.reports.filter((queued) => !isFacts(queued))
}

export function heldIdentity(): Identity | undefined {
  return identity
}

export function holdIdentity(own: Identity): void {
  identity = own
}

export function heldSettings(): Settings | undefined {
  return settings
}

export function holdSettings(resolved: Settings): void {
  settings = resolved
}

export function heldRecord(): SessionRecord | undefined {
  return session
}

// The caller opens a record only behind a start that held an instance, and nothing takes the instance back.
export function openRecord(id: string): void {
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

export function stopRecord(): void {
  if (session !== undefined) session.stopped = true
}

export function leaseRenewed(at: number, wait: number): void {
  if (session === undefined) return
  session.heartbeatAt = at
  session.heartbeatWait = wait
}

export function setGeneration(agent: string, generation: number): void {
  session?.generations.set(agent, generation)
}

export function markAnnounced(agent: string): void {
  session?.announced.add(agent)
}

export function forgetAnnounced(agent: string): void {
  session?.announced.delete(agent)
}

export function markRouterReleased(agent: string): void {
  session?.routerReleased.add(agent)
}

export function takeRouterRelease(agent: string): boolean {
  return session?.routerReleased.delete(agent) === true
}

export function restoreRouterReleased(agents: readonly string[]): void {
  if (session !== undefined) session.routerReleased = new Set(agents)
}

export function conflictTold(): void {
  if (session !== undefined) session.conflicted = true
}

export function conflictOver(): void {
  if (session !== undefined) session.conflicted = undefined
}

export function buildBody(session: SessionRecord, report: Report | SessionEnd, nowMs: number): Body {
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

export function active(): boolean {
  return settings !== undefined
}

// The pair itself, so a caller sends with the values this checked rather than reading the module's variables again.
export function reporting(): { config: Settings; record: SessionRecord } | undefined {
  if (settings === undefined || session === undefined || session.stopped) return undefined
  return { config: settings, record: session }
}

// Whether the mod still reports under the record that a hook took ahead of its call.
export function reportsUnder(record: SessionRecord | undefined): record is SessionRecord {
  return record !== undefined && reporting()?.record === record
}

export function sameReporting(still: ReturnType<typeof reporting>, record: SessionRecord, config: Settings): boolean {
  return still?.record === record && still.config.url === config.url && still.config.key === config.key
}

export function live(): boolean {
  return reporting() !== undefined
}

export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}

// The router must know an agent before any report names it. One announced or on its way is not announced again,
// since a second start answers agent_exists and costs a registration.
export function announce(agentId: string): void {
  if (agentId === MAIN || session === undefined || session.announced.has(agentId)) return
  const flying = queue.inFlight?.report
  // A start in flight announces the run a queued release ends, so the next run needs a start of its own.
  const releasing = releaseQueued(agentId)
  if (flying !== undefined && sameAgent(flying, 'agent_start', agentId) && !releasing) return
  enqueue({ event: 'agent_start', agent_id: agentId })
  session.routerReleased.delete(agentId)
}

export function queueState(agentId: string, state: AgentRecord['state'], park: Park | undefined): void {
  if (!live()) return
  announce(agentId)
  const body: Extract<Report, { event: 'state' }> = { event: 'state', agent_id: agentId, ...park, state }
  enqueue(body)
}

export function ready(): { config: Settings; record: SessionRecord } | undefined {
  return queue.inFlight === undefined && queue.reports.length > 0 ? reporting() : undefined
}

/** Drops every queued report, as a refused key leaves nothing to send. */
export function emptyQueue(): void {
  queue.reports = []
}

// Queues the agent's set where the facts module hands one back. Only an agent the router acknowledged gets one, since
// the router answers facts ahead of a start as it answers any report of an agent it does not hold. The record's own
// `announced` says whether the router acknowledged the agent, and main reports no set.
export function sendAgentFacts(record: SessionRecord, id: string, whole: boolean): void {
  if (id === MAIN || !record.announced.has(id)) return
  const report = agentReport(id, whole)
  if (report !== undefined) enqueue(report)
}

// The router must know an agent before its first queued report, so the announcement goes right before that one.
function ahead(reports: Report[], agent: string): Report[] {
  const rest = reports.filter((queued) => !sameAgent(queued, 'agent_start', agent))
  const start: Report = { event: 'agent_start', agent_id: agent }
  const at = rest.findIndex((queued) => agentOf(queued) === agent)
  return at < 0 ? [...rest, start] : [...rest.slice(0, at), start, ...rest.slice(at)]
}

/** Drops the held settings, so the lifecycle reports nothing until a later start resolves them again. */
export function clearSettings(): void {
  settings = undefined
}
