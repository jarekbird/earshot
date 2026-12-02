import { Lifetime } from './lifetime.js'
import { LogShare, SHARE_EVERY_MS, type LogTransport, type Share, type ShareState } from './logShare.js'
import { createStore, evenPlace, memoryPlace, type EvenStorage, type Store } from './store.js'

declare const scrubbed: unique symbol
export type Scrubbed = string & { readonly [scrubbed]: true }

type Less = [never, 0, 1, 2, 3]
type Word<T> = string extends T ? false : {} extends Record<T & string, 1> ? false : true
type Checked<T, D extends number = 4> = [D] extends [never]
  ? never
  : T extends Scrubbed
    ? T
    : T extends string
      ? Word<T> extends true
        ? T
        : never
      : T extends number | boolean | null | undefined
        ? T
        : T extends readonly (infer U)[]
          ? readonly Checked<U, Less[D]>[]
          : T extends object
            ? { [K in keyof T]: Checked<T[K], Less[D]> }
            : never

export type Level = 'info' | 'warn' | 'error'
export type Preset = 'test' | 'development' | 'production'
export type Detail = 'detail' | 'summary' | 'off'

type AllKeys<T> = T extends unknown ? keyof T : never
type At<T, K> = T extends unknown ? (K extends keyof T ? T[K] : never) : never
type ShapeOf<V> =
  NonNullable<V> extends readonly (infer E)[]
    ? NonNullable<E> extends Scrubbed | string | number | boolean
      ? true
      : readonly [Shape<NonNullable<E>>]
    : NonNullable<V> extends Scrubbed | string | number | boolean
      ? true
      : string extends keyof NonNullable<V>
        ? true
        : Shape<NonNullable<V>>
type Shape<F> = { readonly [K in AllKeys<F>]-?: ShapeOf<At<F, K>> }
type Part = true | readonly [Part] | { readonly [key: string]: Part }

interface KindSpec<F> {
  readonly level: Level | ((d: F) => Level)
  readonly detail?: boolean | ((d: F) => boolean)
  readonly fields: Shape<F>
}

declare const declared: unique symbol
export interface Kind<F> extends KindSpec<F> {
  readonly [declared]: (d: F) => void
}

type Plain<F> = [F] extends [Checked<F>] ? unknown : { readonly 'a field holds no free text: pass it through scrub': never }

export const kind = <F>(spec: KindSpec<F> & Plain<F>): Kind<F> => spec as unknown as Kind<F>

type Kinds = Record<string, Kind<never>>
type FieldsOf<K> = K extends Kind<infer F> ? F : never

function project(value: unknown, part: Part | undefined): unknown {
  if (value === undefined || part === undefined) return undefined
  if (part === true || value === null || typeof value !== 'object') return JSON.parse(JSON.stringify(value) ?? 'null')
  if (Array.isArray(part)) return Array.isArray(value) ? value.map(item => project(item, part[0])) : undefined
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(part)) {
    const kept = project((value as Record<string, unknown>)[key], (part as Record<string, Part>)[key])
    if (kept !== undefined) out[key] = kept
  }
  return out
}

export interface Failure {
  err: Scrubbed
  msg?: Scrubbed
}

const LONG_RUN = /[A-Za-z0-9_\-+/=]{16,}/g

