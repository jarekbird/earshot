import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLog, kind, type LogEvent, type LogOptions, loadedOf, quietWhen } from './log.js'
import { BATCH_BYTES, batches, SEND_MS, SHARE_EVERY_MS, unsent, type LogTransport } from './logShare.js'
import { createStore, evenPlace, type EvenStorage, type Store } from './store.js'

const kinds = { 'sync.pull': kind({ level: 'info', fields: { n: 'number' } }) }

interface Sent {
  install: string
  events: LogEvent[]
}

function relay(answer: (sent: Sent) => number | Promise<number> = () => 204, deaf = false) {
  const sent: Sent[] = []
  const signals: AbortSignal[] = []
  const transport: LogTransport = {
    destination: 'relay',
    send: async (install, lines, signal) => {
      signals.push(signal)
      const one = { install, events: lines.map(line => JSON.parse(line) as LogEvent) }
      sent.push(one)
      const answered = Promise.resolve(answer(one))
      if (deaf) return answered
      return Promise.race([
        answered,
        new Promise<never>((_, fail) => signal.addEventListener('abort', () => fail(new Error('The request was aborted.')))),
      ])
    },
  }
  const pulls = () => sent.flatMap(s => s.events.filter(e => e.k === 'sync.pull').map(e => e.d.n))
  return { transport, sent, pulls, signals }
}

const never = () => new Promise<number>(() => {})

class FakePage extends EventTarget {
  visibilityState = 'visible'
  onLine = true
}

