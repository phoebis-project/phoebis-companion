import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { resolveSettings, urlProblem } from './settings'
import { fakeRouter } from './testing'
import type { FakeRouter } from './testing'

const ROUTER = 'http://127.0.0.1:8317'
const KEY = 'k-test'
const CONFIGURED = { options: { management_url: ROUTER } }
const CONFIGURED_OFF = { options: { management_url: ROUTER, reports: false } }

const UNSET: Parameters<typeof resolveSettings>[0] = {
  managementUrl: '',
  token: '',
  baseUrl: undefined,
  authToken: undefined,
  apiKey: undefined,
  oauthToken: undefined,
}

function host(on: On): { clock: MockClock; router: FakeRouter } {
  mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: ROUTER })
  const clock = mock.clock(on)
  return { clock, router: fakeRouter(on, clock) }
}

async function start($: Engine, clock: MockClock): Promise<void> {
  await $.session.start({ cwd: '/tmp/probe-ws', surface: 'terminal', isInteractive: true })
  await clock.settle()
}

test('a key of the environment is withheld from a Management URL of another origin than ANTHROPIC_BASE_URL', () => {
  const other = { ...UNSET, managementUrl: 'http://router.example:9000/', authToken: 'auth-key' }
  const withheld = { missing: 'credential_withheld' }
  expect(resolveSettings({ ...other, baseUrl: ROUTER })).toStrictEqual(withheld)
  expect(resolveSettings(other)).toStrictEqual(withheld)
  expect(resolveSettings({ ...other, baseUrl: 'http://' })).toStrictEqual(withheld)
  expect(resolveSettings({ ...other, managementUrl: 'https://127.0.0.1:8317', baseUrl: ROUTER }))
    .toStrictEqual(withheld)
})

test('a key of the environment goes to another path under the origin of ANTHROPIC_BASE_URL', () => {
  expect(resolveSettings({ ...UNSET, managementUrl: `${ROUTER}/phoebis/`, baseUrl: ROUTER, authToken: 'auth-key' }))
    .toStrictEqual({ settings: { url: 'http://127.0.0.1:8317/phoebis', key: 'auth-key' } })
})

test('a Management URL of another origin with no credential from any source reads as a missing key', () => {
  expect(resolveSettings({ ...UNSET, managementUrl: 'http://router.example:9000', baseUrl: ROUTER }))
    .toStrictEqual({ missing: 'no_token' })
})

test('a trailing slash leaves ANTHROPIC_BASE_URL', () => {
  expect(resolveSettings({ ...UNSET, baseUrl: `${ROUTER}/`, authToken: 'auth-key' })).toStrictEqual({
    settings: { url: ROUTER, key: 'auth-key' },
  })
})

test('the token option wins, then ANTHROPIC_AUTH_TOKEN, then ANTHROPIC_API_KEY, then CLAUDE_CODE_OAUTH_TOKEN', () => {
  const all = {
    ...UNSET,
    managementUrl: ROUTER,
    token: 'option-key',
    baseUrl: ROUTER,
    authToken: 'auth-key',
    apiKey: 'api-key',
    oauthToken: 'oauth-key',
  }
  expect(resolveSettings(all)).toStrictEqual({ settings: { url: ROUTER, key: 'option-key' } })
  expect(resolveSettings({ ...all, token: '' })).toStrictEqual({ settings: { url: ROUTER, key: 'auth-key' } })
  expect(resolveSettings({ ...all, token: '', authToken: undefined }))
    .toStrictEqual({ settings: { url: ROUTER, key: 'api-key' } })
  expect(resolveSettings({ ...all, token: '', authToken: undefined, apiKey: undefined }))
    .toStrictEqual({ settings: { url: ROUTER, key: 'oauth-key' } })
})

test('a token from the option goes to management_url alone and never to ANTHROPIC_BASE_URL', () => {
  const option = { ...UNSET, baseUrl: ROUTER, token: 'option-key', authToken: 'auth-key' }
  expect(resolveSettings({ ...option, managementUrl: ' ' })).toStrictEqual({ missing: 'token_without_url' })
  expect(resolveSettings({ ...option, managementUrl: 'http://router.example:9000' }))
    .toStrictEqual({ settings: { url: 'http://router.example:9000', key: 'option-key' } })
})

test('an empty or blank source counts as unset', () => {
  expect(
    resolveSettings({ ...UNSET, managementUrl: '  ', token: '\n', baseUrl: ROUTER, authToken: '',
      oauthToken: 'oauth-key' }),
  ).toStrictEqual({ settings: { url: ROUTER, key: 'oauth-key' } })
  expect(resolveSettings({ ...UNSET, managementUrl: ' ', baseUrl: ' \t', token: ' ', authToken: 'auth-key' }))
    .toStrictEqual({ missing: 'no_url' })
})

