import type { EngineInterface } from 'claude-code'
import { snapshotModel } from './agents'
import { savedFacts } from './facts'
import { field, heldRecord } from './queue'
import { savedCursor } from './session'
import { guarded, limitWait } from './settings'

// The values that the host keeps for a reload: the tracked work, the facts and the session route's cursor. Each state
// call for the three is made here, and the module that owns a value answers its saved form. A write that lands behind
// its limit needs one more pump, which the caller hands in as `again`.

// The loader lists what a $.state call names only from a reference no importer can change.
const MODEL_REF = { plugin: 'phoebis-companion', key: 'model' } as const
const FACTS_REF = { plugin: 'phoebis-companion', key: 'facts' } as const
const CURSOR_REF = { plugin: 'phoebis-companion', key: 'cursor' } as const
// A write of a saved value that has not landed by then is abandoned. A link starts its writes together, three at most,
// and a pump waits for the link that runs and for the one behind it, so a hung state call holds the pump ten seconds at
// most and, with the tick's two reads ahead of it and a hung request behind it, a due heartbeat thirty.
const WRITE_LIMIT_MS = 5000

// The tracked work as the host last took it, so a pump writes it only when it changed.
let savedModel: string | undefined
// The saved sets and the saved cursor as the host last took them. Each value has a text of its own, so a write of one
// value that fails or is abandoned leaves the other values' texts as they are.
let savedSets: string | undefined
let savedCursorText: string | undefined
let modelWrites: Promise<unknown> = Promise.resolve()
// The link that waits to start. Each pump that asks meanwhile joins it.
let nextWrite: Promise<void> | undefined

export function readHeld($: EngineInterface) {
  return Promise.all([
    $.state.get(MODEL_REF),
    $.state.get(FACTS_REF),
    $.state.get(CURSOR_REF),
  ])
}

export function forgetSaved(): void {
  savedModel = undefined
  savedSets = undefined
  savedCursorText = undefined
}

export function heldFor<T>(held: unknown, id: string, lists: readonly string[]): T | undefined {
  if (field(held, 'id') !== id || !lists.every((name) => Array.isArray(field(held, name)))) return undefined
  return held as T
}

/**
 * Follows one write of a saved value and answers once the host has answered it or the write limit has passed. The
 * write answers whether the host took one, since the link withholds it for a session the host left. The limit abandons
 * a write and does not end it, so the host can land it behind a newer one. `landed` therefore runs in the handler on
 * the host's own promise, for a landing in time and for a late one alike, so the saved texts change in the order of the
 * host's answers. Where a write that the limit abandoned has landed, the host can hold a text that is not the present
 * snapshot's, so `again` starts one more pump behind `landed`, which writes the snapshot again. The pump's own link
 * skips a value whose text is the saved one and writes nothing for a session that the host or the module has left. A
 * write that the host refuses or the link withholds changes nothing, in time or late.
 */
function followWrite($: EngineInterface, write: Promise<boolean>, landed: () => void, again: () => void):
  Promise<void> {
  let abandoned = false
  const answered = write.then((wrote) => {
    if (!wrote) return
    landed()
    if (abandoned) again()
  }, () => undefined)
  return Promise.race([answered, limitWait($, WRITE_LIMIT_MS, answered).then(() => {
    abandoned = true
  }, () => undefined)])
}

async function writeLink($: EngineInterface, again: () => void): Promise<void> {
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
    }, again))
  }
  if (setsChanged) {
    writes.push(followWrite($, writeHere(() => $.state.set(FACTS_REF, sets)), () => {
      savedSets = setsText
    }, again))
  }
  if (cursorChanged) {
    writes.push(followWrite($, writeHere(() => $.state.set(CURSOR_REF, cursor)), () => {
      savedCursorText = cursorText
    }, again))
  }
  // The writes are out together, so the link ends within one write limit, and a refused write of one value leaves
  // the others their time.
  await Promise.all(writes)
}

// The host completes its calls in no stated order, so one link of the chain runs at a time, and the next one takes its
// snapshot when it starts. An older snapshot that landed last would hold work since withdrawn. A pump that asks while a
// link waits joins it, so a pump waits for two links at most, whatever the count of pumps ahead.
export function persistModel($: EngineInterface, again: () => void): Promise<void> {
  if (nextWrite !== undefined) return nextWrite
  const link = modelWrites.then(() => {
    nextWrite = undefined
    return writeLink($, again)
  })
  nextWrite = link
  // A link that rejects must not stall the ones after it.
  modelWrites = link.catch(() => undefined)
  return link
}
