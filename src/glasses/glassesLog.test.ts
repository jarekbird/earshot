import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Lifetime } from '../lifetime.js'
import { createLog, type Log, type LogEvent, type Preset, loadedOf } from '../log.js'
import { fakeBridge } from './fake.js'
import type { Box, Frame } from './frame.js'
import { Glasses, logOf, logsOn, REBUILD_GAP_MS } from './glasses.js'

const box = (id: string, text: string, more: Partial<Box> = {}): Box => ({ id, x: 0, y: 0, w: 576, h: 27, text, ...more })
const frame = (...boxes: Box[]): Frame => ({ boxes })
const settle = async (ms = 0) => void (await vi.advanceTimersByTimeAsync(ms))
const of = (log: Log, k: string): LogEvent[] => log.entries().filter(e => e.k === k)

function setup(preset: Preset = 'development') {
  const life = new Lifetime()
  const fake = fakeBridge()
  const log = createLog({ version: '1', storage: null, preset })
  const glasses = new Glasses(life, fake.bridge, { log })
  return { life, fake, log, glasses }
}

function slowUpdates(fake: ReturnType<typeof fakeBridge>) {
  const held: (() => void)[] = []
  const update = fake.bridge.textContainerUpgrade
  fake.bridge.textContainerUpgrade = upgrade => new Promise(done => held.push(() => void update(upgrade).then(done)))
  return () => held.splice(0).forEach(go => go())
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
})
afterEach(() => vi.useRealTimers())

