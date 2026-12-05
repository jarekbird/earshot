import type { Lifetime, Timer } from '../lifetime.js'
import type { Log } from '../log.js'
import type { Frame } from './frame.js'
import type { DrawOp, Drawing } from './glasses.js'
import { OsEventTypeList } from '@evenrealities/even_hub_sdk'
import type { GlassesEvent, Input } from './input.js'

const HANG_MS = 5_000
const SLOW_DRAW_MS = 1_000
const SLOW_INPUT_MS = 1_500
const DRAWS_MS = 10 * 60_000
const BURST_GAP_MS = 50
const BURST_MIN = 3
const PENDING_MAX = 10
const HANDLED_MS = 100
const FRAMES_KEPT = 20

type Acted = Exclude<Input['kind'], 'foreground' | 'background' | 'exit'>

interface Pending {
  kind: Acted
  at: number
  asked?: { frame: number; at: number }
  began?: number
}

function exitOf(event: GlassesEvent): 'abnormal' | 'system' | 'glasses' {
  const types = [event.sysEvent, event.textEvent, event.listEvent].map(part =>
    OsEventTypeList.fromJson((part as { eventType?: unknown } | undefined)?.eventType),
  )
  if (types.includes(OsEventTypeList.ABNORMAL_EXIT_EVENT)) return 'abnormal'
  if (types.includes(OsEventTypeList.SYSTEM_EXIT_EVENT)) return 'system'
  return 'glasses'
}

type Got = 'true' | 'false' | 'null' | 'undefined' | 'number' | 'string' | 'object' | 'threw' | 'other'

function gotOf(got: unknown): Got {
  if (got instanceof Error) return 'threw'
  if (got === true || got === false || got === null || got === undefined) return String(got) as Got
  const type = typeof got
  return type === 'number' || type === 'string' || type === 'object' ? type : 'other'
}

interface Changed {
  first: boolean
  boxes: number
  menu: boolean
  pictures: boolean
}

function outline(frame: Frame): Frame {
  return {
    boxes: frame.boxes.map(({ id, x, y, w, h }) => ({ id, x, y, w, h, text: '' })),
    menu: (frame.menu ?? []).map(({ id, name }) => ({ id, name })),
    pictures: (frame.pictures ?? []).map(({ id, x, y, w, h }) => ({ id, x, y, w, h, key: '', data: new Uint8Array() })),
  }
}

function changes(before: Frame | undefined, after: Frame): Changed {
  if (!before) return { first: true, boxes: after.boxes.length, menu: true, pictures: !!after.pictures?.length }
  const was = new Map(before.boxes.map(box => [box.id, box]))
  const now = new Map(after.boxes.map(box => [box.id, box]))
  let boxes = 0
  for (const [id, box] of now) {
    const old = was.get(id)
    if (!old || old.x !== box.x || old.y !== box.y || old.w !== box.w || old.h !== box.h) boxes++
  }
  for (const id of was.keys()) if (!now.has(id)) boxes++
  const menu = (frame: Frame) => JSON.stringify((frame.menu ?? []).map(({ id, name }) => [id, name]))
  const pictures = (frame: Frame) => JSON.stringify((frame.pictures ?? []).map(({ id, x, y, w, h }) => [id, x, y, w, h]))
  return { first: false, boxes, menu: menu(before) !== menu(after), pictures: pictures(before) !== pictures(after) }
}

export class GlassesLog {
  depth: number | undefined
  readonly #frames = new Map<number, { page: Frame; depth: number | undefined }>()
  readonly #calls = new Map<string, Timer>()
  #built: Frame | undefined
  #inputs: Pending[] = []
  #run: { n: number; first: number; last: number; quietMs?: number } | null = null
  #runEnd: Timer | undefined
  #lastInput = 0
  #waiting: { since: number; skipped: number } | null = null
  #current: { frame: number; since: number; skipped: number } | null = null
  #draws = { n: 0, failed: 0, totalMs: 0, slowestMs: 0, start: 0 }

  constructor(
    private readonly life: Lifetime,
    readonly log: Log,
    private readonly now: () => number,
  ) {
    life.interval(() => this.#summary(), DRAWS_MS)
  }

  #where(frame: number): { depth?: number } {
    const depth = this.#frames.get(frame)?.depth
    return depth === undefined ? {} : { depth }
  }

  input(input: Input, event: GlassesEvent): void {
    if (input.kind === 'foreground' || input.kind === 'background') return this.log.add(`app.${input.kind}`, { via: 'glasses' })
    if (input.kind === 'exit') return this.log.add('app.exit', { why: exitOf(event) })
    const now = this.now()
    this.log.add('glasses.input', input.kind === 'menu' ? { kind: 'menu', item: input.item } : { kind: input.kind })
    if (input.kind === 'hold' || input.kind === 'release') return
    if (this.#inputs.length >= PENDING_MAX) this.#inputs.shift()
    const pending: Pending = { kind: input.kind, at: now }
    this.#inputs.push(pending)
    this.life.timeout(() => {
      if (!pending.asked) this.#inputs = this.#inputs.filter(input => input !== pending)
    }, HANDLED_MS)
    this.#burst(now)
  }

  left(): void {
    this.log.add('app.exit', { why: 'leave' })
  }

  unread(event: GlassesEvent): void {
    const src = event.menuItemClickEvent ? 'menu' : event.sysEvent ? 'sys' : event.textEvent ? 'text' : event.listEvent ? 'list' : 'other'
    this.log.capped(`unread:${src}`, { max: 5, windowMs: 60_000 }, 'glasses.unread', { src })
  }

  #burst(now: number): void {
    if (this.#run && now - this.#run.last <= BURST_GAP_MS) {
      this.#run.n++
      this.#run.last = now
    } else {
      this.#closeRun()
      this.#run = { n: 1, first: now, last: now, ...(this.#lastInput ? { quietMs: now - this.#lastInput } : {}) }
    }
    this.#lastInput = now
    this.#runEnd?.cancel()
    this.#runEnd = this.life.timeout(() => this.#closeRun(), BURST_GAP_MS * 2)
  }

