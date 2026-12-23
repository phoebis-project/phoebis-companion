import type { EngineInterface } from 'claude-code'
import type { Identity } from '../types'
import { field, heldIdentity } from './queue'
import { instanceHeaderLines, instanceOf, reusable } from './rules'
import { guarded, say } from './settings'

// The choice of the instance that each report and the relay's header name, and its writes to the host's state, the
// plugin's store and the environment. `fence` answers the instance, and the start that asked holds it in queue.ts.

// The loader lists what a $.state call names only from a reference no importer can change.
const IDENTITY_REF = { plugin: 'phoebis-companion', key: 'identity' } as const
// The plugin's store outlives the session the host's state belongs to, so it keeps each client process's instance for
// a reload under a later session id of that process. An ended process's entry is never read again, so the store keeps
// the newest alone.
const IDENTITY_PREFIX = 'identity:'
const KEPT_IDENTITIES = 64

// Read at the load's first fence: every session id of the process shares it, and a reload reads it again.
let hostProcess: { id: string | undefined } | undefined
// A call on `$` runs the host's hook chain, which states no order across calls, so each fence's writes settle before
// the next fence's begin, or a superseded start's header write that the host completes late could land after the
// current start's and name the wrong instance. The reads stay outside the chain, so a start that waits on a slow read
// holds no later start.
let fenceWrites: Promise<unknown> = Promise.resolve()

// The host keeps its state per session, and a clear or a resume raises no start, so no fence writes the instance under
// an id the process adopts at a prompt. Held there, it serves a reload under that id once the store no longer holds the
// process's key. The step waits its turn behind the fence's writes, so it never lands inside them, and guarded keeps a
// refused call from stalling the chain or reaching the caller.
export function keepIdentity($: EngineInterface, isCurrent: () => boolean): void {
  fenceWrites = fenceWrites.then(() => guarded(async () => {
    const { value: held } = await $.state.get(IDENTITY_REF)
    // Taken behind the read, so the instance a start assigned meanwhile is the one written.
    const own = heldIdentity()
    if (own === undefined || (held !== undefined && held.instance === own.instance)) return
    if (isCurrent()) await $.state.set(IDENTITY_REF, own)
  }))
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
export async function fence($: EngineInterface, isCurrent: () => boolean): Promise<Identity> {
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
