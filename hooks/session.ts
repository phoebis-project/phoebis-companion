import type { EngineInterface } from 'claude-code'
import type { SavedCursor } from '../types'
import { actionLine, readOf } from './session-rules'
import { answerWithin, bearer, parsed, say } from './settings'
import type { Settings } from './settings'

// The read of the session route: the session it follows, the cursor and what the last read answered. Each read is the
// answer to an acknowledgment that the reporting hands in, so the module runs no timer. It queues no report and makes
// no state call: the reporting saves the cursor beside its own values, so each state call has one owner.

const SESSION_PATH = '/v0/companion/session'
// The wait of the allowance route's GET: a router that accepts the connection and never answers would otherwise keep
// the read out for good, and the session would read no more.
const WAIT_MS = 3_000
// The pace of a heartbeat's read, which keeps the route at about one read a minute in a turn and six an hour at rest.
const BUSY_READ_MS = 60_000
const REST_READ_MS = 600_000

const NOT_PERMITTED = 'the router key may not read the session route (companion_not_permitted), so the mod draws no ' +
  'session line and writes no session event line'
const NO_SEQUENCE = 'the router\'s acknowledgment carries no action sequence, so the mod reads no session route: it ' +
  'draws no session line and writes no session event line'

type Following = {
  sessionId: string
  /** The `seq` of the newest action that the mod took. Undefined until an acknowledgment carries a sequence. */
  cursor: number | undefined
  /** The `action_sequence` of the last good read. */
  readSequence: number | undefined
  /** The client's clock at the last good read. */
  readAt: number
  reading: boolean
  /** A read fell due while one was out. */
  again: boolean
  /** The last good read held a pin. */
  pinned: boolean
  /** The main agent's turn ended, and no read has started at a rest report since. */
  turnEnded: boolean
  /**
   * The main agent took a prompt or ended a turn. The router holds it busy from the registration, so until then the
   * session counts as idle for the reads at a heartbeat.
   */
  started: boolean
  /** The debug line of a router without the action sequence is written. */
  told: boolean
  /** The router refused the key for the route. */
  withheld: boolean
}

export type Acknowledged = {
  /** The acknowledgment's `action_sequence`, undefined where it carries none. */
  actionSequence: number | undefined
  /** The main agent is busy. */
  busy: boolean
  now: number
  report: 'heartbeat' | 'other' | 'prompt' | 'rest'
}

let needs = { events: false, line: false }
let following: Following | undefined

/** Takes the two options of the session line, which hold for the activation. */
export function installSession(wanted: { events: boolean; line: boolean }): void {
  needs = wanted
}

/** Follows the session of a record that the reporting installed, with the cursor that the host held for it. */
export function followSession(sessionId: string, cursor: number | undefined): void {
  following = {
    sessionId,
    cursor,
    readSequence: undefined,
    readAt: 0,
    reading: false,
    again: false,
    pinned: false,
    turnEnded: false,
    started: false,
    told: false,
    withheld: false,
  }
}

/** The cursor to save under the session, undefined while the module holds none for it. */
export function savedCursor(sessionId: string): SavedCursor | undefined {
  const own = following
  if (own === undefined || own.sessionId !== sessionId || own.cursor === undefined) return undefined
  return { id: sessionId, seq: own.cursor }
}

/** Marks the end of the main agent's turn, so the acknowledgment of its rest report reads the route. */
export function mainTurnEnded(): void {
  if (following !== undefined) following.turnEnded = true
}

/**
 * Takes an acknowledgment of the followed session and starts a read where one is due. `persist` saves the cursor,
 * and the module calls it where the cursor moved.
 */