let store: Store
let storage: EvenStorage & { delay: number; items: Map<string, string> }
let page: FakePage
const settle = () => vi.advanceTimersByTimeAsync(0)
const make = (options: Partial<LogOptions<typeof kinds>> = {}) => {
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', page)
  vi.stubGlobal('navigator', page)
  return createLog({ version: '1', storage, kinds, preset: 'development', ...options })
}
const sharedEarlier = async (transport = relay(never).transport) => {
  const earlier = make({ share: transport })
  await loadedOf(earlier)
  await earlier.sharing(true)
  await settle()
  earlier.end()
  await vi.advanceTimersByTimeAsync(1_000)
}
const forgotten = async () => {
  const a = make({ share: relay(never).transport })
  await loadedOf(a)
  a.add('sync.pull', { n: 1 })
  void a.sharing(true)
  await settle()
  await a.sharing(false)
  a.end()
  await vi.advanceTimersByTimeAsync(1_000)
}
const allowed = async () => (JSON.parse((await store.get('earshot.log.share')) ?? 'null') as { forgot: { after: string[] } }).forgot.after

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
  const items = new Map<string, string>()
  storage = {
    items,
    delay: 0,
    getLocalStorage: async key => {
      if (storage.delay) await new Promise(done => setTimeout(done, storage.delay))
      return items.get(key) ?? ''
    },
    setLocalStorage: async (key, value) => {
      if (storage.delay) await new Promise(done => setTimeout(done, storage.delay))
      items.set(key, value)
      return true
    },
  }
  store = createStore([evenPlace(storage)])
  page = new FakePage()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('sharing the log with the developer', () => {
  it('sends nothing until it is turned on', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 3)
    expect(sent).toEqual([])
    expect(log.shareStatus).toEqual({ on: false, sentAt: null, problem: null })
    log.end()
  })

  it('sends the whole log under one random install id, and then only what is new', async () => {
    const { transport, sent, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    await log.sharing(true)
    await settle()
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 2])
    expect(new Set(sent.map(s => s.install)).size).toBe(1)
    expect(sent[0].install).toMatch(/^[0-9a-f]{32}$/)
    expect(sent[0].events[0].k).toBe('app.boot')
    expect(log.shareStatus).toEqual({ on: true, sentAt: Date.now(), problem: null })
    log.end()
  })

  it('sends nothing and stays off when the log was made with no transport, keeping only an empty share state', async () => {
    const log = make()
    const heard = vi.fn()
    log.onShareChange(heard)
    await log.sharing(true)
    await log.sharing(false)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(log.shareStatus).toEqual({ on: false, sentAt: null, problem: null })
    expect(heard).not.toHaveBeenCalled()
    expect(await store.get('earshot.log.share')).toBe('{"sent":{},"forgot":null}')
    log.end()
  })

  it('keeps a batch the relay could not take, and sends it again later', async () => {
    let status = 429
    const { transport, pulls } = relay(() => status)
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(log.shareStatus.problem).toBe('retrying')
    status = 503
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    status = 204
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 1, 1])
    expect(log.shareStatus.problem).toBeNull()
    expect(log.entries().filter(e => e.k === 'log.share' && e.d.state === 'failing')).toHaveLength(1)
    log.end()
  })

  it('takes no answer in time for one it could not take', async () => {
    const { transport } = relay(never)
    const log = make({ share: transport })
    void log.sharing(true)
    await vi.advanceTimersByTimeAsync(SEND_MS)
    expect(log.shareStatus.problem).toBe('retrying')
    log.end()
  })

  it('passes a batch the relay turned down for good, and says so', async () => {
    let status = 400
    const { transport, pulls } = relay(() => status)
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(log.shareStatus.problem).toBe('refused')
    status = 204
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 2])
    expect(log.entries().find(e => e.k === 'log.share' && e.d.state === 'refused')?.d).toMatchObject({ status: 400 })
    log.end()
  })

  it('sends when the phone is back online', async () => {
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    void log.sharing(true)
    await settle()
    log.add('sync.pull', { n: 1 })
    page.dispatchEvent(new Event('online'))
    await settle()
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('stops at once when turned off, and forgetting drops the install id so turning on again starts a new one', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    void log.sharing(true)
    await settle()
    const first = sent[0].install
    const forgetting = log.sharing(false)
    expect(log.shareStatus.on).toBe(false)
    log.add('sync.pull', { n: 1 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent).toHaveLength(1)
    await forgetting
    void log.sharing(true)
    await settle()
    expect(sent.at(-1)!.install).not.toBe(first)
    expect(
      log
        .entries()
        .filter(e => e.k === 'log.share')
        .map(e => e.d.state),
    ).toEqual(['on', 'off', 'on'])
    log.end()
  })

  it('does not bring the install id back when turned off while a batch is on its way', async () => {
    let release = (_: number) => {}
    const { transport, sent } = relay(() => new Promise<number>(go => (release = go)))
    const log = make({ share: transport })
    void log.sharing(true)
    await settle()
    const forgetting = log.sharing(false)
    release(204)
    await forgetting
    expect(await store.get('earshot.log.share')).not.toMatch(/install/)
    void log.sharing(true)
    await settle()
    expect(sent.at(-1)!.install).not.toBe(sent[0].install)
    log.end()
  })

  it('aborts a batch on its way when turned off, and when the log ends', async () => {
    const { transport, signals } = relay(never)
    const log = make({ share: transport })
    void log.sharing(true)
    await settle()
    void log.sharing(false)
    expect(signals[0].aborted).toBe(true)
    await settle()
    void log.sharing(true)
    await settle()
    log.end()
    expect(signals[1].aborted).toBe(true)
  })

  it('sends under a new install id none of what it sent under the forgotten one', async () => {
    const { transport, sent, pulls } = relay()
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    await log.sharing(false)
    log.add('sync.pull', { n: 2 })
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([1, 2])
    expect(sent.at(-1)!.install).not.toBe(sent[0].install)
    log.end()
  })

  it('takes its calls one at a time: turned on while a forget is saved, it waits for the forget and sends only what came after', async () => {
    const { transport, sent, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    storage.delay = 1_000
    const forgetting = log.sharing(false)
    const again = log.sharing(true)
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(500)
    expect(log.shareStatus.on).toBe(false)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5_000)
    await forgetting
    await again
    expect(log.shareStatus.on).toBe(true)
    expect(pulls()).toEqual([1, 2])
    expect(sent.at(-1)!.install).not.toBe(sent[0].install)
    log.end()
  })

  it('forgets nothing when turned off with nothing to forget, so restoring off at each launch keeps what it logs for when it is turned on', async () => {
    const { transport, pulls } = relay()
    const a = make({ share: transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    await a.sharing(false)
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const b = make({ share: transport })
    await loadedOf(b)
    await b.sharing(false)
    b.add('sync.pull', { n: 2 })
    await b.sharing(false)
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([1, 2])
    b.end()
  })

  it('turned off again while off after a forget, forgets nothing more', async () => {
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    await log.sharing(false)
    log.add('sync.pull', { n: 2 })
    await log.sharing(false)
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([1, 2])
    log.end()
  })

  it('waits for the earlier launches to load, so it sends them too', async () => {
    const before = make()
    await loadedOf(before)
    before.add('sync.pull', { n: 1 })
    before.end()
    await settle()
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    void log.sharing(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('sends a transport only events of the age it says it takes, and every event to one that says nothing', async () => {
    const plain = relay()
    const old = make({ maxDays: 7, share: plain.transport })
    await loadedOf(old)
    old.add('sync.pull', { n: 1 })
    vi.setSystemTime(Date.now() + 5 * 86_400_000)
    void old.sharing(true)
    await settle()
    expect(plain.pulls()).toEqual([1])
    old.end()
  })

  it('sends no event older than the relay takes, so the relay does not refuse the batch it is in', async () => {
    const { transport: given, sent } = relay()
    const transport = { ...given, takes: { pastMs: 4 * 86_400_000 - 3_600_000, aheadMs: 86_400_000 } }
    const log = make({ maxDays: 7, share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    vi.setSystemTime(Date.now() + 5 * 86_400_000)
    log.add('sync.pull', { n: 2 })
    void log.sharing(true)
    await settle()
    const times = sent.flatMap(s => s.events.map(e => e.t))
    expect(Math.min(...times)).toBeGreaterThan(Date.now() - 4 * 86_400_000)
    expect(sent.flatMap(s => s.events).some(e => e.k === 'sync.pull' && e.d.n === 2)).toBe(true)
    log.end()
  })

  it('sends nothing once the log has ended, and takes no call after', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    log.end()
    await log.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent).toEqual([])
    expect(log.shareStatus.on).toBe(false)
  })

  it('ends sharing with the log and forgets nothing, so the next launch goes on under the same id', async () => {
    const { transport, sent } = relay()
    const a = make({ share: transport })
    await loadedOf(a)
    void a.sharing(true)
    await settle()
    a.end()
    expect(a.shareStatus.on).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    const b = make({ share: transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 1 })
    void b.sharing(true)
    await settle()
    expect(new Set(sent.map(s => s.install)).size).toBe(1)
    b.end()
  })

  it('saves a forget still on its way when the log ends, and takes no turning on after it', async () => {
    const quiet = relay(never)
    const a = make({ share: quiet.transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    storage.delay = 1_000
    const forgetting = a.sharing(false)
    void a.sharing(true)
    a.end()
    await vi.advanceTimersByTimeAsync(10_000)
    await forgetting
    expect(quiet.sent).toHaveLength(1)
    storage.delay = 0
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 3 })
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([3])
    b.end()
  })

  it('forgets again on a turning off queued behind a turning on the end left undone', async () => {
    const quiet = relay(never)
    const a = make({ share: quiet.transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    storage.delay = 1_000
    const first = a.sharing(false)
    void a.sharing(true)
    a.add('sync.pull', { n: 2 })
    const second = a.sharing(false)
    a.end()
    await vi.advanceTimersByTimeAsync(10_000)
    await first
    await second
    storage.delay = 0
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 3 })
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([3])
    b.end()
  })

  it('sends nothing under the old id when the forget could not be saved, until it is', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async () => false
    await expect(log.sharing(false)).rejects.toThrow()
    void log.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(sent).toHaveLength(1)
    storage.setLocalStorage = set
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(new Set(sent.map(s => s.install)).size).toBe(2)
    expect(
      sent
        .at(-1)!
        .events.filter(e => e.k === 'sync.pull')
        .map(e => e.d.n),
    ).toEqual([2])
    log.end()
  })

  it('sends a batch once in a launch, also when what it sent could not be saved', async () => {
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    log.add('sync.pull', { n: 2 })
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(log.shareStatus.problem).toBe('retrying')
    storage.setLocalStorage = set
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 2])
    expect(log.shareStatus.problem).toBeNull()
    log.end()
  })

  it('sends again none of what it sent, also when the clock went back before the next launch', async () => {
    const { transport, pulls } = relay()
    const first = make({ share: transport })
    await loadedOf(first)
    first.add('sync.pull', { n: 1 })
    void first.sharing(true)
    await settle()
    vi.setSystemTime(Date.now() - 5 * 60_000)
    first.add('sync.pull', { n: 2 })
    first.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const second = make({ share: transport })
    await loadedOf(second)
    void second.sharing(true)
    await settle()
    expect(pulls()).toEqual([1, 2])
    second.end()
  })

  it('after forget sends none of what was logged before, also what the relay may have taken without answering', async () => {
    let answer = (_: number) => {}
    let calls = 0
    const { transport, sent } = relay(() => (calls++ === 0 ? new Promise<number>(done => (answer = done)) : 204))
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    const forgetting = log.sharing(false)
    answer(204)
    await forgetting
    log.add('sync.pull', { n: 2 })
    void log.sharing(true)
    await settle()
    expect(sent.slice(1).flatMap(s => s.events.filter(e => e.k === 'sync.pull').map(e => e.d.n))).toEqual([2])
    log.end()
  })

  it('forgotten while earlier launches still load, sends none of them under the new id, and what came after', async () => {
    await sharedEarlier()
    const before = make()
    await loadedOf(before)
    before.add('sync.pull', { n: 1 })
    before.end()
    await settle()
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    void log.sharing(true)
    const forgetting = log.sharing(false)
    await vi.advanceTimersByTimeAsync(60_000)
    await forgetting
    storage.delay = 0
    log.add('sync.pull', { n: 2 })
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([2])
    log.end()
  })

  it('moves past an event only once every earlier one of its session went, so a retry sends what the relay asked again', async () => {
    let calls = 0
    let healed = false
    const { transport, pulls } = relay(() => (calls++ === 0 || healed ? 204 : 429))
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { n: 0 })
    vi.setSystemTime(Date.now() - 5 * 60_000)
    for (let i = 1; i <= 500; i++) first.add('sync.pull', { n: i })
    first.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const second = make({ share: transport })
    await loadedOf(second)
    void second.sharing(true)
    await settle()
    healed = true
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(new Set(pulls()).size).toBe(501)
    second.end()
  })

  it('in a test build touches no storage, also when turned off', async () => {
    const { transport } = relay()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const log = make({ preset: 'test', share: transport })
    const touched: string[] = []
    const get = storage.getLocalStorage
    const set = storage.setLocalStorage
    storage.getLocalStorage = async key => (touched.push(key), get(key))
    storage.setLocalStorage = async (key, value) => (touched.push(key), set(key, value))
    await log.sharing(true)
    await log.sharing(false)
    expect(touched.filter(key => key === 'earshot.log.share')).toEqual([])
    log.end()
  })

  it('says it is retrying when its own state cannot be read, and goes on once it can', async () => {
    const { transport, pulls } = relay()
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share') throw new Error('busy')
      return get(key)
    }
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(log.shareStatus.problem).toBe('retrying')
    storage.getLocalStorage = get
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('forgotten before this launch logged anything, still sends what this launch logs after', async () => {
    await sharedEarlier()
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make({ groups: { app: 'off', net: 'off' }, share: transport })
    const forgetting = log.sharing(false)
    log.add('sync.pull', { n: 7 })
    await vi.advanceTimersByTimeAsync(60_000)
    await forgetting
    storage.delay = 0
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([7])
    log.end()
  })

  it('after forget sends nothing the old id sent, also events that left memory and came back from storage', async () => {
    const { transport, sent, pulls } = relay()
    const a = make({ share: transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const b = make({ maxEvents: 20, share: transport })
    await loadedOf(b)
    for (let i = 0; i < 30; i++) b.add('sync.pull', { n: 100 + i })
    await b.sharing(false)
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const first = sent.length
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls().slice(first)).not.toContain(1)
    c.end()
  })

  it('after forget sends nothing logged before it, also an event sent without an answer that left memory', async () => {
    const quiet = relay(never)
    const a = make({ share: quiet.transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const b = make({ maxEvents: 20, share: quiet.transport })
    await loadedOf(b)
    for (let i = 0; i < 30; i++) b.add('sync.pull', { n: 100 + i })
    await b.sharing(false)
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    c.add('sync.pull', { n: 999 })
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([999])
    c.end()
  })

  it('after forget sends nothing logged before it, also from a segment that could not be read when forgetting', async () => {
    const a = make({ maxEvents: 1_000, share: relay(never).transport })
    await loadedOf(a)
    void a.sharing(true)
    await settle()
    for (let i = 0; i < 1_200; i++) a.add('sync.pull', { n: i })
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.0') throw new Error('busy')
      return get(key)
    }
    const b = make({ maxEvents: 1_000, share: relay().transport })
    await loadedOf(b)
    vi.setSystemTime(Date.now() + 1)
    await b.sharing(false)
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.getLocalStorage = get
    const { transport, pulls } = relay()
    const c = make({ maxEvents: 1_000, share: transport })
    await loadedOf(c)
    vi.setSystemTime(Date.now() + 1)
    c.add('sync.pull', { n: 99_999 })
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([99_999])
    c.end()
  })

  it('gives its notices on a later tick, one for the changes of one moment, and a listener that throws stops nothing', async () => {
    const { transport } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    log.onShareChange(() => {
      throw new Error('listener broke')
    })
    const seen: boolean[] = []
    const stop = log.onShareChange(() => seen.push(log.shareStatus.sentAt !== null))
    void log.sharing(true)
    expect(seen).toEqual([])
    await settle()
    expect(seen).toEqual([true])
    stop()
    await log.sharing(false)
    await settle()
    expect(seen).toEqual([true])
    log.end()
  })

  it('keeps on its list only the launches that turned sharing on whose events storage still holds, once it could read them all', async () => {
    const { transport } = relay()
    const a = make({ share: transport })
    await loadedOf(a)
    void a.sharing(true)
    await settle()
    await a.sharing(false)
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    for (let i = 0; i < 3; i++) {
      const later = make({ share: transport })
      await loadedOf(later)
      void later.sharing(true)
      await settle()
      later.end()
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(await allowed()).toHaveLength(3)
    vi.setSystemTime(Date.now() + 4 * 86_400_000)
    const clearing = make({ share: transport })
    await loadedOf(clearing)
    await vi.advanceTimersByTimeAsync(6_000)
    clearing.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const last = make({ share: transport })
    await loadedOf(last)
    await settle()
    expect(await allowed()).toHaveLength(2)
    last.end()
  })

  it('lets a status listener that turns sharing on again during a forget send nothing under the old id', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    void log.sharing(true)
    await settle()
    log.add('sync.pull', { n: 1 })
    let once = true
    log.onShareChange(() => {
      if (once && !log.shareStatus.on) {
        once = false
        void log.sharing(true)
      }
    })
    const first = sent[0].install
    storage.delay = 1_000
    void log.sharing(false)
    await vi.advanceTimersByTimeAsync(5_000)
    storage.delay = 0
    await settle()
    expect(log.shareStatus.on).toBe(true)
    expect(
      sent
        .filter(s => s.install === first)
        .flatMap(s => s.events)
        .some(e => e.k === 'sync.pull'),
    ).toBe(false)
    log.end()
  })

  it('takes any destination name, also one an object inherits', async () => {
    const { transport, pulls } = relay()
    const log = make({ share: { ...transport, destination: 'constructor' } })
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('lets a status listener that turns sharing on as the log ends send nothing', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    log.onShareChange(() => {
      if (!log.shareStatus.on) void log.sharing(true)
    })
    void log.sharing(true)
    await settle()
    const count = sent.length
    log.add('sync.pull', { n: 1 })
    log.end()
    page.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent.length).toBe(count)
  })

  it('forgotten while it still loads, sends what it logs after, whatever loading kept', async () => {
    await sharedEarlier()
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make({ maxEvents: 8, share: transport })
    for (let i = 0; i < 10; i++) log.add('sync.pull', { n: i })
    const forgetting = log.sharing(false)
    log.add('sync.pull', { n: 42 })
    await vi.advanceTimersByTimeAsync(60_000)
    await forgetting
    storage.delay = 0
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([42])
    log.end()
  })

  it('forgets also when a status listener throws, and keeps it across a relaunch', async () => {
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    log.onShareChange(() => {
      throw new Error('listener broke')
    })
    await log.sharing(false)
    await settle()
    log.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const next = relay()
    const again = make({ share: next.transport })
    await loadedOf(again)
    void again.sharing(true)
    await settle()
    expect(next.pulls()).not.toContain(1)
    expect(pulls()).toEqual([1])
    again.end()
  })

  it('numbers this launch above what sharing sent, also when its first read of the share state failed', async () => {
    const { transport, pulls } = relay()
    const a = make({ share: transport })
    await loadedOf(a)
    await vi.advanceTimersByTimeAsync(6_000)
    for (let i = 0; i < 50; i++) a.add('sync.pull', { n: i })
    void a.sharing(true)
    await settle()
    const crashed = new Map(storage.items)
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.items.clear()
    for (const [key, value] of crashed) storage.items.set(key, value)
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const b = make({ share: transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 888 })
    void b.sharing(true)
    await settle()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toContain(888)
    b.end()
  })

  it('sends what a launch after a crash logs, also when sharing had got ahead of the last write of the log', async () => {
    const { transport, pulls } = relay()
    const a = make({ share: transport })
    await loadedOf(a)
    await vi.advanceTimersByTimeAsync(6_000)
    for (let i = 0; i < 50; i++) a.add('sync.pull', { n: i })
    void a.sharing(true)
    await settle()
    const crashed = new Map(storage.items)
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.items.clear()
    for (const [key, value] of crashed) storage.items.set(key, value)
    const b = make({ share: transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 777 })
    void b.sharing(true)
    await settle()
    expect(pulls()).toContain(777)
    b.end()
  })

  it('sends nothing again on a round with nothing new', async () => {
    const { transport, sent } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    const batches = sent.length
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent.length).toBe(batches)
    log.end()
  })

  it('gives a new destination what an earlier one could not take', async () => {
    const short = { ...relay().transport, destination: 'short', takes: { pastMs: 86_400_000, aheadMs: 86_400_000 } }
    const a = make({ maxDays: 7, share: short })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    vi.setSystemTime(Date.now() + 3 * 86_400_000)
    a.add('sync.pull', { n: 2 })
    void a.sharing(true)
    await settle()
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const { transport, pulls } = relay()
    const b = make({ maxDays: 7, share: { ...transport, destination: 'long' } })
    await loadedOf(b)
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([1, 2])
    b.end()
  })

  it('after forget sends nothing of an earlier launch, also with its segment and alive key unread and the clock set back', async () => {
    const a = make({ share: relay(never).transport })
    await loadedOf(a)
    void a.sharing(true)
    await settle()
    a.add('sync.pull', { n: 1 })
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    vi.setSystemTime(Date.now() - 60_000)
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key.startsWith('earshot.log.0') || key === 'earshot.log.alive') throw new Error('busy')
      return get(key)
    }
    const b = make({ share: relay().transport })
    await loadedOf(b)
    await b.sharing(false)
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.getLocalStorage = get
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    c.add('sync.pull', { n: 3 })
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([3])
    c.end()
  })

  it('sends every event of a launch whose read of the share state failed, to each destination, also across segments and a relaunch', async () => {
    storage.items.set(
      'earshot.log.share',
      JSON.stringify({
        earshot: 1,
        at: 1,
        value: JSON.stringify({ install: 'a'.repeat(32), sent: { one: 1_200, two: 1_200 }, forgot: null }),
      }),
    )
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const one = relay()
    const log = make({ maxEvents: 1_000, share: { ...one.transport, destination: 'one' } })
    await loadedOf(log)
    for (let i = 0; i < 900; i++) log.add('sync.pull', { n: i })
    void log.sharing(true)
    await settle()
    expect(new Set(one.pulls()).size).toBe(900)
    log.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const two = relay()
    const again = make({ maxEvents: 1_000, share: { ...two.transport, destination: 'two' } })
    await loadedOf(again)
    void again.sharing(true)
    await settle()
    expect(new Set(two.pulls()).size).toBe(900)
    again.end()
  })

  it('keeps a batch a transport answered with a redirect, and sends it again', async () => {
    let first = true
    const { transport, pulls } = relay(() => (first ? ((first = false), 307) : 204))
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(log.shareStatus.problem).toBe('retrying')
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 1])
    log.end()
  })

  it('sends what a launch logs when its first read of the share state failed and that state names a number past its own', async () => {
    storage.items.set(
      'earshot.log.share',
      JSON.stringify({ earshot: 1, at: 1, value: JSON.stringify({ install: 'a'.repeat(32), sent: { relay: 2 ** 40 }, forgot: null }) }),
    )
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('lets no write of an ended launch land over a forget a later launch saved on the same storage', async () => {
    let busy = false
    const first = relay(() => ((busy = true), 204))
    const a = make({ share: first.transport })
    quietWhen(a, () => !busy)
    await loadedOf(a)
    void a.sharing(true)
    await settle()
    a.end()
    const b = make({ share: relay().transport })
    const mine = b.entries().at(-1)!.s
    const before = b.entries().filter(e => e.s === mine)
    const off = b.sharing(false)
    await settle()
    busy = false
    await vi.advanceTimersByTimeAsync(2_000)
    await off
    await loadedOf(b)
    await vi.advanceTimersByTimeAsync(6_000)
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const { transport, sent } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(before.length).toBeGreaterThan(0)
    expect(sent.flatMap(one => one.events).filter(e => e.s === mine && e.n <= before.at(-1)!.n)).toEqual([])
    expect(sent.map(one => one.install)).not.toContain(first.sent[0].install)
    c.end()
  })

  it('sends nothing an earlier launch logged when the share state it finds cannot be read as one', async () => {
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.items.set('earshot.log.share', JSON.stringify({ earshot: 1, at: Date.now(), value: '{"sent":{},"forgot":{"sess' }))
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 2 })
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([2])
    b.end()
  })

  it('lets a log ended before it loaded finish before the next one on its storage, so a later forget covers what it logged', async () => {
    let busy = true
    const a = make()
    quietWhen(a, () => !busy)
    a.add('sync.pull', { n: 1 })
    a.end()
    const b = make({ share: relay().transport })
    void b.sharing(true)
    await settle()
    const off = b.sharing(false)
    await vi.advanceTimersByTimeAsync(1_000)
    busy = false
    await vi.advanceTimersByTimeAsync(5_000)
    await off
    b.end()
    await vi.advanceTimersByTimeAsync(5_000)
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    c.end()
  })

  it('sends nothing logged before a forget when the share state it finds lacks a field its writer always writes', async () => {
    const a = make({ share: relay(never).transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    await a.sharing(false)
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.items.set('earshot.log.share', JSON.stringify({ earshot: 1, at: Date.now(), value: '{"sent":{}}' }))
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    b.end()
  })

  it('keeps a batch the relay turned away for its secret, and sends it again once the relay takes it', async () => {
    let answer = 401
    const { transport, pulls } = relay(() => answer)
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    expect(log.shareStatus.problem).toBe('retrying')
    answer = 204
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 1])
    log.end()
  })

  it('sends smaller batches to a collector that takes less than it sent, passing only a single event it turns away', async () => {
    const taken: number[] = []
    const { transport } = relay(one => {
      if (one.events.length > 2 || one.events.some(e => e.d.n === 9)) return 413
      taken.push(...one.events.filter(e => e.k === 'sync.pull').map(e => e.d.n as number))
      return 204
    })
    const log = make({ share: transport })
    await loadedOf(log)
    for (const n of [1, 2, 3, 4, 9, 5]) log.add('sync.pull', { n })
    void log.sharing(true)
    for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(taken).toEqual([1, 2, 3, 4, 5])
    log.end()
  })

  it('sends nothing logged before a forget when storage damaged the share record', async () => {
    await forgotten()
    storage.items.set('earshot.log.share', JSON.stringify({ earshot: 1, at: Date.now(), value: { sent: {} } }))
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    b.end()
  })

  it('sends nothing logged before a forget when storage lost the share record', async () => {
    await forgotten()
    storage.items.delete('earshot.log.share')
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    b.end()
  })

  it('forgets on turning off after the share record was damaged, though it knows no install id', async () => {
    await forgotten()
    storage.items.set('earshot.log.share', JSON.stringify({ earshot: 1, at: Date.now(), value: { sent: {} } }))
    const b = make({ share: relay().transport })
    await loadedOf(b)
    b.add('sync.pull', { n: 2 })
    await b.sharing(false)
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    c.end()
  })

  it('sends one batch after another when the share record names an order too large to count from', async () => {
    storage.items.set(
      'earshot.log.share',
      JSON.stringify({ earshot: 1, at: Date.now(), value: JSON.stringify({ sent: { relay: 1e30 }, forgot: null }) }),
    )
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await settle()
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 2])
    log.end()
  })

  it('sends nothing logged before a forget when the stored cutoff of the forget is no event number', async () => {
    await forgotten()
    const sealed = JSON.parse(storage.items.get('earshot.log.share')!) as { value: string }
    const kept = JSON.parse(sealed.value) as { forgot: { n: number } }
    kept.forgot.n = -1
    storage.items.set('earshot.log.share', JSON.stringify({ ...sealed, value: JSON.stringify(kept) }))
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    void b.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    b.end()
  })

  it('sends nothing logged before a forget when the share record is lost and a launch with its clock ahead crashes', async () => {
    await forgotten()
    storage.items.delete('earshot.log.share')
    const now = Date.now()
    vi.setSystemTime(now + 4 * 86_400_000)
    const b = make({ share: relay().transport })
    await loadedOf(b)
    await settle()
    const held = new Map(storage.items)
    storage = {
      items: held,
      delay: 0,
      getLocalStorage: async key => held.get(key) ?? '',
      setLocalStorage: async (key, value) => (held.set(key, value), true),
    }
    vi.setSystemTime(now)
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    c.end()
  })

  it('writes no event of a launch before its join, also when the join waited on a read that failed at load', async () => {
    await forgotten()
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const set = storage.setLocalStorage
    const writes: string[] = []
    let held = false
    let release = () => {}
    storage.setLocalStorage = async (key, value) => {
      writes.push(key)
      if (key === 'earshot.log.share' && !held) {
        held = true
        await new Promise<void>(done => (release = done))
      }
      return set(key, value)
    }
    const b = make()
    await loadedOf(b)
    b.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(held).toBe(true)
    expect(writes.filter(key => /^earshot\.log\.\d+$/.test(key))).toEqual([])
    release()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(writes.filter(key => /^earshot\.log\.\d+$/.test(key)).length).toBeGreaterThan(0)
    b.end()
  })

  it('sends nothing of an earlier launch kept in a slot past a smaller ring, when the share record is lost', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.2', JSON.stringify({ earshot: 1, at: Date.now(), value: line }))
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: '3' }))
    const b = make({ share: relay().transport, maxEvents: 10 })
    await loadedOf(b)
    await settle()
    const held = new Map(storage.items)
    storage = {
      items: held,
      delay: 0,
      getLocalStorage: async key => held.get(key) ?? '',
      setLocalStorage: async (key, value) => (held.set(key, value), true),
    }
    const { transport, pulls } = relay()
    const c = make({ share: transport, maxEvents: 500 })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    c.end()
  })

  it('forgets nothing on a turning off restored before a fresh launch has loaded, so it sends what it logs once turned on', async () => {
    const get = storage.getLocalStorage
    let release = () => {}
    storage.getLocalStorage = key =>
      key === 'earshot.log.0' ? new Promise<string | null>(done => (release = () => void get(key).then(done))) : get(key)
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    log.add('sync.pull', { n: 1 })
    const off = log.sharing(false)
    await settle()
    storage.getLocalStorage = get
    release()
    await off
    await loadedOf(log)
    void log.sharing(true)
    await settle()
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('writes its last events at its end only after its join of a forget is stored', async () => {
    await forgotten()
    const set = storage.setLocalStorage
    const writes: string[] = []
    let held = false
    let release = () => {}
    storage.setLocalStorage = async (key, value) => {
      writes.push(key)
      if (key === 'earshot.log.share' && !held) {
        held = true
        await new Promise<void>(done => (release = done))
      }
      return set(key, value)
    }
    const b = make()
    await loadedOf(b)
    b.add('sync.pull', { n: 2 })
    b.end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(held).toBe(true)
    expect(writes.filter(key => /^earshot\.log\.\d+$/.test(key))).toEqual([])
    release()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(writes.filter(key => /^earshot\.log\.\d+$/.test(key)).length).toBeGreaterThan(0)
  })

  it('sends nothing of an earlier launch past a smaller ring, when the share record is lost and the ring size damaged', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.2', JSON.stringify({ earshot: 1, at: Date.now(), value: line }))
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: 'bad' }))
    const b = make({ share: relay().transport, maxEvents: 10 })
    await loadedOf(b)
    await settle()
    const held = new Map(storage.items)
    storage = {
      items: held,
      delay: 0,
      getLocalStorage: async key => held.get(key) ?? '',
      setLocalStorage: async (key, value) => (held.set(key, value), true),
    }
    const { transport, pulls } = relay()
    const c = make({ share: transport, maxEvents: 500 })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toEqual([])
    c.end()
  })

  it('keeps what the relay took when its answer comes as the log ends, so the next launch sends none of it again', async () => {
    let answer = (_: number) => {}
    const first = relay(() => new Promise<number>(done => (answer = done)))
    const a = make({ share: first.transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    answer(204)
    a.end()
    await vi.advanceTimersByTimeAsync(3_000)
    const { transport, pulls } = relay()
    const b = make({ share: transport })
    await loadedOf(b)
    void b.sharing(true)
    await settle()
    expect(first.pulls()).toEqual([1])
    expect(pulls()).toEqual([])
    b.end()
  })

  it('records a smaller ring only once the slots it retires are cleared', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.2', JSON.stringify({ earshot: 1, at: Date.now(), value: line }))
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: '3' }))
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const b = make({ maxEvents: 10 })
    await loadedOf(b)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await store.get('earshot.log.ring')).toBe('3')
    b.end()
    await vi.advanceTimersByTimeAsync(3_000)
    storage.setLocalStorage = set
    const c = make({ maxEvents: 10 })
    await loadedOf(c)
    await vi.advanceTimersByTimeAsync(20_000)
    expect([await store.get('earshot.log.2'), await store.get('earshot.log.ring')]).toEqual(['', '2'])
    c.end()
  })

  it('lets no answer that comes after its end write over a forget the next launch saved', async () => {
    let answer = (_: number) => {}
    const a = make({ share: relay(() => new Promise<number>(done => (answer = done)), true).transport })
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    void a.sharing(true)
    await settle()
    a.end()
    await vi.advanceTimersByTimeAsync(3_000)
    const b = make({ share: relay(never).transport })
    b.add('sync.pull', { n: 2 })
    void b.sharing(true)
    const off = b.sharing(false)
    await vi.advanceTimersByTimeAsync(3_000)
    answer(204)
    await vi.advanceTimersByTimeAsync(SEND_MS)
    await off
    b.end()
    await vi.advanceTimersByTimeAsync(3_000)
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).not.toContain(2)
    c.end()
  })

  it.each(['Infinity', '1000000000'])('loads, and writes little, with the ring size %s stored', async size => {
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: size }))
    const set = storage.setLocalStorage
    let writes = 0
    storage.setLocalStorage = async (key, value) => (writes++, set(key, value))
    const log = make()
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(writes).toBeLessThan(20)
    log.end()
  })

  it('keeps on the list of a forget a launch it could not read past a smaller ring, so a larger ring later sends it', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 7, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.2', JSON.stringify({ earshot: 1, at: Date.now(), value: line }))
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: '3' }))
    storage.items.set(
      'earshot.log.share',
      JSON.stringify({
        earshot: 1,
        at: Date.now(),
        value: JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after: ['a'.repeat(16)] } }),
      }),
    )
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const b = make({ maxEvents: 10 })
    await loadedOf(b)
    await vi.advanceTimersByTimeAsync(10_000)
    b.end()
    await vi.advanceTimersByTimeAsync(3_000)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const c = make({ share: transport, maxEvents: 500 })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toContain(7)
    c.end()
  })

  it('sends what a forget allows from a slot past two smaller launches, when the ring size is damaged', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 7, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.5', JSON.stringify({ earshot: 1, at: Date.now(), value: line }))
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: 'bad' }))
    storage.items.set(
      'earshot.log.share',
      JSON.stringify({
        earshot: 1,
        at: Date.now(),
        value: JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after: ['a'.repeat(16)] } }),
      }),
    )
    for (let i = 0; i < 2; i++) {
      const small = make({ maxEvents: 10 })
      await loadedOf(small)
      await vi.advanceTimersByTimeAsync(10_000)
      small.end()
      await vi.advanceTimersByTimeAsync(3_000)
    }
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toContain(7)
    c.end()
  })

  it('sends what each of a thousand launches on the list of a forget still keeps, also once another launch joins', async () => {
    const after = Array.from({ length: 1_000 }, (_, i) => i.toString(16).padStart(16, '0'))
    const lines = after.map((s, i) => JSON.stringify({ t: Date.now(), s, n: 1, k: 'sync.pull', l: 'info', d: { n: i }, g: i + 1 }))
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    storage.items.set('earshot.log.0', sealed(lines.slice(0, 500).join('\n')))
    storage.items.set('earshot.log.1', sealed(lines.slice(500).join('\n')))
    storage.items.set('earshot.log.share', sealed(JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after } })))
    const { transport, pulls } = relay()
    const log = make({ share: transport })
    await loadedOf(log)
    void log.sharing(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(new Set(pulls()).size).toBe(1_000)
    log.end()
  })

  it('saves what an answer after its end took only once no call to the glasses waits', async () => {
    let answer = (_: number) => {}
    let busy = false
    const log = make({ share: relay(() => new Promise<number>(done => (answer = done)), true).transport })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    void log.sharing(true)
    await vi.advanceTimersByTimeAsync(1_000)
    log.end()
    await vi.advanceTimersByTimeAsync(3_000)
    const set = storage.setLocalStorage
    const writes: string[] = []
    storage.setLocalStorage = async (key, value) => (writes.push(key), set(key, value))
    busy = true
    answer(204)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(writes).toEqual([])
    busy = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(writes).toContain('earshot.log.share')
  })

  it('records a larger ring also when its first read of the ring size failed, so a smaller launch after prunes nothing it holds', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const full = Array.from({ length: 700 }, (_, i) =>
      JSON.stringify({ t: Date.now(), s: 'c'.repeat(16), n: i + 1, k: 'sync.pull', l: 'info', d: { n: 1_000 + i }, g: i + 1 }),
    )
    storage.items.set('earshot.log.1', sealed(full.join('\n')))
    storage.items.set('earshot.log.ring', sealed('2'))
    storage.items.set('earshot.log.share', sealed(JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after: [] } })))
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.ring' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const larger = make({ maxEvents: 500, share: relay(never).transport })
    await loadedOf(larger)
    void larger.sharing(true)
    larger.add('sync.pull', { n: 42 })
    await vi.advanceTimersByTimeAsync(20_000)
    larger.end()
    await vi.advanceTimersByTimeAsync(3_000)
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const smaller = make({ maxEvents: 10 })
    await loadedOf(smaller)
    await vi.advanceTimersByTimeAsync(20_000)
    smaller.end()
    await vi.advanceTimersByTimeAsync(3_000)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const c = make({ share: transport, maxEvents: 1_500 })
    await loadedOf(c)
    void c.sharing(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pulls()).toContain(42)
    c.end()
  })

  it('records a larger ring also when its first read of the ring size failed and it ends at once, so a smaller launch after prunes nothing it holds', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const full = Array.from({ length: 700 }, (_, i) =>
      JSON.stringify({ t: Date.now(), s: 'c'.repeat(16), n: i + 1, k: 'sync.pull', l: 'info', d: { n: 1_000 + i }, g: i + 1 }),
    )
    storage.items.set('earshot.log.1', sealed(full.join('\n')))
    storage.items.set('earshot.log.ring', sealed('2'))
    storage.items.set('earshot.log.share', sealed(JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after: [] } })))
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.ring' && !failed) {
        failed = true
        throw new Error('busy')
      }
      return get(key)
    }
    const larger = make({ maxEvents: 500, share: relay(never).transport })
    await loadedOf(larger)
    void larger.sharing(true)
    await settle()
    larger.add('sync.pull', { n: 42 })
    larger.end()
    await vi.advanceTimersByTimeAsync(20_000)
    await vi.advanceTimersByTimeAsync(3_000)
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const smaller = make({ maxEvents: 10 })
    await loadedOf(smaller)
    await vi.advanceTimersByTimeAsync(20_000)
    smaller.end()
    await vi.advanceTimersByTimeAsync(3_000)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const c = make({ share: transport, maxEvents: 1_500 })
    await loadedOf(c)
    void c.sharing(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pulls()).toContain(42)
    c.end()
  })

  it('writes no slot past the ring it found in use while it cannot read the ring size, so a smaller launch after prunes nothing it holds', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const full = Array.from({ length: 700 }, (_, i) =>
      JSON.stringify({ t: Date.now(), s: 'c'.repeat(16), n: i + 1, k: 'sync.pull', l: 'info', d: { n: 1_000 + i }, g: i + 1 }),
    )
    storage.items.set('earshot.log.1', sealed(full.join('\n')))
    storage.items.set('earshot.log.ring', sealed('2'))
    storage.items.set('earshot.log.share', sealed(JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after: [] } })))
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.ring' && !failed) throw new Error('busy')
      return get(key)
    }
    const larger = make({ maxEvents: 500, share: relay(never).transport })
    await loadedOf(larger)
    void larger.sharing(true)
    await settle()
    larger.add('sync.pull', { n: 42 })
    larger.end()
    await vi.advanceTimersByTimeAsync(20_000)
    failed = true
    await vi.advanceTimersByTimeAsync(3_000)
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.2' ? false : set(key, value))
    const smaller = make({ maxEvents: 10 })
    await loadedOf(smaller)
    await vi.advanceTimersByTimeAsync(20_000)
    smaller.end()
    await vi.advanceTimersByTimeAsync(3_000)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const c = make({ share: transport, maxEvents: 1_500 })
    await loadedOf(c)
    void c.sharing(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pulls()).toContain(42)
    c.end()
  })

  it('writes nothing once it has ended and the next log on its storage has loaded, also as the page goes', async () => {
    let busy = false
    const a = make()
    quietWhen(a, () => !busy)
    await loadedOf(a)
    await vi.advanceTimersByTimeAsync(6_000)
    const old = a.entries().at(-1)!.s
    busy = true
    a.end()
    await vi.advanceTimersByTimeAsync(3_000)
    const b = make()
    await loadedOf(b)
    const set = storage.setLocalStorage
    const written: string[] = []
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.alive' && written.push(value), set(key, value))
    await vi.advanceTimersByTimeAsync(31_000)
    page.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(written.filter(value => value.includes(old))).toEqual([])
    b.end()
  })

  it('writes nothing when the page goes between its slow last write and its next tick, once the next log on its storage has loaded', async () => {
    const a = make()
    await loadedOf(a)
    await vi.advanceTimersByTimeAsync(6_000)
    const old = a.entries().at(-1)!.s
    a.add('sync.pull', { n: 1 })
    storage.delay = 31_000
    a.end()
    await vi.advanceTimersByTimeAsync(31_000)
    storage.delay = 0
    const b = make()
    await loadedOf(b)
    const set = storage.setLocalStorage
    const written: string[] = []
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.alive' && written.push(value), set(key, value))
    page.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(written.filter(value => value.includes(old))).toEqual([])
    b.end()
  })

  it('lets no retry of an ended log write over a forget the next log saved after it was done', async () => {
    await forgotten()
    let refuseUntil = Infinity
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => {
      if (key === 'earshot.log.share' && Date.now() < refuseUntil) return false
      if (/^earshot\.log\.\d+$/.test(key) && Date.now() < refuseUntil + 10_000) await new Promise(done => setTimeout(done, 6_000))
      return set(key, value)
    }
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { n: 2 })
    refuseUntil = Date.now() + 3_000
    a.end()
    const b = make({ share: relay(never).transport })
    b.add('sync.pull', { n: 4 })
    void b.sharing(true)
    const off = b.sharing(false)
    await vi.advanceTimersByTimeAsync(30_000)
    await off
    b.end()
    await vi.advanceTimersByTimeAsync(10_000)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls().filter(n => n === 2 || n === 4)).toEqual([])
    c.end()
  })

  it('hands its storage on in bounded time when every write of the share state fails slowly', async () => {
    await forgotten()
    const set = storage.setLocalStorage
    storage.setLocalStorage = (key, value) =>
      key === 'earshot.log.share' ? new Promise<boolean>((_, fail) => setTimeout(() => fail(new Error('slow')), 6_000)) : set(key, value)
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { n: 2 })
    a.end()
    const b = make()
    let loaded = false
    void loadedOf(b).then(() => (loaded = true))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(loaded).toBe(true)
    storage.setLocalStorage = set
    b.end()
  })

  it('counts a slot it could not read as in use while it cannot read the ring size, so it writes no slot past it', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const line = JSON.stringify({ t: Date.now(), s: 'a'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.0', sealed(line))
    storage.items.set('earshot.log.ring', sealed('2'))
    const get = storage.getLocalStorage
    let failing = true
    storage.getLocalStorage = async key => {
      if (failing && (key === 'earshot.log.ring' || key === 'earshot.log.0')) throw new Error('busy')
      return get(key)
    }
    const set = storage.setLocalStorage
    const written = new Set<string>()
    storage.setLocalStorage = async (key, value) => (written.add(key), set(key, value))
    const log = make({ maxEvents: 1_000 })
    await loadedOf(log)
    failing = false
    for (let i = 0; i < 1_300; i++) log.add('sync.pull', { n: i })
    await vi.advanceTimersByTimeAsync(20_000)
    log.end()
    await vi.advanceTimersByTimeAsync(3_000)
    expect([...written].filter(key => /^earshot\.log\.[2-9]$/.test(key))).toEqual([])
  })

  it('keeps on the list of a forget a launch whose events a shorter age limit lets go, until they leave storage', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const line = JSON.stringify({ t: Date.now() - 2 * 86_400_000, s: 'a'.repeat(16), n: 7, k: 'sync.pull', l: 'info', d: { n: 7 }, g: 5 })
    storage.items.set('earshot.log.0', sealed(line))
    storage.items.set(
      'earshot.log.share',
      sealed(JSON.stringify({ sent: {}, forgot: { session: 'b'.repeat(16), n: 0, after: ['a'.repeat(16)] } })),
    )
    const b = make({ maxDays: 1 })
    await loadedOf(b)
    await settle()
    const held = new Map(storage.items)
    held.set('earshot.log.0', sealed(line))
    storage = {
      items: held,
      delay: 0,
      getLocalStorage: async key => held.get(key) ?? '',
      setLocalStorage: async (key, value) => (held.set(key, value), true),
    }
    const { transport, pulls } = relay()
    const c = make({ share: transport })
    await loadedOf(c)
    void c.sharing(true)
    await settle()
    expect(pulls()).toContain(7)
    c.end()
  })

  it('writes no slot past the two every ring has while it cannot read the ring size, also when a read of an empty slot failed', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const full = Array.from({ length: 700 }, (_, i) =>
      JSON.stringify({ t: Date.now(), s: 'c'.repeat(16), n: i + 1, k: 'sync.pull', l: 'info', d: { n: 1_000 + i }, g: i + 1 }),
    )
    storage.items.set('earshot.log.1', sealed(full.join('\n')))
    storage.items.set('earshot.log.ring', sealed('2'))
    const get = storage.getLocalStorage
    let failing = true
    storage.getLocalStorage = async key => {
      if (failing && (key === 'earshot.log.ring' || key === 'earshot.log.2')) throw new Error('busy')
      return get(key)
    }
    const set = storage.setLocalStorage
    const written = new Set<string>()
    storage.setLocalStorage = async (key, value) => (written.add(key), set(key, value))
    const log = make({ maxEvents: 500 })
    await loadedOf(log)
    failing = false
    log.add('sync.pull', { n: 42 })
    await vi.advanceTimersByTimeAsync(20_000)
    log.end()
    await vi.advanceTimersByTimeAsync(3_000)
    expect([...written].filter(key => /^earshot\.log\.[2-9]$/.test(key))).toEqual([])
  })

  it('judges the age of what it sends at each batch, so a batch late in a round holds nothing the collector no longer takes', async () => {
    const kept: number[] = []
    let first = true
    const transport: LogTransport = {
      destination: 'relay',
      takes: { pastMs: 10_000, aheadMs: 10_000 },
      send: async (_, lines) => {
        const events = lines.map(line => JSON.parse(line) as LogEvent)
        if (events.some(e => e.t < Date.now() - 10_000)) return 400
        if (first) {
          first = false
          await new Promise(done => setTimeout(done, 2_000))
        }
        kept.push(...events.filter(e => e.k === 'sync.pull').map(e => e.d.n as number))
        return 204
      },
    }
    const log = make({ share: transport })
    await loadedOf(log)
    for (let n = 0; n < 600; n++) log.add('sync.pull', { n })
    await vi.advanceTimersByTimeAsync(4_000)
    log.add('sync.pull', { n: 1_000 })
    await vi.advanceTimersByTimeAsync(5_000)
    void log.sharing(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(kept).toContain(1_000)
    log.end()
  })

  it('never sends from a test build', async () => {
    const { transport, sent } = relay()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const log = make({ preset: 'test', share: transport })
    await log.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent).toEqual([])
    expect(log.shareStatus.on).toBe(false)
    log.end()
  })
})