describe("the glasses' draws in the log", () => {
  it('log a new page with why it was built, and a text update only in detail', async () => {
    const { log, glasses } = setup()
    glasses.draw(frame(box('title', 'Threads'), box('body', 'One', { y: 27 })))
    await settle(REBUILD_GAP_MS)
    glasses.draw(frame(box('title', 'Threads'), box('body', 'Two', { y: 27 })))
    await settle()
    const draws = of(log, 'glasses.draw').map(e => e.d)
    expect(draws[0]).toMatchObject({ op: 'create', ok: true, got: 'number', code: 0, changed: { first: true } })
    expect(draws[1]).toMatchObject({ op: 'update', ok: true })
  })

  it('in production keep a quick text update out, and count the draws every ten minutes', async () => {
    const { log, glasses } = setup('production')
    glasses.draw(frame(box('title', 'Threads'), box('body', 'One', { y: 27 })))
    await settle(REBUILD_GAP_MS)
    glasses.draw(frame(box('title', 'Threads'), box('body', 'Two', { y: 27 })))
    await settle()
    expect(of(log, 'glasses.draw').map(e => e.d.op)).toEqual(['create'])
    await settle(10 * 60_000)
    expect(of(log, 'glasses.draws').at(-1)?.d).toMatchObject({ n: 2, failed: 0 })
  })

  it('count the boxes that moved, came or went when a page is rebuilt, and never name them, as a box may be named for a target', async () => {
    const { log, glasses } = setup()
    glasses.draw(frame(box('title', 'Threads'), box('sam', 'One', { y: 27 })))
    await settle(REBUILD_GAP_MS)
    glasses.draw(frame(box('title', 'Threads'), box('sam', 'One', { y: 54 }), box('foot', 'x', { y: 200 })))
    await settle(REBUILD_GAP_MS)
    expect(of(log, 'glasses.draw').at(-1)?.d).toMatchObject({ op: 'rebuild', changed: { first: false, boxes: 2, menu: false } })
    expect(JSON.stringify(log.entries())).not.toContain('sam')
  })

  it('give the depth of the screen that asked for a draw, even when another asked after it', async () => {
    const { log, fake, glasses } = setup()
    const logged = logOf(glasses)!
    logged.depth = 1
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    const release = slowUpdates(fake)
    logged.depth = 2
    glasses.draw(frame(box('title', 'One')))
    await settle()
    logged.depth = 3
    glasses.draw(frame(box('title', 'Two')))
    await settle(1_500)
    release()
    await settle()
    expect(of(log, 'glasses.behind')[0].d).toMatchObject({ depth: 2 })
  })

  it('count the boxes of the frame as it was drawn, whatever the app changes in it later', async () => {
    const { log, glasses } = setup()
    const page = frame(box('title', 'Threads'), box('body', 'One', { y: 27 }))
    glasses.draw(page)
    page.boxes.length = 0
    await settle(REBUILD_GAP_MS)
    expect(of(log, 'glasses.draw')[0].d).toMatchObject({ changed: { first: true, boxes: 2 } })
  })

  it('tell a call that threw a number from one that answered it', async () => {
    const { log, fake, glasses } = setup()
    fake.bridge.createStartUpPageContainer = () => Promise.reject(42)
    glasses.draw(frame(box('title', 'Threads')))
    await settle()
    const d = of(log, 'glasses.draw')[0].d
    expect(d).toMatchObject({ ok: false, got: 'threw' })
    expect(d).not.toHaveProperty('code')
  })

  it('in production keep a slow draw even after many quick new pages used up their cap', async () => {
    const { log, fake, glasses } = setup('production')
    for (let i = 0; i < 12; i++) {
      glasses.draw(frame(box(`b${i % 2}`, 'x', { y: (i % 2) * 27 })))
      await settle(REBUILD_GAP_MS)
    }
    const release = slowUpdates(fake)
    glasses.draw(frame(box('b1', 'slow', { y: 27 })))
    await settle(1_200)
    release()
    await settle()
    expect(of(log, 'glasses.draw').some(e => (e.d.ms as number) >= 1_000)).toBe(true)
  })

  it('charge no input to a frame asked for well after it, which the input did not cause', async () => {
    const { log, fake, glasses } = setup()
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    fake.tap()
    await settle(2_000)
    const release = slowUpdates(fake)
    glasses.draw(frame(box('title', 'New data')))
    await settle()
    release()
    await settle()
    expect(of(log, 'glasses.slow')).toEqual([])
  })

  it("say a rebuild changed the menu when only an item's words changed, without the words", async () => {
    const { log, glasses } = setup()
    glasses.draw({ boxes: [box('title', 'Timer')], menu: [{ id: 1, name: 'Start timer' }] })
    await settle(REBUILD_GAP_MS)
    glasses.draw({ boxes: [box('title', 'Timer')], menu: [{ id: 1, name: 'Stop timer' }] })
    await settle(REBUILD_GAP_MS)
    expect(of(log, 'glasses.draw').at(-1)?.d).toMatchObject({ op: 'rebuild', changed: { menu: true } })
    expect(JSON.stringify(log.entries())).not.toMatch(/Start|Stop/)
  })

  it('say only that a call threw, never the name of what it threw', async () => {
    const { log, fake, glasses } = setup()
    fake.bridge.createStartUpPageContainer = async () => {
      throw Object.assign(new Error('x'), { name: 'Sam at the clinic' })
    }
    glasses.draw(frame(box('title', 'Threads')))
    await settle()
    expect(of(log, 'glasses.draw')[0].d).toMatchObject({ ok: false, got: 'threw' })
    expect(JSON.stringify(log.entries())).not.toContain('Sam')
  })

  it('log a refused page with what the glasses answered, and the wait before the next try', async () => {
    const { log, fake, glasses } = setup()
    fake.refuse('create')
    glasses.draw(frame(box('title', 'Threads')))
    await settle()
    expect(of(log, 'glasses.draw')[0]).toMatchObject({ l: 'warn', d: { op: 'create', ok: false, got: 'number', code: 1 } })
    expect(of(log, 'glasses.retry')[0].d).toEqual({ failures: 1, inMs: 500 })
  })

  it('log a call the glasses have not answered in five seconds', async () => {
    const { log, fake, glasses } = setup()
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    slowUpdates(fake)
    glasses.draw(frame(box('title', 'Threads!')))
    await settle(5_000)
    expect(of(log, 'glasses.hang')[0]).toMatchObject({ l: 'error', d: { op: 'update', ms: 5_000 } })
  })

  it('log an input that waited over a second and a half for its frame, and where the time went', async () => {
    const { log, fake, glasses } = setup()
    glasses.onInput(input => {
      if (input.kind === 'tap') glasses.draw(frame(box('title', 'Tapped')))
    })
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    const release = slowUpdates(fake)
    fake.tap()
    await settle(2_000)
    release()
    await settle()
    expect(of(log, 'glasses.slow')[0].d).toMatchObject({ input: 'tap', askMs: 0, waitMs: 0 })
    expect(of(log, 'glasses.slow')[0].d.drawMs).toBeGreaterThanOrEqual(2_000)
  })

  it('log a frame drawn a second or more after it was asked for, and how many it replaced', async () => {
    const { log, fake, glasses } = setup()
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    const release = slowUpdates(fake)
    glasses.draw(frame(box('title', 'One')))
    await settle()
    glasses.draw(frame(box('title', 'Two')))
    glasses.draw(frame(box('title', 'Three')))
    await settle(1_500)
    release()
    await settle()
    release()
    await settle()
    expect(of(log, 'glasses.behind').at(-1)?.d).toMatchObject({ skipped: 1 })
  })
})

