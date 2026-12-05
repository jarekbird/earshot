import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLog, kind, loadedOf, SEGMENT_CHARS, type Log } from './log.js'
import { SEND_MS, SHARE_EVERY_MS, type LogTransport } from './logShare.js'
import type { EvenStorage } from './store.js'

const kinds = { 'fuzz.mark': kind({ level: 'info', fields: { m: 'number' } }) }
const SHARE_KEY = 'earshot.log.share'
const CHOICE_KEY = 'earshot.log.sharing'
const startsClean = (choice: string | undefined) =>
  choice === 'unread' || (!!choice && !/"value":"on"/.test(choice)) || choice === 'on, no install'
const installed = (sealed: string | undefined) => {
  try {
    const { install } = JSON.parse(JSON.parse(sealed ?? '').value) as { install?: unknown }
    return typeof install === 'string' && /^[0-9a-f]{32}$/.test(install)
  } catch {
    return false
  }
}
const readOn = (choice: string | undefined) => /"value":"on"/.test(choice ?? '')
const SEEDS = [
  1560973985, 704683009, 566040359, 1203008381, 1197502572, 549078354, 787836698, 1891000239, 5198, 5209, 573231868, 1884103483, 1871000010,
  1551808206, 1861001490, 47026199, 41000872, 1753375813, 857344928, 708893644, 2132641823, 304701353, 766645950, 524539747, 761575114,
  1630549847, 1630549847, 1671, 1699, 1002, 1035, 1063, 1095, 1113, 1162, 1173, 1376, 1495, 1530, 1791, 2193, 2345, 45220004, 7000632, 1576,
  315126164, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1001, 1006, 1007, 1011, 1016, 1034, 1036, 1063, 1065, 1083, 1091,
  1127, 1142, 1153, 1155, 1202, 1456, 1597, 2584, 4181, 6765, 10946, 7000649, 45219809, 2103073437, 728260028,
]
const RANDOM_RUNS = 400
const STEPS = 80

type Answer = number | 'throw' | 'never'
const ANSWERS: Record<string, readonly Answer[]> = {
  good: [204],
  mixed: [204, 204, 204, 429, 500, 400, 413, 401, 307, 'throw', 'never'],
  down: [429, 500, 503, 401, 'throw', 'never'],
}

const idOf = (e: { s: string; n: number }) => `${e.s}:${e.n}`

const joinedIn = (sealed: string): string[] => {
  try {
    const { forgot } = JSON.parse(JSON.parse(sealed).value) as { forgot?: { after?: unknown } }
    return Array.isArray(forgot?.after) ? forgot.after.filter((s): s is string => typeof s === 'string') : []
  } catch {
    return []
  }
}

const guessedFrom = (items: ReadonlyMap<string, string>) => {
  const text = items.get(SHARE_KEY)
  if (text === undefined) return idsIn(items).size > 0
  const value = (JSON.parse(text) as { value?: unknown }).value
  return typeof value !== 'string'
}

const slotsOf = (size = 8_000) => Math.max(2, Math.ceil((size * 240) / SEGMENT_CHARS) + 1)

const idsIn = (items: ReadonlyMap<string, string>, from = 0) =>
  new Set(
    [...items]
      .filter(([key]) => /^earshot\.log\.\d+$/.test(key) && Number(key.slice('earshot.log.'.length)) >= from)
      .flatMap(([, text]) => ((JSON.parse(text) as { value?: string }).value ?? '').split('\n').filter(Boolean))
      .map(line => idOf(JSON.parse(line) as { s: string; n: number })),
  )

function random(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (below: number) => Math.floor(next() * below)
  const pick = <T>(of: readonly T[]): T => of[int(of.length)]
  return { next, int, pick }
}

interface Faults {
  failReads: number
  refuseWrites: number
  throwWrites: number
  delay: number
}

class Disk {
  dead = false
  readonly readers: { choice?: string }[] = []
  readonly joined = new Set<string>()
  readonly confirmed = new Set<string>()
  everInstalled = false
  heldAtDeath: ReadonlySet<string> | undefined
  busy = 0
  #tail: Promise<unknown> = Promise.resolve()
  readonly storage: EvenStorage