test('config.set denies a URL with a credential or a query and takes a path prefix', async () => {
  expect(urlProblem('https://user:pw@router.example/')).toBe('a URL with a username or password')
  expect(urlProblem('http://router.example/?x=1')).toBe('a URL with a query')
  expect(urlProblem('router.example:8317')).toBe('an http or https URL with a host')
  expect(urlProblem('http://127.0.0.1:8317/phoebis')).toBeUndefined()
  expect(urlProblem('')).toBeUndefined()
})

test('a URL with a fragment is refused, as the route paths appended to it would land in the fragment', () => {
  expect(urlProblem('http://127.0.0.1:8317/#/sessions')).toBe('a URL with a fragment')
})

test('the management_url hook keeps a URL with a credential out of the settings and writes a path prefix',
  async ($, on) => {
    const { router } = host(on)
    const key = 'phoebis-companion.management_url'
    expect(await router.setConfig($, { key, value: 'https://user:pw@router.example/', previous: '' }))
      .toStrictEqual({ deny: 'a URL with a username or password' })
    expect(await router.setConfig($, { key, value: `${ROUTER}/phoebis`, previous: '' }))
      .toStrictEqual({ value: `${ROUTER}/phoebis` })
    expect(router.configWrites).toStrictEqual([{ key, value: `${ROUTER}/phoebis` }])
  })

test('the token hook forwards the trimmed value to the writer', CONFIGURED, async ($, on) => {
  const { router } = host(on)
  const result = await router.setConfig($, { key: 'phoebis-companion.token', value: ' k-new ', previous: '' })
  expect(result).toStrictEqual({ value: 'k-new' })
  expect(router.configWrites).toStrictEqual([{ key: 'phoebis-companion.token', value: 'k-new' }])
})

describe('a missing setting raises a toast beside its transcript line only while notifications is on', () => {
  const cases = [['on by default', {}, 1], ['off', { notifications: false }, 0]] as const
  for (const [name, options, toasts] of cases) {
    test(name, { options }, async ($, on) => {
      mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY })
      const clock = mock.clock(on)
      const router = fakeRouter(on, clock)
      await start($, clock)
      expect(router.logs.map((line) => line.to)).toEqual(['transcript'])
      expect(router.toasts).toHaveLength(toasts)
    })
  }
})

test('a query in ANTHROPIC_BASE_URL stops the start before any request, and the value reaches no line or toast',
  async ($, on) => {
    mock.env(on, { ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1?access_token=url-secret' })
    const clock = mock.clock(on)
    const router = fakeRouter(on, clock)
    // A failed GET would quote the URL in its transcript line and toast.
    router.answerGet(() => ({ fail: 'connection refused' }))
    await start($, clock)
    expect(router.gets).toEqual([])
    expect(router.requests).toEqual([])
    expect(router.logs.map((line) => line.to)).toEqual(['transcript'])
    expect(router.logs[0]?.text).toContain('is not usable (a URL with a query)')
    expect(router.toasts).toHaveLength(1)
    const shown = JSON.stringify({ logs: router.logs, toasts: router.toasts })
    expect(shown).not.toContain('url-secret')
    expect(shown).not.toContain('127.0.0.1')
  })

test('a start that finds no router key leaves nothing reported under the settings an earlier start resolved',
  CONFIGURED, async ($, on) => {
    const variables = new Map([['ANTHROPIC_AUTH_TOKEN', KEY], ['ANTHROPIC_BASE_URL', ROUTER]])
    on('env.get', (_$, e) => ({ value: variables.get(e.name) }))
    const clock = mock.clock(on)
    const router = fakeRouter(on, clock)
    await start($, clock)
    await $.session.end({ reason: 'clear', sessionId: 'session-a', resume: { id: 'session-a' } })
    variables.delete('ANTHROPIC_AUTH_TOKEN')
    router.setId('session-b')
    await start($, clock)
    await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' }, wait: false })
    await clock.advance(60000)
    expect(router.requests.map((body) => body.event)).toEqual(['session_start', 'session_end'])
  })

test('Session reports off sends no session_start while the allowance GET still goes out', CONFIGURED_OFF,
  async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    expect(router.gets.map((get) => get.url)).toStrictEqual([`${ROUTER}/v0/companion/allowance?session_id=session-a`])
    expect(router.requests).toStrictEqual([])
  })

describe('a registration carries the Cache warming option', () => {
  const warming = (router: FakeRouter): unknown[] =>
    router.requests.map((body) => body.event === 'session_start' ? body.cache_warming : undefined)

  test('true in a default install', CONFIGURED, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    expect(warming(router)).toEqual([true])
  })

  test('false with the option off', { options: { management_url: ROUTER, cache_warming: false } }, async ($, on) => {
    const { clock, router } = host(on)
    await start($, clock)
    expect(warming(router)).toEqual([false])
  })
})