describe("the glasses' input in the log", () => {
  it('logs each input by kind, and the app coming to the front and leaving it', async () => {
    const { log, fake } = setup()
    fake.tap()
    fake.menu(3)
    fake.background()
    fake.foreground()
    expect(of(log, 'glasses.input').map(e => e.d)).toEqual([{ kind: 'tap' }, { kind: 'menu', item: 3 }])
    expect(of(log, 'app.background')[0].d).toEqual({ via: 'glasses' })
    expect(of(log, 'app.foreground')[0].d).toEqual({ via: 'glasses' })
  })

  it('logs no leaving or coming back for something the glasses laid over the app, and logs a leave and a return after it', async () => {
    const { log, fake } = setup()
    fake.foreground()
    fake.background()
    expect([of(log, 'app.foreground'), of(log, 'app.background')]).toEqual([[], []])
    fake.background()
    fake.foreground()
    expect([of(log, 'app.background').length, of(log, 'app.foreground').length]).toEqual([1, 1])
  })

  it('tells an abnormal exit from a system one, and from the app leaving on its own', async () => {
    const first = setup()
    first.fake.emit({ sysEvent: { eventType: 6 } })
    expect(of(first.log, 'app.exit')[0]).toMatchObject({ l: 'warn', d: { why: 'abnormal' } })
    const second = setup()
    second.fake.exit()
    expect(of(second.log, 'app.exit')[0].d).toEqual({ why: 'system' })
    const third = setup()
    await third.glasses.leave()
    expect(of(third.log, 'app.exit')[0].d).toEqual({ why: 'leave' })
  })

  it('logs no exit when the wearer was asked to leave and the glasses said no', async () => {
    const { log, fake, glasses } = setup()
    fake.bridge.shutDownPageContainer = async () => false
    await glasses.leave()
    expect(of(log, 'app.exit')).toEqual([])
  })

  it('logs three inputs within 50 ms, which no hand does', async () => {
    const { log, fake } = setup()
    fake.down()
    fake.down()
    fake.down()
    await settle(200)
    expect(of(log, 'glasses.burst')[0].d).toMatchObject({ n: 3, spanMs: 0 })
  })

  it('logs an event it could not read, which runs nothing', async () => {
    const { log, fake } = setup()
    fake.emit({ sysEvent: { eventType: 99 } })
    expect(of(log, 'glasses.unread')[0].d).toEqual({ src: 'sys' })
  })
})

