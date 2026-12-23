import type { EngineInterface, Timer } from 'claude-code'
import type { SavedCursor } from '../types'
import { actionLine, factsOf, readOf } from './session-rules'
import type { Mark, SessionFacts } from './session-rules'
import { answerWithin, bearer, notPermitted, say } from './settings'
import type { Settings } from './settings'

// The read of the session route and the view of the session line: the session it follows, the cursor and what the last
// read answered. A read starts at an acknowledgment that the reporting hands in or at the open of the dialog, so the
// module runs no timer for a read. It queues no report and makes no state call: the reporting saves the cursor beside
// its own values, so each state call has one owner.

const SESSION_PATH = '/v0/companion/session'
// The bound of a read: a router that accepts the connection and never answers would otherwise keep the read out for
// good, and the session would read no more.
const WAIT_MS = 3_000
// The pace of a heartbeat's read, which keeps the route at about one read a minute in a turn and six an hour at rest.
const BUSY_READ_MS = 60_000
const REST_READ_MS = 600_000
// The line counts in whole minutes, so a redraw every 30 seconds keeps it at most half a minute behind the clock.
const TICK_MS = 30_000
// The open of the dialog reads the route only behind an older read, so a run of presses on the chips sends one read.
const OPEN_READ_MS = 10_000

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
  /** The main agent's turn ended, and no read has started at a rest report since. */
  turnEnded: boolean
  /**
   * An acknowledgment found the main agent's own turn running, the router acknowledged a rest report of the main agent,
   * or the main agent ended a turn. The router holds it busy from the registration, so until then the session counts as
   * idle for the reads at a heartbeat.
   */
  started: boolean
  /** The debug line of a router without the action sequence is written. */
  told: boolean
  /** The router refused the key for the route. */
  withheld: boolean
  /**
   * The facts of the last good read with a pin, the route's instant of that read and the route's clock less the
   * client's at its landing.
   */
  kept: { facts: SessionFacts; at: number; offset: number } | undefined
  /** Why the last report failed, until an acknowledgment. */
  reportMark: Mark | undefined
  /** Why the last read failed, until a good read. */
  readMark: Mark | undefined
  /**
   * The settings and the save of the last acknowledgment that carried a sequence, which the open of the dialog reads
   * under. Undefined behind a refused report until the next acknowledgment, so a press sends no read to a router that
   * refuses the reports of the session.
   */
  link: { config: Settings; persist: () => void } | undefined
}

/** What the session line draws: the kept facts with their instant and offset, and the companion mark. */
export type SessionView = { facts: SessionFacts; at: number; offset: number; mark: Mark | undefined }

export type Acknowledged = {
  /** The acknowledgment's `action_sequence`, undefined where it carries none. */
  actionSequence: number | undefined
  /** The main agent is busy. */
  busy: boolean
  now: number
  report: 'heartbeat' | 'other' | 'rest'
  /**
   * The main agent's own turn runs, which a prompt or a step of its own starts. The registration and a fork's work
   * leave it false, though either leaves the main agent busy.
   */
  turning: boolean
}

let needs = { events: false, line: false }
let following: Following | undefined
let timer: Timer | undefined

// The loader refuses a module that passes `$` to a kept callback or to a nested function, so the redraw and its timer
// stand at the top level.
export function redraw($: EngineInterface): void {
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // A session that draws no band, such as one of `claude -p`, may refuse the call, and a throw would end the round
    // of the report pump that the call runs in.
  }
}

/** Draws the line again, with the countdown's timer running while a view stands. */
function changed($: EngineInterface): void {
  if (!needs.line) return
  if (sessionView() === undefined) {
    timer?.cancel()
    timer = undefined
  } else {
    timer ??= $.clock.every(TICK_MS, () => redraw($))
  }
  redraw($)
}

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
    turnEnded: false,
    started: false,
    told: false,
    withheld: false,
    kept: undefined,
    reportMark: undefined,
    readMark: undefined,
    link: undefined,
  }
}

/**
 * Replaces the followed session with a fresh record of the same id and cursor. A read that is out then answers for a
 * record that the module no longer follows, so nothing of the router before the reset reaches the line.
 */
export function resetSession($: EngineInterface): void {
  const own = following
  if (own === undefined) return
  followSession(own.sessionId, own.cursor)
  changed($)
}

/** Drops the followed session, so the line of an ended conversation leaves the band. */
export function leaveSession($: EngineInterface): void {
  following = undefined
  changed($)
}

/** Raises the companion mark for a report that failed, until the next acknowledgment. */
export function reportFailed($: EngineInterface, mark: Mark): void {
  const own = following
  if (own === undefined || own.reportMark === mark) return
  own.reportMark = mark
  if (mark === 'refused') own.link = undefined
  changed($)
}

/**
 * The view of the line, or undefined where no session is followed, where the router refused the key for the route or
 * where no read with a pin is kept.
 */
export function sessionView(): SessionView | undefined {
  const own = following
  if (own === undefined || own.withheld || own.kept === undefined) return undefined
  const { reportMark, readMark } = own
  const mark = reportMark === 'refused' || readMark === 'refused' ? 'refused' : reportMark ?? readMark
  return { ...own.kept, mark }
}

