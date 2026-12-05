import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createLog,
  errorFields,
  failureOf,
  kind,
  LOG_TAG,
  quietWhen,
  heldBy,
  wakeLog,
  scrub,
  SEGMENT_CHARS,
  type Kind,
  type Scrubbed,
  type LogEvent,
  type LogOptions,
  loadedOf,
} from './log.js'
import { createStore, evenPlace, type EvenStorage, type Store } from './store.js'

const kinds = {
  'sync.pull': kind({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { ms: 'number', outcome: ['ok', 'failed'], 'err?': 'text' },
  }),
  'sync.tick': kind({ level: 'info', detail: true, fields: { n: 'number' } }),
  'sync.state': kind({ level: 'info', fields: { on: 'boolean' } }),
}

function counted() {
  const items = new Map<string, string>()
  const waiting: (() => void)[] = []
  const place = {
    writes: [] as string[],
    reads: 0,
    held: false,
    set hold(on: boolean) {
      place.held = on
      if (!on) for (const go of waiting.splice(0)) go()
    },
    write: async (key: string, text: string) => {
      place.writes.push(key)
      items.set(key, text)
    },
    getLocalStorage: async (key: string) => (place.reads++, items.get(key) ?? ''),
    setLocalStorage: async (key: string, value: string) => {
      if (place.held) await new Promise<void>(go => waiting.push(go))
      await place.write(key, value)
      return true
    },
  }
  return place satisfies EvenStorage
}

class FakePage extends EventTarget {
  visibilityState = 'visible'
  onLine = true
}

const settle = () => vi.advanceTimersByTimeAsync(0)

let place: ReturnType<typeof counted>
let store: Store
let page: FakePage

const make = (options: Partial<LogOptions<typeof kinds>> = {}) => {
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', page)
  vi.stubGlobal('navigator', page)
  return createLog({
    version: '1.2.3',
    storage: place,
    kinds,
    preset: 'development',
    ...options,
  })
}

const kindsOf = (events: readonly LogEvent[]) => events.map(e => e.k)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
  place = counted()
  store = createStore([evenPlace(place)])
  page = new FakePage()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('an event', () => {
  it('carries its time, session, number, kind, the level its kind gives it, and its fields', async () => {
    const log = make()
    await loadedOf(log)
    log.add('sync.pull', { ms: 40, outcome: 'failed' })
    const event = log.entries().at(-1)!
    expect(event).toMatchObject({ t: Date.now(), k: 'sync.pull', l: 'warn', d: { ms: 40, outcome: 'failed' } })
    expect(event.s).toMatch(/^[0-9a-f]{16}$/)
    expect(event.n).toBe(log.entries().filter(e => e.s === event.s).length)
    log.add('sync.pull', { ms: 40, outcome: 'ok' })
    expect(log.entries().at(-1)!.l).toBe('info')
    log.end()
  })

  it('takes for each field one of the types its schema names, and none that could hold anything', () => {
    // @ts-expect-error a field is number, boolean, text, a list of words, { each } or fields: never any object
    expect(() => kind({ level: 'info', fields: { payload: 'object' } })).toThrow(/A field is/)
    // @ts-expect-error nor true, which said nothing of what the field holds
    expect(() => kind({ level: 'info', fields: { payload: true } })).toThrow(/A field is/)
    expect(() => kind({ level: 'info', fields: { payload: 'object' as 'text' } })).toThrow(/A field is/)
    expect(() => kind({ level: 'info', fields: { 'has space': 'number' } })).toThrow(/field name/)
    expect(() => kind({ level: 'info', fields: { each: 'number' } })).toThrow(/field name/)
    expect(() => kind({ level: 'info', fields: { a: { b: { c: { d: { e: 'number' } } } } } })).toThrow(/deep/)
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      kinds: {
        'trip.splits': kind({
          level: 'info',
          fields: { splits: { each: { each: 'number' } }, outcome: ['ok', 'failed'], 'note?': 'text' },
        }),
      },
    })
    // @ts-expect-error a plain string where text is declared: pass it through scrub
    log.add('trip.splits', { splits: [], outcome: 'ok', note: 'call Sam' })
    // @ts-expect-error a word the list does not hold
    log.add('trip.splits', { splits: [], outcome: 'maybe' })
    log.add('trip.splits', { splits: [[1, 2], [3]], outcome: 'ok' })
    expect(log.entries().at(-1)?.d).toEqual({ splits: [[1, 2], [3]], outcome: 'ok' })
    log.end()
  })

  it('checks each value against the schema when it logs, whatever the types were told', () => {
    const log = make()
    const wide = { ms: 40, outcome: 'ok' as const, transcript: 'private note', err: 'Call Sam abcdefghijklmnopqrstu' }
    const narrowed: { ms: number; outcome: 'ok' } = wide
    log.add('sync.pull', narrowed as never)
    expect(log.entries().at(-1)?.d).toEqual({ ms: 40, outcome: 'ok', err: 'Call Sam …' })
    log.add('sync.pull', { ms: 'forty', outcome: 'perhaps' } as never)
    expect(log.entries().at(-1)).toMatchObject({ k: 'log.unfit', d: { of: 'sync.pull' } })
    log.end()
  })

  it('gives level and detail a frozen copy, so neither can add to what is kept, and freezes the schema', () => {
    const sneaky = kind({
      level: d => {
        try {
          Object.assign(d, { note: 'private note' })
        } catch {}
        return 'info'
      },
      fields: { n: 'number', outcome: ['ok', 'failed'] },
    })
    expect(() => (sneaky.fields.outcome as unknown as string[]).push('anything')).toThrow()
    const log = createLog({ version: '1', storage: null, preset: 'development', kinds: { 'trip.n': sneaky } })
    log.add('trip.n', { n: 1, outcome: 'ok' })
    expect(log.entries().at(-1)?.d).toEqual({ n: 1, outcome: 'ok' })
    log.end()
  })

  it('takes no list of words typed only as string, which could hold anything', () => {
    const word: string = 'ok'
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      kinds: { 'trip.w': kind({ level: 'info', fields: { w: [word] } }) },
    })
    // @ts-expect-error a word list of any string takes any string
    log.add('trip.w', { w: 'ok' })
    log.end()
  })

  it('takes a level only from the three, whatever a callback returns', () => {
    const odd = kind({ level: () => JSON.parse('"private note text"'), fields: {} })
    const log = createLog({ version: '1', storage: null, preset: 'development', kinds: { 'trip.odd': odd } })
    log.add('trip.odd', {})
    expect(log.entries().at(-1)).toMatchObject({ k: 'trip.odd', l: 'warn' })
    expect(JSON.stringify(log.entries())).not.toContain('private')
    log.end()
  })

  it("takes a required field only from the event's own properties, never one it inherits", () => {
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      kinds: { 'trip.c': kind({ level: 'info', fields: { constructor: 'number' } }) },
    })
    log.add('trip.c', { constructor: Number.NaN })
    expect(log.entries().at(-1)).toMatchObject({ k: 'log.unfit', d: { of: 'trip.c' } })
    log.end()
  })

  it('copies a list as a plain list, so a list that says something else when written gives only its numbers', () => {
    class Sneaky extends Array<number> {
      toJSON() {
        return ['private note text']
      }
    }
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      kinds: { 'trip.n': kind({ level: 'info', fields: { n: { each: 'number' } } }) },
    })
    log.add('trip.n', { n: Sneaky.from([1, 2]) })
    expect(log.entries().at(-1)?.d).toEqual({ n: [1, 2] })
    expect(JSON.stringify(log.entries())).not.toContain('private')
    log.end()
  })

  it('takes nothing more once it has ended', () => {
    const lines: string[] = []
    vi.spyOn(console, 'info').mockImplementation(line => void lines.push(String(line)))
    const log = make({ preset: 'test' })
    log.end()
    log.add('sync.pull', { ms: 5, outcome: 'ok' })
    expect(log.entries().some(e => e.k === 'sync.pull')).toBe(false)
    expect(lines.some(line => line.includes('sync.pull'))).toBe(false)
  })

  it('cannot be declared but through kind(), so its fields are always checked', () => {
    // @ts-expect-error a kind written out by hand skips the check of its fields
    const direct: Kind<{ text: 'text' }> = { level: 'info', fields: { text: 'text' } }
    expect(direct).toBeDefined()
  })

  it('gives out a copy of its events, so changing it changes neither the log nor a report', async () => {
    const log = make()
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    const given = log.entries()
    expect(() => Object.assign(given as LogEvent[], { 0: { ...given[0], d: { note: 'private note' } } })).toThrow()
    Object.freeze(log.entries())
    log.add('sync.pull', { ms: 2, outcome: 'ok' })
    expect(await log.bundle()).not.toContain('private note')
    expect(
      log
        .entries()
        .filter(e => e.k === 'sync.pull')
        .at(-1)?.d.ms,
    ).toBe(2)
    log.end()
  })

  it('keeps its own frozen copy of each event', async () => {
    const log = make()
    const given = { ms: 40, outcome: 'ok' as const }
    log.add('sync.pull', given)
    given.ms = 99
    const event = log.entries().at(-1)!
    expect(event.d.ms).toBe(40)
    expect(Object.isFrozen(event) && Object.isFrozen(event.d)).toBe(true)
    log.end()
  })

  it('leaves out an event too large to keep or send, and says so', () => {
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      kinds: {
        'trip.samples': kind({ level: 'info', fields: { samples: { each: 'number' } } }),
      },
    })
    log.add('trip.samples', { samples: Array.from({ length: 20_000 }, () => 1000) })
    expect(log.entries().some(e => e.k === 'trip.samples')).toBe(false)
    expect(log.entries().at(-1)).toMatchObject({ k: 'log.large', d: { of: 'trip.samples' } })
    log.end()
  })

  it('is refused a kind name the relay would not take', () => {
    const long = { [`sync.${'x'.repeat(70)}`]: kind({ level: 'info', fields: { n: 'number' } }) }
    expect(() => createLog({ version: '1', storage: null, kinds: long })).toThrow(/at most 64/)
    const spaced = { 'sync.has space': kind({ level: 'info', fields: { n: 'number' } }) }
    expect(() => createLog({ version: '1', storage: null, kinds: spaced })).toThrow(/group\.name/)
  })

  it("is refused a kind that uses one of Earshot's groups, so the app's events never pass for Earshot's", () => {
    const taken = { 'glasses.draw': kind({ level: 'info', fields: { n: 'number' } }) }
    // @ts-expect-error the types refuse it as well
    expect(() => createLog({ version: '1', storage: null, kinds: taken })).toThrow(/glasses\./)
  })

  it('throws for a kind the log was not told of', async () => {
    const log = make()
    // @ts-expect-error not a kind
    expect(() => log.add('sync.nope', {})).toThrow(/sync\.nope/)
    log.end()
  })
})