describe('what the glasses show stays out of the log', () => {
  it('holds no text of a box or a menu item', async () => {
    const { log, fake, glasses } = setup()
    glasses.draw({ boxes: [box('title', 'Meet Sam at the clinic')], menu: [{ id: 1, name: 'Call the bank' }] })
    await settle(REBUILD_GAP_MS)
    fake.pick('Call the bank')
    const all = JSON.stringify(log.entries())
    expect(all).not.toMatch(/Sam|clinic|bank/)
  })

  it('writes at once when the glasses say the app went to the background', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? '',
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    new Glasses(life, fake.bridge, { log })
    await loadedOf(log)
    await settle(6_000)
    writes.length = 0
    fake.background()
    await settle()
    expect(writes).toContain('earshot.log.0')
  })

  it('writes the log not while the glasses still owe an answer to a shutdown', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? '',
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const glasses = new Glasses(new Lifetime(), fake.bridge, { log })
    await loadedOf(log)
    await settle(6_000)
    let answer = (_: boolean) => {}
    fake.bridge.shutDownPageContainer = () => new Promise<boolean>(done => (answer = done))
    void glasses.leave()
    log.add('glasses.retry', { failures: 1, inMs: 1 })
    writes.length = 0
    await settle(20_000)
    expect(writes).toEqual([])
    answer(false)
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
  })

  it('writes its last not while a microphone close is still on its way at the end', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? '',
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const life = new Lifetime()
    const glasses = new Glasses(life, fake.bridge, { log })
    await loadedOf(log)
    glasses.listen(() => {})
    await settle()
    const audio = fake.bridge.audioControl
    let release = () => {}
    fake.bridge.audioControl = (open, ...rest) =>
      open ? audio(open, ...rest) : new Promise<boolean>(done => (release = () => void audio(open, ...rest).then(done)))
    log.add('glasses.retry', { failures: 1, inMs: 1 })
    life.end()
    log.end()
    writes.length = 0
    await settle(3_000)
    expect(writes).toEqual([])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
  })

  it('writes its last not while a microphone open is still on its way at the end', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? '',
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const life = new Lifetime()
    const glasses = new Glasses(life, fake.bridge, { log })
    await loadedOf(log)
    const audio = fake.bridge.audioControl
    let release = () => {}
    fake.bridge.audioControl = (open, ...rest) =>
      open ? new Promise<boolean>(done => (release = () => void audio(open, ...rest).then(done))) : audio(open, ...rest)
    glasses.listen(() => {})
    await settle()
    log.add('glasses.retry', { failures: 1, inMs: 1 })
    life.end()
    log.end()
    writes.length = 0
    await settle(3_000)
    expect(writes).toEqual([])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
  })

  it('logs a draw from what it drew, so a box read once draws the same with a log as without', async () => {
    const { log, glasses } = setup()
    let reads = 0
    const once = {
      ...box('title', 'Threads'),
      get id() {
        if (reads++) throw new Error('The id was read twice.')
        return 'title'
      },
    }
    glasses.draw(frame(once))
    await settle(REBUILD_GAP_MS)
    expect(of(log, 'glasses.draw')[0].d).toMatchObject({ changed: { first: true, boxes: 1 } })
  })

  it('keep what they know of a frame still being drawn, however many are asked for meanwhile', async () => {
    const { fake, log, glasses } = setup()
    const create = fake.bridge.createStartUpPageContainer
    let answer = () => {}
    fake.bridge.createStartUpPageContainer = container => new Promise<number>(done => (answer = () => void create(container).then(done)))
    glasses.draw(frame(box('title', 'Threads')))
    await settle()
    for (let i = 0; i < 25; i++) glasses.draw(frame(box('title', `Threads ${i}`)))
    answer()
    await settle(REBUILD_GAP_MS)
    expect(of(log, 'glasses.draw')[0].d).toMatchObject({ op: 'create', changed: { first: true, boxes: 1 } })
  })

  it('say the menu changed only when what the glasses were sent of it changed', async () => {
    const { log, glasses } = setup()
    const long = 'Open '.padEnd(200, 'x')
    glasses.draw({ boxes: [box('title', 'Threads')], menu: [{ id: 1, name: `${long}a` }] })
    await settle(REBUILD_GAP_MS)
    glasses.draw({ boxes: [box('title', 'Threads', { y: 27 })], menu: [{ id: 1, name: `${long}b` }] })
    await settle(REBUILD_GAP_MS)
    expect(of(log, 'glasses.draw').at(-1)!.d).toMatchObject({ op: 'rebuild', changed: { menu: false } })
  })

  it('hand a watcher of the draws the very frame the app drew, also with a log', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const seen: Frame[] = []
    const log = createLog({ version: '1', storage: null, preset: 'development' })
    const glasses = new Glasses(life, fake.bridge, { log, watch: drawing => void (drawing.at === 'ask' && seen.push(drawing.page)) })
    const drawn = frame(box('title', 'Threads'))
    glasses.draw(drawn)
    expect(seen[0]).toBe(drawn)
  })

  it('draw and count the frame asked for, whatever a watcher of the draws does to what it is given', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development' })
    const glasses = new Glasses(life, fake.bridge, {
      log,
      watch: drawing => {
        if (drawing.at !== 'ask') return
        drawing.page.boxes.length = 0
        for (const item of drawing.page.menu ?? []) item.name = 'Changed'
        for (const picture of drawing.page.pictures ?? []) picture.data[0] = 9
      },
    })
    glasses.draw({
      boxes: [box('title', 'Threads')],
      menu: [{ id: 1, name: 'Open' }],
      pictures: [{ id: 'chart', x: 0, y: 54, w: 200, h: 100, key: 'a', data: new Uint8Array([1]) }],
    })
    await settle(REBUILD_GAP_MS)
    await settle(REBUILD_GAP_MS)
    expect(fake.pictures().map(picture => picture.data[0])).toEqual([1])
    expect(fake.boxes().map(b => b.text)).toContain('Threads')
    expect(fake.menuItems().map(item => item.name)).toEqual(['Open'])
    expect(of(log, 'glasses.draw')[0].d).toMatchObject({ changed: { first: true, boxes: 1 } })
  })

  it('writes its last not while a draw the glasses have not answered is on its way at the end', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? '',
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    await loadedOf(log)
    const life = new Lifetime()
    let answer = (_: number) => {}
    const create = fake.bridge.createStartUpPageContainer
    fake.bridge.createStartUpPageContainer = container =>
      new Promise<number>(done => (answer = n => void create(container).then(() => done(n))))
    const glasses = new Glasses(life, fake.bridge, { log })
    glasses.draw(frame(box('title', 'Threads')))
    await settle()
    life.end()
    log.end()
    writes.length = 0
    await settle(3_000)
    expect(writes).toEqual([])
    answer(0)
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
  })

  it('writes the log only while no call to the glasses waits', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? '',
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const glasses = new Glasses(life, fake.bridge, { log })
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    await settle(6_000)
    const release = slowUpdates(fake)
    glasses.draw(frame(box('title', 'Slow')))
    await settle()
    writes.length = 0
    await settle(20_000)
    expect(writes).toEqual([])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
  })
  it('writes the moment a draw ends, also for the glasses left when another on the same log ended', async () => {
    const writes: number[] = []
    const items = new Map<string, string>()
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? null,
        setLocalStorage: async (key, value) => (writes.push(Date.now()), items.set(key, value), true),
      },
      preset: 'development',
    })
    const ended = new Lifetime()
    new Glasses(ended, fake.bridge, { log })
    const glasses = new Glasses(life, fake.bridge, { log })
    ended.end()
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    await settle(6_000)
    const release = slowUpdates(fake)
    glasses.draw(frame(box('title', 'Slow')))
    await settle()
    log.add('app.background', { via: 'page' })
    await settle(50)
    writes.length = 0
    const at = Date.now()
    release()
    await settle(5)
    expect(writes.some(time => time - at < 20)).toBe(true)
    life.end()
  })

  it("lets a draw asked for during the log's first reads go before the reads after", async () => {
    const order: string[] = []
    let release = () => {}
    let first = true
    const life = new Lifetime()
    const fake = fakeBridge()
    const create = fake.bridge.createStartUpPageContainer
    fake.bridge.createStartUpPageContainer = async page => (order.push('draw'), create(page))
    const bridge = {
      ...fake.bridge,
      getLocalStorage: async (key: string) => {
        order.push('read')
        if (first) {
          first = false
          await new Promise<void>(go => (release = go))
        }
        return key === 'none' ? null : ''
      },
      setLocalStorage: async () => true,
    }
    const glasses = new Glasses(life, bridge)
    await settle()
    glasses.draw(frame(box('title', 'Threads')))
    release()
    await settle(1_000)
    expect([order.indexOf('draw'), order.filter(call => call === 'read').length]).toEqual([5, expect.any(Number)])
    expect(order.length).toBeGreaterThan(30)
    life.end()
  })

  it('writes the log only once an ended glasses on its bridge has closed its microphone, also on a later try', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const life = new Lifetime()
    const fake = fakeBridge()
    let closes = 0
    let release = () => {}
    const audio = fake.bridge.audioControl
    fake.bridge.audioControl = async (open, source) => {
      if (open) return audio(true, source)
      if (closes++ === 0) throw new Error('The close failed.')
      await new Promise<void>(go => (release = go))
      return audio(false)
    }
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? null,
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    new Glasses(life, fake.bridge, { log })
    const ended = new Lifetime()
    const other = new Glasses(ended, fake.bridge, { log: createLog({ version: '1', storage: null, preset: 'test' }) })
    other.listen(() => {})
    await settle(6_000)
    ended.end()
    await settle(10)
    log.add('app.background', { via: 'page' })
    await settle(100)
    await settle(1_000)
    writes.length = 0
    log.add('app.background', { via: 'page' })
    await settle(20_000)
    expect([closes, writes]).toEqual([2, []])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
    life.end()
  })

  it('writes the log only while the glasses on every bridge it logs are quiet', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const life = new Lifetime()
    const a = fakeBridge()
    const b = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? null,
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const glasses = new Glasses(life, a.bridge, { log })
    new Glasses(life, b.bridge, { log })
    glasses.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    await settle(6_000)
    const release = slowUpdates(a)
    glasses.draw(frame(box('title', 'Slow')))
    await settle()
    writes.length = 0
    log.add('app.exit', { why: 'leave' })
    await settle(20_000)
    expect(writes).toEqual([])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
    life.end()
  })

  it('writes the log only once an ended glasses has closed its microphone, also when the log is on another bridge too', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const a = fakeBridge()
    const b = fakeBridge()
    let opened = () => {}
    let closed = () => {}
    let closing = false
    const audio = a.bridge.audioControl
    a.bridge.audioControl = async (open, source) => {
      if (open) await new Promise<void>(go => (opened = go))
      else {
        closing = true
        await new Promise<void>(go => (closed = go))
      }
      return audio(open, source)
    }
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? null,
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const ended = new Lifetime()
    const life = new Lifetime()
    const first = new Glasses(ended, a.bridge, { log })
    new Glasses(life, b.bridge, { log })
    first.listen(() => {})
    await settle(6_000)
    ended.end()
    opened()
    await settle(10)
    expect(closing).toBe(true)
    writes.length = 0
    log.add('app.exit', { why: 'leave' })
    await settle(20_000)
    expect(writes).toEqual([])
    closed()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
    life.end()
  })

  it('writes a log the app keeps only once the glasses it ended have closed their microphone, also on a later try', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const fake = fakeBridge()
    let closes = 0
    let release = () => {}
    const audio = fake.bridge.audioControl
    fake.bridge.audioControl = async (open, source) => {
      if (open) return audio(true, source)
      if (closes++ === 0) throw new Error('The close failed.')
      await new Promise<void>(go => (release = go))
      return audio(false)
    }
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? null,
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    const ended = new Lifetime()
    const glasses = new Glasses(ended, fake.bridge, { log })
    glasses.listen(() => {})
    await settle(6_000)
    ended.end()
    await settle(1_100)
    writes.length = 0
    log.add('app.background', { via: 'page' })
    await settle(20_000)
    expect([closes, writes]).toEqual([2, []])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
    log.end()
  })

  it('writes the log only while no call waits of any glasses on its bridge', async () => {
    const writes: string[] = []
    const items = new Map<string, string>()
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: {
        getLocalStorage: async key => items.get(key) ?? null,
        setLocalStorage: async (key, value) => (writes.push(key), items.set(key, value), true),
      },
      preset: 'development',
    })
    new Glasses(life, fake.bridge, { log })
    const ended = new Lifetime()
    const other = new Glasses(ended, fake.bridge, { log: createLog({ version: '1', storage: null, preset: 'test' }) })
    other.draw(frame(box('title', 'Threads')))
    await settle(REBUILD_GAP_MS)
    await settle(6_000)
    const release = slowUpdates(fake)
    other.draw(frame(box('title', 'Slow')))
    await settle()
    writes.length = 0
    ended.end()
    log.add('app.exit', { why: 'leave' })
    await settle(20_000)
    expect(writes).toEqual([])
    release()
    await settle(1_000)
    expect(writes.length).toBeGreaterThan(0)
    life.end()
  })
})