export function sessionAcknowledged($: EngineInterface, config: Settings, ack: Acknowledged,
  persist: () => void): void {
  const own = following
  if (own === undefined || own.withheld) return
  if (!(needs.events || needs.line)) {
    // The cursor follows the router while no read runs, so a later load that turns the event lines on writes no line
    // for an action of this span.
    if (ack.actionSequence !== undefined && ack.actionSequence !== own.cursor) {
      own.cursor = ack.actionSequence
      persist()
    }
    return
  }
  if (ack.actionSequence === undefined) {
    if (own.told) return
    own.told = true
    say($, NO_SEQUENCE, { to: 'debug' })
    return
  }
  // A client process that holds no cursor writes no line for an action that an earlier process could have shown.
  if (own.cursor === undefined) {
    own.cursor = ack.actionSequence
    persist()
  }
  if (ack.report === 'prompt' || ack.report === 'rest') own.started = true
  // A session that waits for its first prompt would otherwise read at each heartbeat, since the route answers no pin
  // before the first request.
  const busy = ack.busy && own.started
  const heartbeat = needs.line && ack.report === 'heartbeat'
  const moved = ack.actionSequence !== own.readSequence
  const turnEnd = needs.line && ack.report === 'rest' && own.turnEnded
  const paced = heartbeat && ack.now - own.readAt >= (busy ? BUSY_READ_MS : REST_READ_MS)
  // The registration's read answers no pin for a session that sent no request yet, and a first placement records no
  // action, so the row of a first request would otherwise wait for the busy pace.
  const unpinned = heartbeat && busy && !own.pinned
  if (!moved && !turnEnd && !paced && !unpinned) return
  if (ack.report === 'rest') own.turnEnded = false
  // Answers that land in no stated order could set the cursor back, so one read is out at a time, and the one that is
  // out reads once more behind it. A rest report's acknowledgment can land while the read before it is out, and the
  // line would otherwise show the turn's middle until the next paced read.
  if (own.reading) {
    own.again = true
    return
  }
  void read($, config, own, persist)
}

async function read($: EngineInterface, config: Settings, own: Following, persist: () => void): Promise<void> {
  own.reading = true
  try {
    const url = `${config.url}${SESSION_PATH}?session_id=${encodeURIComponent(own.sessionId)}&after=${own.cursor}`
    const response = await answerWithin($, WAIT_MS, $.http.fetch(url, { headers: bearer(config.key) }),
      () => undefined)
    if (response === undefined) return
    // A /clear or a /resume moves the host with no start, and a session that ended and was revived under its id is
    // followed anew with the saved cursor, so an answer for a session that the host or the module left would write its
    // lines into another conversation's transcript or beside the next read's. Another plugin's hook can hold the id
    // call, which would keep the read out for good, so these reads take the fetch's bound.
    const behind = await answerWithin($, WAIT_MS, Promise.all([$.session.id(), $.clock.now()]), () => undefined)
    if (behind === undefined) return
    const [here, landed] = behind
    if (following !== own || here !== own.sessionId) return
    if (response.status === 403 && parsed(response.text).code === 'companion_not_permitted') {
      // Each further read would write one more refused request into the router's log.
      own.withheld = true
      say($, NOT_PERMITTED, { to: 'debug' })
      return
    }
    const body = readOf(response.text)
    if (body === undefined) return
    own.readSequence = body.action_sequence
    own.readAt = landed
    own.pinned = typeof body.pin === 'object' && body.pin !== null
    // A clock time takes its day from the route's `now`, so each view of one read names the same day.
    const now = Date.parse(body.now)
    // The route answers the actions oldest first.
    for (const action of body.actions) {
      own.cursor = action.seq
      const text = needs.events ? actionLine(action, now) : undefined
      if (text === undefined) continue
      try {
        say($, text)
      } catch {
        // A host that refuses the log call costs this one line, and the rest of the batch and the save go on.
      }
    }
    if (body.actions.length > 0) persist()
  } catch {
    // The client refuses a plugin's fetch inside the process when its policy check failed, and a host call can throw.
    // Such a read changes nothing, so the next acknowledgment that is due reads again.
  } finally {
    own.reading = false
    if (own.again && !own.withheld && following === own) {
      own.again = false
      void read($, config, own, persist)
    }
  }
}
