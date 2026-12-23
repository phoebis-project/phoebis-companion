import type { EngineInterface, On } from 'claude-code'
import type { SavedCursor, SavedFacts, SavedModel } from '../types'
import {
  attribute,
  busy,
  commandsListed,
  fired,
  holdBashBounds,
  mainAgent,
  mainTurnOver,
  presenceDue,
  promptStarted,
  resetModel,
  restoreModel,
  spawnAnswered,
  toolRan,
  turnEnded,
  turnStepped,
} from './agents'
import type { Counted } from './agents'
import { installFacts, resetFacts, restoreFacts } from './facts'
import { fence, keepIdentity } from './fence'
import {
  active,
  buildBody,
  dropFacts,
  emptyQueue,
  enqueue,
  field,
  heldIdentity,
  heldRecord,
  heldSettings,
  holdIdentity,
  holdSettings,
  live,
  MAIN,
  openRecord,
  reporting,
  stopRecord,
} from './queue'
import { isRealPrompt } from './rules'
import { forgetSaved, heldFor, readHeld } from './saved'
import {
  followSession,
  leaveSession,
  mainTurnEnded,
  resetSession,
} from './session'
import type { FactOptions, Settings } from './settings'
import {
  installWire,
  post,
  pump,
  readSessionFacts,
  registerAnew,
  reregister,
  stopHeartbeat,
} from './wire'
import type { RefusalHandler } from './wire'

// Counts the transitions of the session record that began, with the id the newest one read, so one that another
// session's transition overtook while it read the held work moves nothing.
let transitions = 0
let newestTransition: string | undefined

function tasksStopped($: EngineInterface, listed: unknown): void {
  if (!live()) return
  if (Array.isArray(listed)) commandsListed(listed)
  void pump($)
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
  const [work, sets, cursor] = await readHeld($)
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
  registerAnew()
  forgetSaved()
  resetFacts(id)
  followSession(id, heldCursor?.seq)
  resetModel()
  if (held !== undefined) restoreModel(held)
  if (heldFacts !== undefined) restoreFacts(heldFacts)
  keepIdentity($, isCurrent)
  return false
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
  holdBashBounds(defaultMs, maxMs)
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

export function installReporting(on: On, refused: RefusalHandler, facts: FactOptions, warming: boolean): void {
  installWire(refused, warming)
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
      promptStarted(e.turnId !== undefined)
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
    if (presenceDue(main, now)) {
      enqueue({ event: 'activity', agent_id: MAIN, kind: 'presence' })
      void pump($)
    }
    return pending
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    if (live()) {
      const agentId = (await attribute($, e.agentId))?.agentId
      if (agentId !== undefined) turnStepped(agentId, e.agentId)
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
    if (record !== undefined && reporting()?.record === record && typeof agentId === 'string') {
      spawnAnswered(record, e, r, agentId)
      void pump($)
    }
    return r
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (live()) {
      if (e.agentId === undefined) {
        mainTurnOver()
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
    stopHeartbeat()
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
