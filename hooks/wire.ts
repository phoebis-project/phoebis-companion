import type { EngineInterface, HttpResponse, Timer } from 'claude-code'
import {
  agentList,
  holdsAgent,
  limitedRead,
  mainBusy,
  mainTurning,
  reconcile,
  reconcileAck,
  subagents,
} from './agents'
import type { AnsweredAgent, Listed } from './agents'
import {
  agentRefused,
  closingReport,
  readSession,
  registrationAcknowledged,
  reportedKinds,
  sessionReport,
  settled,
} from './facts'
import {
  active,
  buildBody,
  clearSettings,
  conflictOver,
  conflictTold,
  dropAgentFacts,
  emptyQueue,
  enqueue,
  field,
  fly,
  forgetAnnounced,
  heldRecord,
  holdsRun,
  insert,
  landed,
  leaseRenewed,
  live,
  MAIN,
  markAnnounced,
  markRouterReleased,
  queued,
  ready,
  releaseQueued,
  reporting,
  requeue,
  requeueBehindStart,
  restart,
  sameReporting,
  sendAgentFacts,
  setGeneration,
  take,
  takeRouterRelease,
} from './queue'
import type { SessionRecord } from './queue'
import {
  agentOf,
  heartbeatInterval,
  isFacts,
  isParkKind,
  isRelease,
} from './rules'
import type { Body, Park, Report } from './rules'
import { persistModel } from './saved'
import { reportFailed, sessionAcknowledged } from './session'
import type { Acknowledged } from './session'
import {
  answerWithin,
  bearer,
  errorText,
  noAnswerWithin,
  parsed,
  redactSecrets,
  say,
} from './settings'
import type { Settings } from './settings'

// The way to the router and back: the pump, which sends one report at a time, the router's answers, the backoffs, the
// heartbeat and the reads of the session's facts. The queue, the session record and the tracked work change through the
// functions of queue.ts and agents.ts alone.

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
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
// A request with no answer by then counts as a failed send. Ten seconds leave five tries of a heartbeat inside one
// lease of 90 seconds, four behind a tick whose two reads take their five seconds each, and a shorter limit would send
// a report twice that was only slow.
const REQUEST_LIMIT_MS = 10000

type Backoff = { attempt: number; retryAt?: number }

// The code of the registration's last refusal, while nothing else has been answered since.
let startRefusal: unknown
const lifecycleTrack: Backoff = { attempt: 0 }
// A facts report that failed waits under a backoff of its own, so the lifecycle's reports go on meanwhile.
const factsTrack: Backoff = { attempt: 0 }
// The agents whose start the router refused for its agent limit, each with its own retry time and attempt count:
// their reports wait in order while the heartbeats and the other agents' reports go on.
let deferredTracks = new Map<string, Backoff>()
let timer: Timer | undefined
export type RefusalHandler = (under: Settings) => void

// The start hook holds the settings the allowance tool reads under, so it decides what a refusal does to them.
let onRefused: RefusalHandler = () => undefined

// The Cache warming option, which each registration carries. Nothing else in the mod reads it: the router decides
// what it warms.
let cacheWarming = true
// The reports already sent again under a generation the router named, so a second refusal drops them.
const resent = new WeakSet<Report>()
// The agents' sets sent once. A set that failed as an ordinary one stands at the queue's head, where its agent's
// release can queue right behind it, so it counts as tried as a closing set does.
const agentFactsTried = new WeakSet<Report>()

function backoff(attempt: number): number {
  return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] as number
}

function startReport(previousInstance?: string): Report {
  const start: Report = { event: 'session_start', reported_facts: reportedKinds(), cache_warming: cacheWarming }
  return previousInstance === undefined ? start : { ...start, previous_instance_id: previousInstance }
}

export function installWire(refused: RefusalHandler, warming: boolean): void {
  onRefused = refused
  cacheWarming = warming
}

export function registerAnew(): void {
  restart(startReport())
  deferredTracks = new Map()
}

export function stopHeartbeat(): void {
  timer?.cancel()
}

export function reregister(): void {
  if (!queued().some((report) => report.event === 'session_start')) {
    enqueue(startReport())
  }
}

export function post($: EngineInterface, config: Settings, body: Body): Promise<HttpResponse> {
  return $.http.fetch(config.url + EVENTS_PATH, {
    method: 'POST',
    headers: { ...bearer(config.key), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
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

export async function pump($: EngineInterface): Promise<void> {
  try {
    await persistModel($, () => void pump($))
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
        const asked = subagents()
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

// One read of the session's set. No hook awaits it.
export async function readSessionFacts($: EngineInterface): Promise<void> {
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

// `record` is the record that queue.ts holds, since the pump calls this in the step of its `sameReporting` check and
// no wait follows here. `acknowledged` and `refusedReport` rest on that: they read `record` and write through the
// functions of queue.ts, which change the held record.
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
      busy: mainBusy(),
      now,
      report: acknowledgedKind(report),
      turning: mainTurning(),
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
  // The router never takes a report that it refused with a code, and behind a report of another kind the next report
  // of a session at work registers it again, so the mod drops both rather than retrying. Behind a dropped registration
  // that next report would meet `unknown_instance` and register again at once, round after round, so a registration
  // goes back under the backoff.
  const again = report.event === 'session_start'
  if (again) retryLater($, report, now, 'refused')
  else reportFailed($, 'refused')
  // The router keeps no trace of the report, which leaves this line as the one sign of a body the mod built wrong.
  const { code } = refusal
  const named = code !== undefined && CODE.test(code) ? `with code ${code}` : 'with no code'
  say($, `the router answered status ${response.status} ${named} to the ${report.event} report, so the mod ` +
    (again ? 'sends it again under its backoff' : 'drops it'), { to: 'debug' })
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
      if (id !== MAIN && holdsAgent(id) && !holdsRun(id)) markRouterReleased(id)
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
    const at = queued().findIndex((other) => isRelease(other, report.agent_id))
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
