import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { relayLogs } from '../src/openrouter/logs.js'
import { LOG_CAPS } from './logs.js'
import { count, relay, relayOptions, type CountStorage, type LogStore, type RelayOptions } from './relay.js'

const NOW = Date.parse('2026-12-02T14:03:07.250Z')
const DAY_MS = 86_400_000
const INSTALL = '0123456789abcdef0123456789abcdef'
const SECRET = 'a phrase of the developer'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => void vi.useRealTimers())

const tiny = (n: number) => ({ t: NOW, s: 'a', n, k: 'a', l: 'info', d: {} })
const event = (more: Record<string, unknown> = {}) => ({
  t: NOW - 1_000,
  s: 'k3f9',
  n: 1,
  k: 'glasses.slow',
  l: 'warn',
  d: { ms: 1840 },
  ...more,
})

function memory(): CountStorage {
  const kept = new Map<string, unknown>()
  return {
    get: async key => kept.get(key),
    put: async entries => void Object.entries(entries).forEach(([key, value]) => kept.set(key, value)),
    deleteAll: async () => kept.clear(),
  }
}

function keeping(store: Partial<LogStore> = {}) {
  const kept = new Map<string, string>()
  const pruned: string[] = []
  const counts = memory()
  const logs: LogStore = {
    put: async (key, body) => void kept.set(key, body),
    admit: (install, bytes, day) => count(counts, install, bytes, day),
    prune: async keepFrom => void pruned.push(keepFrom),
    ...store,
  }
  return { kept, pruned, logs }
}

