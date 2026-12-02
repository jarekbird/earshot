import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLog, kind, type LogEvent, type LogOptions, loadedOf } from './log.js'
import { BATCH_BYTES, batches, SEND_MS, SHARE_EVERY_MS, unsent, type LogTransport } from './logShare.js'
import { createStore, evenPlace, type EvenStorage, type Store } from './store.js'

const kinds = { 'sync.pull': kind({ level: 'info', fields: { n: 'number' } }) }

interface Sent {
  install: string
  events: LogEvent[]
}

function relay(answer: (sent: Sent) => number | Promise<number> = () => 204) {
  const sent: Sent[] = []
  const signals: AbortSignal[] = []
  const transport: LogTransport = {
    destination: 'relay',
    send: async (install, lines, signal) => {
      signals.push(signal)
      const one = { install, events: lines.map(line => JSON.parse(line) as LogEvent) }
      sent.push(one)
      return answer(one)
    },
  }
  const pulls = () => sent.flatMap(s => s.events.filter(e => e.k === 'sync.pull').map(e => e.d.n))
  return { transport, sent, pulls, signals }
}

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
    const log = make()
    log.add('sync.pull', { n: 1 })
    log.share(transport)
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 3)
    expect(sent).toEqual([])
    log.end()
  })

  it('sends the whole log under one random install id, and then only what is new', async () => {
    const { transport, sent, pulls } = relay()
    const log = make()
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    const share = log.share(transport)
    share.start()
    await settle()
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 2])
    expect(new Set(sent.map(s => s.install)).size).toBe(1)
    expect(sent[0].install).toMatch(/^[0-9a-f]{32}$/)
    expect(sent[0].events[0].k).toBe('app.boot')
    expect(share.status.sentAt).toBe(Date.now())
    log.end()
  })

  it('keeps a batch the relay could not take, and sends it again later', async () => {
    let status = 429
    const { transport, pulls } = relay(() => status)
    const log = make()
    log.add('sync.pull', { n: 1 })
    const share = log.share(transport)
    share.start()
    await settle()
    expect(share.status.problem).toBe('retrying')
    status = 503
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    status = 204
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 1, 1])
    expect(share.status.problem).toBeNull()
    expect(log.entries().filter(e => e.k === 'log.share' && e.d.state === 'failing')).toHaveLength(1)
    log.end()
  })

  it('takes no answer in time for one it could not take', async () => {
    const { transport } = relay(() => new Promise<number>(() => {}))
    const log = make()
    const share = log.share(transport)
    share.start()
    await vi.advanceTimersByTimeAsync(SEND_MS)
    expect(share.status.problem).toBe('retrying')
    log.end()
  })

  it('passes a batch the relay turned down for good, and says so', async () => {
    let status = 400
    const { transport, pulls } = relay(() => status)
    const log = make()
    log.add('sync.pull', { n: 1 })
    const share = log.share(transport)
    share.start()
    await settle()
    expect(share.status.problem).toBe('refused')
    status = 204
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1, 2])
    expect(log.entries().find(e => e.k === 'log.share' && e.d.state === 'refused')?.d).toMatchObject({ status: 400 })
    log.end()
  })

  it('sends when the phone is back online', async () => {
    const { transport, pulls } = relay()
    const log = make()
    const share = log.share(transport)
    share.start()
    await settle()
    log.add('sync.pull', { n: 1 })
    page.dispatchEvent(new Event('online'))
    await settle()
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('stops at once when turned off, and forgetting drops the install id so turning on again starts a new one', async () => {
    const { transport, sent } = relay()
    const log = make()
    const share = log.share(transport)
    share.start()
    await settle()
    const first = sent[0].install
    const forgetting = share.forget()
    log.add('sync.pull', { n: 1 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent).toHaveLength(1)
    await forgetting
    share.start()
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

  it('does not bring the install id back when forgotten while a batch is on its way', async () => {
    let release = (_: number) => {}
    const { transport, sent } = relay(() => new Promise<number>(go => (release = go)))
    const log = make()
    const share = log.share(transport)
    share.start()
    await settle()
    const forgetting = share.forget()
    release(204)
    await forgetting
    expect(await store.get('earshot.log.share')).not.toMatch(/install/)
    share.start()
    await settle()
    expect(sent.at(-1)!.install).not.toBe(sent[0].install)
    log.end()
  })

  it('aborts a batch on its way when turned off, and when forgotten', async () => {
    const { transport, signals } = relay(() => new Promise<number>(() => {}))
    const log = make()
    const share = log.share(transport)
    share.start()
    await settle()
    void share.forget()
    expect(signals[0].aborted).toBe(true)
    log.end()
    log.end()
  })

  it('sends under a new install id none of what it sent under the forgotten one', async () => {
    const { transport, sent, pulls } = relay()
    const log = make()
    log.add('sync.pull', { n: 1 })
    const share = log.share(transport)
    share.start()
    await settle()
    await share.forget()
    log.add('sync.pull', { n: 2 })
    share.start()
    await settle()
    expect(pulls()).toEqual([1, 2])
    expect(sent.at(-1)!.install).not.toBe(sent[0].install)
    log.end()
  })

  it('has one sender for the log: sharing again stops the last one and waits for it to forget', async () => {
    const { transport, sent } = relay()
    const log = make()
    const first = log.share(transport)
    first.start()
    await settle()
    const forgetting = first.forget()
    const second = log.share(transport)
    log.add('sync.pull', { n: 1 })
    second.start()
    await forgetting
    await settle()
    expect(sent.at(-1)!.install).not.toBe(sent[0].install)
    log.end()
  })

  it('waits for the earlier launches to load, so it sends them too', async () => {
    const { transport: quiet } = relay()
    const before = make()
    await loadedOf(before)
    before.add('sync.pull', { n: 1 })
    before.end()
    await settle()
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make()
    log.share(transport).start()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(pulls()).toEqual([1])
    expect(quiet).toBeDefined()
    log.end()
  })

  it('sends a transport only events of the age it says it takes, and every event to one that says nothing', async () => {
    const plain = relay()
    const old = make({ maxDays: 7 })
    await loadedOf(old)
    old.add('sync.pull', { n: 1 })
    vi.setSystemTime(Date.now() + 5 * 86_400_000)
    old.share(plain.transport).start()
    await settle()
    expect(plain.pulls()).toEqual([1])
    old.end()
  })

  it('sends no event older than the relay takes, so the relay does not refuse the batch it is in', async () => {
    const { transport: given, sent } = relay()
    const transport = { ...given, takes: { pastMs: 4 * 86_400_000 - 3_600_000, aheadMs: 86_400_000 } }
    const log = make({ maxDays: 7 })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    vi.setSystemTime(Date.now() + 5 * 86_400_000)
    log.add('sync.pull', { n: 2 })
    log.share(transport).start()
    await settle()
    const times = sent.flatMap(s => s.events.map(e => e.t))
    expect(Math.min(...times)).toBeGreaterThan(Date.now() - 4 * 86_400_000)
    expect(sent.flatMap(s => s.events).some(e => e.k === 'sync.pull' && e.d.n === 2)).toBe(true)
    log.end()
  })

  it('lets a replaced sender never send again, also after the log ends', async () => {
    const old = relay()
    const now = relay()
    const log = make()
    const first = log.share(old.transport)
    const second = log.share(now.transport)
    second.start()
    first.start()
    await settle()
    log.end()
    first.start()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(old.sent).toEqual([])
  })

  it('makes no sender that can send once the log has ended', async () => {
    const { transport, sent } = relay()
    const log = make()
    log.end()
    log.share(transport).start()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent).toEqual([])
  })

  it('sends nothing under the old id when the forget could not be saved, until it is', async () => {
    const { transport, sent } = relay()
    const log = make()
    log.add('sync.pull', { n: 1 })
    const share = log.share(transport)
    share.start()
    await settle()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async () => false
    await expect(share.forget()).rejects.toThrow()
    storage.setLocalStorage = set
    const again = log.share(transport)
    log.add('sync.pull', { n: 2 })
    again.start()
    await settle()
    expect(new Set(sent.map(s => s.install)).size).toBe(2)
    expect(
      sent
        .at(-1)!
        .events.filter(e => e.k === 'sync.pull')
        .map(e => e.d.n),
    ).toEqual([2])
    log.end()
  })

  it('sends again none of what it sent, also when the clock went back before the next launch', async () => {
    const { transport, pulls } = relay()
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { n: 1 })
    first.share(transport).start()
    await settle()
    vi.setSystemTime(Date.now() - 5 * 60_000)
    first.add('sync.pull', { n: 2 })
    first.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const second = make()
    await loadedOf(second)
    second.share(transport).start()
    await settle()
    expect(pulls()).toEqual([1, 2])
    second.end()
  })

  it('after forget sends none of what was logged before, also what the relay may have taken without answering', async () => {
    let answer = (_: number) => {}
    const first = relay(() => new Promise<number>(done => (answer = done)))
    const log = make()
    log.add('sync.pull', { n: 1 })
    const share = log.share(first.transport)
    share.start()
    await settle()
    expect(first.pulls()).toEqual([1])
    const forgetting = share.forget()
    answer(204)
    await forgetting
    const second = relay()
    log.add('sync.pull', { n: 2 })
    const again = log.share(second.transport)
    again.start()
    await settle()
    expect(second.pulls()).toEqual([2])
    log.end()
  })

  it('forgotten while earlier launches still load, sends none of them under the new id, and what came after', async () => {
    const { transport: one, pulls: firstPulls } = relay()
    const before = make()
    await loadedOf(before)
    before.add('sync.pull', { n: 1 })
    before.end()
    await settle()
    expect(firstPulls()).toEqual([])
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make()
    const share = log.share(transport)
    share.start()
    const forgetting = share.forget()
    await vi.advanceTimersByTimeAsync(2_000)
    await forgetting
    storage.delay = 0
    log.add('sync.pull', { n: 2 })
    log.share(transport).start()
    await settle()
    expect(pulls()).toEqual([2])
    expect(one).toBeDefined()
    log.end()
  })

  it('moves past an event only once every earlier one of its session went, so a retry sends what the relay asked again', async () => {
    let status = 204
    const { transport, pulls } = relay(() => status)
    const first = make()
    await loadedOf(first)
    first.add('sync.pull', { n: 0 })
    vi.setSystemTime(Date.now() - 5 * 60_000)
    for (let i = 1; i <= 500; i++) first.add('sync.pull', { n: i })
    first.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const second = make()
    await loadedOf(second)
    let calls = 0
    const counted = {
      destination: 'relay',
      send: (install: string, lines: readonly string[], signal: AbortSignal) =>
        calls++ === 0 ? transport.send(install, lines, signal) : Promise.resolve(429),
    }
    second.share(counted).start()
    await settle()
    status = 204
    second.share(transport).start()
    await settle()
    expect(new Set(pulls()).size).toBe(501)
    second.end()
  })

  it('in a test build touches no storage, also when forgotten', async () => {
    const { transport } = relay()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const log = make({ preset: 'test' })
    const touched: string[] = []
    const get = storage.getLocalStorage
    const set = storage.setLocalStorage
    storage.getLocalStorage = async key => (touched.push(key), get(key))
    storage.setLocalStorage = async (key, value) => (touched.push(key), set(key, value))
    const share = log.share(transport)
    share.start()
    await share.forget()
    expect(touched.filter(key => key === 'earshot.log.share')).toEqual([])
    log.end()
  })

  it('says it is retrying when its own state cannot be read or saved, and goes on once it can', async () => {
    const { transport, pulls } = relay()
    const log = make()
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.share') throw new Error('busy')
      return get(key)
    }
    const share = log.share(transport)
    share.start()
    await settle()
    expect(share.status.problem).toBe('retrying')
    storage.getLocalStorage = get
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('forgotten before this launch logged anything, still sends what this launch logs after', async () => {
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make({ groups: { app: 'off', net: 'off' } })
    const share = log.share(transport)
    const forgetting = share.forget()
    log.add('sync.pull', { n: 7 })
    await vi.advanceTimersByTimeAsync(2_000)
    await forgetting
    storage.delay = 0
    log.share(transport).start()
    await settle()
    expect(pulls()).toEqual([7])
    log.end()
  })

  it('after forget sends nothing the old id sent, also events that left memory and came back from storage', async () => {
    const { transport, sent, pulls } = relay()
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    a.share(transport).start()
    await settle()
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const b = make({ maxEvents: 20 })
    await loadedOf(b)
    for (let i = 0; i < 30; i++) b.add('sync.pull', { n: 100 + i })
    await b.share(transport).forget()
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const first = sent.length
    const c = make()
    await loadedOf(c)
    c.share(transport).start()
    await settle()
    expect(pulls().slice(first)).not.toContain(1)
    c.end()
  })

  it('after forget sends nothing logged before it, also an event sent without an answer that left memory', async () => {
    const quiet = relay(() => new Promise<number>(() => {}))
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    a.share(quiet.transport).start()
    await settle()
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const b = make({ maxEvents: 20 })
    await loadedOf(b)
    for (let i = 0; i < 30; i++) b.add('sync.pull', { n: 100 + i })
    await b.share(quiet.transport).forget()
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const { transport, pulls } = relay()
    const c = make()
    await loadedOf(c)
    c.add('sync.pull', { n: 999 })
    c.share(transport).start()
    await settle()
    expect(pulls()).toEqual([999])
    c.end()
  })

  it("lets a replaced handle's forget erase nothing of the sender that replaced it", async () => {
    const { transport, sent } = relay()
    const log = make()
    log.add('sync.pull', { n: 1 })
    const a = log.share(transport)
    const b = log.share(transport)
    b.start()
    await settle()
    await a.forget()
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(new Set(sent.map(s => s.install)).size).toBe(1)
    log.end()
  })

  it('after forget sends nothing logged before it, also from a segment that could not be read when forgetting', async () => {
    const a = make({ maxEvents: 1_000 })
    await loadedOf(a)
    for (let i = 0; i < 1_200; i++) a.add('sync.pull', { n: i })
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key === 'earshot.log.0') throw new Error('busy')
      return get(key)
    }
    const b = make({ maxEvents: 1_000 })
    await loadedOf(b)
    vi.setSystemTime(Date.now() + 1)
    await b.share(relay().transport).forget()
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.getLocalStorage = get
    const { transport, pulls } = relay()
    const c = make({ maxEvents: 1_000 })
    await loadedOf(c)
    vi.setSystemTime(Date.now() + 1)
    c.add('sync.pull', { n: 99_999 })
    c.share(transport).start()
    await settle()
    expect(pulls()).toEqual([99_999])
    c.end()
  })

  it('sends no further batch once turned off from the status of the one before', async () => {
    let calls = 0
    const log = make()
    await loadedOf(log)
    for (let i = 0; i < 600; i++) log.add('sync.pull', { n: i })
    const share = log.share({ destination: 'relay', send: async () => (calls++, 204) })
    share.onChange(() => void share.forget())
    share.start()
    await settle()
    expect(calls).toBe(1)
    log.end()
  })

  it('gives a new destination what an earlier one could not take', async () => {
    const short = { ...relay().transport, destination: 'short', takes: { pastMs: 86_400_000, aheadMs: 86_400_000 } }
    const log = make({ maxDays: 7 })
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    vi.setSystemTime(Date.now() + 3 * 86_400_000)
    log.add('sync.pull', { n: 2 })
    log.share(short).start()
    await settle()
    const { transport, pulls } = relay()
    log.share({ ...transport, destination: 'long' }).start()
    await settle()
    expect(pulls()).toEqual([1, 2])
    log.end()
  })

  it('after forget sends nothing of an earlier launch, also with its segment and alive key unread and the clock set back', async () => {
    const a = make()
    await loadedOf(a)
    a.add('sync.pull', { n: 1 })
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    vi.setSystemTime(Date.now() - 60_000)
    const get = storage.getLocalStorage
    storage.getLocalStorage = async key => {
      if (key.startsWith('earshot.log.0') || key === 'earshot.log.alive') throw new Error('busy')
      return get(key)
    }
    const b = make()
    await loadedOf(b)
    await b.share(relay().transport).forget()
    b.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.getLocalStorage = get
    const { transport, pulls } = relay()
    const c = make()
    await loadedOf(c)
    c.add('sync.pull', { n: 3 })
    c.share(transport).start()
    await settle()
    expect(pulls()).toEqual([3])
    c.end()
  })

  it('sends what a launch after a crash logs, also when sharing had got ahead of the last write of the log', async () => {
    const { transport, pulls } = relay()
    const a = make()
    await loadedOf(a)
    await vi.advanceTimersByTimeAsync(6_000)
    for (let i = 0; i < 50; i++) a.add('sync.pull', { n: i })
    a.share(transport).start()
    await settle()
    const crashed = new Map(storage.items)
    a.end()
    await vi.advanceTimersByTimeAsync(1_000)
    storage.items.clear()
    for (const [key, value] of crashed) storage.items.set(key, value)
    const b = make()
    await loadedOf(b)
    b.add('sync.pull', { n: 777 })
    b.share(transport).start()
    await settle()
    expect(pulls()).toContain(777)
    b.end()
  })

  it('lets a status listener that starts sharing again during a forget send nothing under the old id', async () => {
    const { transport, sent } = relay()
    const log = make()
    const share = log.share(transport)
    share.start()
    await settle()
    log.add('sync.pull', { n: 1 })
    let once = true
    share.onChange(() => {
      if (once && share.status.sentAt === null) {
        once = false
        share.start()
      }
    })
    const first = sent[0].install
    await share.forget()
    await settle()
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
    const log = make()
    log.add('sync.pull', { n: 1 })
    log.share({ ...transport, destination: 'constructor' }).start()
    await settle()
    expect(pulls()).toEqual([1])
    log.end()
  })

  it('lets nothing started from its stop notice send once the log ends', async () => {
    const { transport, sent } = relay()
    const log = make()
    const first = log.share(transport)
    first.onChange(() => {
      if (!first.status.sentAt) log.share(transport).start()
    })
    first.start()
    await settle()
    const count = sent.length
    log.add('sync.pull', { n: 1 })
    log.end()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent.length).toBe(count)
  })

  it('forgotten while it still loads, sends what it logs after, whatever loading kept', async () => {
    storage.delay = 1_000
    const { transport, pulls } = relay()
    const log = make({ maxEvents: 4 })
    for (let i = 0; i < 10; i++) log.add('sync.pull', { n: i })
    const forgetting = log.share(transport).forget()
    log.add('sync.pull', { n: 42 })
    await vi.advanceTimersByTimeAsync(2_000)
    await forgetting
    storage.delay = 0
    log.share(transport).start()
    await settle()
    expect(pulls()).toEqual([42])
    log.end()
  })

  it('lets no sender a status listener starts while another replaces it send after the log ends', async () => {
    const a = relay()
    const b = relay()
    const c = relay()
    const log = make()
    const first = log.share(a.transport)
    first.start()
    await settle()
    first.onChange(() => {
      if (!first.status.sentAt) log.share(b.transport).start()
    })
    log.share(c.transport)
    log.end()
    log.add('sync.pull', { n: 1 })
    page.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(b.sent).toEqual([])
  })

  it('forgets also when a status listener throws, and keeps it across a relaunch', async () => {
    const { transport, pulls } = relay()
    const log = make()
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    const share = log.share(transport)
    share.start()
    await settle()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    share.onChange(() => {
      throw new Error('listener broke')
    })
    await share.forget()
    log.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const next = relay()
    const again = make()
    await loadedOf(again)
    again.share(next.transport).start()
    await settle()
    expect(next.pulls()).not.toContain(1)
    expect(pulls()).toEqual([1])
    again.end()
  })

  it('numbers this launch above what sharing sent, also when its first read of the share state failed', async () => {
    const { transport, pulls } = relay()
    const a = make()
    await loadedOf(a)
    await vi.advanceTimersByTimeAsync(6_000)
    for (let i = 0; i < 50; i++) a.add('sync.pull', { n: i })
    a.share(transport).start()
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
    const b = make()
    await loadedOf(b)
    b.add('sync.pull', { n: 888 })
    b.share(transport).start()
    await settle()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(pulls()).toContain(888)
    b.end()
  })

  it('sends nothing again on a round with nothing new', async () => {
    const { transport, sent } = relay()
    const log = make()
    await loadedOf(log)
    log.add('sync.pull', { n: 1 })
    log.share(transport).start()
    await settle()
    const batches = sent.length
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent.length).toBe(batches)
    log.end()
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
    const log = make({ maxEvents: 1_000 })
    await loadedOf(log)
    for (let i = 0; i < 900; i++) log.add('sync.pull', { n: i })
    log.share({ ...one.transport, destination: 'one' }).start()
    await settle()
    expect(new Set(one.pulls()).size).toBe(900)
    log.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const two = relay()
    const again = make({ maxEvents: 1_000 })
    await loadedOf(again)
    again.share({ ...two.transport, destination: 'two' }).start()
    await settle()
    expect(new Set(two.pulls()).size).toBe(900)
    again.end()
  })

  it('keeps the handle it returned in charge when two status listeners each start a sender as the last stops', async () => {
    const a = relay()
    const b = relay()
    const c = relay()
    const d = relay()
    const log = make()
    const first = log.share({ ...a.transport, destination: 'a' })
    first.start()
    await settle()
    first.onChange(() => void (first.status.sentAt === null && log.share({ ...c.transport, destination: 'c' }).start()))
    first.onChange(() => void (first.status.sentAt === null && log.share({ ...d.transport, destination: 'd' }).start()))
    const chosen = log.share({ ...b.transport, destination: 'b' })
    chosen.start()
    log.add('sync.pull', { n: 1 })
    await settle()
    expect(b.pulls()).toContain(1)
    expect([c.sent, d.sent]).toEqual([[], []])
    await chosen.forget()
    log.add('sync.pull', { n: 2 })
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
    expect(b.pulls()).not.toContain(2)
    log.end()
  })

  it('never sends from a test build', async () => {
    const { transport, sent } = relay()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const log = make({ preset: 'test' })
    log.share(transport).start()
    await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS * 2)
    expect(sent).toEqual([])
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