  constructor(
    readonly items: Map<string, string>,
    readonly faults: Faults,
    readonly faulted: (key: string | null) => void,
    readonly chance: () => number,
  ) {
    this.storage = {
      getLocalStorage: key => {
        const reader = key === CHOICE_KEY ? this.readers.shift() : undefined
        return this.#queue(() => {
          if (reader) reader.choice = 'unread'
          if (this.dead) throw new Error('The phone is gone.')
          if (this.chance() < this.faults.failReads) {
            this.faulted(key)
            throw new Error('The read failed.')
          }
          const text = this.items.get(key) ?? ''
          if (reader) reader.choice = readOn(text) && !installed(this.items.get(SHARE_KEY)) ? 'on, no install' : text
          return text
        })
      },
      setLocalStorage: (key, value) =>
        this.#queue(() => {
          if (this.dead) throw new Error('The phone is gone.')
          if (this.chance() < this.faults.throwWrites) {
            this.faulted(key)
            throw new Error('The write failed.')
          }
          if (this.chance() < this.faults.refuseWrites) {
            this.faulted(key)
            return false
          }
          this.items.set(key, value)
          if (key === SHARE_KEY) for (const session of joinedIn(value)) this.joined.add(session)
          if (key === CHOICE_KEY && readOn(value))
            for (const session of joinedIn(this.items.get(SHARE_KEY) ?? '')) this.confirmed.add(session)
          if (key === SHARE_KEY && installed(value)) this.everInstalled = true
          return true
        }),
    }
  }

  #queue<T>(op: () => T): Promise<T> {
    this.busy++
    const delay = this.faults.delay
    const run = this.#tail.then(async () => {
      if (delay) await new Promise(done => setTimeout(done, delay))
      return op()
    })
    this.#tail = run.catch(() => {})
    void run.then(
      () => this.busy--,
      () => this.busy--,
    )
    return run
  }
}

class FakePage extends EventTarget {
  visibilityState = 'visible'
  onLine = true
}

interface Marker {
  m: number
  at: number
}

interface Instance {
  id: number
  log: Log<typeof kinds>
  disk: Disk
  shares: boolean
  calm: boolean
  size: number | undefined
  to: string
  createdAt: number
  session: string
  knownAt: number
  guessed: boolean
  wanted: boolean
  ended: boolean
  crashed: boolean
  endedAt: number
  calls: Call[]
  choice?: string
}

interface Call {
  on: boolean
  at: number
  inst: Instance
  prev: Call | undefined
  installOnDisk: boolean
  installMaybe: boolean
  before: Set<string>
  step: number
  outcome: 'pending' | 'fulfilled' | 'rejected'
  fulfilledAt: number
}

interface Send {
  at: number
  inst: Instance
  install: string
  to: string
  markers: number[]
  ids: string[]
  step: number
  wanted: boolean
  ended: boolean
  answer: Answer | 'aborted' | null
  answeredAt: number
  abortedAt: number
  graceful: boolean
  passed: Set<string>
  held: Set<string>
  known: Set<string>
}