describe('batches', () => {
  const event = (n: number, t = n): LogEvent => ({ t, s: 'a', n, k: 'sync.pull', l: 'info', d: { n } })

  it('stay under the size limit and leave out an event too large to send', () => {
    const many = Array.from({ length: 2_000 }, (_, i) => event(i))
    const huge = { ...event(5_000), d: { x: 'y'.repeat(BATCH_BYTES) } }
    const out = batches([...many, huge])
    for (const batch of out) expect(new TextEncoder().encode(batch.join('\n')).byteLength).toBeLessThanOrEqual(BATCH_BYTES)
    expect(out.flat()).toHaveLength(2_000)
  })

  it('pick up after the last one sent in the order the log gave them, whatever the times say, and never one forgotten', () => {
    const events = [event(1, 30), event(2, 20), event(3, 10)]
    const order = (e: LogEvent) => e.n
    expect(unsent(events, order, 1, null).map(e => e.n)).toEqual([2, 3])
    expect(unsent(events, order, 0, { session: 'a', n: 2, after: [] }).map(e => e.n)).toEqual([3])
    expect(
      unsent([...events, { ...event(1), s: 'b' }, { ...event(1), s: 'c' }], order, 0, { session: 'a', n: 3, after: ['b'] }).map(e => e.s),
    ).toEqual(['b'])
  })
})