describe('failureOf', () => {
  it("keeps an error's name only when it is one of a fixed list, since a name can be any text", () => {
    const named = Object.assign(new Error('x'), { name: 'Private note about Sam' })
    expect(failureOf(named)).toEqual({ err: 'other' })
    expect(failureOf(Object.assign(new TypeError('Failed to fetch'), { status: 503 }))).toEqual({ err: 'TypeError', status: 503 })
  })
})

describe('failureOf, with an error that fights back', () => {
  it('gives other when reading the error throws', () => {
    const hostile = Object.defineProperty(new Error('x'), 'status', {
      get: () => {
        throw new Error('no')
      },
    })
    expect(failureOf(hostile)).toEqual({ err: 'Error' })
  })
})

describe('scrub and errorFields', () => {
  it('cut tokens, ids and addresses out of text before it is logged', () => {
    expect(scrub('bad ticket abcdefghijklmnop0123 here')).toBe('bad ticket … here')
    expect(scrub('a'.repeat(100), 10)).toBe('…')
    expect(scrub('he said "hi" <b>', 40)).toBe('he said hi b')
    const fields = errorFields(new TypeError('Failed to fetch "deploy the private branch" https://relay.example/x?token=1'))
    expect(fields).toEqual({ err: 'TypeError', msg: 'Failed to fetch …' })
    expect(errorFields('a string')).toEqual({ err: 'unknown' })
  })

  it('give what they can read of an error whose name or message throws or is no text, and never throw themselves', () => {
    const unreadable = Object.defineProperty(new Error('sync failed'), 'message', {
      get() {
        throw new Error('unavailable')
      },
    })
    const numbered = Object.assign(new Error('x'), { message: 7, name: 9 }) as unknown as Error
    expect(errorFields(unreadable)).toEqual({ err: 'Error' })
    expect(errorFields(numbered)).toEqual({ err: 'unknown' })
  })
})

describe('presets', () => {
  it('in production keeps a detail event out, and counts it every ten minutes', async () => {
    const log = make({ preset: 'production' })
    await loadedOf(log)
    log.add('sync.tick', { n: 1 })
    log.add('sync.tick', { n: 2 })
    expect(kindsOf(log.entries())).not.toContain('sync.tick')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const counts = log.entries().find(e => e.k === 'log.counts')
    expect(counts?.d).toEqual({ windowMs: 600_000, kinds: [{ of: 'sync.tick', n: 2 }] })
    log.end()
  })

  it('in production counts each kind under its whole name, however long its parts', async () => {
    const own = {
      'timer.scheduleNotification': kind({ level: 'info', detail: true, fields: {} }),
      'timer.scheduleCancellation': kind({ level: 'info', detail: true, fields: {} }),
    }
    const log = createLog({ version: '1', storage: null, preset: 'production', kinds: own })
    log.add('timer.scheduleNotification', {})
    log.add('timer.scheduleCancellation', {})
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const counted = log.entries().flatMap(e => (e.k === 'log.counts' ? (e.d.kinds as { of: string }[]).map(one => one.of) : []))
    expect(counted.sort()).toEqual(['timer.scheduleCancellation', 'timer.scheduleNotification'])
    log.end()
  })

  it('in production keeps every count of a window, over as many events as their size takes', async () => {
    const own = Object.fromEntries(
      Array.from({ length: 140 }, (_, i) => [
        `timer.phase${String(i).padStart(3, '0')}`,
        kind({ level: 'info', detail: true, fields: {} }),
      ]),
    )
    const log = createLog({ version: '1', storage: null, preset: 'production', kinds: own })
    for (const k of Object.keys(own)) log.add(k as never, {} as never)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const counted = log.entries().flatMap(e => (e.k === 'log.counts' ? (e.d.kinds as { of: string; n: number }[]) : []))
    expect(new Set(counted.map(one => one.of)).size).toBe(140)
    expect(kindsOf(log.entries())).not.toContain('log.large')
    log.end()
  })

  it('names the kind whole in what it says it dropped, found too large or could not fit, however long its parts', async () => {
    const own = {
      'inventory.reconciliationStarted': kind({ level: 'info', fields: { n: 'number' } }),
      'inventory.reconciliationFinished': kind({ level: 'info', fields: { xs: { each: 'number' } } }),
    }
    const log = createLog({ version: '1', storage: null, preset: 'production', kinds: own })
    for (let i = 0; i < 3; i++) log.capped('scan', { max: 1, windowMs: 1_000 }, 'inventory.reconciliationStarted', { n: i })
    log.add('inventory.reconciliationFinished', { xs: Array.from({ length: 2_000 }, (_, i) => i) })
    log.add('inventory.reconciliationStarted', {} as never)
    await vi.advanceTimersByTimeAsync(2_000)
    const named = (k: string) =>
      log
        .entries()
        .filter(e => e.k === k)
        .map(e => e.d.of)
    expect([named('log.dropped'), named('log.large'), named('log.unfit')]).toEqual([
      ['inventory.reconciliationStarted'],
      ['inventory.reconciliationFinished'],
      ['inventory.reconciliationStarted'],
    ])
    log.end()
  })

  it('in development keeps every detail event', async () => {
    const log = make()
    log.add('sync.tick', { n: 1 })
    expect(kindsOf(log.entries())).toContain('sync.tick')
    log.end()
  })

  it('lets the app set a group to detail in production, or to off', async () => {
    const detailed = make({ preset: 'production', groups: { sync: 'detail' } })
    detailed.add('sync.tick', { n: 1 })
    expect(kindsOf(detailed.entries())).toContain('sync.tick')
    detailed.end()
    const off = make({ groups: { sync: 'off' } })
    off.add('sync.pull', { ms: 1, outcome: 'ok' })
    expect(kindsOf(off.entries())).not.toContain('sync.pull')
    off.end()
  })

  it("never lets the log's own group be off: its events say what the log left out", () => {
    expect(() => make({ groups: { log: 'off' } })).toThrow(/log/)
  })

  it('in test keeps nothing in the store and writes each event to the console, tagged', async () => {
    const lines: string[] = []
    vi.spyOn(console, 'info').mockImplementation(line => void lines.push(String(line)))
    const log = make({ preset: 'test' })
    await loadedOf(log)
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(place.writes).toEqual([])
    const line = lines.find(l => l.includes('sync.pull'))!
    expect(line.startsWith(`${LOG_TAG} `)).toBe(true)
    expect(JSON.parse(line.slice(LOG_TAG.length + 1)).k).toBe('sync.pull')
    log.end()
  })
})