function setup(options: Partial<RelayOptions> = {}, store: Partial<LogStore> = {}) {
  const { kept, pruned, logs } = keeping(store)
  const handle = relay({ logs, ...options })
  const post = (body: unknown, install = INSTALL, init: RequestInit = {}) =>
    handle(
      new Request(`https://relay.example/v1/logs/${install}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
        ...init,
      }),
    )
  return { kept, pruned, handle, post }
}

describe('a batch of events the relay keeps', () => {
  it('is written whole under its day, its install and its time, as one line for each event, and answered 204 with nothing else', async () => {
    const { kept, post } = setup()
    const events = [event(), event({ n: 2, l: 'info', d: { input: 'tap', nested: { list: [1, true, null] } } })]
    const answer = await post({ events })
    expect([answer.status, await answer.text(), answer.headers.get('access-control-allow-origin')]).toEqual([204, '', '*'])
    expect([...kept.keys()]).toEqual([expect.stringMatching(new RegExp(`^d/2026-12-02/${INSTALL}/140307250-[0-9a-f]{8}\\.jsonl$`))])
    expect([...kept.values()]).toEqual([`${events.map(one => JSON.stringify(one)).join('\n')}\n`])
  })

  it('is written as the relay writes it, not as it came: the fields in their order, with no spacing a caller chose', async () => {
    const { kept, post } = setup()
    const answer = await post(`{ "events": [ { "d": { "ms": 3 }, "l": "info", "k": "app.boot", "n": 0, "s": "a1", "t": ${NOW} } ] }`)
    expect(answer.status).toBe(204)
    expect([...kept.values()]).toEqual([`{"t":${NOW},"s":"a1","n":0,"k":"app.boot","l":"info","d":{"ms":3}}\n`])
  })

  it('gets a key of its own each time, so two batches in the same millisecond do not overwrite each other', async () => {
    const { kept, post } = setup()
    await post({ events: [event()] })
    await post({ events: [event({ n: 2 })] })
    expect(kept.size).toBe(2)
  })

  it('may hold a thousand events and 64 KiB', async () => {
    const { kept, post } = setup()
    const events = Array.from({ length: 1_000 }, (_, n) => tiny(n))
    const answer = await post({ events })
    expect(answer.status).toBe(204)
    expect([...kept.values()][0].split('\n')).toHaveLength(1_001)
  })

  it('is what the transport Earshot ships sends, line for line', async () => {
    const { kept, handle } = setup({ secret: SECRET })
    const lines = [JSON.stringify(event()), JSON.stringify(event({ n: 2 }))]
    const transport = relayLogs({ host: 'https://relay.example', secret: SECRET, fetch: (url, init) => handle(new Request(url, init)) })
    expect(await transport.send(INSTALL, lines, new AbortController().signal)).toBe(204)
    expect([...kept.values()]).toEqual([`${lines.join('\n')}\n`])
    expect([...kept.values()][0]).not.toContain(SECRET)
  })
})

describe('a batch the relay refuses whole, keeping nothing of it (E14)', () => {
  const wrong: [string, unknown][] = [
    ['text that is not JSON', '{"events": ['],
    ['a list, not an object', [event()]],
    ['no events', {}],
    ['events that are not a list', { events: event() }],
    ['an empty list', { events: [] }],
    ['a field the relay does not know', { events: [event()], also: 1 }],
    ['over a thousand events', { events: Array.from({ length: 1_001 }, (_, n) => tiny(n)) }],
    ['an event that is not an object', { events: [event(), 'glasses.slow'] }],
    ['an event that is a list', { events: [[1, 2]] }],
    ['a time that is text', { events: [event({ t: String(NOW) })] }],
    ['a time over four days back', { events: [event({ t: NOW - 4 * DAY_MS - 1 })] }],
    ['a time over a day ahead', { events: [event({ t: NOW + DAY_MS + 1 })] }],
    ['a number that is not whole', { events: [event({ n: 1.5 })] }],
    ['a number that is text', { events: [event({ n: '1' })] }],
    ['a session that is not text', { events: [event({ s: 7 })] }],
    ['an empty session', { events: [event({ s: '' })] }],
    ['a session over 64 characters', { events: [event({ s: 'a'.repeat(65) })] }],
    ['a kind with a line break', { events: [event({ k: 'glasses.slow\nforged line' })] }],
    ['a kind with a control character', { events: [event({ k: 'glasses\u0007slow' })] }],
    ['a level the relay does not know', { events: [event({ l: 'debug' })] }],
    ['fields that are a list', { events: [event({ d: [1] })] }],
    ['no fields', { events: [event({ d: null })] }],
    ['a missing field', { events: [{ t: NOW, s: 'a1', n: 1, k: 'app.boot', l: 'info' }] }],
    ['a field an event does not have', { events: [event({ m: 'a message' })] }],
    ['fields nested deeper than four', { events: [event({ d: { a: { b: { c: { e: { f: 1 } } } } } })] }],
    ['one wrong event among good ones', { events: [event(), event({ n: 2, l: 'loud' }), event({ n: 3 })] }],
  ]

  it.each(wrong)('with %s: 400', async (_what, body) => {
    const { kept, post } = setup()
    const answer = await post(body)
    expect([answer.status, kept.size]).toEqual([400, 0])
  })

  it('takes fields four deep, and times at the edges of the window', async () => {
    const { kept, post } = setup()
    const events = [event({ d: { a: { b: { c: { e: 1 } } } } }), event({ n: 2, t: NOW - 4 * DAY_MS }), event({ n: 3, t: NOW + DAY_MS })]
    expect((await post({ events })).status).toBe(204)
    expect(kept.size).toBe(1)
  })

  it('over 64 KiB: 413, before it is parsed', async () => {
    const { kept, post } = setup()
    const events = [event({ d: { pad: 'a'.repeat(65_536) } })]
    expect([(await post({ events })).status, kept.size]).toEqual([413, 0])
  })
})

describe('the logs call, and who may make it', () => {
  it('asks for the secret of a relay that has one, before it looks at the batch', async () => {
    const { kept, post } = setup({ secret: SECRET })
    const answers = [
      await post({ events: [event()] }),
      await post({ secret: `${SECRET}!`, events: [event()] }),
      await post({ secret: 7, events: [event()] }),
      await post('not json'),
    ]
    expect(answers.map(answer => answer.status)).toEqual([401, 401, 401, 401])
    expect(kept.size).toBe(0)
    expect((await post({ secret: SECRET, events: [event()] })).status).toBe(204)
    expect(kept.size).toBe(1)
  })

  it('keeps nothing of a batch that is not whole UTF-8 text, and says so', async () => {
    const { kept, post } = setup()
    const text = JSON.stringify({ events: [event({ k: 'glasses.slowX' })] })
    const bytes = new TextEncoder().encode(text)
    bytes[text.indexOf('X')] = 0xff
    expect([(await post(undefined, INSTALL, { body: bytes })).status, kept.size]).toEqual([400, 0])
  })

  it('takes only POST', async () => {
    const { kept, post } = setup()
    expect([(await post(undefined, INSTALL, { method: 'GET', body: null })).status, kept.size]).toEqual([405, 0])
  })

  it.each(['0123456789ABCDEF0123456789ABCDEF', '0123456789abcdef0123456789abcde', `${INSTALL}0`, `${INSTALL}/more`, '../x'])(
    'is not known for the install %j: 404',
    async install => {
      const { kept, post } = setup()
      expect([(await post({ events: [event()] }, install)).status, kept.size]).toEqual([404, 0])
    },
  )

  it('is not known to a relay with no log store, which forwards its other calls as before', async () => {
    const handle = relay({ key: 'sk-developer', upstream: 'https://upstream.example', fetch: async () => new Response('{}') })
    const answer = await handle(
      new Request(`https://relay.example/v1/logs/${INSTALL}`, { method: 'POST', body: JSON.stringify({ events: [event()] }) }),
    )
    expect(answer.status).toBe(404)
  })

  it('is not known when the developer names calls without it, though a store is given', async () => {
    const { kept, post } = setup({ key: 'sk-developer', upstream: 'https://upstream.example', calls: ['decide'] })
    expect([(await post({ events: [event()] })).status, kept.size]).toEqual([404, 0])
  })

  it('may be the only call of a relay: a relay with a log store and no upstream is made, and forwards nothing', async () => {
    const { post, handle } = setup({ calls: ['logs'] })
    expect((await post({ events: [event()] })).status).toBe(204)
    const speech = await handle(new Request('https://relay.example/api/v1/audio/transcriptions', { method: 'POST', body: '{}' }))
    expect(speech.status).toBe(404)
  })

  it('still needs something to do: a relay with no upstream and no log store is not made', () => {
    expect(() => relay({})).toThrow('or a log store')
  })

  it('answers that it could not keep a batch when the store fails, by its status alone', async () => {
    const { post } = setup({}, { put: async () => Promise.reject(new Error('disk full at /var/secret/path')) })
    const answer = await post({ events: [event()] })
    expect(answer.status).toBe(500)
    expect(await answer.text()).not.toContain('/var/secret')
  })
})