  #closeRun(): void {
    const run = this.#run
    this.#run = null
    if (run && run.n >= BURST_MIN)
      this.log.add('glasses.burst', {
        n: run.n,
        spanMs: run.last - run.first,
        ...(run.quietMs === undefined ? {} : { quietMs: run.quietMs }),
      })
  }

  drawing(d: Drawing, threw = false): void {
    const now = this.now()
    switch (d.at) {
      case 'ask': {
        this.#frames.set(d.frame, { page: outline(d.page), depth: this.depth })
        for (const old of this.#frames.keys()) if (this.#frames.size > FRAMES_KEPT && old !== this.#current?.frame) this.#frames.delete(old)
        for (const input of this.#inputs) input.asked ??= { frame: d.frame, at: now }
        if (this.#waiting) this.#waiting.skipped++
        else this.#waiting = { since: now, skipped: 0 }
        return
      }
      case 'begin': {
        const waited = this.#waiting ?? { since: now, skipped: 0 }
        this.#waiting = null
        this.#current = { frame: d.frame, ...waited }
        for (const input of this.#inputs) if (input.asked && input.asked.frame <= d.frame) input.began ??= now
        return
      }
      case 'call': {
        const key = `${d.frame}:${d.op}:${d.box ?? ''}`
        this.#calls.get(key)?.cancel()
        this.#calls.set(
          key,
          this.life.timeout(() => this.log.add('glasses.hang', { op: d.op, ms: HANG_MS, ...this.#where(d.frame) }), HANG_MS),
        )
        return
      }
      case 'answer': {
        const key = `${d.frame}:${d.op}:${d.box ?? ''}`
        this.#calls.get(key)?.cancel()
        this.#calls.delete(key)
        this.#answered(d.frame, d.op, d.boxes, d.ms, d.ok, d.got, threw)
        return
      }
      case 'retry':
        return this.log.add('glasses.retry', { failures: d.failures, inMs: d.inMs })
      case 'end':
        return this.#ended(d.frame, d.drawn, now)
      case 'wait':
        return
    }
  }

  #answered(frame: number, op: DrawOp, boxes: number, ms: number, ok: boolean, got: unknown, threw: boolean): void {
    const w = this.#draws
    if (!w.n) w.start = this.now()
    w.n++
    w.totalMs += ms
    w.slowestMs = Math.max(w.slowestMs, ms)
    if (!ok) w.failed++
    const page = this.#frames.get(frame)?.page
    const built = op === 'create' || op === 'rebuild'
    const changed = built && page ? { changed: changes(this.#built, page) } : {}
    if (built && ok && page) this.#built = page
    this.log.capped(ok && ms <= SLOW_DRAW_MS ? 'draw' : 'draw:slow', { max: 10, windowMs: 10_000 }, 'glasses.draw', {
      op,
      boxes,
      ms,
      ok,
      got: threw ? 'threw' : gotOf(got),
      ...(!threw && typeof got === 'number' && Number.isFinite(got) ? { code: got } : {}),
      ...changed,
      ...this.#where(frame),
    })
  }

  #ended(frame: number, drawn: boolean, now: number): void {
    const current = this.#current?.frame === frame ? this.#current : null
    if (current) this.#current = null
    if (!drawn) {
      if (current) this.#waiting ??= { since: current.since, skipped: current.skipped }
      return
    }
    if (current && now - current.since >= SLOW_DRAW_MS)
      this.log.add('glasses.behind', { skipped: current.skipped, ms: now - current.since, ...this.#where(frame) })
    this.#inputs = this.#inputs.filter(input => {
      if (!input.asked || input.asked.frame > frame) return true
      if (input.began === undefined) return true
      const ms = now - input.at
      if (ms > SLOW_INPUT_MS)
        this.log.add('glasses.slow', {
          input: input.kind,
          ms,
          askMs: input.asked.at - input.at,
          waitMs: input.began - input.asked.at,
          drawMs: now - input.began,
          ...this.#where(frame),
        })
      return false
    })
  }

  #summary(): void {
    const w = this.#draws
    if (!w.n) return
    this.log.add('glasses.draws', {
      n: w.n,
      failed: w.failed,
      avgMs: Math.round(w.totalMs / w.n),
      slowestMs: w.slowestMs,
      windowMs: this.now() - w.start,
    })
    this.#draws = { n: 0, failed: 0, totalMs: 0, slowestMs: 0, start: 0 }
  }
}