describe("the wearer's choice, kept across launches", () => {
  const launch = async (transport: LogTransport) => {
    const log = make({ share: transport })
    await loadedOf(log)
    await settle()
    return log
  }
  const close = async (log: ReturnType<typeof make>) => {
    log.end()
    await vi.advanceTimersByTimeAsync(SEND_MS + 5_000)
  }

  it('turns sharing on by itself at the next launch when it was on at the last end, and sends what that launch logs', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await close(first)
    const { transport, pulls } = relay()
    const next = await launch(transport)
    expect(next.shareStatus.on).toBe(true)
    next.add('sync.pull', { n: 7 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toContain(7)
    await close(next)
  })

  it('stays off at the next launch when the wearer turned it off', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await first.sharing(false)
    await close(first)
    const { transport, sent } = relay()
    const next = await launch(transport)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([next.shareStatus.on, sent]).toEqual([false, []])
    await close(next)
  })

  it('stays off at the next launch when the forget of turning off could not be saved but the choice was', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await first.sharing(false).catch(() => {})
    first.end()
    const { transport, sent } = relay()
    const next = await launch(transport)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([next.shareStatus.on, sent]).toEqual([false, []])
    storage.setLocalStorage = set
    await close(next)
  })

  it('leaves the choice to an app that says it before the log has loaded', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await close(first)
    const { transport, sent } = relay()
    const next = make({ share: transport })
    const off = next.sharing(false)
    await loadedOf(next)
    await off
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([next.shareStatus.on, sent]).toEqual([false, []])
    await close(next)
  })

  it('finishes at the next launch a turning off whose forget could not be saved, so nothing from before it is ever sent', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await first.sharing(false).catch(() => {})
    await close(first)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 2 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([2])
    await close(next)
  })

  it('forgets at the next launch what was logged before a turning off it could not save, also when no install id was ever saved', async () => {
    const first = await launch(relay(never).transport)
    await first.sharing(true)
    await settle()
    await first.sharing(false)
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    await first.sharing(false).catch(() => {})
    await close(first)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 2 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([2])
    await close(next)
  })

  it('shares from the launch that turns it on again, never what launches logged while it was off', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await first.sharing(false)
    await close(first)
    const quiet = await launch(relay().transport)
    quiet.add('sync.pull', { n: 5 })
    await close(quiet)
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 6 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([6])
    await close(next)
  })

  it('keeps a turning on for the next launch only once its first round has saved, so a turning off it replaced is finished first', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await first.sharing(false).catch(() => {})
    await close(first)
    const second = make({ share: relay(never).transport })
    void second.sharing(true)
    await loadedOf(second)
    await settle()
    expect(storage.items.get('earshot.log.sharing')).toMatch(/"value":"off"/)
    second.end()
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const third = await launch(transport)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([third.shareStatus.on, pulls()]).toEqual([false, []])
    await close(third)
  })

  it('takes a choice it could not read as off, so a lost turning off is still finished first', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await first.sharing(false).catch(() => {})
    await close(first)
    storage.setLocalStorage = set
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.sharing') throw new Error('The read failed.')
      return get(key)
    }
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 2 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([2])
    storage.getLocalStorage = get
    await close(next)
  })

  it('keeps a newer turning on made before the log loaded, once a lost turning off is finished', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await first.sharing(false).catch(() => {})
    await close(first)
    storage.setLocalStorage = set
    const second = make({ share: relay().transport })
    void second.sharing(true)
    await loadedOf(second)
    second.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    await close(second)
    const { transport, pulls } = relay()
    const third = await launch(transport)
    third.add('sync.pull', { n: 3 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([third.shareStatus.on, pulls()]).toEqual([true, [3]])
    await close(third)
  })

  it('never sends what launches logged while off, also when the off of the choice could not be saved but the forget was', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.sharing' && value.includes('"off"') ? false : set(key, value))
    await first.sharing(false)
    await close(first)
    storage.setLocalStorage = set
    const quiet = await launch(relay().transport)
    await quiet.sharing(false)
    quiet.add('sync.pull', { n: 5 })
    await close(quiet)
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 6 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([6])
    await close(next)
  })

  it('takes a choice that is neither on nor off as off', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    await close(first)
    storage.items.set('earshot.log.sharing', JSON.stringify({ earshot: 1, at: Date.now(), value: 'garbage' }))
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 2 })
    expect(next.shareStatus.on).toBe(false)
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([2])
    await close(next)
  })

  it('keeps no on from a round that was turned off while its save was on its way', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    const set = storage.setLocalStorage
    let release = () => {}
    let refuse = false
    storage.setLocalStorage = async (key, value) => {
      if (key !== 'earshot.log.share') return set(key, value)
      if (refuse) return false
      await new Promise<void>(go => (release = go))
      return set(key, value)
    }
    void first.sharing(true)
    await settle()
    refuse = true
    const off = first.sharing(false).catch(() => {})
    release()
    await off
    await settle()
    expect(storage.items.get('earshot.log.sharing')).toMatch(/"value":"off"/)
    first.end()
    storage.setLocalStorage = set
    await vi.advanceTimersByTimeAsync(SEND_MS + 5_000)
  })

  it('writes its on again at the next round when the first write of it was refused', async () => {
    const set = storage.setLocalStorage
    let refused = false
    storage.setLocalStorage = async (key, value) => {
      if (key === 'earshot.log.sharing' && !refused) {
        refused = true
        return false
      }
      return set(key, value)
    }
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    await close(first)
    storage.setLocalStorage = set
    const next = await launch(relay().transport)
    expect(next.shareStatus.on).toBe(true)
    await close(next)
  })

  it('never sends what a launch that started clean logged, unless that launch turned sharing on', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await close(first)
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.sharing') throw new Error('The read failed.')
      return get(key)
    }
    const clean = await launch(relay().transport)
    clean.add('sync.pull', { n: 5 })
    await close(clean)
    storage.getLocalStorage = get
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 6 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([6])
    await close(next)
  })

  it('never sends what the launch that turned sharing off logged after it, also when its off could not be kept', async () => {
    const first = await launch(relay().transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.sharing' && value.includes('"off"') ? false : set(key, value))
    await first.sharing(false)
    first.add('sync.pull', { n: 2 })
    await close(first)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 3 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([3])
    await close(next)
  })

  it('sends a launch that turned sharing on in its first round, also when it read the share state late, so a relaunch at once loses none of it', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await first.sharing(false)
    await close(first)
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('The read failed.')
      }
      return get(key)
    }
    const { transport, pulls } = relay()
    const second = make({ share: transport })
    second.add('sync.pull', { n: 4 })
    void second.sharing(true)
    await loadedOf(second)
    await settle()
    storage.getLocalStorage = get
    expect(pulls()).toEqual([4])
    await close(second)
  })

  it('never sends what a launch logged after its off, also when no choice of it was ever kept', async () => {
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.sharing' ? false : set(key, value))
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await first.sharing(false)
    first.add('sync.pull', { n: 2 })
    await close(first)
    storage.setLocalStorage = set
    const { transport, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 3 })
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([3])
    await close(next)
  })

  it('turns nothing on by itself from a choice of on when the install id kept is not one', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    storage.items.set('earshot.log.sharing', sealed('on'))
    storage.items.set('earshot.log.share', sealed(JSON.stringify({ install: 'broken', sent: {}, forgot: null })))
    const { transport, sent, pulls } = relay()
    const next = await launch(transport)
    next.add('sync.pull', { n: 1 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([next.shareStatus.on, sent]).toEqual([false, []])
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1])
    await close(next)
  })

  it('records a smaller ring only once every slot it retires is cleared, also when a refused clear went behind other writes', async () => {
    const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
    const line = (s: string, n: number, k: string) => JSON.stringify({ t: Date.now(), s, n, k, l: 'info', d: { n }, g: n })
    for (const slot of [1, 2, 3]) storage.items.set(`earshot.log.${slot}`, sealed(line('b'.repeat(16), slot, 'gone.kind')))
    storage.items.set('earshot.log.4', sealed(line('a'.repeat(16), 9, 'sync.pull')))
    storage.items.set('earshot.log.ring', sealed('5'))
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.4' ? false : set(key, value))
    const log = make({ maxEvents: 700 })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(20_000)
    expect([await store.get('earshot.log.ring'), await store.get('earshot.log.4')]).toEqual(['5', expect.stringContaining('a'.repeat(16))])
    storage.setLocalStorage = set
    log.end()
    await vi.advanceTimersByTimeAsync(10_000)
  })

  it('sends what a launch with no transport logged after it joined on load, also after a start that had to guess', async () => {
    const line = JSON.stringify({ t: Date.now(), s: 'b'.repeat(16), n: 1, k: 'sync.pull', l: 'info', d: { n: 99 }, g: 1 })
    storage.items.set('earshot.log.5', JSON.stringify({ earshot: 1, at: Date.now(), value: line }))
    const a = await launch(relay().transport)
    await a.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    await close(a)
    const b = make()
    await loadedOf(b)
    b.add('sync.pull', { n: 5 })
    await vi.advanceTimersByTimeAsync(6_000)
    await close(b)
    const { transport, pulls } = relay()
    const c = await launch(transport)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toContain(5)
    expect(pulls()).not.toContain(99)
    await close(c)
  })

  it('shares at the first turning on what earlier launches logged, when nobody ever turned it off', async () => {
    const quiet = await launch(relay().transport)
    quiet.add('sync.pull', { n: 4 })
    await quiet.sharing(false)
    await close(quiet)
    const { transport, pulls } = relay()
    const next = await launch(transport)
    await next.sharing(true)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([4])
    await close(next)
  })

  it('finishes a turning off it could not save before anything is sent, also when the share state is read late and the app turned sharing on first', async () => {
    const first = await launch(relay(never).transport)
    first.add('sync.pull', { n: 1 })
    await first.sharing(true)
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? false : set(key, value))
    await first.sharing(false).catch(() => {})
    await close(first)
    storage.setLocalStorage = set
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('The read failed.')
      }
      return get(key)
    }
    const { transport, pulls } = relay()
    const next = make({ share: transport })
    void next.sharing(true)
    await loadedOf(next)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    next.add('sync.pull', { n: 3 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([3])
    storage.getLocalStorage = get
    await close(next)
  })

  it('turns sharing on once a share state it could not read at first is read, when the choice kept was on', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await close(first)
    const get = storage.getLocalStorage
    let failed = false
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && !failed) {
        failed = true
        throw new Error('The read failed.')
      }
      return get(key)
    }
    const { transport, pulls } = relay()
    const next = await launch(transport)
    expect(next.shareStatus.on).toBe(false)
    next.add('sync.pull', { n: 3 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([next.shareStatus.on, pulls()]).toEqual([true, [3]])
    storage.getLocalStorage = get
    await close(next)
  })

  it('turns off at once for an app that restores its own off after the log has loaded', async () => {
    const first = await launch(relay().transport)
    await first.sharing(true)
    await settle()
    await close(first)
    const { transport } = relay()
    const next = await launch(transport)
    await next.sharing(false)
    expect(next.shareStatus.on).toBe(false)
    await close(next)
  })

  it('stays off when the share state is missing, so a choice of on alone resumes nothing', async () => {
    storage.items.set('earshot.log.sharing', JSON.stringify({ earshot: 1, at: Date.now(), value: 'on' }))
    const { transport, sent } = relay()
    const next = await launch(transport)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect([next.shareStatus.on, sent]).toEqual([false, []])
    await close(next)
  })
})

