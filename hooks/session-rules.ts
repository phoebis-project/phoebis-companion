import { parsed } from './settings'

// The rules of the session line. Nothing here holds state.

/** The members of the session route's body that the mod reads. */
export type SessionRead = { action_sequence: number; actions: { seq: number }[]; pin: object | null }

/** The body of the session route, or undefined for a text that is none. */
export function readOf(text: string): SessionRead | undefined {
  const body = parsed(text)
  if (body.protocol !== 1 || typeof body.action_sequence !== 'number' || !Array.isArray(body.actions)) return undefined
  return body as SessionRead
}