async function run(seed: number): Promise<void> {
  {
    const r = random(seed)
    const steps: string[] = []
    let clock = 0
    let step = 0
    let marks = 0
    let everFaulted = false
    let answers = ANSWERS.good
    const faulty = r.next() < 0.5
    const markers: Marker[] = []
    const calls: Call[] = []
    const sends: Send[] = []
    const breaks: number[] = []
    const instances: Instance[] = []
    const lost = new Set<string>()
    const marked = new Set<string>()
    const finished = new Set<string>()
    const restores: { inst: Instance; at: number; before: Set<string> }[] = []
    let healing = false
    const faults: Faults = { failReads: 0, refuseWrites: 0, throwWrites: 0, delay: 0 }
    const page = new FakePage()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
    vi.stubGlobal('window', page)
    vi.stubGlobal('document', page)
    vi.stubGlobal('navigator', page)
    const fail = (why: string) => {
      throw new Error(`seed ${seed}: ${why}\nsteps:\n${steps.map((s, i) => `  ${i}: ${s}`).join('\n')}`)
    }
    const flush = () => vi.advanceTimersByTimeAsync(0)
    let live: Instance

    const passedBy = (me: Instance) => {
      const held = new Set(me.log.entries().map(idOf))
      return new Set([...marked, ...instances.flatMap(each => each.log.entries().map(idOf))].filter(id => !held.has(id)))
    }

    const transport = (inst: () => Instance, to: string): LogTransport => ({
      destination: to,
      send(install, lines, signal) {
        const me = inst()
        const sent: Send = {
          at: ++clock,
          inst: me,
          install,
          to,
          markers: lines.flatMap(line => {
            const e = JSON.parse(line) as { k: string; d: { m: number } }
            return e.k === 'fuzz.mark' ? [e.d.m] : []
          }),
          ids: lines.map(line => idOf(JSON.parse(line) as { s: string; n: number })),
          step,
          wanted: me.wanted || (me.calls.length === 0 && /"value":"on"/.test(me.choice ?? '')),
          ended: me.ended,
          answer: null,
          answeredAt: 0,
          abortedAt: 0,
          graceful: false,
          passed: passedBy(me),
          held: new Set(me.log.entries().map(idOf)),
          known: new Set(instances.flatMap(each => each.log.entries().map(idOf))),
        }
        sends.push(sent)
        const answer = r.pick(answers)
        const deaf = !healing && r.next() < 0.25
        const wait = healing ? r.int(80) : r.pick([r.int(80), r.int(80), 2_000, 40_000])
        return new Promise<number>((resolve, reject) => {
          let grace: ReturnType<typeof setTimeout> | undefined
          const aborted = () => {
            if (sent.answer !== null) return
            sent.abortedAt = ++clock
            if (me.ended && !me.crashed) {
              sent.graceful = true
              grace = setTimeout(() => (sent.graceful = false), SEND_MS - 1)
            }
            if (deaf) return
            sent.answer = 'aborted'
            clearTimeout(timer)
            reject(new Error('The request was aborted.'))
          }
          signal.addEventListener('abort', aborted)
          const timer =
            answer === 'never'
              ? undefined
              : setTimeout(() => {
                  if (sent.answer !== null) return
                  clearTimeout(grace)
                  sent.answer = answer
                  sent.answeredAt = ++clock
                  if (answer === 'throw') reject(new TypeError('Failed to fetch'))
                  else resolve(answer)
                }, wait)
        })
      },
    })

    const launch = (disk: Disk, shares: boolean, calm = true, fromCrash = false) => {
      const inst = {} as Instance
      const size = r.pick([10, 800, 1_500, undefined])
      const to = r.next() < 0.8 ? 'relay' : 'other'
      const log = createLog({
        version: '1',
        storage: disk.storage,
        kinds,
        preset: 'development',
        ...(size === undefined ? {} : { maxEvents: size }),
        ...(shares ? { share: transport(() => inst, to) } : {}),
      })
      Object.assign(inst, {
        id: instances.length,
        log,
        disk,
        shares,
        calm,
        size,
        to,
        createdAt: ++clock,
        session: log.entries().at(-1)!.s,
        knownAt: Infinity,
        guessed: calm && guessedFrom(disk.items),
        wanted: false,
        ended: false,
        crashed: false,
        endedAt: Infinity,
        calls: [],
      })
      instances.push(inst)
      disk.readers.push(inst)
      if (fromCrash) inst.knownAt = inst.createdAt
      void loadedOf(log).then(() => {
        if (!fromCrash) inst.knownAt = ++clock
        if (startsClean(inst.choice)) {
          const before = new Set([...earlier, ...marked, ...instances.flatMap(each => each.log.entries().map(idOf))])
          for (const id of before) if (!id.startsWith(`${inst.session}:`)) finished.add(id)
          restores.push({ inst, at: ++clock, before: new Set([...before].filter(id => !id.startsWith(`${inst.session}:`))) })
        }
        for (const id of idsIn(disk.items, slotsOf(size))) lost.add(id)
      })
      return inst
    }

    const faulted = (key: string | null) => {
      everFaulted = true
      if (key === SHARE_KEY) breaks.push(++clock)
    }

    const share = (inst: Instance, on: boolean) => {
      const prev = inst.calls.at(-1)
      const call: Call = {
        on,
        at: ++clock,
        inst,
        prev,
        installOnDisk: installed(inst.disk.items.get(SHARE_KEY)),
        installMaybe:
          inst.disk.everInstalled ||
          installed(inst.disk.items.get(SHARE_KEY)) ||
          instances.some(
            other =>
              other !== inst &&
              other.disk === inst.disk &&
              other.shares &&
              other.calls.some(each => each.on) &&
              (!other.ended || other.knownAt !== Infinity),
          ),
        before: on ? new Set() : new Set([...earlier, ...marked, ...instances.flatMap(each => each.log.entries().map(idOf))]),
        step,
        outcome: 'pending',
        fulfilledAt: 0,
      }
      inst.calls.push(call)
      calls.push(call)
      inst.wanted = on
      const doing = inst.log.sharing(on)
      doing.then(
        () => {
          call.outcome = 'fulfilled'
          call.fulfilledAt = ++clock
        },
        () => void (call.outcome = 'rejected'),
      )
      return { call, doing }
    }

    const until = async (done: () => boolean, ms = 100, tries = 400) => {
      for (let i = 0; i < tries && !done(); i++) await vi.advanceTimersByTimeAsync(ms)
    }

    const drain = async (disk: Disk) => {
      for (let quiet = 0, i = 0; quiet < SEND_MS / 1_000 + 5 && i < 600; i++) {
        await vi.advanceTimersByTimeAsync(1_000)
        quiet = disk.busy === 0 ? quiet + 1 : 0
      }
      if (disk.busy) fail('the storage never went quiet after the log ended')
    }

    const end = (inst: Instance) => {
      inst.ended = true
      inst.endedAt = ++clock
      inst.log.end()
    }

    const relaunch = async (shares = r.next() < 0.85, waits = faulty || r.next() < 0.7) => {
      const was = live
      end(was)
      if (!waits) steps.push('  (the next launch starts while the ended one may still write)')
      if (waits) await drain(was.disk)
      live = launch(was.disk, shares, waits)
    }

    const first = new Map<string, string>()
    const earlier = new Set<string>()
    const hidden = new Set<string>()
    const seeding = r.next()
    if (seeding < 0.6) {
      const lines = [1, 2].map(n => JSON.stringify({ t: Date.now(), s: 'e'.repeat(16), n, k: 'fuzz.mark', l: 'info', d: { m: 0 }, g: n }))
      const ids = lines.map(line => idOf(JSON.parse(line) as { s: string; n: number }))
      const sealed = (value: string) => JSON.stringify({ earshot: 1, at: Date.now(), value })
      if (seeding < 0.35) {
        for (const id of ids) earlier.add(id)
        first.set('earshot.log.0', sealed(lines.join('\n')))
        first.set(SHARE_KEY, sealed(JSON.stringify({ sent: {}, forgot: null })))
        steps.push('storage holds two events of an earlier session, never shared')
      } else {
        for (const id of ids) hidden.add(id)
        first.set('earshot.log.5', sealed(lines.join('\n')))
        first.set('earshot.log.ring', sealed('31'))
        steps.push('storage holds two events of an earlier session in slot 5 of a ring of 31, and no share state')
      }
    }
    live = launch(new Disk(first, faults, faulted, r.next), true)
    try {
      try {
        await play()
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(`seed ${seed}: `)) throw error
        fail(`threw ${error instanceof Error ? error.stack : String(error)}`)
      }
    } finally {
      for (const inst of instances) if (!inst.ended) end(inst)
      vi.clearAllTimers()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }

    async function play(): Promise<void> {
      for (step = 0; step < STEPS; step++) {
        const roll = r.int(100)
        if (roll < 22) {
          const m = ++marks
          markers.push({ m, at: ++clock })
          live.log.add('fuzz.mark', { m })
          steps.push(`mark ${m}`)
          const kept = live.log.entries().at(-1)
          if (kept?.k !== 'fuzz.mark' || kept.d.m !== m) fail(`the log did not keep marker ${m} as it was logged`)
          else marked.add(idOf(kept))
        } else if (roll < 30) {
          steps.push('sharing(true)')
          share(live, true)
        } else if (roll < 37) {
          const awaited = r.next() < 0.5
          steps.push(`sharing(false)${awaited ? ' awaited' : ''}`)
          const { call, doing } = share(live, false)
          doing.catch(() => {})
          if (awaited) await until(() => call.outcome !== 'pending', 50)
        } else if (roll < 52) {
          const ms = r.pick([0, 10, 100, 1_000, 5_000, SEND_MS, SHARE_EVERY_MS])
          steps.push(`advance ${ms} ms`)
          await vi.advanceTimersByTimeAsync(ms)
        } else if (roll < 54) {
          steps.push('online')
          page.dispatchEvent(new Event('online'))
        } else if (roll < 56) {
          steps.push('pagehide')
          page.dispatchEvent(new Event('pagehide'))
        } else if (roll < 60) {
          steps.push('end, then relaunch')
          await relaunch()
        } else if (roll < 64) {
          steps.push('crash, then relaunch from what storage held')
          const was = live
          const held = new Map(was.disk.items)
          was.disk.dead = true
          was.crashed = true
          breaks.push(++clock)
          const kept = idsIn(held)
          was.disk.heldAtDeath = kept
          for (const each of instances)
            for (const e of each.log.entries()) if (e.s === each.session && !kept.has(idOf(e))) lost.add(idOf(e))
          end(was)
          live = launch(new Disk(held, faults, faulted, r.next), r.next() < 0.85, true, true)
        } else if (roll < 74 && faulty && r.next() < 0.15) {
          const damaged = r.next() < 0.5
          steps.push(damaged ? 'storage damages the share record' : 'storage loses the share record')
          everFaulted = true
          if (damaged) live.disk.items.set(SHARE_KEY, JSON.stringify({ earshot: 1, at: 1, value: { sent: {} } }))
          else live.disk.items.delete(SHARE_KEY)
        } else if (roll < 74) {
          const which = r.pick(faulty ? (['failReads', 'refuseWrites', 'throwWrites', 'delay'] as const) : (['delay'] as const))
          faults[which] = which === 'delay' ? r.pick([0, 0, 50, 1_500]) : r.pick([0, 0, 0.3, 1])
          steps.push(`storage ${which} ${String(faults[which])}`)
        } else if (roll < 79) {
          const name = r.pick(Object.keys(ANSWERS))
          answers = ANSWERS[name]
          steps.push(`answers ${name}`)
        } else if (roll < 89) {
          const calls = Array.from({ length: 2 + r.int(3) }, () => r.next() < 0.5)
          const ending = r.next() < 0.3
          steps.push(`burst: ${calls.map(on => `sharing(${on})`).join(', ')}${ending ? ', then end and relaunch' : ''}`)
          for (const on of calls) share(live, on).doing.catch(() => {})
          if (ending) await relaunch()
        } else if (roll < 93) {
          const ms = (r.next() < 0.5 ? -1 : 1) * r.pick([60_000, 3_600_000, 6 * 3_600_000])
          steps.push(`clock ${ms > 0 ? '+' : ''}${ms} ms`)
          vi.setSystemTime(Date.now() + ms)
        } else {
          const on = r.next() < 0.5
          steps.push(`a status listener calls sharing(${on}) at its next notice`)
          const inst = live
          const stop = inst.log.onShareChange(() => {
            stop()
            if (!inst.ended && !healing) share(inst, on).doing.catch(() => {})
          })
        }
        await flush()
      }

      steps.push('heal: storage takes everything, the relay answers 204, sharing(true)')
      healing = true
      faults.failReads = faults.refuseWrites = faults.throwWrites = faults.delay = 0
      answers = ANSWERS.good
      if (!live.shares) await relaunch(true, true)
      share(live, true)
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
        page.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(SEND_MS)
      }
      const turnedOn = (inst: Instance) => inst.shares && inst.calls.some(call => call.on)
      const afterOff = (inst: Instance) => calls.some(call => !call.on && mayForget(call) && call.at < inst.createdAt)
      const afterGuess = (inst: Instance) => instances.some(each => each.guessed && each.createdAt <= inst.createdAt)
      const savedOn = (inst: Instance) => inst.disk.confirmed.has(inst.session) || sends.some(sent => sent.inst === inst)
      const owes = (id: string) => {
        const from = instances.find(each => id.startsWith(`${each.session}:`))
        return (
          !from || (!afterOff(from) && !afterGuess(from)) || ((turnedOn(from) || readOn(from.choice)) && (from === live || savedOn(from)))
        )
      }
      const owed = new Set(
        instances.flatMap(each =>
          each.log
            .entries()
            .filter(e => e.s === each.session)
            .map(idOf),
        ),
      )
      const retained = new Set(live.log.entries().map(idOf))
      const launchOf = (id: string) => instances.findIndex(each => id.startsWith(`${each.session}:`))
      const evictable = (id: string) => instances.some(each => each.size === 10 && each.id >= launchOf(id))
      const skippedWhileEvicted = (id: string) =>
        sends.some(
          sent =>
            sent.inst.size === 10 &&
            sent.inst.id >= launchOf(id) &&
            sent.to === live.to &&
            !sent.ids.includes(id) &&
            sent.known.has(id) &&
            !sent.held.has(id) &&
            typeof sent.answer === 'number' &&
            (sent.answer < 300 || sent.answer === 400 || (sent.answer === 413 && sent.ids.length === 1)),
        )
      page.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(SEND_MS)
      await vi.advanceTimersByTimeAsync(SHARE_EVERY_MS)
      await vi.advanceTimersByTimeAsync(SEND_MS)
      const final = live
      end(final)
      await drain(final.disk)

      const pending = calls.filter(call => call.outcome === 'pending')
      if (pending.length) fail(`${pending.length} sharing() calls never settled`)

      const kindOf = (id: string) => instances.flatMap(each => each.log.entries()).find(e => idOf(e) === id)?.k ?? '?'
      const restoredOff = (inst: Instance) => inst.shares && startsClean(inst.choice)
      const forgets = (call: Call) =>
        call.inst.shares &&
        (call.prev ? call.prev.on : !restoredOff(call.inst) && ((call.installOnDisk && call.inst.calm) || call.inst.guessed))
      const mayForget = (call: Call) =>
        call.inst.shares &&
        (forgets(call) ||
          call.prev?.outcome === 'rejected' ||
          (!call.prev && (call.installOnDisk || (!call.inst.calm && call.installMaybe) || restoredOff(call.inst))))
      for (const off of calls.filter(call => !call.on && forgets(call))) {
        const bound = (inst: Instance) =>
          inst === off.inst ||
          (inst.shares && inst.createdAt > off.at && startsClean(inst.choice) && true) ||
          off.inst.calls.some(later => !later.on && later.at >= off.at && later.fulfilledAt && later.fulfilledAt < inst.knownAt)
        for (const sent of sends.filter(s => s.at > off.at && bound(s.inst))) {
          const leaked = sent.ids.filter(id => off.before.has(id))
          if (leaked.length)
            fail(
              `I1: events ${leaked.map(id => `${id} ${kindOf(id)}`).join(', ')} logged before sharing(false) of launch ${off.inst.id} at step ${off.step} were sent by launch ${sent.inst.id} after it, at step ${sent.step}`,
            )
        }
      }

      const joined = (inst: Instance) => (inst.shares && inst.calls.some(call => call.on)) || readOn(inst.choice)
      for (const off of calls.filter(call => !call.on && forgets(call) && call.outcome === 'fulfilled'))
        for (const sent of sends) {
          const quiet = sent.ids.filter(id => {
            const from = instances.find(each => id.startsWith(`${each.session}:`))
            if (!from || from === sent.inst) return false
            if (from === off.inst) return !off.before.has(id) && !from.calls.some(call => call.on && call.at > off.at)
            return from.createdAt > off.at && !joined(from)
          })
          if (quiet.length)
            fail(
              `I5: events ${quiet.join(', ')} of a launch that never turned sharing on after a turning off at step ${off.step} were sent at step ${sent.step}`,
            )
        }

      for (const restore of restores)
        for (const sent of sends.filter(s => s.inst === restore.inst && s.at > restore.at)) {
          const leaked = sent.ids.filter(id => restore.before.has(id))
          if (leaked.length)
            fail(
              `I1: events ${leaked.join(', ')} logged before launch ${restore.inst.id} finished a turning off were sent by it, at step ${sent.step}`,
            )
        }

      for (const sent of sends) {
        const shown = sent.ids.filter(id => hidden.has(id))
        if (shown.length) fail(`I1: events ${shown.join(', ')} of an earlier session with no share state were sent at step ${sent.step}`)
        if (sent.ended) fail(`I2: launch ${sent.inst.id} sent after its end, at step ${sent.step}`)
        if (!sent.wanted) fail(`I2: launch ${sent.inst.id} sent while sharing was off, at step ${sent.step}`)
      }

      for (const [i, first] of sends.entries()) {
        if (typeof first.answer !== 'number' || first.answer < 200 || first.answer >= 300) continue
        const kept = first.graceful && !first.inst.calls.some(call => !call.on && call.at > first.at)
        if (first.abortedAt && first.answeredAt > first.abortedAt && !kept) continue
        for (const again of sends.slice(i + 1)) {
          const handoff = kept && again.inst !== first.inst
          if (again.to !== first.to || (!handoff && again.at < first.answeredAt)) continue
          const from = handoff ? first.at : first.answeredAt
          if (again.inst !== first.inst && breaks.some(at => at > from && at < again.at)) continue
          const twice = again.ids.filter(id => first.ids.includes(id))
          if (twice.length)
            fail(`I3: events ${twice.join(', ')} ${first.to} took at step ${first.step} were sent to it again at step ${again.step}`)
        }
      }

      for (const each of instances) {
        const held = each.disk.heldAtDeath
        if (held) for (const e of each.log.entries()) if (e.s === each.session && !held.has(idOf(e))) lost.add(idOf(e))
      }
      if (!everFaulted) {
        const forgotten = new Set([...finished, ...calls.filter(call => !call.on && mayForget(call)).flatMap(call => [...call.before])])
        const settled = new Set(
          sends
            .filter(s => s.to === final.to && (s.answer === 204 || s.answer === 400 || (s.answer === 413 && s.ids.length === 1)))
            .flatMap(s => s.ids),
        )
        const passed = new Set(
          sends.filter(s => s.to === final.to && typeof s.answer === 'number' && s.answer < 300).flatMap(s => [...s.passed]),
        )
        const missing = [...new Set([...owed, ...marked, ...earlier])]
          .filter(owes)
          .filter(id => !evictable(id) || ((retained.has(id) || settled.has(id)) && !passed.has(id) && !skippedWhileEvicted(id)))
          .filter(id => !forgotten.has(id) && !lost.has(id) && !settled.has(id))
        if (missing.length)
          fail(`I4: events ${missing.map(id => `${id} ${kindOf(id)}`).join(', ')} logged after every forget never reached ${final.to}`)
      }
    }
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('sharing under random interleavings of calls, faults, crashes and clocks', () => {
  it.each(SEEDS)('keeps its promises for seed %i', async seed => {
    await run(seed)
  })

  it(`keeps its promises for ${RANDOM_RUNS} random seeds`, async () => {
    const start = Math.floor(Math.random() * 2 ** 31)
    for (let i = 0; i < RANDOM_RUNS; i++) await run(start + i)
    expect(RANDOM_RUNS).toBeGreaterThan(0)
  }, 240_000)
})