describe('the end of a log', () => {
  it('as the page goes while a sharing round reads the share state again, saves its join before any segment', async () => {
    const first = make({ share: relay(never).transport })
    await loadedOf(first)
    await first.sharing(true)
    await first.sharing(false)
    await first.sharing(true)
    await vi.advanceTimersByTimeAsync(1_000)
    first.end()
    await vi.advanceTimersByTimeAsync(SEND_MS + 5_000)
    const get = storage.getLocalStorage
    let reads = 0
    let release = () => {}
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share' && ++reads === 1) throw new Error('The read failed.')
      if (key === 'earshot.log.share' && reads === 2) await new Promise<void>(go => (release = go))
      return get(key)
    }
    const order: string[] = []
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (order.push(key), set(key, value))
    const log = make({ share: relay(never).transport })
    await loadedOf(log)
    void log.sharing(true)
    await settle()
    log.add('sync.pull', { n: 7 })
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect([reads, order.some(key => /^earshot\.log\.\d+$/.test(key))]).toEqual([2, false])
    release()
    await settle()
    const segment = order.findIndex(key => /^earshot\.log\.\d+$/.test(key))
    expect([order.indexOf('earshot.log.share') >= 0, segment > order.indexOf('earshot.log.share')]).toEqual([true, true])
    log.end()
  })

  it('as the page goes while it loads, writes its segments only once the share state it saves at load is saved', async () => {
    const set = storage.setLocalStorage
    let release = () => {}
    let held = false
    const order: string[] = []
    storage.setLocalStorage = async (key, value) => {
      order.push(key)
      if (key === 'earshot.log.share' && !held) {
        held = true
        await new Promise<void>(go => (release = go))
      }
      return set(key, value)
    }
    const log = make({ share: relay(never).transport })
    page.dispatchEvent(new Event('pagehide'))
    await loadedOf(log)
    await settle()
    expect([held, order.some(key => /^earshot\.log\.\d+$/.test(key))]).toEqual([true, false])
    release()
    await settle()
    expect(order.some(key => /^earshot\.log\.\d+$/.test(key))).toBe(true)
    log.end()
  })

  it('as the page goes while it ends, tries a share state again only after the open segment, also when a retired slot is cleared first', async () => {
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: '3' }))
    const set = storage.setLocalStorage
    const get = storage.getLocalStorage
    let refusing = true
    let busy = false
    let release = () => {}
    const reads = new Map<string, number>()
    const started: string[] = []
    storage.getLocalStorage = async key => {
      const n = (reads.get(key) ?? 0) + 1
      reads.set(key, n)
      if ((key === 'earshot.log.0' || key === 'earshot.log.1') && n === 1) throw new Error('The read failed.')
      if (key === 'earshot.log.0' && n === 2) await new Promise<void>(go => (release = go))
      return get(key)
    }
    storage.setLocalStorage = async (key, value) => {
      if (refusing) return key === 'earshot.log.share' || key === 'earshot.log.2' ? false : set(key, value)
      started.push(key)
      return set(key, value)
    }
    const log = make({ share: relay(never).transport, maxEvents: 10 })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await settle()
    busy = true
    await vi.advanceTimersByTimeAsync(6_000)
    log.add('sync.pull', { n: 7 })
    refusing = false
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect([started.includes('earshot.log.2'), started.includes('earshot.log.share')]).toEqual([true, false])
    release()
    await settle()
    expect([started.indexOf('earshot.log.share') > started.indexOf('earshot.log.0'), started.includes('earshot.log.0')]).toEqual([
      true,
      true,
    ])
    expect((JSON.parse(storage.items.get('earshot.log.0') ?? '{}') as { value?: string }).value).toContain('"n":7')
  })

  it('as the page goes while it ends, tries a share state again only once every segment write has reached the storage', async () => {
    storage.items.set('earshot.log.ring', JSON.stringify({ earshot: 1, at: Date.now(), value: '2' }))
    const set = storage.setLocalStorage
    const get = storage.getLocalStorage
    let refusing = true
    let busy = false
    let release = () => {}
    let reads = 0
    const started: string[] = []
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.1' && ++reads === 1) throw new Error('The read failed.')
      if (key === 'earshot.log.1' && reads === 2) await new Promise<void>(go => (release = go))
      return get(key)
    }
    storage.setLocalStorage = async (key, value) => {
      if (refusing) return key === 'earshot.log.share' ? false : set(key, value)
      started.push(key)
      return set(key, value)
    }
    const log = make({ share: relay(never).transport, maxEvents: 10 })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await settle()
    busy = true
    await vi.advanceTimersByTimeAsync(6_000)
    for (let n = 0; n < 1_000; n++) log.add('sync.pull', { n })
    refusing = false
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect([started.includes('earshot.log.0'), started.includes('earshot.log.share')]).toEqual([true, false])
    release()
    await settle()
    const share = started.indexOf('earshot.log.share')
    expect([share > started.indexOf('earshot.log.0'), share > started.indexOf('earshot.log.1'), started.includes('earshot.log.1')]).toEqual(
      [true, true, true],
    )
  })

  it('as the page goes while it ends, also tries again a share state it could not save, while its segments are still on their way', async () => {
    const set = storage.setLocalStorage
    let refusing = true
    let busy = false
    const started: string[] = []
    storage.setLocalStorage = async (key, value) => {
      if (refusing) return key === 'earshot.log.share' ? false : set(key, value)
      started.push(key)
      if (/^earshot\.log\.\d+$/.test(key)) await new Promise<void>(() => {})
      return set(key, value)
    }
    const log = make({ share: relay(never).transport })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await settle()
    busy = true
    await vi.advanceTimersByTimeAsync(6_000)
    refusing = false
    log.add('sync.pull', { n: 7 })
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect(started).toContain('earshot.log.share')
  })

  it('as the page goes while it ends, writes its segments before it tries again a share state it could not save, on a storage that takes one call at a time, also when it could not read them at first', async () => {
    const set = storage.setLocalStorage
    let refusing = true
    let busy = false
    let release = () => {}
    let chain: Promise<unknown> = Promise.resolve()
    const started: string[] = []
    storage.setLocalStorage = (key, value) => {
      const run = chain.then(async () => {
        if (refusing) return key === 'earshot.log.share' ? false : set(key, value)
        started.push(key)
        if (key === 'earshot.log.share') await new Promise<void>(go => (release = go))
        return set(key, value)
      })
      chain = run.catch(() => {})
      return run
    }
    const get = storage.getLocalStorage
    const unread = new Set<string>()
    storage.getLocalStorage = key => {
      const run = chain.then(() => {
        if (/^earshot\.log\.\d+$/.test(key) && !unread.has(key)) {
          unread.add(key)
          throw new Error('The read failed.')
        }
        return get(key)
      })
      chain = run.catch(() => {})
      return run
    }
    const log = make({ share: relay(never).transport })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await settle()
    busy = true
    await vi.advanceTimersByTimeAsync(6_000)
    refusing = false
    log.add('sync.pull', { n: 7 })
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    const segment = started.findIndex(key => /^earshot\.log\.\d+$/.test(key))
    const share = started.indexOf('earshot.log.share')
    expect([segment >= 0, share === -1 || segment < share]).toEqual([true, true])
    release()
    await vi.advanceTimersByTimeAsync(5_000)
  })

  it('writes its last events while a batch it sent still waits for an answer', async () => {
    let asked = false
    const { transport } = relay(() => ((asked = true), never()), true)
    const log = make({ share: transport })
    await loadedOf(log)
    await log.sharing(true)
    log.add('sync.pull', { n: 1 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(asked).toBe(true)
    log.add('sync.pull', { n: 7 })
    log.end()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await store.get('earshot.log.0')).toContain('"n":7')
  })

  it('saves what the relay took only while the glasses are quiet, also after the page went and came back as it ended', async () => {
    let answer = (_: number) => {}
    let asked = false
    const { transport } = relay(() => ((asked = true), new Promise<number>(done => (answer = done))), true)
    let busy = false
    const log = make({ share: transport })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await log.sharing(true)
    log.add('sync.pull', { n: 1 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(asked).toBe(true)
    busy = true
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    page.dispatchEvent(new Event('pageshow'))
    const writes: string[] = []
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (writes.push(key), set(key, value))
    answer(200)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(writes).not.toContain('earshot.log.share')
    busy = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(writes).toContain('earshot.log.share')
  })

  it('writes at once as the page goes while it ends, before a share state it could not save is tried again', async () => {
    const set = storage.setLocalStorage
    let refused = 0
    storage.setLocalStorage = async (key, value) => (key === 'earshot.log.share' ? (refused++, false) : set(key, value))
    let busy = false
    const log = make({ share: relay(never).transport })
    quietWhen(log, () => !busy)
    await loadedOf(log)
    await settle()
    busy = true
    await vi.advanceTimersByTimeAsync(6_000)
    expect(refused).toBeGreaterThan(0)
    const writes: string[] = []
    let release = () => {}
    storage.setLocalStorage = async (key, value) => {
      writes.push(key)
      if (key === 'earshot.log.share') await new Promise<void>(go => (release = go))
      return set(key, value)
    }
    busy = true
    log.add('sync.pull', { n: 7 })
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect([writes.includes('earshot.log.share'), writes.some(key => /^earshot\.log\.\d+$/.test(key))]).toEqual([true, true])
    release()
    await vi.advanceTimersByTimeAsync(5_000)
  })

  it('as the page goes while it ends, writes its segments once the share state on its way is saved, never ahead of it', async () => {
    const log = make({ share: relay(never).transport })
    await loadedOf(log)
    await vi.advanceTimersByTimeAsync(6_000)
    const writes: string[] = []
    let release = () => {}
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => {
      writes.push(key)
      if (key === 'earshot.log.share') await new Promise<void>(go => (release = go))
      return set(key, value)
    }
    void log.sharing(true)
    await settle()
    expect(writes).toContain('earshot.log.share')
    log.add('sync.pull', { n: 7 })
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await settle()
    expect(writes.some(key => /^earshot\.log\.\d+$/.test(key))).toBe(false)
    release()
    await settle()
    expect(writes.some(key => /^earshot\.log\.\d+$/.test(key))).toBe(true)
  })

  it('as the page goes while it loads and the app has ended it, writes its segments only once the share state it saves at load is saved', async () => {
    const set = storage.setLocalStorage
    let release = () => {}
    let held = false
    const order: string[] = []
    storage.setLocalStorage = async (key, value) => {
      order.push(key)
      if (key === 'earshot.log.share' && !held) {
        held = true
        await new Promise<void>(go => (release = go))
      }
      return set(key, value)
    }
    const log = make({ share: relay(never).transport })
    log.end()
    page.dispatchEvent(new Event('pagehide'))
    await loadedOf(log)
    await settle()
    expect([held, order.some(key => /^earshot\.log\.\d+$/.test(key))]).toEqual([true, false])
    release()
    await settle()
    expect(order.some(key => /^earshot\.log\.\d+$/.test(key))).toBe(true)
  })
})

describe('the action to share, made by Earshot', () => {
  it('says what tapping it does, asks first, turns sharing on and off, and is blocked with no transport', async () => {
    const log = make({ share: relay().transport })
    await loadedOf(log)
    const share = log.shareAction()
    expect([share.id, share.risk, share.say, share.blocked()]).toEqual(['earshot.share', 'confirm', 'Share logs', null])
    expect(await share.run()).toEqual({ done: true })
    expect([log.shareStatus.on, share.say]).toEqual([true, 'Stop sharing logs'])
    await share.run()
    expect([log.shareStatus.on, share.say]).toEqual([false, 'Share logs'])
    await close(log)
    const none = make()
    expect(none.shareAction({ none: 'This build shares no logs' }).blocked()).toBe('This build shares no logs')
    expect(await none.shareAction().run()).toEqual({ done: false, why: 'blocked', say: 'This app shares no logs' })
    none.end()
  })

  async function close(log: ReturnType<typeof make>) {
    log.end()
    await vi.advanceTimersByTimeAsync(SEND_MS + 5_000)
  }
})
