import type { EngineInterface, PluginOptions } from 'claude-code'

// The settings layer and the helpers the hooks modules share. It imports nothing of the lifecycle, so the allowance
// tool, which runs with the reports switched off, depends on nothing of the lifecycle.

const CREDENTIAL = 'a URL with a username or password'
const FRAGMENT = 'a URL with a fragment'
const QUERY = 'a URL with a query'
const NOT_HTTP = 'an http or https URL with a host'

/** The fact groups the person switched on. Each is false in a default install. */
export type FactOptions = { agents: boolean; project: boolean; title: boolean }

type Options = {
  managementUrl: string
  token: string
  reports: boolean
  cacheWarming: boolean
  notifications: boolean
  facts: FactOptions
  sessionEvents: boolean
  sessionLine: boolean
}

export type Settings = { url: string; key: string }

type SettingSources = {
  managementUrl: string
  token: string
  baseUrl: string | undefined
  authToken: string | undefined
  apiKey: string | undefined
  oauthToken: string | undefined
}

export type Resolution =
  | { settings: Settings }
  | { missing: 'credential_withheld' | 'no_token' | 'no_url' | 'token_without_url' }
  | { missing: 'invalid_url'; problem: string }

/**
 * `undefined` when the URL is acceptable, else the reason the `config.set` hook denies it. A reason quotes no part of
 * the value, so the start's transcript line can carry it without leaking a credential or a query.
 */
export function urlProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return NOT_HTTP
  // A blank URL leaves the router's address to ANTHROPIC_BASE_URL, as resolveSettings reads it.
  if (value.trim() === '') return undefined
  if (!URL.canParse(value)) return NOT_HTTP
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return NOT_HTTP
  // The URL is stored in plain settings, unlike the sensitive token, so a credential in it would sit there in clear.
  if (url.username !== '' || url.password !== '') return CREDENTIAL
  // The route paths are appended to the URL, so anything after the path, a query or a fragment, would swallow them.
  const prefix = url.origin + url.pathname
  if (url.href === prefix) return undefined
  if (url.href.startsWith(`${prefix}?`)) return QUERY
  return url.href.startsWith(`${prefix}#`) ? FRAGMENT : NOT_HTTP
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** The options as the manifest types them, a wrong type read as the default. */
export function optionsOf(options: PluginOptions): Options {
  return {
    managementUrl: typeof options.management_url === 'string' ? options.management_url : '',
    token: typeof options.token === 'string' ? options.token : '',
    reports: flag(options.reports, true),
    cacheWarming: flag(options.cache_warming, true),
    notifications: flag(options.notifications, true),
    facts: {
      agents: flag(options.report_agents, false),
      project: flag(options.report_project, false),
      title: flag(options.report_title, false),
    },
    sessionEvents: flag(options.session_events, true),
    sessionLine: flag(options.session_line, true),
  }
}

/**
 * Writes one of the mod's lines and answers it, so a toast can show the same text. Claude Code shows a line and a
 * toast under the mod's name, so the text carries no name of its own.
 */
export function say($: EngineInterface, text: string, options?: Parameters<EngineInterface['ui']['log']>[1]): string {
  $.ui.log(text, options)
  return text
}

function given(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

// A repository's settings can set ANTHROPIC_BASE_URL, so that URL carries the environment's own token alone, and the
// token setting goes to management_url or nowhere.
function tokenWithoutUrl(sources: SettingSources): boolean {
  return given(sources.token) !== undefined && given(sources.managementUrl) === undefined
}

/**
 * The URL and the key the mod reports under, or which source is missing. A token from the setting needs the URL. A
 * credential of the environment goes to the origin of ANTHROPIC_BASE_URL alone.
 */
export function resolveSettings(sources: SettingSources): Resolution {
  if (tokenWithoutUrl(sources)) return { missing: 'token_without_url' }
  const baseUrl = given(sources.baseUrl)
  const url = given(sources.managementUrl) ?? baseUrl
  if (url === undefined) return { missing: 'no_url' }
  // A URL from ANTHROPIC_BASE_URL or a hand-edited settings file never passed the config.set hook, and the failure
  // texts quote the URL, whose query redactSecrets leaves in place.
  const problem = urlProblem(url)
  // NOT_HTTP names what the URL must be rather than what is wrong with it, so the start's line leads it in.
  if (problem === NOT_HTTP) return { missing: 'invalid_url', problem: `it needs to be ${NOT_HTTP}` }
  if (problem !== undefined) return { missing: 'invalid_url', problem }
  // The variables rank as the client ranks them, and their key goes only to the origin the client sends it to, so the
  // key the mod reports under is the key the client sends.
  const token = given(sources.token)
  const key = token ?? given(sources.authToken) ?? given(sources.apiKey) ?? given(sources.oauthToken)
  if (key === undefined) return { missing: 'no_token' }
  if (token === undefined &&
    (baseUrl === undefined || !URL.canParse(baseUrl) || new URL(baseUrl).origin !== new URL(url).origin)) {
    return { missing: 'credential_withheld' }
  }
  // Route paths are appended to the URL, so a trailing slash would double.
  return { settings: { url: url.endsWith('/') ? url.slice(0, -1) : url, key } }
}

/**
 * An error's message with the configured key and any URL userinfo taken out, so a host error that quotes the request
 * leaves no credential in the debug log, whatever the host put in the message. The key goes first, so a key inside
 * a URL's userinfo is covered twice over. The userinfo runs from the scheme's `://` to the last `@` before the first
 * `/` after it, whitespace included, since a password may carry a raw `@` or a space and a raw `/` ends the authority.
 * Text after a `://` that is no userinfo but holds an `@` before the next `/` is taken out too, the safe direction.
 */
export function redactSecrets(message: string, key: string): string {
  const withoutKey = key === '' ? message : message.split(key).join('<key>')
  return withoutKey.replace(/:\/\/[^/]+@/g, '://<redacted>@')
}

export function bearer(key: string): Record<string, string> {
  return { Authorization: 'Bearer ' + key }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function noAnswerWithin(ms: number): string {
  return `no answer within ${ms / 1000} seconds`
}

export function parsed(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    const object = typeof value === 'object' && value !== null && !Array.isArray(value)
    return object ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** True for the router's refusal of the key for a companion route that the key may not read. */
export function notPermitted(answer: { status: number; text: string }): boolean {
  return answer.status === 403 && parsed(answer.text).code === 'companion_not_permitted'
}

// The loader refuses a `$` member read as a value, so no presence is tested: a client that lacks the member throws at
// the call, as one that rejects it does, and both answer no value.
export async function guarded<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call()
  } catch {
    return undefined
  }
}

// The host holds the wait open, so it ends once `until` settles.
export function limitWait($: EngineInterface, ms: number,
  until: Promise<unknown>): ReturnType<EngineInterface['clock']['sleep']> {
  const limit = new AbortController()
  const end = (): void => limit.abort()
  until.then(end, end)
  return $.clock.sleep(ms, { signal: limit.signal })
}

// The race is the one reader of `call`, so an answer behind the limit reaches no caller. A rejection behind the
// limit is dropped on purpose: the race already holds it.
export function answerWithin<T, L>($: EngineInterface, ms: number, call: Promise<T>, onLimit: () => L):
  Promise<T | L> {
  call.catch(() => undefined)
  return Promise.race([call, limitWait($, ms, call).then(onLimit)])
}