describe('a log the glasses make', () => {
  const storageOf = () => {
    const items = new Map<string, string>()
    const reads: string[] = []
    const held: (() => void)[] = []
    let holding = false
    return {
      items,
      reads,
      hold: (on: boolean) => {
        holding = on
        if (!on) for (const go of held.splice(0)) go()
      },
      getLocalStorage: async (key: string) => (reads.push(key), items.get(key) ?? ''),
      setLocalStorage: async (key: string, value: string) => {
        if (holding) await new Promise<void>(go => held.push(go))
        items.set(key, value)
        return true
      },
    }
  }

  it("makes one on the bridge's storage when the app passes none, which logs Earshot's events and ends with the glasses", async () => {
    vi.useFakeTimers()
    const life = new Lifetime()
    const storage = storageOf()
    const log = logOf(new Glasses(life, { ...fakeBridge().bridge, ...storage }))!.log
    await loadedOf(log)
    expect(log.entries().find(e => e.k === 'app.boot')?.d).toEqual({ v: 'unknown', preset: 'production' })
    life.end()
    await vi.advanceTimersByTimeAsync(10_000)
    expect([...storage.items.keys()]).toEqual(expect.arrayContaining(['earshot.log.0', 'earshot.log.alive']))
    const kept = log.entries().length
    log.add('app.exit', { why: 'leave' })
    expect(log.entries()).toHaveLength(kept)
    vi.useRealTimers()
  })

  it('makes the next log on the same bridge wait until the last one has written its last', async () => {
    vi.useFakeTimers()
    const storage = storageOf()
    const bridge = { ...fakeBridge().bridge, ...storage }
    const first = new Lifetime()
    const old = logOf(new Glasses(first, bridge))!.log
    await loadedOf(old)
    storage.hold(true)
    first.end()
    await vi.advanceTimersByTimeAsync(1_000)
    const read = storage.reads.length
    const second = new Lifetime()
    const mine = createLog({ version: '2', storage: bridge, preset: 'development' })
    new Glasses(second, bridge, { log: mine })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(storage.reads).toHaveLength(read)
    storage.hold(false)
    await loadedOf(mine)
    expect(storage.reads.length).toBeGreaterThan(read)
    expect(mine.entries().some(e => e.k === 'app.boot' && e.s === old.entries()[0].s)).toBe(true)
    second.end()
    mine.end()
    vi.useRealTimers()
  })

  it('keeps a second log it makes in memory while the first on that bridge is in use, and takes a storage read that can give null', async () => {
    vi.useFakeTimers()
    const storage = storageOf()
    const bridge = { ...fakeBridge().bridge, ...storage }
    const first = new Lifetime()
    const one = logOf(new Glasses(first, bridge))!.log
    await loadedOf(one)
    const writes = new Map<string, number>()
    const set = storage.setLocalStorage
    storage.setLocalStorage = async (key, value) => (writes.set(value.slice(0, 80), 1), set(key, value))
    const second = new Lifetime()
    const two = logOf(new Glasses(second, bridge))!.log
    await loadedOf(two)
    two.add('app.exit', { why: 'leave' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect([...storage.items.values()].some(value => value.includes(two.entries()[0].s))).toBe(false)
    const nullable = { ...fakeBridge().bridge, getLocalStorage: async (): Promise<string | null> => null }
    new Glasses(second, nullable, { log: createLog({ version: '1', storage: null, preset: 'test' }) })
    first.end()
    second.end()
    vi.useRealTimers()
  })

  it('lets go of each log on a bridge once it has ended, with no call after it, and keeps the one still in use', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    new Glasses(life, fake.bridge, { log: createLog({ version: '1', storage: null, preset: 'development' }) })
    for (let i = 0; i < 3; i++) {
      const ended = new Lifetime()
      new Glasses(ended, fake.bridge)
      ended.end()
      await settle(5_000)
    }
    expect(logsOn(fake.bridge)).toBe(1)
    life.end()
  })

  it('keeps the log it makes in memory when the bridge gives no storage', async () => {
    const life = new Lifetime()
    const log = logOf(new Glasses(life, fakeBridge().bridge))!.log
    await loadedOf(log)
    expect(log.entries().map(e => e.k)).toContain('app.boot')
    life.end()
  })
})