describe('the caps of a day in UTC', () => {
  const usage = async (storage: CountStorage, install: string, times: number, bytes: number) => {
    const admitted: boolean[] = []
    for (let n = 0; n < times; n++) admitted.push((await count(storage, install, bytes, '2026-12-02')).admitted)
    return admitted
  }
  const other = 'fedcba9876543210fedcba9876543210'

  it('are 600 batches and 8 MiB for an install, and 5,000 batches and 50 MiB for all of them', () => {
    expect(LOG_CAPS).toEqual({
      install: { batches: 600, bytes: 8 * 1_048_576 },
      all: { batches: 5_000, bytes: 50 * 1_048_576 },
    })
  })

  it('refuse an install its 601st batch, and nothing else is kept for it that day; another install still sends', async () => {
    const { kept, post } = setup()
    const answers = []
    for (let n = 0; n < 601; n++) answers.push((await post({ events: [event({ n })] })).status)
    expect(answers.filter(status => status === 204)).toHaveLength(600)
    expect(answers.at(-1)).toBe(429)
    expect(kept.size).toBe(600)
    expect((await post({ events: [event()] }, other)).status).toBe(204)
  })

  it('refuse an install a batch that would take it past 8 MiB, though a smaller one still fits', async () => {
    const storage = memory()
    expect(await usage(storage, INSTALL, 128, 65_536)).not.toContain(false)
    expect((await count(storage, INSTALL, 1, '2026-12-02')).admitted).toBe(false)
    const fresh = memory()
    await usage(fresh, INSTALL, 127, 65_536)
    expect(await usage(fresh, INSTALL, 2, 65_535)).toEqual([true, false])
  })

  it('refuse every install once all of them sent 5,000 batches', async () => {
    const storage = memory()
    for (let n = 0; n < 10; n++) await usage(storage, n.toString(16).padStart(32, '0'), 500, 10)
    expect((await count(storage, other, 10, '2026-12-02')).admitted).toBe(false)
  })

  it('refuse every install once all of them sent 50 MiB', async () => {
    const storage = memory()
    for (let n = 0; n < 6; n++) expect(await usage(storage, n.toString(16).padStart(32, '0'), 1, 8 * 1_048_576)).toEqual([true])
    expect((await count(storage, other, 2 * 1_048_576 + 1, '2026-12-02')).admitted).toBe(false)
    expect((await count(storage, other, 2 * 1_048_576, '2026-12-02')).admitted).toBe(true)
    expect((await count(storage, `${other.slice(1)}0`, 1, '2026-12-02')).admitted).toBe(false)
  })

  it('start again on the next day, and a day that is already over counts toward the day that began', async () => {
    const storage = memory()
    await usage(storage, INSTALL, 600, 10)
    expect((await count(storage, INSTALL, 10, '2026-12-02')).admitted).toBe(false)
    expect(await count(storage, INSTALL, 10, '2026-12-03')).toEqual({ admitted: true, newDay: true })
    expect(await count(storage, INSTALL, 10, '2026-12-02')).toEqual({ admitted: true, newDay: false })
    expect(await count(storage, INSTALL, 10, '2026-12-03')).toEqual({ admitted: true, newDay: false })
  })

  it('are counted before the batch is written: a refused batch costs the store nothing', async () => {
    const { kept, post } = setup({}, { admit: async () => ({ admitted: false, newDay: false }) })
    expect([(await post({ events: [event()] })).status, kept.size]).toEqual([429, 0])
  })
})