function readFailed($: EngineInterface, own: Following, mark: Mark): void {
  if (following !== own || own.readMark === mark) return
  own.readMark = mark
  changed($)
}

/** The cursor to save under the session, undefined while the module holds none for it. */
export function savedCursor(sessionId: string): SavedCursor | undefined {
  const own = following
  if (own === undefined || own.sessionId !== sessionId || own.cursor === undefined) return undefined
  return { id: sessionId, seq: own.cursor }
}

/**
 * Marks the end of the main agent's turn, so the acknowledgment of its rest report reads the route. The session counts
 * as started from here, since a fork's step can take that rest report out of the queue before it goes out.
 */
export function mainTurnEnded(): void {
  if (following === undefined) return
  following.turnEnded = true
  following.started = true
}

/**
 * Takes an acknowledgment of the followed session and starts a read where one is due. `persist` saves the cursor,
 * and the module calls it where the cursor moved.
 */
export function sessionAcknowledged($: EngineInterface, config: Settings, ack: Acknowledged,
  persist: () => void): void {
  const own = following
  if (own === undefined) return
  if (own.reportMark !== undefined) {
    own.reportMark = undefined
    changed($)
  }
  if (own.withheld) return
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
    // A router rolled back during the session answers no sequence and serves no session route, and the kept read would
    // count down figures that it no longer answers.
    own.link = undefined
    if (own.kept !== undefined) {
      own.kept = undefined
      changed($)
    }
    if (own.told) return
    own.told = true
    say($, NO_SEQUENCE, { to: 'debug' })
    return
  }
  own.link = { config, persist }
  // A client process that holds no cursor writes no line for an action that an earlier process could have shown.
  if (own.cursor === undefined) {
    own.cursor = ack.actionSequence
    persist()
  }
  if (ack.turning || ack.report === 'rest') own.started = true
  // A session that waits for its first prompt would otherwise read at each heartbeat, since the route answers no pin
  // before the first request.
  const busy = ack.busy && own.started
  const heartbeat = needs.line && ack.report === 'heartbeat'
  const moved = ack.actionSequence !== own.readSequence
  const turnEnd = needs.line && ack.report === 'rest' && own.turnEnded
  const paced = heartbeat && ack.now - own.readAt >= (busy ? BUSY_READ_MS : REST_READ_MS)
  // The registration's read answers no pin for a session that sent no request yet, and a first placement records no
  // action, so the row of a first request would otherwise wait for the busy pace.
  const unpinned = heartbeat && busy && own.kept === undefined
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

/** Starts a read where the last good one is more than 10 seconds back. */
export function refreshSession($: EngineInterface, now: number): void {
  const own = following
  const link = own?.link
  if (own === undefined || link === undefined || own.reading || now - own.readAt <= OPEN_READ_MS) return
  void read($, link.config, own, link.persist)
}

async function read($: EngineInterface, config: Settings, own: Following, persist: () => void): Promise<void> {
  own.reading = true
  try {
    const url = `${config.url}${SESSION_PATH}?session_id=${encodeURIComponent(own.sessionId)}&after=${own.cursor}`
    const response = await answerWithin($, WAIT_MS, $.http.fetch(url, { headers: bearer(config.key) }),
      () => undefined)
    if (response === undefined) {
      readFailed($, own, 'silent')
      return
    }
    // A /clear or a /resume moves the host with no start, and a session that ended and was revived under its id is
    // followed anew with the saved cursor, so an answer for a session that the host or the module left would write its
    // lines into another conversation's transcript or beside the next read's. Another plugin's hook can hold the id
    // call, which would keep the read out for good, so these reads take the fetch's bound.
    const behind = await answerWithin($, WAIT_MS, Promise.all([$.session.id(), $.clock.now()]), () => undefined)
    if (behind === undefined) return
    const [here, landed] = behind
    if (following !== own || here !== own.sessionId) return
    if (notPermitted(response)) {
      // Each further read would write one more refused request into the router's log.
      own.withheld = true
      changed($)
      say($, NOT_PERMITTED, { to: 'debug' })
      return
    }
    const body = readOf(response.text)
    if (body === undefined) {
      // An overloaded router, or a page from something in front of it, answers no refusal of the key.
      const silent = response.ok || response.status === 429 || response.status >= 500
      readFailed($, own, silent ? 'silent' : 'refused')
      return
    }
    own.readSequence = body.action_sequence
    own.readAt = landed
    // A clock time takes its day from the route's `now`, so each view of one read names the same day.
    const now = Date.parse(body.now)
    // The line counts on the route's clock, so a client clock that is off moves no span.
    const facts = factsOf(body)
    own.kept = facts === undefined ? undefined : { facts, at: now, offset: now - landed }
    own.readMark = undefined
    changed($)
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
    // Such a read keeps the facts of the last good one, and the next acknowledgment that is due reads again.
    readFailed($, own, 'silent')
  } finally {
    own.reading = false
    if (own.again && !own.withheld && following === own) {
      own.again = false
      void read($, config, own, persist)
    }
  }
}