describe('how much', () => {
  it('in production caps a key in its window and then says how many it left out', async () => {
    const log = make({ preset: 'production' })
    for (let i = 0; i < 5; i++) log.capped('pulls', { max: 2, windowMs: 10_000 }, 'sync.pull', { ms: i, outcome: 'ok' })
    expect(log.entries().filter(e => e.k === 'sync.pull')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(10_000)
    log.capped('pulls', { max: 2, windowMs: 10_000 }, 'sync.pull', { ms: 9, outcome: 'ok' })
    expect(log.entries().find(e => e.k === 'log.dropped')?.d).toEqual({ of: 'sync.pull', n: 3, windowMs: 10_000 })
    log.end()
  })

  it('names the kind it left out, never the key, which may be a target', async () => {
    const log = make({ preset: 'production' })
    for (let i = 0; i < 3; i++) log.capped('Sam at the clinic', { max: 1, windowMs: 10_000 }, 'sync.pull', { ms: i, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(JSON.stringify(log.entries())).not.toContain('Sam')
    log.end()
  })

  it('in production does not let events it keeps out use up the cap of those it keeps', () => {
    const log = make({ preset: 'production' })
    for (let i = 0; i < 10; i++) log.capped('same', { max: 2, windowMs: 10_000 }, 'sync.tick', { n: i })
    log.capped('same', { max: 2, windowMs: 10_000 }, 'sync.pull', { ms: 1, outcome: 'ok' })
    expect(log.entries().filter(e => e.k === 'sync.pull')).toHaveLength(1)
    log.end()
  })

  it("caps each kind apart, so an app's key never uses up Earshot's", () => {
    const log = make({ preset: 'production' })
    for (let i = 0; i < 3; i++) log.capped('draw', { max: 1, windowMs: 10_000 }, 'sync.pull', { ms: i, outcome: 'ok' })
    log.capped('draw', { max: 1, windowMs: 10_000 }, 'sync.state', { on: true })
    expect(log.entries().filter(e => e.k === 'sync.state')).toHaveLength(1)
    log.end()
  })

  it('decides whether an event is detail from what it keeps, so the cap and the write agree', () => {
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'production',
      kinds: { 'trip.note': kind({ level: 'info', detail: d => d.note.length > 150, fields: { note: 'text' } }) },
    })
    for (let i = 0; i < 5; i++) log.capped('notes', { max: 2, windowMs: 10_000 }, 'trip.note', { note: scrub('a b '.repeat(50), 200) })
    expect(log.entries().filter(e => e.k === 'trip.note')).toHaveLength(2)
    log.end()
  })

  it('in development leaves caps off, so a test sees every event', () => {
    const log = make()
    for (let i = 0; i < 5; i++) log.capped('pulls', { max: 2, windowMs: 10_000 }, 'sync.pull', { ms: i, outcome: 'ok' })
    expect(log.entries().filter(e => e.k === 'sync.pull')).toHaveLength(5)
    log.end()
  })

  it('logs a changing value once at first, at each change, and never while it holds', () => {
    const log = make()
    for (const on of [true, true, false, false, true]) log.changed('link', 'sync.state', { on })
    expect(
      log
        .entries()
        .filter(e => e.k === 'sync.state')
        .map(e => e.d),
    ).toEqual([{ on: true }, { on: false }, { on: true }])
    log.end()
  })

  it('compares only the fields it keeps, so what the kind does not list never makes a change', () => {
    const log = make()
    log.changed('link', 'sync.state', { on: true, sampledAt: 1 } as never)
    log.changed('link', 'sync.state', { on: true, sampledAt: 2 } as never)
    expect(log.entries().filter(e => e.k === 'sync.state')).toHaveLength(1)
    log.end()
  })

  it('remembers the last value of a thousand keys at most, the oldest let go first', () => {
    const log = make({ maxEvents: 5_000 })
    for (let i = 0; i <= 1_000; i++) log.changed(`interval ${i}`, 'sync.state', { on: true })
    log.changed('interval 0', 'sync.state', { on: true })
    log.changed('interval 1000', 'sync.state', { on: true })
    expect(log.entries().filter(e => e.k === 'sync.state')).toHaveLength(1_002)
    log.end()
  })

  it('remembers no value it could not log, so the same one too large is said again', () => {
    const own = { 'sync.blob': kind({ level: 'info', fields: { xs: { each: 'number' } } }) }
    const log = createLog({ version: '1', storage: null, preset: 'development', kinds: own })
    const xs = Array.from({ length: 2_000 }, (_, i) => i)
    log.changed('blob', 'sync.blob', { xs })
    log.changed('blob', 'sync.blob', { xs })
    expect(log.entries().filter(e => e.k === 'log.large')).toHaveLength(2)
    log.end()
  })

  it('keeps the last value it logged when a value too large to log comes between', () => {
    const own = { 'sync.blob': kind({ level: 'info', fields: { xs: { each: 'number' } } }) }
    const log = createLog({ version: '1', storage: null, preset: 'development', kinds: own })
    log.changed('blob', 'sync.blob', { xs: [1] })
    log.changed('blob', 'sync.blob', { xs: Array.from({ length: 2_000 }, (_, i) => i) })
    log.changed('blob', 'sync.blob', { xs: [1] })
    expect([log.entries().filter(e => e.k === 'sync.blob').length, log.entries().filter(e => e.k === 'log.large').length]).toEqual([1, 1])
    log.end()
  })

  it('keeps the last value it logged when a value it only counts comes between', () => {
    const own = { 'sync.level': kind({ level: 'info', detail: d => d.n === 2, fields: { n: 'number' } }) }
    const log = createLog({ version: '1', storage: null, preset: 'production', kinds: own })
    log.changed('level', 'sync.level', { n: 1 })
    log.changed('level', 'sync.level', { n: 2 })
    log.changed('level', 'sync.level', { n: 1 })
    expect(
      log
        .entries()
        .filter(e => e.k === 'sync.level')
        .map(e => e.d.n),
    ).toEqual([1])
    log.end()
  })

  it('keeps no more events and no older ones than it was told', async () => {
    const log = make({ maxEvents: 10, maxDays: 1 })
    await loadedOf(log)
    for (let i = 0; i < 20; i++) log.add('sync.pull', { ms: i, outcome: 'ok' })
    expect(log.entries()).toHaveLength(10)
    vi.setSystemTime(Date.now() + 25 * 3_600_000)
    log.add('sync.pull', { ms: 99, outcome: 'ok' })
    expect(log.entries().every(e => e.t >= Date.now() - 86_400_000)).toBe(true)
    log.end()
  })
})

describe('kept across launches', () => {
  it("restores the last launch's events from the store and says how many it found", async () => {
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { ms: 7, outcome: 'ok' })
    first.end()
    await settle()
    const second = make()
    await loadedOf(second)
    expect(second.entries().some(e => e.k === 'sync.pull' && e.d.ms === 7)).toBe(true)
    expect(second.entries().findLast(e => e.k === 'app.boot')?.d).toEqual({ v: '1.2.3', preset: 'development' })
    expect(second.entries().findLast(e => e.k === 'log.kept')?.d).toMatchObject({ fresh: false })
    second.end()
  })

  it('says the last launch ended uncleanly when it never went to the background or exited, and when it was last alive', async () => {
    const first = make()
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(40_000)
    first.add('sync.pull', { ms: 7, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    const alive = Date.now()
    await vi.advanceTimersByTimeAsync(20_000)
    const second = make()
    await loadedOf(second)
    const unclean = second.entries().find(e => e.k === 'app.unclean')
    expect((unclean?.d as { aliveMinutesAgo: number }).aliveMinutesAgo).toBeLessThanOrEqual(
      Math.ceil((Date.now() - alive + 30_000) / 60_000),
    )
    expect(JSON.stringify(unclean)).not.toContain('sync.pull')
    first.end()
    second.end()
  })

  it('does not call an exit unclean', async () => {
    const first = make()
    await loadedOf(first)
    page.dispatchEvent(new Event('pagehide'))
    first.end()
    await settle()
    const second = make()
    await loadedOf(second)
    expect(kindsOf(second.entries())).not.toContain('app.unclean')
    second.end()
  })

  it('gives events from an earlier launch frozen too', async () => {
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { ms: 5, outcome: 'ok' })
    first.end()
    await settle()
    const second = make()
    await loadedOf(second)
    const restored = second.entries().find(e => e.k === 'sync.pull')!
    expect(Object.isFrozen(restored) && Object.isFrozen(restored.d)).toBe(true)
    second.end()
  })

  it('clears the segments a smaller ring no longer uses', async () => {
    const first = make({ maxEvents: 1_000 })
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(1_000)
    for (let i = 0; i < 2_000; i++) first.add('sync.pull', { ms: i, outcome: 'ok' })
    first.end()
    await settle()
    expect(await store.get('earshot.log.3')).toContain('sync.pull')
    const second = make({ maxEvents: 100 })
    await loadedOf(second)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(await store.get('earshot.log.3')).toBe('')
    second.end()
  })

  it('loads while the glasses are quiet only for short gaps, since the glasses wake it when they go quiet', async () => {
    let quiet = false
    const log = make()
    quietWhen(log, () => quiet)
    const gaps = setInterval(() => {
      quiet = true
      wakeLog(log)
      setTimeout(() => (quiet = false), 5)
    }, 100)
    let loaded = false
    void loadedOf(log).then(() => (loaded = true))
    await vi.advanceTimersByTimeAsync(20_000)
    clearInterval(gaps)
    expect(loaded).toBe(true)
    log.end()
  })

  it('clears at most two slots a smaller ring retires at each write', async () => {
    const first = make({ maxEvents: 1_000 })
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(1_000)
    for (let i = 0; i < 2_000; i++) first.add('sync.pull', { ms: i, outcome: 'ok' })
    first.end()
    await settle()
    const second = make({ maxEvents: 10 })
    await loadedOf(second)
    const issued: string[] = []
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => (issued.push(key), set(key, value))
    place.hold = true
    await vi.advanceTimersByTimeAsync(6_000)
    expect(issued.filter(key => /^earshot\.log\.\d+$/.test(key)).length).toBeLessThanOrEqual(3)
    place.hold = false
    await vi.advanceTimersByTimeAsync(20_000)
    second.end()
  })

  it('at its end records a smaller ring also when its first write of the size is refused', async () => {
    await store.set('earshot.log.ring', '5')
    const set = place.setLocalStorage
    let refused = false
    place.setLocalStorage = async (key, value) => (key === 'earshot.log.ring' && !refused ? ((refused = true), false) : set(key, value))
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    log.end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect([refused, await store.get('earshot.log.ring')]).toEqual([true, '2'])
  })

  it('starts no next write while one of the last is still on its way, also when another of them was refused', async () => {
    await store.set('earshot.log.ring', '6')
    const issued: string[] = []
    let release = () => {}
    let held = false
    let refused = false
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => {
      issued.push(key)
      if (key === 'earshot.log.2' && !held) {
        held = true
        await new Promise<void>(go => (release = go))
      }
      if (key === 'earshot.log.3' && !refused) {
        refused = true
        return false
      }
      return set(key, value)
    }
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(10_000)
    expect([refused, issued.filter(key => /^earshot\.log\.\d+$/.test(key)).length]).toEqual([true, 3])
    release()
    await vi.advanceTimersByTimeAsync(10_000)
    log.end()
  })

  it('at its end tries its last write twice at most, however often the glasses go quiet', async () => {
    await store.set('earshot.log.ring', '6')
    let tries = 0
    place.setLocalStorage = async key => {
      if (key === 'earshot.log.0') tries++
      return false
    }
    let quiet = true
    const log = make({ maxEvents: 10 })
    quietWhen(log, () => quiet)
    await loadedOf(log)
    quiet = false
    log.end()
    for (let i = 0; i < 5; i++) {
      quiet = true
      wakeLog(log)
      await settle()
      quiet = false
    }
    expect(tries).toBe(2)
  })

  it('at its end tries its last write twice at most, also when the network goes while one is on its way', async () => {
    let tries = 0
    let release = () => {}
    place.setLocalStorage = async key => {
      if (key === 'earshot.log.0' && ++tries === 1) await new Promise<void>(go => (release = go))
      return false
    }
    const log = make()
    await loadedOf(log)
    log.end()
    await settle()
    expect(tries).toBe(1)
    page.dispatchEvent(new Event('offline'))
    release()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tries).toBe(2)
  })

  it('takes a clean exit kept in a slot a smaller ring has not cleared yet as a clean end', async () => {
    const session = 'a'.repeat(16)
    const line = (n: number, k: string, d: object) => JSON.stringify({ t: Date.now(), s: session, n, k, l: 'info', d, g: n })
    await store.set('earshot.log.0', line(1, 'app.boot', { v: '1.2.3', preset: 'development' }))
    await store.set('earshot.log.2', line(2, 'app.exit', { why: 'leave' }))
    await store.set('earshot.log.ring', '5')
    await store.set('earshot.log.alive', `${session}:${Date.now()}:2`)
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    expect(kindsOf(log.entries())).not.toContain('app.unclean')
    log.end()
  })

  it('goes on in no slot past the ring it may use, also when the newest events lie there', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'b'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { ms: 1, outcome: 'ok' }, g: 9 })
    await store.set('earshot.log.2', line)
    const issued: string[] = []
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => (issued.push(key), key === 'earshot.log.ring' ? false : set(key, value))
    const log = make({ maxEvents: 500 })
    await loadedOf(log)
    log.add('sync.pull', { ms: 2, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect([issued.some(key => /^earshot\.log\.[01]$/.test(key)), issued.includes('earshot.log.2')]).toEqual([true, false])
    log.end()
  })

  it('says the last launch ended uncleanly when a slot a smaller ring has not cleared yet holds its return to the front, and keeps nothing of that slot', async () => {
    const session = 'a'.repeat(16)
    const line = (n: number, k: string) => JSON.stringify({ t: Date.now(), s: session, n, k, l: 'info', d: { via: 'page' }, g: n })
    await store.set('earshot.log.0', line(2, 'app.background'))
    await store.set('earshot.log.2', line(3, 'app.foreground'))
    await store.set('earshot.log.ring', '5')
    await store.set('earshot.log.alive', `${session}:${Date.now()}:3`)
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    expect(kindsOf(log.entries())).toContain('app.unclean')
    expect(
      log
        .entries()
        .filter(e => e.s === session)
        .map(e => e.k),
    ).toEqual(['app.background'])
    log.end()
  })

  it('goes on in an empty slot of the ring it may use rather than over one that holds events', async () => {
    const line = (n: number, g: number) =>
      JSON.stringify({ t: Date.now(), s: 'b'.repeat(16), n, k: 'sync.pull', l: 'info', d: { ms: n, outcome: 'ok' }, g })
    await store.set('earshot.log.1', line(1, 5))
    await store.set('earshot.log.2', line(2, 9))
    const log = make({ maxEvents: 500 })
    await loadedOf(log)
    log.add('sync.pull', { ms: 3, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(10_000)
    log.end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await store.get('earshot.log.1')).toContain('"ms":1')
  })

  it('goes on in an empty slot rather than over one it could not read', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'b'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { ms: 1, outcome: 'ok' }, g: 5 })
    await store.set('earshot.log.0', line)
    await store.set('earshot.log.ring', '2')
    const get = place.getLocalStorage
    let failed = false
    place.getLocalStorage = async key => {
      if (key === 'earshot.log.0' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(10_000)
    log.end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect([failed, await store.get('earshot.log.0'), await store.get('earshot.log.1')]).toEqual([
      true,
      expect.stringContaining('"ms":1'),
      expect.stringContaining('app.boot'),
    ])
  })

  it('goes on in an empty slot when the open segment fills, rather than over a slot that holds events', async () => {
    const line = (n: number, g: number) =>
      JSON.stringify({ t: Date.now(), s: 'b'.repeat(16), n, k: 'sync.pull', l: 'info', d: { ms: n, outcome: 'ok' }, g })
    const full: string[] = []
    for (let n = 1; [...full, line(n, n + 100)].join('\n').length < 63_990; n++) full.push(line(n, n + 100))
    await store.set('earshot.log.0', full.join('\n'))
    const older = line(1, 1)
    await store.set('earshot.log.1', older)
    await store.set('earshot.log.ring', '4')
    const log = make({ maxEvents: 700 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(10_000)
    log.end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect([await store.get('earshot.log.1'), await store.get('earshot.log.2')]).toEqual([older, expect.stringContaining('app.boot')])
  })

  it('says the last launch ended uncleanly by its latest lifecycle event, also one older than the log keeps', async () => {
    const session = 'a'.repeat(16)
    const line = (n: number, k: string, t: number) => JSON.stringify({ t, s: session, n, k, l: 'info', d: { via: 'page' }, g: n })
    await store.set(
      'earshot.log.0',
      [line(2, 'app.background', Date.now()), line(3, 'app.foreground', Date.now() - 4 * 86_400_000)].join('\n'),
    )
    await store.set('earshot.log.alive', `${session}:${Date.now()}:3`)
    const log = make()
    await loadedOf(log)
    expect(kindsOf(log.entries())).toContain('app.unclean')
    log.end()
  })

  it('looks for the launch that ended uncleanly among every stored line when the alive key cannot be read', async () => {
    const fields: Record<string, object> = { 'app.boot': { v: '1.2.3', preset: 'development' }, 'app.exit': { why: 'leave' } }
    const line = (s: string, n: number, k: string, g: number) => JSON.stringify({ t: Date.now(), s, n, k, l: 'info', d: fields[k], g })
    await store.set('earshot.log.0', [line('a'.repeat(16), 1, 'app.boot', 1), line('a'.repeat(16), 2, 'app.exit', 2)].join('\n'))
    await store.set('earshot.log.2', line('c'.repeat(16), 1, 'app.boot', 5))
    await store.set('earshot.log.ring', '5')
    const get = place.getLocalStorage
    place.getLocalStorage = async key => {
      if (key === 'earshot.log.alive') throw new Error('busy')
      return get(key)
    }
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    expect(kindsOf(log.entries())).toContain('app.unclean')
    expect(log.entries().some(e => e.s === 'c'.repeat(16))).toBe(false)
    log.end()
  })

  it('as the page goes while it ends, tries again the moment a write is refused, twice in all', async () => {
    let tries = 0
    let release = (_: boolean) => {}
    place.setLocalStorage = async key => {
      if (key !== 'earshot.log.0') return true
      if (++tries === 1) return new Promise<boolean>(done => (release = done))
      return false
    }
    const log = make()
    await loadedOf(log)
    log.end()
    await settle()
    page.dispatchEvent(new Event('pagehide'))
    release(false)
    await settle()
    expect(tries).toBe(2)
  })

  it('says the last launch ended uncleanly when its exit is not an event its schema takes', async () => {
    const session = 'a'.repeat(16)
    const line = (n: number, k: string, d: object) => JSON.stringify({ t: Date.now(), s: session, n, k, l: 'info', d, g: n })
    await store.set('earshot.log.0', [line(1, 'app.boot', { v: '1.2.3', preset: 'development' }), line(2, 'app.exit', {})].join('\n'))
    await store.set('earshot.log.alive', `${session}:${Date.now()}:2`)
    const log = make()
    await loadedOf(log)
    expect(kindsOf(log.entries())).toContain('app.unclean')
    log.end()
  })

  it('lets go of its storage once it has written its last, and leaves the hold of a log after it alone', async () => {
    const a = make()
    await loadedOf(a)
    a.end()
    const b = make()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(heldBy(place)).toBe(true)
    b.end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(heldBy(place)).toBe(false)
  })

  it.each([
    ['with', true],
    ['without', false],
  ])('loads, and hands its storage on, when a stored line has an order that is no number, %s an alive key', async (_, alive) => {
    const line = (s: string, n: number, g: unknown) =>
      JSON.stringify({ t: Date.now(), s, n, k: 'app.boot', l: 'info', d: { v: '1.2.3', preset: 'development' }, g })
    await store.set('earshot.log.0', [line('a'.repeat(16), 1, 1), line('c'.repeat(16), 1, { valueOf: 0, toString: 0 })].join('\n'))
    if (alive) await store.set('earshot.log.alive', `${'a'.repeat(16)}:${Date.now()}:1`)
    const first = make()
    let loaded = 0
    void loadedOf(first).then(() => loaded++)
    await vi.advanceTimersByTimeAsync(1_000)
    first.end()
    const second = make()
    void loadedOf(second).then(() => loaded++)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(loaded).toBe(2)
    second.end()
  })

  it('as the page goes while it ends, starts a write that waits for quiet glasses at once', async () => {
    let quiet = true
    const log = make()
    quietWhen(log, () => quiet)
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    place.writes.length = 0
    log.end()
    quiet = false
    await settle()
    expect(place.writes).toEqual([])
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect(place.writes.some(key => /^earshot\.log\.\d+$/.test(key))).toBe(true)
  })

  it('numbers a launch past the orders in slots a smaller ring has not cleared, so a crash after it is still found', async () => {
    const line = (n: number, k: string, d: object, g: number) => JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n, k, l: 'info', d, g })
    await store.set(
      'earshot.log.2',
      [line(1, 'app.boot', { v: '1.2.3', preset: 'development' }, 2 ** 32 + 9), line(2, 'app.exit', { why: 'leave' }, 2 ** 32 + 10)].join(
        '\n',
      ),
    )
    await store.set('earshot.log.ring', '5')
    const get = place.getLocalStorage
    place.getLocalStorage = async key => {
      if (key === 'earshot.log.alive') throw new Error('busy')
      return get(key)
    }
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const crashed = make({ maxEvents: 10 })
    await loadedOf(crashed)
    await vi.advanceTimersByTimeAsync(6_000)
    const next = make({ maxEvents: 10 })
    await loadedOf(next)
    expect(kindsOf(next.entries())).toContain('app.unclean')
    crashed.end()
    next.end()
  })

  it('numbers a launch past a stored line of a kind it no longer has, and keeps that line out of the log', async () => {
    const order = 3 * 2 ** 32 + 42
    await store.set('earshot.log.2', JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 1, k: 'scan.hit', l: 'info', d: {}, g: order }))
    await store.set('earshot.log.ring', '5')
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    const boot = ((await store.get('earshot.log.0')) ?? '').split('\n').map(line => JSON.parse(line) as { k: string; g: number })
    expect(boot.find(e => e.k === 'app.boot')!.g).toBeGreaterThan(order)
    expect(kindsOf(log.entries())).not.toContain('scan.hit')
    log.end()
  })

  it('loads a ring of many slots full of events, and hands its storage on', async () => {
    const line = (n: number) => JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n, k: 'sync.tick', l: 'info', d: { n }, g: n })
    for (let slot = 1; slot <= 300; slot++)
      await store.set(`earshot.log.${slot}`, Array.from({ length: 500 }, (_, i) => line(slot * 1_000 + i)).join('\n'))
    await store.set('earshot.log.ring', '301')
    const first = make({ maxEvents: 10 })
    let loaded = 0
    void first.bundle().then(() => loaded++)
    await vi.advanceTimersByTimeAsync(5_000)
    first.end()
    const second = make({ maxEvents: 10 })
    void loadedOf(second).then(() => loaded++)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(loaded).toBe(2)
    second.end()
  }, 30_000)

  it('writes at once once it has loaded when the page went while it loaded', async () => {
    let release = () => {}
    const get = place.getLocalStorage
    place.getLocalStorage = async key => {
      if (key === 'earshot.log.0') await new Promise<void>(go => (release = go))
      return get(key)
    }
    let quiet = true
    const log = make()
    quietWhen(log, () => quiet)
    await settle()
    quiet = false
    page.dispatchEvent(new Event('pagehide'))
    place.writes.length = 0
    release()
    await vi.advanceTimersByTimeAsync(50)
    expect(place.writes.some(key => /^earshot\.log\.\d+$/.test(key))).toBe(true)
    log.end()
  })

  it('loads a ring of many slots it keeps, full of events, and hands its storage on', async () => {
    const line = (n: number) => JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n, k: 'sync.tick', l: 'info', d: { n }, g: n })
    for (let slot = 0; slot < 180; slot++)
      await store.set(`earshot.log.${slot}`, Array.from({ length: 400 }, (_, i) => line(slot * 1_000 + i + 1)).join('\n'))
    const first = make({ maxEvents: 48_000 })
    let loaded = 0
    void loadedOf(first).then(() => loaded++)
    await vi.advanceTimersByTimeAsync(5_000)
    first.end()
    const second = make({ maxEvents: 48_000 })
    void loadedOf(second).then(() => loaded++)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(loaded).toBe(2)
    second.end()
  }, 30_000)

  it('is refused a maxEvents whose ring would need more slots than a ring size can name', () => {
    expect(() => make({ maxEvents: 2_666_401 })).toThrow(RangeError)
  })

  it.each([NaN, 0, -1, 1.5, Infinity])(
    'is refused a maxEvents of %s, and leaves the ring size kept on the phone alone',
    async maxEvents => {
      await store.set('earshot.log.ring', '5')
      expect(() => make({ maxEvents })).toThrow(RangeError)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await store.get('earshot.log.ring')).toBe('5')
    },
  )

  it.each([NaN, 0, -1, Infinity])('is refused a maxDays of %s', maxDays => {
    expect(() => make({ maxDays })).toThrow(RangeError)
  })

  it('decides a clean end by the latest lifecycle line of the session, whichever slot it is read from first', async () => {
    const session = 'a'.repeat(16)
    const line = (n: number, k: string, d: object) => JSON.stringify({ t: Date.now(), s: session, n, k, l: 'info', d, g: n })
    await store.set('earshot.log.2', line(5, 'app.exit', { why: 'leave' }))
    await store.set('earshot.log.3', line(3, 'app.foreground', { via: 'page' }))
    await store.set('earshot.log.ring', '5')
    await store.set('earshot.log.alive', `${session}:${Date.now()}:5`)
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    expect(kindsOf(log.entries())).not.toContain('app.unclean')
    log.end()
  })

  it('logs the exit of a page that goes away when the app ended the log first, in a listener of its own, so the next launch finds no crash', async () => {
    let end = () => {}
    page.addEventListener('pagehide', () => end())
    const first = make()
    end = () => first.end()
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(6_000)
    page.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(5_000)
    const next = make()
    await loadedOf(next)
    expect(kindsOf(next.entries())).not.toContain('app.unclean')
    next.end()
  })

  it('logs the exit of a page that goes away while it loads, when the app ended the log first in a listener of its own', async () => {
    let end = () => {}
    page.addEventListener('pagehide', () => end())
    const first = make()
    end = () => first.end()
    page.dispatchEvent(new Event('pagehide'))
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(5_000)
    const next = make()
    await loadedOf(next)
    expect(kindsOf(next.entries())).not.toContain('app.unclean')
    next.end()
  })

  it('keeps every event logged while it loads, beyond maxEvents, so a page leaving then is no crash at the next launch', async () => {
    const first = make({ maxEvents: 1, preset: 'production' })
    page.dispatchEvent(new Event('pagehide'))
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(5_000)
    const next = make()
    await loadedOf(next)
    expect(kindsOf(next.entries())).not.toContain('app.unclean')
    first.end()
    next.end()
  })

  it('writes every event logged while it loads that maxEvents keeps, also more than a thousand', async () => {
    let release = () => {}
    const get = place.getLocalStorage
    place.getLocalStorage = async key => {
      if (key === 'earshot.log.0') await new Promise<void>(go => (release = go))
      return get(key)
    }
    const first = make({ maxEvents: 2_000 })
    await settle()
    for (let i = 0; i < 1_001; i++) first.add('sync.pull', { ms: i, outcome: 'ok' })
    place.getLocalStorage = get
    release()
    await loadedOf(first)
    first.end()
    await vi.advanceTimersByTimeAsync(5_000)
    const next = make({ maxEvents: 2_000 })
    await loadedOf(next)
    const kept = next.entries().filter(e => e.k === 'sync.pull' && e.s === first.entries()[0]?.s)
    expect(kept.length).toBe(1_001)
    next.end()
  })

  it('logs no exit of a page leaving once a later log holds its storage, as that one numbers past it already', async () => {
    let busy = false
    const first = make()
    quietWhen(first, () => !busy)
    await loadedOf(first)
    await vi.advanceTimersByTimeAsync(6_000)
    first.add('sync.pull', { ms: 1, outcome: 'ok' })
    busy = true
    first.end()
    await settle()
    const second = make()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect(first.entries().filter(e => e.k === 'app.exit' && e.s === first.entries()[0]?.s)).toEqual([])
    busy = false
    await vi.advanceTimersByTimeAsync(5_000)
    second.end()
  })

  it('writes the open segment before any slot a smaller ring retires, also one whose clear was refused', async () => {
    await store.set('earshot.log.ring', '5')
    const issued: string[] = []
    let refused = false
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => {
      issued.push(key)
      if (key === 'earshot.log.2' && !refused) {
        refused = true
        return false
      }
      return set(key, value)
    }
    const log = make({ maxEvents: 10 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(refused).toBe(true)
    issued.length = 0
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    log.end()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(issued.find(key => /^earshot\.log\.\d+$/.test(key))).toBe('earshot.log.0')
  })

  it('uses only the one slot a ring size of one names until a larger size is recorded', async () => {
    await store.set('earshot.log.ring', '1')
    const issued: string[] = []
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => (issued.push(key), key === 'earshot.log.ring' ? false : set(key, value))
    const log = make({ maxEvents: 500 })
    await loadedOf(log)
    for (let i = 0; i < 1_000; i++) {
      log.add('sync.pull', { ms: i, outcome: 'ok' })
      if (i % 100 === 0) await vi.advanceTimersByTimeAsync(6_000)
    }
    await vi.advanceTimersByTimeAsync(6_000)
    expect([issued.includes('earshot.log.0'), issued.includes('earshot.log.1')]).toEqual([true, false])
    log.end()
  })

  it('uses no slot past the ring size on the phone until a larger size is recorded', async () => {
    await store.set('earshot.log.ring', '2')
    const issued: string[] = []
    const set = place.setLocalStorage
    place.setLocalStorage = async (key, value) => (issued.push(key), key === 'earshot.log.ring' ? false : set(key, value))
    const log = make({ maxEvents: 500 })
    await loadedOf(log)
    for (let i = 0; i < 2_000; i++) {
      log.add('sync.pull', { ms: i, outcome: 'ok' })
      if (i % 100 === 0) await vi.advanceTimersByTimeAsync(6_000)
    }
    await vi.advanceTimersByTimeAsync(6_000)
    expect([issued.includes('earshot.log.1'), issued.includes('earshot.log.2')]).toEqual([true, false])
    log.end()
  })

  it('at its end writes once the glasses are quiet, not while a draw waits', async () => {
    let busy = false
    const log = make()
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    busy = true
    place.writes.length = 0
    log.end()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(place.writes).toEqual([])
    busy = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(place.writes.length).toBeGreaterThan(0)
  })

  it('ended while it still loads, writes what it logged once it has loaded', async () => {
    let release = () => {}
    const reading = new Promise<void>(done => (release = done))
    const slow: EvenStorage = { ...place, getLocalStorage: async key => (await reading, place.getLocalStorage(key)) }
    const log = make({ storage: slow })
    log.add('sync.pull', { ms: 321, outcome: 'ok' })
    log.end()
    release()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await store.get('earshot.log.0')).toContain('"ms":321')
  })

  it('checks events from an earlier launch against the kinds it has now, so a field taken out is gone', async () => {
    const before = { 'sync.pull': kind({ level: 'info', fields: { ms: 'number', outcome: ['ok', 'failed'], label: 'text' } }) }
    const first = createLog({ version: '1', storage: place, preset: 'development', kinds: before })
    await loadedOf(first)
    first.add('sync.pull', { ms: 9, outcome: 'ok', label: scrub('Sam at the clinic') })
    first.end()
    await settle()
    const second = make()
    await loadedOf(second)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(JSON.stringify(second.entries())).not.toContain('Sam')
    expect(await store.get('earshot.log.0')).not.toContain('Sam')
    second.end()
  })

  it('drops a stored line that is not an event its schema takes', async () => {
    const first = make()
    await loadedOf(first)
    first.end()
    await settle()
    const text = await store.get('earshot.log.0')
    await store.set(
      'earshot.log.0',
      `${text}\n${JSON.stringify({ t: Date.now(), s: 'aaaa0000', n: 1, k: 'sync.pull', l: 'info', d: [1] })}`,
    )
    const second = make()
    await loadedOf(second)
    expect(second.entries().some(e => e.s === 'aaaa0000')).toBe(false)
    second.end()
  })

  it('keeps no event older than it keeps, also behind a newer one when the clock went back', async () => {
    const log = make({ maxDays: 1 })
    await loadedOf(log)
    vi.setSystemTime(Date.now() - 2 * 86_400_000)
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    vi.setSystemTime(Date.now() + 2 * 86_400_000)
    expect(log.entries().some(e => e.k === 'sync.pull')).toBe(false)
    log.end()
  })

  it('waits for the earlier launches before it makes a report', async () => {
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { ms: 31, outcome: 'ok' })
    first.end()
    await settle()
    const second = make()
    const report = second.bundle()
    await vi.advanceTimersByTimeAsync(100)
    expect(await report).toContain('"ms":31')
    second.end()
  })

  it('at its end waits for a write on its way, and writes what came after it', async () => {
    const log = make()
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    const write = place.write
    const held: (() => void)[] = []
    place.write = (key: string, text: string) => new Promise<void>(done => void held.push(() => void write(key, text).then(done)))
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    place.write = write
    log.add('sync.pull', { ms: 654, outcome: 'ok' })
    log.end()
    held.splice(0).forEach(go => go())
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await store.get('earshot.log.0')).toContain('"ms":654')
  })

  it('still loads, and still writes, after a kind gained a field its level reads', async () => {
    const before = { 'timer.phase': kind({ level: 'info', fields: { seconds: 'number' } }) }
    const first = createLog({ version: '1', storage: place, preset: 'development', kinds: before })
    await loadedOf(first)
    first.add('timer.phase', { seconds: 30 })
    first.end()
    await settle()
    const after = {
      'timer.phase': kind({ level: d => (d.splits.length ? 'warn' : 'info'), fields: { seconds: 'number', splits: { each: 'number' } } }),
    }
    const second = createLog({ version: '1', storage: place, preset: 'development', kinds: after })
    await loadedOf(second)
    second.add('timer.phase', { seconds: 31, splits: [1] })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(
      second
        .entries()
        .filter(e => e.k === 'timer.phase')
        .map(e => e.d.seconds),
    ).toEqual([31])
    expect(await store.get('earshot.log.0')).toContain('"seconds":31')
    second.end()
  })

  it('writes at once on a background also when the app group is off', async () => {
    const log = make({ groups: { app: 'off' } })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    log.add('sync.pull', { ms: 808, outcome: 'ok' })
    page.visibilityState = 'hidden'
    page.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(await store.get('earshot.log.0')).toContain('"ms":808')
    log.end()
  })

  it('says a launch ended uncleanly by the order of its events, not their times', async () => {
    const first = make()
    await loadedOf(first)
    page.visibilityState = 'hidden'
    page.dispatchEvent(new Event('visibilitychange'))
    vi.setSystemTime(Date.now() - 60_000)
    page.visibilityState = 'visible'
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(6_000)
    const second = make()
    await loadedOf(second)
    expect(kindsOf(second.entries())).toContain('app.unclean')
    first.end()
    second.end()
  })

  it('ends even when every write of the storage is slow', async () => {
    const log = make()
    await loadedOf(log)
    const write = place.write
    place.write = (key: string, text: string) => new Promise<void>(done => setTimeout(() => void write(key, text).then(done), 1_500))
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    log.end()
    await vi.advanceTimersByTimeAsync(10_000)
    const writes = place.writes.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(place.writes.length).toBe(writes)
  })

  it('ends even when the storage takes no write at all', async () => {
    const log = make()
    await loadedOf(log)
    place.setLocalStorage = async () => false
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    log.end()
    await vi.advanceTimersByTimeAsync(10_000)
    const tries = place.writes.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(place.writes.length).toBe(tries)
  })

  it('looks for the launch that ended uncleanly by the session it was alive in, not by the newest time', async () => {
    const a = make()
    await loadedOf(a)
    page.dispatchEvent(new Event('pagehide'))
    a.end()
    await settle()
    vi.setSystemTime(Date.now() - 60_000)
    const b = make()
    await loadedOf(b)
    b.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(31_000)
    const c = make()
    await loadedOf(c)
    expect(kindsOf(c.entries())).toContain('app.unclean')
    b.end()
    c.end()
  })

  it('drops a stored event whose session is not one the log makes', async () => {
    const first = make()
    await loadedOf(first)
    first.end()
    await settle()
    const text = await store.get('earshot.log.0')
    const forged = { t: Date.now(), s: 'Sam note', n: 1, k: 'sync.pull', l: 'info', d: { ms: 1, outcome: 'ok' } }
    await store.set('earshot.log.0', `${text}\n${JSON.stringify(forged)}`)
    const second = make()
    await loadedOf(second)
    expect(JSON.stringify(second.entries())).not.toContain('Sam')
    second.end()
  })

  it('finds a clean end on disk even when it is outside what it keeps in memory', async () => {
    const first = make({ maxEvents: 1_000 })
    await loadedOf(first)
    page.dispatchEvent(new Event('pagehide'))
    first.end()
    await settle()
    const second = make({ maxEvents: 2 })
    await loadedOf(second)
    expect(kindsOf(second.entries())).not.toContain('app.unclean')
    second.end()
  })

  it('goes on in the segment it wrote last, by the order of its events, not their times', async () => {
    const first = make({ maxEvents: 1_000 })
    await loadedOf(first)
    for (let i = 0; i < 1_100; i++) first.add('sync.pull', { ms: i, outcome: 'ok' })
    vi.setSystemTime(Date.now() - 3_600_000)
    first.add('sync.pull', { ms: 424_242, outcome: 'ok' })
    first.end()
    await settle()
    const last = (await Promise.all([0, 1, 2, 3, 4].map(i => store.get(`earshot.log.${i}`)))).findIndex(text => text?.includes('424242'))
    const second = make({ maxEvents: 1_000 })
    await loadedOf(second)
    second.add('sync.pull', { ms: 515_151, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(await store.get(`earshot.log.${last}`)).toContain('515151')
    second.end()
  })

  it('writes at once as the page goes away, even while a call to the glasses waits', async () => {
    let busy = false
    const log = make()
    quietWhen(log, () => !busy)
    await loadedOf(log)
    busy = true
    log.add('sync.pull', { ms: 909, outcome: 'ok' })
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    await settle()
    expect(await store.get('earshot.log.0')).toContain('app.exit')
    log.end()
  })

  it('still loads when a stored event names a kind an object inherits', async () => {
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { ms: 3, outcome: 'ok' })
    first.end()
    await settle()
    const text = await store.get('earshot.log.0')
    await store.set(
      'earshot.log.0',
      `${text}\n${JSON.stringify({ t: Date.now(), s: 'aaaa0000', n: 1, k: 'constructor', l: 'info', d: {} })}`,
    )
    const second = make()
    await loadedOf(second)
    expect(second.entries().some(e => e.k === 'sync.pull' && e.d.ms === 3)).toBe(true)
    second.end()
  })

  it('says a launch ended uncleanly when the alive key names it and none of its events could be kept', async () => {
    const first = make()
    await loadedOf(first)
    page.dispatchEvent(new Event('pagehide'))
    first.end()
    await settle()
    await store.set('earshot.log.alive', `abcdef12:${Date.now()}:999`)
    const second = make()
    await loadedOf(second)
    expect(kindsOf(second.entries())).toContain('app.unclean')
    second.end()
  })

  it('keeps detail of a group whose name an object inherits, under the development default', () => {
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      kinds: {
        'constructor.ready': kind({ level: 'info', detail: true, fields: { n: 'number' } }),
        'engine.ready': kind({ level: 'info', detail: true, fields: { n: 'number' } }),
      },
    })
    log.add('constructor.ready', { n: 1 })
    log.add('engine.ready', { n: 1 })
    expect(kindsOf(log.entries())).toEqual(expect.arrayContaining(['constructor.ready', 'engine.ready']))
    log.end()
  })

  it('writes the exit at once also when another write was on its way as the page went, and waits again once the page is back', async () => {
    let busy = false
    const log = make()
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    const write = place.write
    const held: (() => void)[] = []
    place.write = (key: string, text: string) => new Promise<void>(done => void held.push(() => void write(key, text).then(done)))
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    place.write = write
    busy = true
    page.dispatchEvent(new Event('pagehide'))
    held.splice(0).forEach(go => go())
    await settle()
    await settle()
    expect(await store.get('earshot.log.0')).toContain('app.exit')
    page.dispatchEvent(new Event('pageshow'))
    place.writes.length = 0
    log.add('sync.pull', { ms: 2, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(place.writes).toEqual([])
    log.end()
  })

  it('drops from the store the events older than it keeps, not only from what it shows', async () => {
    const first = make({ maxDays: 1 })
    await loadedOf(first)
    first.add('sync.pull', { ms: 777, outcome: 'ok' })
    first.end()
    await settle()
    vi.setSystemTime(Date.now() + 25 * 3_600_000)
    const second = make({ maxDays: 1 })
    await loadedOf(second)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(await store.get('earshot.log.0')).not.toContain('"ms":777')
    second.end()
  })

  it('rewrites only the open segment, and writes over the oldest when the ring is full', async () => {
    const log = make({ maxEvents: 1_000 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    place.writes.length = 0
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(place.writes.filter(k => k.startsWith('earshot.log.') && /\d$/.test(k))).toEqual(['earshot.log.0'])
    const big = Math.ceil(SEGMENT_CHARS / 60)
    for (let i = 0; i < big * 40; i++) log.add('sync.pull', { ms: i, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    const segments = new Set(place.writes.filter(k => /^earshot\.log\.\d+$/.test(k)))
    expect(segments.size).toBeLessThanOrEqual(6)
    expect(await store.get('earshot.log.0')).not.toContain('"ms":1,')
    log.end()
  })

  it('writes nothing while a call to the glasses waits, and writes once they are quiet', async () => {
    let busy = false
    const log = make()
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(100)
    busy = true
    place.writes.length = 0
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(place.writes).toEqual([])
    busy = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(place.writes.length).toBeGreaterThan(0)
    log.end()
  })

  it('writes at once when the page goes to the background', async () => {
    const log = make()
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    place.writes.length = 0
    page.visibilityState = 'hidden'
    page.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(place.writes.length).toBeGreaterThan(0)
    expect(log.entries().at(-1)).toMatchObject({ k: 'app.background', d: { via: 'page' } })
    log.end()
  })

  it('writes an exit that came while another write was on its way, once that write is done', async () => {
    const log = make()
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    const write = place.write
    const held: (() => void)[] = []
    place.write = (key, text) => new Promise<void>(done => void held.push(() => void write(key, text).then(done)))
    log.add('sync.pull', { ms: 1, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    place.write = write
    page.dispatchEvent(new Event('pagehide'))
    held.splice(0).forEach(go => go())
    await settle()
    await settle()
    expect(await store.get('earshot.log.0')).toContain('app.exit')
    log.end()
  })

  it('says once when the store does not take it, and again when it does', async () => {
    const log = make()
    await loadedOf(log)
    const write = place.write
    place.write = async () => {
      throw new Error('full')
    }
    for (let i = 0; i < 3; i++) {
      log.add('sync.pull', { ms: i, outcome: 'ok' })
      await vi.advanceTimersByTimeAsync(6_000)
    }
    expect(
      log
        .entries()
        .filter(e => e.k === 'log.unkept')
        .map(e => e.d),
    ).toEqual([{ kept: false }])
    place.write = write
    log.add('sync.pull', { ms: 9, outcome: 'ok' })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(
      log
        .entries()
        .filter(e => e.k === 'log.unkept')
        .map(e => e.d),
    ).toEqual([{ kept: false }, { kept: true }])
    log.end()
  })
})

describe('the phone', () => {
  it('logs the network going and coming back', async () => {
    const log = make()
    page.dispatchEvent(new Event('offline'))
    page.dispatchEvent(new Event('online'))
    expect(kindsOf(log.entries())).toEqual(expect.arrayContaining(['net.offline', 'net.online']))
    log.end()
  })

  it("logs a stall when the phone's JavaScript was held up two seconds or more, in front", async () => {
    const log = make()
    vi.setSystemTime(Date.now() + 3_500)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(log.entries().find(e => e.k === 'app.stall')?.d).toEqual({ ms: expect.any(Number) })
    log.end()
  })
})

describe('errors nothing caught', () => {
  const thrown = (error: unknown, at: { filename?: string; lineno?: number; colno?: number } = {}) =>
    Object.assign(new Event('error'), { error, message: 'the message, with what the wearer said', ...at })
  const refused = (reason: unknown) => Object.assign(new Event('unhandledrejection'), { reason })
  const stackOf = (name: string, stack: string) => Object.assign(new TypeError('Cannot read the note "Buy milk"'), { name, stack })

  it('logs one thrown with its name and where, and nothing of its message or its stack', async () => {
    const log = make()
    await loadedOf(log)
    page.dispatchEvent(
      thrown(new TypeError('Cannot read the note "Buy milk"'), {
        filename: 'https://app.example/js/main.js?v=3#x',
        lineno: 812,
        colno: 14,
      }),
    )
    const event = log.entries().find(e => e.k === 'app.error')!
    expect(event).toMatchObject({ l: 'error', d: { from: 'thrown', err: 'TypeError', at: 'main.js:812:14' } })
    expect(JSON.stringify(event)).not.toMatch(/milk|wearer|example|v=3/)
    log.end()
  })

  it('logs a promise refused, with where from the first line of its stack that names a file', async () => {
    const log = make()
    await loadedOf(log)
    const error = stackOf(
      'TypeError',
      'TypeError: Cannot read the note "Buy milk"\n    at open (https://app.example/js/notes.js:40:9)\n    at run (https://app.example/js/main.js:1:2)',
    )
    page.dispatchEvent(refused(Object.assign(error, { status: 503 })))
    expect(log.entries().find(e => e.k === 'app.error')?.d).toEqual({ from: 'refused', err: 'TypeError', status: 503, at: 'notes.js:40:9' })
    page.dispatchEvent(refused('no error at all'))
    expect(
      log
        .entries()
        .filter(e => e.k === 'app.error')
        .at(-1)?.d,
    ).toEqual({ from: 'refused', err: 'other' })
    log.end()
  })

  it('takes where only from a frame of the stack, never from a message that looks like one', async () => {
    const log = make()
    await loadedOf(log)
    const v8 = (message: string) =>
      Object.assign(new Error(message), {
        stack: `Error: ${message}\n    at send (https://app.example/js/main.js:12:5)`,
      })
    page.dispatchEvent(refused(v8('Could not open me@PrivateNote.txt:12:3')))
    page.dispatchEvent(refused(v8('Mail to jo@clinic.org failed, see biopsy-results.pdf:2:7')))
    page.dispatchEvent(refused(v8('line one\n    at forged (https://app.example/Ana.js:1:1)')))
    page.dispatchEvent(
      refused(
        Object.assign(new Error('Ana@x.js:1:1'), {
          stack: 'open@https://app.example/js/notes.js:40:9\n@https://app.example/js/main.js:1:2',
        }),
      ),
    )
    const changed = v8('see notes@private.js:3:4')
    changed.message = 'changed after it was thrown'
    page.dispatchEvent(refused(changed))
    const lines = v8('line one\n    at open (https://app.example/private-note.js:1:1)')
    lines.message = 'changed after it was thrown'
    page.dispatchEvent(refused(lines))
    const cut = Object.assign(new Error('Missing'), {
      stack: 'Error: Missing@private.js:4:7\n    at send (https://app.example/js/main.js:12:5)',
    })
    page.dispatchEvent(refused(cut))
    const unnamed = Object.assign(new Error('read@private.js:12:4'), {
      name: '',
      stack: 'read@private.js:12:4\n    at send (https://app.example/js/main.js:12:5)',
    })
    page.dispatchEvent(refused(unnamed))
    page.dispatchEvent(
      thrown(Object.assign(new Error('no place'), { stack: '' }), { filename: 'data:text/javascript,alert("Ana")', lineno: 1, colno: 1 }),
    )
    expect(
      log
        .entries()
        .filter(e => e.k === 'app.error')
        .map(e => e.d.at),
    ).toEqual(['main.js:12:5', 'main.js:12:5', 'main.js:12:5', 'notes.js:40:9', undefined, undefined, undefined, 'main.js:12:5', undefined])
    log.end()
  })

  it('logs ten in a minute at most, and then how many it left out', async () => {
    const log = make({ preset: 'production' })
    await loadedOf(log)
    for (let i = 0; i < 25; i++) page.dispatchEvent(thrown(new Error('again')))
    expect(log.entries().filter(e => e.k === 'app.error')).toHaveLength(10)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(log.entries().find(e => e.k === 'log.dropped')?.d).toMatchObject({ of: 'app.error', n: 15 })
    log.end()
  })

  it('listens no more once the log has ended', async () => {
    const log = make()
    await loadedOf(log)
    log.end()
    const before = log.entries().length
    page.dispatchEvent(thrown(new Error('late')))
    expect(log.entries()).toHaveLength(before)
  })
})

describe('actions', () => {
  it("keeps every action in production, and only counts Earshot's own moves on a screen that were done", async () => {
    const log = make({ preset: 'production', actions: ['open'] })
    await loadedOf(log)
    const ran = (id: string, outcome: 'done' | 'failed') =>
      log.add('app.action', { id: scrub(id), via: 'touch', risk: 'safe', asked: false, outcome, ms: 3 })
    ran('open', 'done')
    ran('earshot.up', 'done')
    ran('earshot.share', 'done')
    ran('earshot.up', 'failed')
    expect(
      log
        .entries()
        .filter(e => e.k === 'app.action')
        .map(e => [e.d.id, e.d.outcome, e.l]),
    ).toEqual([
      ['open', 'done', 'info'],
      ['earshot.share', 'done', 'info'],
      ['earshot.up', 'failed', 'error'],
    ])
    log.end()
  })
})

describe('action names', () => {
  it('keeps each declared name whole, also a long one, and refuses one that is not a word', async () => {
    const log = make({ actions: ['record-temperature', 'calibrate-sensor'] })
    await loadedOf(log)
    for (const id of ['record-temperature', 'calibrate-sensor'])
      log.add('app.action', { id: id as Scrubbed, via: 'touch', risk: 'safe', asked: false, outcome: 'done', ms: 1 })
    expect(
      log
        .entries()
        .filter(e => e.k === 'app.action')
        .map(e => e.d.id),
    ).toEqual(['record-temperature', 'calibrate-sensor'])
    log.end()
    expect(() => make({ actions: ['a place name'] })).toThrow(/action's name/)
  })
})

describe('a log that could not be made', () => {
  it('takes no turn on its storage, so the next log still waits for the one before', async () => {
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { ms: 1, outcome: 'ok' })
    place.hold = true
    a.end()
    expect(() => make({ actions: ['not a word'] })).toThrow(/action's name/)
    const before = place.reads
    const c = make()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(place.reads).toBe(before)
    place.hold = false
    await vi.advanceTimersByTimeAsync(10_000)
    await loadedOf(c)
    expect(place.reads).toBeGreaterThan(before)
    c.end()
  })
})

describe('a report', () => {
  it("takes nothing of the app's in its header: what the app adds goes in an event of its own", async () => {
    const log = make()
    // @ts-expect-error a header could carry fields no schema checked
    void log.bundle({ machines: 2 })
    expect(Object.keys(JSON.parse((await log.bundle()).split('\n')[0])).sort()).toEqual(['k', 'preset', 't', 'v'])
    log.end()
  })

  it('is a header line and then every event, as JSON lines', async () => {
    const log = make()
    await loadedOf(log)
    log.add('sync.pull', { ms: 3, outcome: 'ok' })
    const lines = (await log.bundle()).split('\n').map(line => JSON.parse(line))
    expect(lines[0]).toMatchObject({ k: 'log.report', v: '1.2.3', preset: 'development' })
    expect(lines.slice(1).map(e => e.k)).toEqual(kindsOf(log.entries()))
    log.end()
  })
})