describe('how long the logs are kept', () => {
  it('30 days unless told, and one more so a batch on its way at midnight is not written after its day went: the first batch of a day deletes the days before the 31st back, and later ones that day do not', async () => {
    const { pruned, post } = setup()
    await post({ events: [event()] })
    await post({ events: [event({ n: 2 })] })
    expect(pruned).toEqual(['2026-11-02'])
    vi.setSystemTime(NOW + DAY_MS)
    await post({ events: [event({ n: 3, t: NOW + DAY_MS })] })
    expect(pruned).toEqual(['2026-11-02', '2026-11-03'])
  })

  it('as many days as the developer says', async () => {
    const { pruned, post } = setup({ logDays: 1 })
    await post({ events: [event()] })
    expect(pruned).toEqual(['2026-12-01'])
  })

  it('on a day whose batches are all refused too, since a stranger past the caps does not stop the deleting', async () => {
    const { kept, pruned, post } = setup({}, { admit: async () => ({ admitted: false, newDay: true }) })
    expect((await post({ events: [event()] })).status).toBe(429)
    expect([kept.size, pruned]).toEqual([0, ['2026-11-02']])
  })

  it('keeps the batch when deleting old days fails: that is tried again on the next day, which deletes every day before it', async () => {
    const { kept, post } = setup({}, { prune: async () => Promise.reject(new Error('not now')) })
    expect([(await post({ events: [event()] })).status, kept.size]).toEqual([204, 1])
  })

  it('keeps logs for as long as a hundred years, the most it takes', async () => {
    const { kept, post } = setup({ logDays: 36_500 })
    expect([(await post({ events: [event()] })).status, kept.size]).toEqual([204, 1])
  })

  it.each([0, -1, 1.5, Number.NaN, '7', 36_501, 1_000_000_000])('is not made with %j days', days => {
    expect(() => setup({ logDays: days as number })).toThrow('whole number of days')
  })
})

describe('the settings of the logs call', () => {
  const none = {
    key: undefined,
    upstream: undefined,
    models: undefined,
    liveUpstream: undefined,
    liveKey: undefined,
    liveModels: undefined,
    secret: undefined,
    calls: undefined,
    logs: undefined,
    logDays: undefined,
  }
  const { logs } = keeping()

  it('pass on the store a host gives and the days it reads, and an empty setting is none', () => {
    expect(relayOptions({ ...none, logs, logDays: ' 7 ' })).toEqual({ logs, logDays: 7 })
    expect(relayOptions({ ...none, logs, logDays: '' })).toEqual({ logs })
    expect(relayOptions({ ...none, logDays: '7' })).toEqual({ logDays: 7 })
  })

  it.each(['seven', '0', '-3', '1.5', '1e3', '0x10'])('make no relay with %j days, and do not repeat what was typed', days => {
    let said = ''
    try {
      relay(relayOptions({ ...none, logs, logDays: days }))
    } catch (error) {
      said = String(error)
    }
    expect(said).toContain('whole number of days')
    expect(said).not.toContain(days)
  })

  it('name logs among the calls, and a name the relay does not know lists it', () => {
    expect(relayOptions({ ...none, logs, calls: 'logs, decide' }).calls).toEqual(['logs', 'decide'])
    expect(() => relayOptions({ ...none, logs, calls: 'log' })).toThrow('speech, decide, compact and logs')
  })
})