export function scrub(text: string, max = 60): Scrubbed {
  return text
    .replace(LONG_RUN, '…')
    .replace(/[^\w .,:;()'/…-]/g, '')
    .replace(/…(\s*…)+/g, '…')
    .slice(0, max) as Scrubbed
}

export function errorFields(error: unknown): Failure {
  if (!(error instanceof Error)) return { err: 'unknown' as Scrubbed }
  const msg = scrub(
    error.message
      .replace(/\b[a-z][\w+.-]*:\/\/\S*/gi, '…')
      .replace(/(["'`])[\s\S]*\1/g, '…')
      .replace(/["'`][\s\S]*/, '…'),
    120,
  ).trim() as Scrubbed
  const err = scrub(error.name, 30)
  return msg ? { err, msg } : { err }
}

const NAMES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'TimeoutError',
  'NetworkError',
  'NotAllowedError',
  'RelayError',
  'SayError',
  'StoreError',
] as const
type ErrorName = (typeof NAMES)[number] | 'other'
const ERR = { err: true, status: true } as const

export function failureOf(error: unknown): { err: ErrorName; status?: number } {
  const name = error instanceof Error ? error.name : ''
  const err: ErrorName = (NAMES as readonly string[]).includes(name) ? (name as ErrorName) : 'other'
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && Number.isInteger(status) ? { err, status } : { err }
}

type DrawOp = 'create' | 'rebuild' | 'update' | 'picture'
type Acted = 'tap' | 'double' | 'up' | 'down' | 'hold' | 'release' | 'menu'
const SLOW_MS = 1_000

type Lifecycle = 'app.boot' | 'app.foreground' | 'app.background' | 'app.exit'

const EARSHOT = {
  'app.boot': kind<{ v: Scrubbed; preset: Preset }>({ level: 'info', fields: { v: true, preset: true } }),
  'app.foreground': kind<{ via: 'glasses' | 'page' }>({ level: 'info', fields: { via: true } }),
  'app.background': kind<{ via: 'glasses' | 'page' }>({ level: 'info', fields: { via: true } }),
  'app.exit': kind<{ why: 'unload' | 'leave' | 'abnormal' | 'system' | 'glasses' }>({
    level: d => (d.why === 'abnormal' ? 'warn' : 'info'),
    fields: { why: true },
  }),
  'app.stall': kind<{ ms: number }>({ level: 'warn', fields: { ms: true } }),
  'app.unclean': kind<{ last: Scrubbed; lastAt: number; aliveAt?: number }>({
    level: 'warn',
    fields: { last: true, lastAt: true, aliveAt: true },
  }),
  'net.online': kind<{ type?: Scrubbed; eff?: Scrubbed; start?: boolean }>({
    level: 'info',
    fields: { type: true, eff: true, start: true },
  }),
  'net.offline': kind<{ start?: boolean }>({ level: 'warn', fields: { start: true } }),
  'net.change': kind<{ type?: Scrubbed; eff?: Scrubbed }>({ level: 'info', fields: { type: true, eff: true } }),
  'glasses.input': kind<{ kind: Acted; item?: number }>({ level: 'info', detail: true, fields: { kind: true, item: true } }),
  'glasses.unread': kind<{ src: 'menu' | 'sys' | 'text' | 'list' | 'other' }>({ level: 'warn', fields: { src: true } }),
  'glasses.burst': kind<{ n: number; spanMs: number; quietMs?: number }>({
    level: 'warn',
    fields: { n: true, spanMs: true, quietMs: true },
  }),
  'glasses.draw': kind<{
    op: DrawOp
    boxes: number
    ms: number
    ok: boolean
    got: 'true' | 'false' | 'null' | 'undefined' | 'number' | 'string' | 'object' | 'threw' | 'other'
    code?: number
    changed?: { first: boolean; boxes: number; menu: boolean; pictures: boolean }
    depth?: number
  }>({
    level: d => (!d.ok || d.ms > SLOW_MS ? 'warn' : 'info'),
    detail: d => d.ok && d.ms <= SLOW_MS && (d.op === 'update' || d.op === 'picture'),
    fields: {
      op: true,
      boxes: true,
      ms: true,
      ok: true,
      got: true,
      code: true,
      changed: { first: true, boxes: true, menu: true, pictures: true },
      depth: true,
    },
  }),
  'glasses.retry': kind<{ failures: number; inMs: number }>({ level: 'warn', fields: { failures: true, inMs: true } }),
  'glasses.hang': kind<{ op: DrawOp; ms: number; depth?: number }>({ level: 'error', fields: { op: true, ms: true, depth: true } }),
  'glasses.behind': kind<{ skipped: number; ms: number; depth?: number }>({
    level: 'warn',
    fields: { skipped: true, ms: true, depth: true },
  }),
  'glasses.slow': kind<{ input: Acted; ms: number; askMs: number; waitMs: number; drawMs: number; depth?: number }>({
    level: 'warn',
    fields: { input: true, ms: true, askMs: true, waitMs: true, drawMs: true, depth: true },
  }),
  'glasses.draws': kind<{ n: number; failed: number; avgMs: number; slowestMs: number; windowMs: number }>({
    level: 'info',
    fields: { n: true, failed: true, avgMs: true, slowestMs: true, windowMs: true },
  }),
  'voice.hold': kind<{ outcome: 'recorded' | 'short' | 'silent' | 'noMic' | 'noVoice' | 'left'; seconds?: number }>({
    level: d => (d.outcome === 'noMic' ? 'warn' : 'info'),
    fields: { outcome: true, seconds: true },
  }),
  'voice.stt': kind<{ outcome: 'heard' | 'empty' | 'failed'; seconds: number; ms: number; status?: number; err?: ErrorName }>({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { outcome: true, seconds: true, ms: true, ...ERR },
  }),
  'voice.nav': kind<{ outcome: 'answered' | 'failed'; options: number; ms: number; status?: number; err?: ErrorName }>({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { outcome: true, options: true, ms: true, ...ERR },
  }),
  'voice.verdict': kind<{ kind: 'sure' | 'unsure' | 'handled' | 'none' | 'notMine'; agent: number }>({
    level: 'info',
    fields: { kind: true, agent: true },
  }),
  'voice.slow': kind<{ ms: number }>({ level: 'warn', fields: { ms: true } }),
  'voice.failed': kind<{ status?: number; err?: ErrorName }>({ level: 'warn', fields: ERR }),
  'log.kept': kind<{ kept: number; fresh: boolean }>({ level: 'info', fields: { kept: true, fresh: true } }),
  'log.dropped': kind<{ of: Scrubbed; n: number; windowMs: number }>({ level: 'info', fields: { of: true, n: true, windowMs: true } }),
  'log.counts': kind<{ windowMs: number; kinds: Record<string, number> }>({ level: 'info', fields: { windowMs: true, kinds: true } }),
  'log.unkept': kind<{ kept: boolean }>({ level: d => (d.kept ? 'info' : 'warn'), fields: { kept: true } }),
  'log.slow': kind<{ ms: number; kb: number }>({ level: 'warn', fields: { ms: true, kb: true } }),
  'log.share': kind<{ state: ShareState; status?: number; err?: ErrorName }>({
    level: d => (d.state === 'failing' || d.state === 'refused' ? 'warn' : 'info'),
    fields: { state: true, ...ERR },
  }),
}

type EarshotKinds = typeof EARSHOT
const EARSHOT_GROUPS = ['app', 'net', 'glasses', 'voice', 'log'] as const
type Reserved = `${(typeof EARSHOT_GROUPS)[number]}.${string}`
type Own<K> = { [N in keyof K]: N extends Reserved ? never : K[N] }
type All<K> = EarshotKinds & K
type Name<K> = keyof All<K> & string

export interface LogEvent {
  t: number
  s: string
  n: number
  k: string
  l: Level
  d: Record<string, unknown>
}

export interface Cap {
  max: number
  windowMs: number
}

export interface Page {
  window: EventTarget
  document: EventTarget & { visibilityState: string }
  navigator: { onLine: boolean; connection?: EventTarget & { type?: string; effectiveType?: string } }
}

export interface LogOptions<K extends Kinds> {
  version: string
  storage: EvenStorage | null
  preset?: Preset
  kinds?: K & Own<K>
  groups?: Partial<Record<string, Detail>>
  maxEvents?: number
  maxDays?: number
  page?: Page | null
  console?: (line: string) => void
  shareEveryMs?: number
}

type Fields<K, N extends Name<K>> = FieldsOf<All<K>[N]>

export interface Log<K extends Kinds = {}> {
  readonly session: string
  readonly preset: Preset
  readonly loaded: Promise<void>
  add<N extends Name<K>, D extends Fields<K, N>>(k: N, d: D): void
  capped<N extends Name<K>, D extends Fields<K, N>>(key: string, cap: Cap, k: N, d: D): void
  changed<N extends Name<K>, D extends Fields<K, N>>(key: string, k: N, d: D): void
  entries(): readonly LogEvent[]
  bundle<H extends object = {}>(header?: H & Plain<H>): string
  share(transport: LogTransport): Share
  end(): void
}

const NAME = /^[a-z][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)+$/
const MAX_NAME = 64

export const LOG_TAG = '[earshot log]'
export const SEGMENT_CHARS = 64_000
const CHARS_PER_EVENT = 240
const MAX_EVENTS = 8_000
const MAX_DAYS = 3
const DAY_MS = 86_400_000
const TICK_MS = 1_000
const WRITE_MS = 5_000
const ALIVE_MS = 30_000
const STALL_MS = 2_000
const COUNTS_MS = 10 * 60_000
const SLOW_WRITE_MS = 1_000
const SEGMENT_KEY = 'earshot.log.'
const ALIVE_KEY = 'earshot.log.alive'
const RING_KEY = 'earshot.log.ring'
const LIFECYCLE: readonly string[] = ['app.boot', 'app.foreground', 'app.background', 'app.exit'] satisfies Lifecycle[]
const CLEAN_ENDS: readonly string[] = ['app.background', 'app.exit']

const isEvent = (value: unknown): value is LogEvent => {
  const e = value as Partial<LogEvent> | null
  return (
    typeof e === 'object' &&
    e !== null &&
    Number.isFinite(e.t) &&
    typeof e.s === 'string' &&
    Number.isInteger(e.n) &&
    typeof e.k === 'string' &&
    (e.l === 'info' || e.l === 'warn' || e.l === 'error') &&
    typeof e.d === 'object' &&
    e.d !== null
  )
}

function parseLines(text: string | null): LogEvent[] {
  if (!text) return []
  return text.split('\n').flatMap(line => {
    try {
      const value: unknown = JSON.parse(line)
      return isEvent(value) ? [value] : []
    } catch {
      return []
    }
  })
}

const idOf = (e: LogEvent) => `${e.s}:${e.n}`
const byTime = (a: LogEvent, b: LogEvent) => a.t - b.t || a.s.localeCompare(b.s) || a.n - b.n
const groupOf = (k: string) => k.slice(0, k.indexOf('.'))

function defaultPage(): Page | null {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof navigator === 'undefined') return null
  return { window, document, navigator: navigator as Page['navigator'] }
}

function session(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, '0')).join('')
}

interface Window {
  start: number
  n: number
  dropped: number
  cap: Cap
  of: Scrubbed
}

function frozen<T>(value: T): T {
  if (value && typeof value === 'object') for (const part of Object.values(value)) frozen(part)
  return Object.freeze(value)
}

class EventLog<K extends Kinds> implements Log<K> {
  readonly session = session()
  readonly preset: Preset
  readonly loaded: Promise<void>
  readonly #segments: number
  readonly #life = new Lifetime()
  readonly #version: Scrubbed
  readonly #store: Store
  readonly #kinds: Record<string, Kind<Record<string, unknown>>>
  readonly #groups: Partial<Record<string, Detail>>
  readonly #maxEvents: number
  readonly #maxMs: number
  readonly #console: (line: string) => void
  readonly #windows = new Map<string, Window>()
  readonly #last = new Map<string, string>()
  readonly #held = new Map<string, number>()
  #events: LogEvent[] = []
  #seq = 0
  #quiet: () => boolean = () => true
  #ready = false
  #open = 0
  #lines: string[] = []
  #chars = 0
  readonly #dirty = new Map<number, string>()
  #openDirty = false
  #urgent = false
  #closing = false
  #ringDirty = false
  #writing = false
  #wroteAt = 0
  #aliveAt = 0
  #unkept = false
  #away = false
  #wasAway = false
  #online: EventTarget | null = null
  readonly #shareEveryMs: number
  #share: LogShare | null = null
  readonly #forgetting: { now: Promise<void> | null } = { now: null }

  constructor(options: LogOptions<K>) {
    this.preset = options.preset ?? 'production'
    this.#version = scrub(options.version, 40)
    this.#store = createStore([options.storage ? evenPlace(options.storage) : memoryPlace()])
    this.#maxEvents = options.maxEvents ?? MAX_EVENTS
    this.#maxMs = (options.maxDays ?? MAX_DAYS) * DAY_MS
    this.#console = options.console ?? (line => console.info(line))
    this.#shareEveryMs = options.shareEveryMs ?? SHARE_EVERY_MS
    this.#segments = Math.max(2, Math.ceil((this.#maxEvents * CHARS_PER_EVENT) / SEGMENT_CHARS) + 1)
    const own = options.kinds ?? {}
    const taken = Object.keys(own).filter(k => (EARSHOT_GROUPS as readonly string[]).includes(groupOf(k)))
    if (taken.length) throw new Error(`An app's kinds cannot use Earshot's groups: ${taken.join(', ')}.`)
    const unnamed = Object.keys(own).filter(k => !NAME.test(k) || k.length > MAX_NAME)
    if (unnamed.length)
      throw new Error(`A kind is named group.name, in letters, digits, _ and -, at most ${MAX_NAME} long: ${unnamed.join(', ')}.`)
    this.#kinds = { ...EARSHOT, ...own } as unknown as Record<string, Kind<Record<string, unknown>>>
    if (options.groups?.log === 'off') throw new Error("The log's own group cannot be off: its events say what the log left out.")
    this.#groups = options.groups ?? {}
    this.#add('app.boot', { v: this.#version, preset: this.preset })
    this.loaded = this.preset === 'test' ? this.#boot([], null) : this.#load()
    this.#watch(options.page === undefined ? defaultPage() : options.page)
    this.#life.interval(() => this.#tick(), TICK_MS)
    this.#life.interval(() => this.#counts(), COUNTS_MS)
  }

  add<N extends Name<K>, D extends Fields<K, N>>(k: N, d: D): void {
    this.#add(k, d as Record<string, unknown>)
  }

  capped<N extends Name<K>, D extends Fields<K, N>>(key: string, cap: Cap, k: N, d: D): void {
    if (this.preset !== 'production' || !this.#keeps(k, d as Record<string, unknown>)) return this.#add(k, d as Record<string, unknown>)
    const now = Date.now()
    const window = `${k}\u0000${key}`
    let w = this.#windows.get(window)
    if (w && now - w.start >= w.cap.windowMs) {
      this.#closeWindow(window, w)
      w = undefined
    }
    if (!w) this.#windows.set(window, (w = { start: now, n: 0, dropped: 0, cap, of: scrub(k, MAX_NAME) }))
    if (w.n++ < cap.max) this.#add(k, d as Record<string, unknown>)
    else w.dropped++
  }

  changed<N extends Name<K>, D extends Fields<K, N>>(key: string, k: N, d: D): void {
    const value = JSON.stringify(d)
    if (this.#last.get(`${k}|${key}`) === value) return
    this.#last.set(`${k}|${key}`, value)
    this.#add(k, d as Record<string, unknown>)
  }

  entries(): readonly LogEvent[] {
    this.#trim()
    return this.#events
  }

  bundle<H extends object = {}>(header?: H & Plain<H>): string {
    const head = { ...JSON.parse(JSON.stringify(header ?? {})), k: 'log.report', t: Date.now(), v: this.#version, preset: this.preset }
    return [head, ...this.entries()].map(e => JSON.stringify(e)).join('\n')
  }

  share(transport: LogTransport): Share {
    const said = (state: ShareState, status?: number, error?: unknown) =>
      this.#add('log.share', { state, ...(error === undefined ? {} : failureOf(error)), ...(status === undefined ? {} : { status }) })
    this.#share?.retire()
    const share = new LogShare(
      transport,
      this.#store,
      { entries: () => this.entries(), said, loaded: this.loaded },
      this.#online,
      this.#shareEveryMs,
      this.preset === 'test',
      this.#forgetting,
    )
    this.#share = share
    return share
  }

  setQuiet(quiet: () => boolean): void {
    this.#quiet = quiet
  }

  #keeps(k: string, d: Record<string, unknown>): boolean {
    const spec = this.#kinds[k]
    const group = this.#groups[groupOf(k)] ?? (this.preset === 'production' ? 'summary' : 'detail')
    const detail = spec && (typeof spec.detail === 'function' ? spec.detail(d) : spec.detail)
    return group !== 'off' && !(detail && group !== 'detail')
  }

  end(): void {
    this.#share?.retire()
    this.#closing = true
    this.#tick()
  }

  #add(k: string, d: Record<string, unknown>, at = Date.now()): void {
    const spec = this.#kinds[k]
    if (!spec) throw new Error(`The log has no kind ${k}.`)
    if (k === 'app.background') this.#away = this.#wasAway = true
    if (k === 'app.foreground') this.#away = false
    const group = this.#groups[groupOf(k)] ?? (this.preset === 'production' ? 'summary' : 'detail')
    if (group === 'off') return
    const detail = typeof spec.detail === 'function' ? spec.detail(d) : spec.detail
    if (detail && group !== 'detail') {
      this.#held.set(k, (this.#held.get(k) ?? 0) + 1)
      return
    }
    const own = project(d, spec.fields as Part) as Record<string, unknown>
    const l = typeof spec.level === 'function' ? spec.level(own) : spec.level
    const line = JSON.stringify({ t: at, s: this.session, n: ++this.#seq, k, l, d: own })
    const event = frozen(JSON.parse(line)) as LogEvent
    this.#events.push(event)
    if (this.#events.length > this.#maxEvents) this.#events.splice(0, this.#events.length - this.#maxEvents)
    if (this.preset === 'test') this.#console(`${LOG_TAG} ${line}`)
    else if (this.#ready) this.#append(line)
  }

  #append(line: string): void {
    if (this.#lines.length && this.#chars + line.length + 1 > SEGMENT_CHARS) {
      this.#dirty.set(this.#open, this.#lines.join('\n'))
      this.#open = (this.#open + 1) % this.#segments
      this.#lines = []
      this.#chars = 0
    }
    this.#lines.push(line)
    this.#chars += line.length + 1
    this.#openDirty = true
  }

  async #load(): Promise<void> {
    const keys = Array.from({ length: this.#segments }, (_, i) => `${SEGMENT_KEY}${i}`)
    const [read, alive, ring] = await Promise.all([
      Promise.all(keys.map(key => this.#store.get(key).catch(() => null))),
      this.#store.get(ALIVE_KEY).catch(() => null),
      this.#store.get(RING_KEY).catch(() => null),
    ])
    const was = Number(ring) || 0
    for (let i = this.#segments; i < was; i++) this.#dirty.set(i, '')
    this.#ringDirty = was !== this.#segments
    const cutoff = Date.now() - this.#maxMs
    const texts = read.map((text, i) => {
      if (!text) return text
      const lines = text.split('\n').filter(line => parseLines(line).some(e => e.t >= cutoff))
      const kept = lines.join('\n')
      if (kept !== text) this.#dirty.set(i, kept)
      return kept
    })
    const segments = texts.map(parseLines)
    let open = -1
    let newest = -Infinity
    segments.forEach((events, i) => {
      const last = events.reduce((t, e) => Math.max(t, e.t), -Infinity)
      if (last > newest) [newest, open] = [last, i]
    })
    await this.#boot(segments.flat(), alive)
    if (open >= 0) {
      const text = texts[open] ?? ''
      this.#open = text.length < SEGMENT_CHARS ? open : (open + 1) % this.#segments
      this.#lines = this.#open === open ? text.split('\n').filter(Boolean) : []
      this.#chars = this.#lines.reduce((n, line) => n + line.length + 1, 0)
      this.#dirty.delete(this.#open)
      if (this.#open !== open || text !== read[open]) this.#openDirty = true
    }
    this.#ready = true
    for (const event of this.#events.filter(e => e.s === this.session)) this.#append(JSON.stringify(event))
  }

  async #boot(kept: LogEvent[], alive: string | null): Promise<void> {
    const cutoff = Date.now() - this.#maxMs
    const seen = new Set<string>()
    const earlier = kept
      .filter(e => e.t >= cutoff && !seen.has(idOf(e)) && seen.add(idOf(e)))
      .sort(byTime)
      .slice(-this.#maxEvents)
    this.#events = [...earlier.map(frozen), ...this.#events]
    this.#add('log.kept', { kept: earlier.length, fresh: earlier.length === 0 })
    const last = earlier.at(-1)
    const state = last && earlier.findLast(e => e.s === last.s && LIFECYCLE.includes(e.k))
    if (last && !(state && CLEAN_ENDS.includes(state.k))) {
      const [s, at] = (alive ?? '').split(':')
      const aliveAt = s === last.s ? Number(at) : NaN
      this.#add('app.unclean', { last: scrub(last.k, 40), lastAt: last.t, ...(aliveAt > 0 ? { aliveAt } : {}) })
    }
  }

  #watch(page: Page | null): void {
    if (!page) return
    const life = this.#life
    const { window, document, navigator } = page
    this.#online = window
    const conn = navigator.connection
    const link = () => ({
      ...(conn?.type ? { type: scrub(conn.type, 20) } : {}),
      ...(conn?.effectiveType ? { eff: scrub(conn.effectiveType, 20) } : {}),
    })
    if (navigator.onLine) this.#add('net.online', { ...link(), start: true })
    else this.#add('net.offline', { start: true })
    let beat = Date.now()
    life.interval(() => {
      const now = Date.now()
      const late = now - beat - TICK_MS
      if (late >= STALL_MS && !this.#wasAway && document.visibilityState === 'visible') this.#add('app.stall', { ms: late })
      beat = now
      this.#wasAway = this.#away
    }, TICK_MS)
    life.listen(window, 'pagehide', () => {
      this.#add('app.exit', { why: 'unload' })
      this.#flush(true)
    })
    life.listen(document, 'visibilitychange', () => {
      const hidden = document.visibilityState === 'hidden'
      if (hidden) this.#wasAway = true
      this.#add(hidden ? 'app.background' : 'app.foreground', { via: 'page' })
      if (hidden) this.#soon()
    })
    life.listen(window, 'online', () => this.#add('net.online', link()))
    life.listen(window, 'offline', () => {
      this.#add('net.offline', {})
      this.#soon()
    })
    if (conn) life.listen(conn, 'change', () => this.#add('net.change', link()))
  }

  #closeWindow(key: string, w: Window): void {
    this.#windows.delete(key)
    if (w.dropped) this.#add('log.dropped', { of: w.of, n: w.dropped, windowMs: w.cap.windowMs })
  }

  #counts(): void {
    if (!this.#held.size) return
    const kinds = Object.fromEntries(this.#held)
    this.#held.clear()
    this.#add('log.counts', { windowMs: COUNTS_MS, kinds })
  }

  #trim(): void {
    const cutoff = Date.now() - this.#maxMs
    if (this.#events[0] && this.#events[0].t < cutoff) this.#events = this.#events.filter(e => e.t >= cutoff)
  }

  #tick(): void {
    if (this.#closing) {
      if (!this.#quiet() || this.#life.ended) return
      this.#flush(true)
      return this.#life.end()
    }
    const now = Date.now()
    for (const [key, w] of this.#windows) if (now - w.start >= w.cap.windowMs) this.#closeWindow(key, w)
    if (this.#urgent || now - this.#wroteAt >= WRITE_MS || now - this.#aliveAt >= ALIVE_MS) this.#flush(false)
  }

  #soon(): void {
    this.#urgent = true
    this.#flush(false)
  }

  #flush(force: boolean): void {
    if (this.preset === 'test' || !this.#ready) return
    if (this.#writing) {
      if (force) this.#urgent = true
      return
    }
    if (!force && !this.#quiet()) return
    const now = Date.now()
    const changed = this.#openDirty || this.#dirty.size > 0
    const due = force || this.#urgent || now - this.#wroteAt >= WRITE_MS
    if (!(changed && due) && now - this.#aliveAt < ALIVE_MS) return
    const writes = new Map(changed && due ? this.#dirty : [])
    if (changed && due && this.#openDirty) writes.set(this.#open, this.#lines.join('\n'))
    this.#dirty.clear()
    this.#openDirty = false
    this.#urgent = false
    this.#writing = true
    this.#aliveAt = now
    if (writes.size) this.#wroteAt = now
    const chars = [...writes.values()].reduce((n, text) => n + text.length, 0)
    const all = [...writes].map(([i, text]) => this.#store.set(`${SEGMENT_KEY}${i}`, text))
    all.push(this.#store.set(ALIVE_KEY, `${this.session}:${now}`))
    const ringing = this.#ringDirty && writes.size > 0
    if (ringing) all.push(this.#store.set(RING_KEY, String(this.#segments)))
    void Promise.all(all).then(
      () => {
        this.#writing = false
        if (ringing) this.#ringDirty = false
        if (this.#urgent) this.#flush(false)
        const ms = Date.now() - now
        if (writes.size && ms > SLOW_WRITE_MS) this.#add('log.slow', { ms, kb: Math.round(chars / 1024) })
        if (this.#unkept) {
          this.#unkept = false
          this.#add('log.unkept', { kept: true })
        }
      },
      () => {
        this.#writing = false
        for (const [i, text] of writes) if (i !== this.#open && !this.#dirty.has(i)) this.#dirty.set(i, text)
        if (writes.has(this.#open)) this.#openDirty = true
        if (!this.#unkept) {
          this.#unkept = true
          this.#add('log.unkept', { kept: false })
        }
        if (this.#urgent) this.#flush(false)
      },
    )
  }
}

export function createLog<K extends Kinds = {}>(options: LogOptions<K>): Log<K> {
  return new EventLog(options)
}

export function quietWhen(log: Log, quiet: () => boolean): void {
  if (log instanceof EventLog) log.setQuiet(quiet)
}
