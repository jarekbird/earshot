import { earshotAction, type Action } from './action.js'
import { Lifetime } from './lifetime.js'
import { isOrder, LogShare, SESSION, SHARE_EVERY_MS, sentOrders, type LogTransport, type ShareState, type ShareStatus } from './logShare.js'
import { createStore, evenPlace, memoryPlace, type EvenStorage, type Store } from './store.js'

declare const scrubbed: unique symbol
export type Scrubbed = string & { readonly [scrubbed]: true }

export type Level = 'info' | 'warn' | 'error'
export type Preset = 'test' | 'development' | 'production'
export type Detail = 'detail' | 'summary' | 'off'

type Leaf = 'number' | 'boolean' | 'text' | readonly string[] | { readonly each: Leaf } | Schema
type Schema = { readonly [field: string]: Leaf }
type Value<L> = L extends 'number'
  ? number
  : L extends 'boolean'
    ? boolean
    : L extends 'text'
      ? Scrubbed
      : L extends readonly (infer W extends string)[]
        ? Words<W>
        : L extends { readonly each: infer E }
          ? readonly Value<E>[]
          : L extends Schema
            ? FieldsFrom<L>
            : never
type Words<W extends string> = string extends W ? never : {} extends Record<W, 1> ? never : W
type Flat<T> = { [K in keyof T]: T[K] } & {}
type Named<K> = K extends `${infer N}?` ? N : never
type FieldsFrom<S> = Flat<
  { -readonly [K in keyof S as K extends `${string}?` ? never : K]: Value<S[K]> } & {
    -readonly [K in keyof S as Named<K>]?: Value<S[K]>
  }
>

declare const declared: unique symbol
export interface Kind<S extends Schema> {
  readonly level: Level | ((d: FieldsFrom<S>) => Level)
  readonly detail?: boolean | ((d: FieldsFrom<S>) => boolean)
  readonly fields: S
  readonly [declared]: true
}

const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,31}\??$/
const WORD = /^[A-Za-z0-9_.-]{1,40}$/
const MAX_DEPTH = 3

const isEach = (leaf: object): leaf is { each: Leaf } => Object.keys(leaf).length === 1 && 'each' in leaf

function checkLeaf(leaf: unknown, depth: number): void {
  if (leaf === 'number' || leaf === 'boolean' || leaf === 'text') return
  if (Array.isArray(leaf)) {
    if (!leaf.length || !leaf.every(word => typeof word === 'string' && WORD.test(word)))
      throw new Error('A list of words holds plain words: letters, digits, _, . and -.')
    return
  }
  if (!leaf || typeof leaf !== 'object') throw new Error('A field is number, boolean, text, a list of words, { each } or fields.')
  if (depth >= MAX_DEPTH) throw new Error(`Fields nest ${MAX_DEPTH} deep at most.`)
  if (isEach(leaf)) return checkLeaf(leaf.each, depth + 1)
  checkSchema(leaf, depth + 1)
}

function checkSchema(schema: object, depth: number): void {
  for (const [field, leaf] of Object.entries(schema)) {
    if (!FIELD.test(field) || field.replace('?', '') === 'each') throw new Error(`Not a field name: ${field}.`)
    checkLeaf(leaf, depth)
  }
}

export function kind<const S extends Schema>(spec: {
  level: Level | ((d: FieldsFrom<S>) => Level)
  detail?: boolean | ((d: FieldsFrom<S>) => boolean)
  fields: S
}): Kind<S> {
  checkSchema(spec.fields, 0)
  return Object.freeze({ ...spec, fields: frozen(JSON.parse(JSON.stringify(spec.fields))) }) as unknown as Kind<S>
}

type Kinds = Record<string, { readonly fields: Schema; readonly [declared]: true }>
interface AnyKind {
  readonly level: Level | ((d: Record<string, unknown>) => Level)
  readonly detail?: boolean | ((d: Record<string, unknown>) => boolean)
  readonly fields: Schema
}
type FieldsOf<K> = K extends Kind<infer S> ? FieldsFrom<S> : never

function whole(value: unknown, leaf: Leaf): boolean {
  if (typeof leaf === 'string' || Array.isArray(leaf)) return true
  if (isEach(leaf as object)) return Array.isArray(value) && value.every(item => whole(item, (leaf as { each: Leaf }).each))
  if (!value || typeof value !== 'object') return false
  return Object.entries(leaf as Schema).every(([field, part]) => {
    const name = field.replace('?', '')
    const given = Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined
    return given === undefined ? field.endsWith('?') : whole(given, part)
  })
}

const LEVELS: readonly string[] = ['info', 'warn', 'error'] satisfies Level[]

function levelOf(spec: { level: Level | ((d: Record<string, unknown>) => Level) }, d: Record<string, unknown>): Level {
  const l: unknown = typeof spec.level === 'function' ? spec.level(d) : spec.level
  return typeof l === 'string' && LEVELS.includes(l) ? (l as Level) : 'warn'
}

function project(value: unknown, leaf: Leaf): unknown {
  if (leaf === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  if (leaf === 'boolean') return typeof value === 'boolean' ? value : undefined
  if (leaf === 'text') return typeof value === 'string' ? scrub(value, 120) : undefined
  if (Array.isArray(leaf)) return typeof value === 'string' && leaf.includes(value) ? value : undefined
  if (!value || typeof value !== 'object') return undefined
  if (isEach(leaf as object)) {
    if (!Array.isArray(value)) return undefined
    return Array.from(value as unknown[], item => project(item, (leaf as { each: Leaf }).each)).filter(item => item !== undefined)
  }
  if (Array.isArray(value)) return undefined
  const out: Record<string, unknown> = {}
  for (const [field, part] of Object.entries(leaf as Schema)) {
    const name = field.replace('?', '')
    const kept = Object.hasOwn(value, name) ? project((value as Record<string, unknown>)[name], part) : undefined
    if (kept !== undefined) out[name] = kept
  }
  return out
}

export interface Failure {
  err: Scrubbed
  msg?: Scrubbed
}

export const failureFields = { 'err?': 'text', 'msg?': 'text' } as const

const LONG_RUN = /[A-Za-z0-9_\-+/=]{16,}/g

export function scrub(text: string, max = 60): Scrubbed {
  return text
    .replace(LONG_RUN, '…')
    .replace(/[^\w .,:;()'/…-]/g, '')
    .replace(/…(\s*…)+/g, '…')
    .slice(0, max) as Scrubbed
}

const readOf = (get: () => unknown): unknown => {
  try {
    return get()
  } catch {
    return undefined
  }
}

export function errorFields(error: unknown): Failure {
  if (!readOf(() => error instanceof Error)) return { err: 'unknown' as Scrubbed }
  const name = readOf(() => (error as Error).name)
  const message = readOf(() => (error as Error).message)
  const err = typeof name === 'string' ? scrub(name, 30) : ('unknown' as Scrubbed)
  if (typeof message !== 'string') return { err }
  const msg = scrub(
    message
      .replace(/\b[a-z][\w+.-]*:\/\/\S*/gi, '…')
      .replace(/(["'`])[\s\S]*\1/g, '…')
      .replace(/["'`][\s\S]*/, '…'),
    120,
  ).trim() as Scrubbed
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
  'other',
] as const
type ErrorName = (typeof NAMES)[number]
const ERR = { 'err?': NAMES, 'status?': 'number' } as const

export function failureOf(error: unknown): { err: ErrorName; status?: number } {
  let name: unknown = ''
  let status: unknown
  try {
    name = error instanceof Error ? error.name : ''
    status = (error as { status?: unknown } | null)?.status
  } catch {}
  const err: ErrorName =
    typeof name === 'string' && name !== 'other' && (NAMES as readonly string[]).includes(name) ? (name as ErrorName) : 'other'
  return typeof status === 'number' && Number.isInteger(status) ? { err, status } : { err }
}

const V8_FRAME = /^\s+at\s+(?:[^()]*\()?([^()\s]+):(\d+):(\d+)\)?$/
const AT_FRAME = /^[^\s@]*@(\S+):(\d+):(\d+)$/
const SCRIPT = /^[\w.-]+\.(?:[cm]?js|jsx|tsx?|html?)$/
const MOVES: readonly string[] = ['back', 'home', 'earshot.up', 'earshot.down', 'earshot.choose']
const OWN_ACTIONS: readonly string[] = [...MOVES, 'earshot.share']
const ERRORS_CAP: Cap = { max: 10, windowMs: 60_000 }

function placeOf(file: unknown, line: unknown, column: unknown): Scrubbed | undefined {
  if (typeof file !== 'string' || !Number.isInteger(line) || !Number.isInteger(column)) return undefined
  const name = file.split(/[?#]/)[0].split('/').pop() ?? ''
  return SCRIPT.test(name) ? scrub(`${name}:${line as number}:${column as number}`, 80) : undefined
}

function framesOf(error: unknown): string[] {
  const stack = readOf(() => (error as { stack?: unknown } | null)?.stack)
  if (typeof stack !== 'string') return []
  const said = [readOf(() => (error as Error).name), readOf(() => (error as Error).message)]
  const head = said.filter(part => typeof part === 'string' && part).join(': ')
  if (head && (stack === head || stack.startsWith(`${head}\n`))) return stack.slice(head.length).split('\n')
  return /\n\s+at\s/.test(`\n${stack}`) ? [] : stack.split('\n')
}

function thrownAt(event: unknown, error: unknown): Scrubbed | undefined {
  const at = readOf(() => {
    const { filename, lineno, colno } = event as { filename?: unknown; lineno?: unknown; colno?: unknown }
    return placeOf(filename, lineno, colno)
  })
  if (at) return at as Scrubbed
  for (const line of framesOf(error)) {
    const found = V8_FRAME.exec(line) ?? AT_FRAME.exec(line)
    const place = found && placeOf(found[1], Number(found[2]), Number(found[3]))
    if (place) return place
  }
  return undefined
}

const OPS = ['create', 'rebuild', 'update', 'picture'] as const
const ACTED = ['tap', 'double', 'up', 'down', 'hold', 'release', 'menu'] as const
const GOT = ['true', 'false', 'null', 'undefined', 'number', 'string', 'object', 'threw', 'other'] as const
const STATES = ['on', 'off', 'failing', 'refused'] as const satisfies readonly ShareState[]
const SLOW_MS = 1_000

type Lifecycle = 'app.boot' | 'app.foreground' | 'app.background' | 'app.exit'

const EARSHOT = {
  'app.boot': kind({ level: 'info', fields: { v: 'text', preset: ['test', 'development', 'production'] } }),
  'app.foreground': kind({ level: 'info', fields: { via: ['glasses', 'page'] } }),
  'app.background': kind({ level: 'info', fields: { via: ['glasses', 'page'] } }),
  'app.exit': kind({
    level: d => (d.why === 'abnormal' ? 'warn' : 'info'),
    fields: { why: ['unload', 'leave', 'abnormal', 'system', 'glasses'] },
  }),
  'app.stall': kind({ level: 'warn', fields: { ms: 'number' } }),
  'app.unclean': kind({ level: 'warn', fields: { 'aliveMinutesAgo?': 'number' } }),
  'app.action': kind({
    level: d => (d.outcome === 'failed' ? 'error' : d.outcome === 'done' ? 'info' : 'warn'),
    detail: d => d.outcome === 'done' && MOVES.includes(d.id ?? ''),
    fields: {
      'id?': 'text',
      via: ['touch', 'voice'],
      risk: ['safe', 'confirm', 'voice'],
      asked: 'boolean',
      outcome: ['done', 'failed', 'blocked', 'gone', 'unknown', 'changed', 'left', 'cancelled'],
      ms: 'number',
      ...ERR,
    },
  }),
  'app.error': kind({ level: 'error', fields: { from: ['thrown', 'refused'], ...ERR, 'at?': 'text' } }),
  'net.online': kind({ level: 'info', fields: { 'type?': 'text', 'eff?': 'text', 'start?': 'boolean' } }),
  'net.offline': kind({ level: 'warn', fields: { 'start?': 'boolean' } }),
  'net.change': kind({ level: 'info', fields: { 'type?': 'text', 'eff?': 'text' } }),
  'glasses.input': kind({ level: 'info', detail: true, fields: { kind: ACTED, 'item?': 'number' } }),
  'glasses.unread': kind({ level: 'warn', fields: { src: ['menu', 'sys', 'text', 'list', 'other'] } }),
  'glasses.burst': kind({ level: 'warn', fields: { n: 'number', spanMs: 'number', 'quietMs?': 'number' } }),
  'glasses.draw': kind({
    level: d => (!d.ok || d.ms > SLOW_MS ? 'warn' : 'info'),
    detail: d => d.ok && d.ms <= SLOW_MS && (d.op === 'update' || d.op === 'picture'),
    fields: {
      op: OPS,
      boxes: 'number',
      ms: 'number',
      ok: 'boolean',
      got: GOT,
      'code?': 'number',
      'changed?': { first: 'boolean', boxes: 'number', menu: 'boolean', pictures: 'boolean' },
      'depth?': 'number',
    },
  }),
  'glasses.retry': kind({ level: 'warn', fields: { failures: 'number', inMs: 'number' } }),
  'glasses.hang': kind({ level: 'error', fields: { op: OPS, ms: 'number', 'depth?': 'number' } }),
  'glasses.behind': kind({ level: 'warn', fields: { skipped: 'number', ms: 'number', 'depth?': 'number' } }),
  'glasses.slow': kind({
    level: 'warn',
    fields: { input: ACTED, ms: 'number', askMs: 'number', waitMs: 'number', drawMs: 'number', 'depth?': 'number' },
  }),
  'glasses.draws': kind({
    level: 'info',
    fields: { n: 'number', failed: 'number', avgMs: 'number', slowestMs: 'number', windowMs: 'number' },
  }),
  'voice.hold': kind({
    level: d => (d.outcome === 'noMic' ? 'warn' : 'info'),
    fields: { outcome: ['recorded', 'short', 'silent', 'noMic', 'noVoice', 'left', 'calledOff'], 'seconds?': 'number' },
  }),
  'voice.stt': kind({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { outcome: ['heard', 'empty', 'failed'], seconds: 'number', ms: 'number', ...ERR },
  }),
  'voice.nav': kind({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { outcome: ['answered', 'failed'], options: 'number', ms: 'number', ...ERR },
  }),
  'voice.verdict': kind({ level: 'info', fields: { kind: ['sure', 'unsure', 'handled', 'none', 'notMine'], agent: 'number' } }),
  'voice.slow': kind({ level: 'warn', fields: { ms: 'number' } }),
  'voice.failed': kind({ level: 'warn', fields: ERR }),
  'log.kept': kind({ level: 'info', fields: { kept: 'number', fresh: 'boolean' } }),
  'log.dropped': kind({ level: 'info', fields: { of: 'text', n: 'number', windowMs: 'number' } }),
  'log.counts': kind({ level: 'info', fields: { windowMs: 'number', kinds: { each: { of: 'text', n: 'number' } } } }),
  'log.large': kind({ level: 'warn', fields: { of: 'text', chars: 'number' } }),
  'log.unfit': kind({ level: 'warn', fields: { of: 'text' } }),
  'log.unkept': kind({ level: d => (d.kept ? 'info' : 'warn'), fields: { kept: 'boolean' } }),
  'log.slow': kind({ level: 'warn', fields: { ms: 'number', kb: 'number' } }),
  'log.share': kind({
    level: d => (d.state === 'failing' || d.state === 'refused' ? 'warn' : 'info'),
    fields: { state: STATES, ...ERR },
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

interface Page {
  window: EventTarget
  document: EventTarget & { visibilityState: string }
  navigator: { onLine: boolean; connection?: EventTarget & { type?: string; effectiveType?: string } }
}

export interface ShareWords {
  none: string
}

const SHARE_LABELS = { share: 'Share logs', stop: 'Stop sharing logs' }
const SHARE_HINT = "Turns sending this app's log to its developer on or off"

const SHARE_WORDS: ShareWords = {
  none: 'This app shares no logs',
}

export interface LogOptions<K extends Kinds> {
  version: string
  storage: EvenStorage | null
  preset?: Preset
  kinds?: K & Own<K>
  groups?: Partial<Record<string, Detail>>
  maxEvents?: number
  maxDays?: number
  actions?: readonly string[]
  share?: LogTransport
}

type Fields<K, N extends Name<K>> = FieldsOf<All<K>[N]>

export interface Log<K extends Kinds = {}> {
  add<N extends Name<K>>(k: N, d: Fields<K, N>): void
  capped<N extends Name<K>>(key: string, cap: Cap, k: N, d: Fields<K, N>): void
  changed<N extends Name<K>>(key: string, k: N, d: Fields<K, N>): void
  entries(): readonly LogEvent[]
  bundle(): Promise<string>
  sharing(on: boolean): Promise<void>
  readonly shareStatus: ShareStatus
  onShareChange(listen: () => void): () => void
  shareAction(words?: Partial<ShareWords>): Action
  end(): void
}

const NAME = /^[a-z][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)+$/
const MAX_NAME = 64

export const LOG_TAG = '[earshot log]'
export const SEGMENT_CHARS = 64_000
const MAX_EVENT_CHARS = 4_000
const MAX_CHANGED = 1_000
const QUIET_CHECK_MS = 100
const WRITES_AT_ONCE = 2
const CLOSING_TRIES = 2
const EARLY_MAX = 1_000
const LAUNCH_GAP = 2 ** 32
const MAX_RING = 10_000

const ringSize = (ring: unknown): number | null =>
  typeof ring === 'string' && /^[1-9]\d{0,4}$/.test(ring) && Number(ring) <= MAX_RING ? Number(ring) : null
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
const SHARE_KEY = 'earshot.log.share'
const CHOICE_KEY = 'earshot.log.sharing'

async function inTurn<T>(reads: (() => Promise<T>)[]): Promise<T[]> {
  const read: T[] = []
  for (const next of reads) read.push(await next())
  return read
}

function quietPlace(
  place: ReturnType<typeof evenPlace>,
  quiet: () => Promise<void>,
  using: { calls: number; settled: () => void; writing: (key: string) => void },
): ReturnType<typeof evenPlace> {
  const counted = async <T>(call: () => Promise<T>): Promise<T> => {
    using.calls++
    try {
      return await call()
    } finally {
      using.calls--
      using.settled()
    }
  }
  return {
    lasts: place.lasts,
    read: key => counted(async () => (await quiet(), place.read(key))),
    write: (key, text) =>
      counted(async () => {
        await quiet()
        const writing = place.write(key, text)
        using.writing(key)
        return writing
      }),
  }
}

const users = new WeakMap<object, { ended: () => boolean; done: Promise<void> }>()
const LIFECYCLE: readonly string[] = ['app.boot', 'app.foreground', 'app.background', 'app.exit'] satisfies Lifecycle[]
const CLEAN_ENDS: readonly string[] = ['app.background', 'app.exit']

const most = (values: Iterable<number>, from: number): number => {
  let top = from
  for (const value of values) if (value > top) top = value
  return top
}

interface Stored {
  top: number
  newest?: LogEvent
  lifecycle: Map<string, { n: number; clean: boolean }>
}

const orderOf = (e: LogEvent): number => {
  const g = (e as { g?: unknown }).g
  return isOrder(g) ? g : 0
}

const isEvent = (value: unknown): value is LogEvent => {
  const e = value as Partial<LogEvent> | null
  return (
    typeof e === 'object' &&
    e !== null &&
    Number.isFinite(e.t) &&
    typeof e.s === 'string' &&
    SESSION.test(e.s) &&
    Number.isInteger(e.n) &&
    (e.n as number) >= 1 &&
    typeof e.k === 'string' &&
    (e.l === 'info' || e.l === 'warn' || e.l === 'error') &&
    typeof e.d === 'object' &&
    e.d !== null &&
    !Array.isArray(e.d)
  )
}

function parseLines(text: string | null | undefined): LogEvent[] {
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
  return [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('')
}

interface Prepared {
  k: string
  spec: AnyKind
  own: Record<string, unknown>
  group: Detail
  kept: boolean
  unfit: boolean
}

interface Window {
  start: number
  n: number
  dropped: number
  cap: Cap
  of: string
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
  readonly #kinds: Record<string, AnyKind>
  readonly #actions: ReadonlySet<string>
  readonly #groups: Partial<Record<string, Detail>>
  readonly #maxEvents: number
  readonly #maxMs: number
  readonly #console: (line: string) => void
  readonly #windows = new Map<string, Window>()
  readonly #last = new Map<string, string>()
  readonly #held = new Map<string, number>()
  #events: LogEvent[] = []
  #seq = 0
  readonly #quiets = new Set<() => boolean>()
  #ready = false
  #open = 0
  #lines: string[] = []
  #chars = 0
  readonly #dirty = new Map<number, string>()
  #openDirty = false
  #urgent = false
  #closing = false
  #closingRefused = 0
  #g = 0
  #first = 1
  #numbered = false
  #closed = false
  readonly #orders = new WeakMap<LogEvent, number>()
  #ringDirty = false
  #ages: number[] = []
  #recorded: number | null = null
  #writing = false
  #wroteAt = 0
  #aliveAt = 0
  #unkept = false
  #away = false
  #wasAway = false
  #online: EventTarget | null = null
  #share: LogShare | null = null
  #forcing = false
  #ringUnknown = false
  #over = false
  #closingRetried = false
  #awaiting = new Set<string>()
  readonly #early: LogEvent[] = []
  #leaving = false
  #latest = () => true
  #inUse = 2
  readonly #using = { calls: 0, settled: () => this.#idle(), writing: (key: string) => this.#reached(key) }
  #finished = () => {}
  #after: Promise<void> = Promise.resolve()
  readonly #waking = new Set<() => void>()
  #more = false

  constructor(options: LogOptions<K>) {
    this.preset = options.preset ?? 'production'
    this.#version = scrub(options.version, 40)
    this.#store = createStore([
      options.storage
        ? quietPlace(evenPlace(options.storage), () => this.#after.then(() => this.#whenQuiet()), this.#using)
        : memoryPlace(),
    ])
    this.#maxEvents = options.maxEvents ?? MAX_EVENTS
    if (!Number.isSafeInteger(this.#maxEvents) || this.#maxEvents < 1)
      throw new RangeError('maxEvents is a whole number of events, 1 or more.')
    const days = options.maxDays ?? MAX_DAYS
    if (!Number.isFinite(days) || days <= 0) throw new RangeError('maxDays is a number of days above 0.')
    this.#maxMs = days * DAY_MS
    this.#console = line => console.info(line)
    this.#segments = Math.max(2, Math.ceil((this.#maxEvents * CHARS_PER_EVENT) / SEGMENT_CHARS) + 1)
    if (this.#segments > MAX_RING) throw new RangeError(`maxEvents is too many to keep: its ring would need over ${MAX_RING} slots.`)
    const own = options.kinds ?? {}
    const taken = Object.keys(own).filter(k => (EARSHOT_GROUPS as readonly string[]).includes(groupOf(k)))
    if (taken.length) throw new Error(`An app's kinds cannot use Earshot's groups: ${taken.join(', ')}.`)
    const unnamed = Object.keys(own).filter(k => !NAME.test(k) || k.length > MAX_NAME)
    if (unnamed.length)
      throw new Error(`A kind is named group.name, in letters, digits, _ and -, at most ${MAX_NAME} long: ${unnamed.join(', ')}.`)
    this.#kinds = { ...EARSHOT, ...own } as unknown as Record<string, AnyKind>
    const names = Object.keys(this.#kinds)
    const unworded = (options.actions ?? []).filter(id => typeof id !== 'string' || !WORD.test(id))
    if (unworded.length) throw new Error(`An action's name in actions is up to 40 letters, digits, _ . or -: ${unworded.join(', ')}.`)
    this.#actions = new Set(options.actions ?? [])
    this.#kinds['app.action'] = {
      ...this.#kinds['app.action'],
      fields: { ...this.#kinds['app.action'].fields, 'id?': [...new Set([...OWN_ACTIONS, ...(options.actions ?? [])])] },
    }
    this.#kinds['log.counts'] = {
      ...this.#kinds['log.counts'],
      fields: { windowMs: 'number', kinds: { each: { of: names, n: 'number' } } },
    }
    for (const k of ['log.dropped', 'log.large', 'log.unfit'])
      this.#kinds[k] = { ...this.#kinds[k], fields: { ...this.#kinds[k].fields, of: names } }
    if (options.groups?.log === 'off') throw new Error("The log's own group cannot be off: its events say what the log left out.")
    this.#groups = options.groups ?? {}
    if (options.storage && this.preset !== 'test') this.#follow(options.storage)
    this.#numbered = this.preset === 'test'
    this.#add('app.boot', { v: this.#version, preset: this.preset })
    this.loaded = this.preset === 'test' ? this.#boot([], null) : this.#load()
    this.#watch(defaultPage())
    if (this.preset !== 'test') this.#share = this.#sharer(options.share ?? null)
    this.#life.interval(() => this.#tick(), TICK_MS)
    this.#life.interval(() => this.#counts(), COUNTS_MS)
  }

  add<N extends Name<K>>(k: N, d: Fields<K, N>): void {
    this.#add(k, d as Record<string, unknown>)
  }

  capped<N extends Name<K>>(key: string, cap: Cap, k: N, d: Fields<K, N>): void {
    this.#cap(key, cap, k, d as Record<string, unknown>)
  }

  #cap(key: string, cap: Cap, k: string, d: Record<string, unknown>): void {
    const ready = this.#prepare(k, d)
    if (this.preset !== 'production' || !ready.kept) return this.#commit(ready)
    const now = Date.now()
    const window = `${k}\u0000${key}`
    let w = this.#windows.get(window)
    if (w && now - w.start >= w.cap.windowMs) {
      this.#closeWindow(window, w)
      w = undefined
    }
    if (!w) this.#windows.set(window, (w = { start: now, n: 0, dropped: 0, cap, of: k }))
    if (w.n++ < cap.max) this.#commit(ready)
    else w.dropped++
  }

  changed<N extends Name<K>>(key: string, k: N, d: Fields<K, N>): void {
    const ready = this.#prepare(k, d as Record<string, unknown>)
    const value = JSON.stringify(ready.own)
    const at = `${k}|${key}`
    if (this.#last.get(at) === value) return
    if (ready.kept && !ready.unfit && value.length <= MAX_EVENT_CHARS) {
      this.#last.delete(at)
      this.#last.set(at, value)
      if (this.#last.size > MAX_CHANGED) this.#last.delete(this.#last.keys().next().value!)
    }
    this.#commit(ready)
  }

  entries(): readonly LogEvent[] {
    this.#trim()
    return Object.freeze([...this.#events])
  }

  async bundle(): Promise<string> {
    await this.loaded
    const head = { k: 'log.report', t: Date.now(), v: this.#version, preset: this.preset }
    return [head, ...this.entries()].map(e => JSON.stringify(e)).join('\n')
  }

  sharing(on: boolean): Promise<void> {
    return this.#share?.sharing(on) ?? Promise.resolve()
  }

  get shareStatus(): ShareStatus {
    return this.#share?.status ?? { on: false, sentAt: null, problem: null }
  }

  onShareChange(listen: () => void): () => void {
    return this.#share?.onChange(listen) ?? (() => {})
  }

  names(id: string): boolean {
    return this.#actions.has(id)
  }

  shareAction(words: Partial<ShareWords> = {}): Action {
    const said = { ...SHARE_WORDS, ...words }
    const label = () => (this.shareStatus.on ? SHARE_LABELS.stop : SHARE_LABELS.share)
    return earshotAction(
      {
        id: 'earshot.share',
        say: label(),
        hint: SHARE_HINT,
        risk: 'confirm',
        blocked: () => (this.#share?.shares ? null : said.none),
        run: () => this.sharing(!this.shareStatus.on),
      },
      label,
    )
  }

  #follow(storage: object): void {
    const before = users.get(storage)
    if (before?.ended()) this.#after = before.done
    const entry = { ended: () => this.#closed, done: Promise.resolve() }
    entry.done = new Promise<void>(finish => {
      this.#finished = () => {
        this.#over = true
        if (users.get(storage) === entry) users.delete(storage)
        finish()
      }
    })
    users.set(storage, entry)
    this.#latest = () => users.get(storage) === entry
    this.#life.own(() => this.#idle())
  }

  #wrap(): number {
    if (this.#ringUnknown) return this.#inUse
    return this.#ringDirty ? Math.min(this.#segments, this.#recorded ?? 2) : this.#segments
  }

  #oldest(leaving?: number): number {
    const slots = Array.from({ length: this.#wrap() }, (_, i) => i).filter(i => i !== leaving)
    const age = (i: number) => this.#ages[i] ?? -Infinity
    return slots.length ? slots.reduce((a, b) => (age(b) < age(a) ? b : a)) : 0
  }

  #ringFrom(ring: string | null | undefined): void {
    const was = ringSize(ring)
    for (let i = this.#segments; i < (was ?? 0); i++) this.#dirty.set(i, '')
    this.#recorded = was
    this.#ringDirty = was !== null ? was !== this.#segments : ring === null
    this.#ringUnknown = ring === undefined
  }

  #idle(): void {
    const unwritten = this.#unwritten()
    if (this.#closed && this.#ready && !this.#writing && this.#using.calls === 0 && !this.#share?.busy && (this.#life.ended || !unwritten))
      this.#finished()
  }

  #unwritten(): boolean {
    return this.#openDirty || this.#dirty.size > 0 || this.#ringDirty
  }

  #quiet(): boolean {
    return [...this.#quiets].every(quiet => quiet())
  }

  #sharer(transport: LogTransport | null): LogShare {
    const said = (state: ShareState, status?: number, error?: unknown) =>
      this.#add('log.share', { state, ...(error === undefined ? {} : failureOf(error)), ...(status === undefined ? {} : { status }) })
    return new LogShare(
      transport,
      this.#store,
      {
        entries: () => this.entries(),
        said,
        loaded: () => this.loaded,
        order: (event: LogEvent) => this.#orders.get(event) ?? 0,
        session: this.session,
        seq: () => this.#seq,
        first: () => this.#first,
        idle: () => {
          if (this.#closing && !this.#life.ended) this.#tick()
          else if (this.#forcing && !this.#share?.saving) this.#flush(true)
          this.#idle()
        },
      },
      this.#online,
      SHARE_EVERY_MS,
    )
  }

  #whenQuiet(): Promise<void> {
    return new Promise(done => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const check = () => {
        clearTimeout(timer)
        if (!(this.#forcing || this.#quiet() || this.#life.ended)) return void (timer = setTimeout(check, QUIET_CHECK_MS))
        this.#waking.delete(check)
        done()
      }
      this.#waking.add(check)
      check()
    })
  }

  #rouse(): void {
    for (const check of [...this.#waking]) check()
  }

  wake(): void {
    this.#rouse()
    if (this.#closing) this.#tick()
    else this.#flush(false)
  }

  whenEnded(then: () => void): void {
    this.#life.own(then)
  }

  quietWhen(quiet: () => boolean): void {
    this.#quiets.add(quiet)
  }

  end(): void {
    this.#closed = true
    this.#closing = true
    this.#share?.end()
    queueMicrotask(() => {
      this.#tick()
      this.#idle()
    })
  }

  #prepare(k: string, d: Record<string, unknown>): Prepared {
    const spec = Object.hasOwn(this.#kinds, k) ? this.#kinds[k] : undefined
    if (!spec) throw new Error(`The log has no kind ${k}.`)
    const group =
      (Object.hasOwn(this.#groups, groupOf(k)) ? this.#groups[groupOf(k)] : undefined) ??
      (this.preset === 'production' ? 'summary' : 'detail')
    const own = frozen(project(d, spec.fields) as Record<string, unknown>)
    if (!whole(own, spec.fields)) return { k, spec, own, group, kept: false, unfit: true }
    const detail = typeof spec.detail === 'function' ? spec.detail(own) : spec.detail
    return { k, spec, own, group, kept: group !== 'off' && !(detail && group !== 'detail'), unfit: false }
  }

  #add(k: string, d: Record<string, unknown>, at = Date.now()): void {
    this.#commit(this.#prepare(k, d), at)
  }

  #commit({ k, spec, own, group, kept, unfit }: Prepared, at = Date.now()): void {
    if (this.#closed && !(this.#leaving && k === 'app.exit' && !this.#over && this.#latest())) return
    if (k === 'app.foreground') this.#away = false
    if (k === 'app.background') {
      this.#away = this.#wasAway = true
      queueMicrotask(() => this.#soon())
    }
    if (unfit) return this.#add('log.unfit', { of: k })
    if (group === 'off') return
    if (!kept) {
      this.#held.set(k, (this.#held.get(k) ?? 0) + 1)
      return
    }
    const l = levelOf(spec, own)
    const fields = JSON.stringify(own)
    if (fields.length > MAX_EVENT_CHARS) return this.#add('log.large', { of: k, chars: fields.length })
    const line = JSON.stringify({ t: at, s: this.session, n: ++this.#seq, k, l, d: own })
    const event = frozen(JSON.parse(line)) as LogEvent
    if (this.#numbered) this.#orders.set(event, ++this.#g)
    this.#events.push(event)
    if (this.#events.length > this.#maxEvents) this.#events.splice(0, this.#events.length - this.#maxEvents)
    if (this.preset === 'test') this.#console(`${LOG_TAG} ${line}`)
    else if (this.#ready) this.#append(this.#stored(event))
    else if (this.#early.push(event) > Math.max(EARLY_MAX, this.#maxEvents)) this.#early.shift()
  }

  #stored(event: LogEvent): string {
    return JSON.stringify({ ...event, g: this.#orders.get(event) ?? 0 })
  }

  #append(line: string): void {
    if (this.#lines.length && this.#chars + line.length + 1 > SEGMENT_CHARS) {
      this.#dirty.set(this.#open, this.#lines.join('\n'))
      this.#ages[this.#open] = this.#g
      this.#open = this.#oldest(this.#open)
      this.#lines = []
      this.#chars = 0
    }
    this.#lines.push(line)
    this.#chars += line.length + 1
    this.#openDirty = true
  }

  async #load(): Promise<void> {
    const keys = Array.from({ length: this.#segments }, (_, i) => `${SEGMENT_KEY}${i}`)
    const [read, alive, ring, shared, choice] = await Promise.all([
      inTurn(keys.map(key => () => this.#store.get(key).catch(() => undefined))),
      this.#store.get(ALIVE_KEY).catch(() => null),
      this.#store.get(RING_KEY).catch(() => undefined),
      this.#store.get(SHARE_KEY).catch(() => undefined),
      this.#store.get(CHOICE_KEY).catch(() => undefined),
    ])
    const sized = ringSize(ring) !== null
    const was = ringSize(ring) ?? 0
    this.#ringFrom(ring)
    const valid = (e: LogEvent) => {
      const spec = Object.hasOwn(this.#kinds, e.k) ? this.#kinds[e.k] : undefined
      return !!spec && whole(project(e.d, spec.fields) as Record<string, unknown>, spec.fields)
    }
    const stored: Stored = { top: 0, lifecycle: new Map() }
    const named = (alive ?? '').split(':')[0] ?? ''
    const only = SESSION.test(named) && named !== this.session ? named : undefined
    const take = (text: string | null | undefined) => {
      for (const e of parseLines(text)) {
        stored.top = Math.max(stored.top, orderOf(e))
        if (!valid(e)) continue
        const newest = stored.newest
        if (e.s !== this.session && (!newest || (orderOf(e) - orderOf(newest) || e.t - newest.t) > 0)) stored.newest = e
        const last = stored.lifecycle.get(e.s)
        if (LIFECYCLE.includes(e.k) && (!only || e.s === only) && (!last || e.n > last.n))
          stored.lifecycle.set(e.s, { n: e.n, clean: CLEAN_ENDS.includes(e.k) })
      }
    }
    for (const text of read) take(text)
    for (let i = this.#segments; i < was; i++) take(await this.#store.get(`${SEGMENT_KEY}${i}`).catch(() => undefined))
    const cutoff = Date.now() - this.#maxMs
    const texts = read.map((text, i) => {
      if (!text) return text
      const lines = parseLines(text).flatMap(e => {
        const spec = Object.hasOwn(this.#kinds, e.k) ? this.#kinds[e.k] : undefined
        if (!spec || e.t < cutoff) return []
        const d = project(e.d, spec.fields) as Record<string, unknown>
        if (!whole(d, spec.fields)) return []
        try {
          const l = levelOf(spec, frozen(d))
          const g = orderOf(e)
          return [JSON.stringify({ t: e.t, s: e.s, n: e.n, k: e.k, l, d, g })]
        } catch {
          return []
        }
      })
      const kept = lines.join('\n')
      if (kept !== text) this.#dirty.set(i, kept)
      return kept
    })
    const segments = texts.map(parseLines)
    const aliveG = Number((alive ?? '').split(':')[2])
    this.#g =
      most(segments.flat().map(orderOf), most(sentOrders(shared ?? null), Math.max(stored.top, isOrder(aliveG) ? aliveG : 0))) + LAUNCH_GAP
    this.#first = this.#g + 1
    const unseen = ring === undefined || (ring !== null && !sized) || was > this.#segments || read.includes(undefined)
    const earlier = unseen || read.some(text => parseLines(text).some(e => e.s !== this.session))
    this.#share?.chose(choice)
    if (shared !== undefined)
      this.#share?.boot(shared, unseen ? null : new Set(read.flatMap(text => parseLines(text).map(e => e.s))), earlier)
    const used = read.reduce((last, text, i) => (text ? i + 1 : last), 0)
    this.#inUse = Math.min(this.#segments, Math.max(2, used))
    const lasts = segments.map(events => events.reduce((g, e) => Math.max(g, orderOf(e)), -Infinity))
    const newest = most(lasts, -Infinity)
    const open = newest > -Infinity ? lasts.indexOf(newest) : -1
    await this.#boot(segments.flat(), alive, stored)
    const text = (open >= 0 && texts[open]) || ''
    this.#ages = lasts.map((last, i) => (read[i] === undefined ? Infinity : last))
    this.#open = open >= 0 && text.length < SEGMENT_CHARS && open < this.#wrap() ? open : this.#oldest()
    this.#lines = this.#open === open ? text.split('\n').filter(Boolean) : []
    this.#chars = this.#lines.reduce((n, line) => n + line.length + 1, 0)
    this.#dirty.delete(this.#open)
    if (this.#open !== open || text !== read[open]) this.#openDirty = true
    this.#ready = true
    this.#numbered = true
    for (const event of this.#early.splice(0)) {
      this.#orders.set(event, ++this.#g)
      this.#append(this.#stored(event))
    }
    if (this.#forcing) {
      if (this.#closing) this.#tick()
      else if (!this.#share?.saving) this.#flush(true)
    }
    this.#idle()
  }

  async #boot(kept: LogEvent[], alive: string | null, stored: Stored = { top: 0, lifecycle: new Map() }): Promise<void> {
    const cutoff = Date.now() - this.#maxMs
    const seen = new Set<string>()
    const all = kept.filter(e => e.t >= cutoff && !seen.has(idOf(e)) && seen.add(idOf(e))).sort(byTime)
    const earlier = all.slice(-this.#maxEvents).map(e => {
      const { g, ...event } = e as LogEvent & { g?: number }
      const restored = frozen(event) as LogEvent
      this.#orders.set(restored, Number.isInteger(g) ? (g as number) : 0)
      return restored
    })
    this.#events = [...earlier, ...this.#events]
    this.#add('log.kept', { kept: earlier.length, fresh: earlier.length === 0 })
    const [aliveSession, aliveAt] = (alive ?? '').split(':')
    const named = SESSION.test(aliveSession ?? '') && aliveSession !== this.session
    const session = named && aliveSession ? aliveSession : stored.newest?.s
    const last = session ? stored.lifecycle.get(session) : undefined
    if (session && !last?.clean) {
      const ago = session === aliveSession && Number(aliveAt) > 0 ? Math.round((Date.now() - Number(aliveAt)) / 60_000) : NaN
      this.#add('app.unclean', Number.isFinite(ago) && ago >= 0 ? { aliveMinutesAgo: ago } : {})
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
    life.listen(window, 'pageshow', () => void (this.#forcing = false))
    life.listen(window, 'pagehide', () => {
      this.#forcing = true
      this.#rouse()
      this.#leaving = true
      this.#add('app.exit', { why: 'unload' })
      this.#leaving = false
      if (this.#closing) this.#tick()
      else this.#flush(true)
    })
    life.listen(document, 'visibilitychange', () => {
      const hidden = document.visibilityState === 'hidden'
      if (hidden) this.#wasAway = true
      this.#add(hidden ? 'app.background' : 'app.foreground', { via: 'page' })
    })
    life.listen(window, 'online', () => this.#add('net.online', link()))
    life.listen(window, 'offline', () => {
      this.#add('net.offline', {})
      this.#soon()
    })
    if (conn) life.listen(conn, 'change', () => this.#add('net.change', link()))
    const uncaught = (from: 'thrown' | 'refused', event: unknown, error: unknown) => {
      const at = thrownAt(event, error)
      this.#cap('earshot', ERRORS_CAP, 'app.error', { from, ...failureOf(error), ...(at ? { at } : {}) })
    }
    life.listen(window, 'error', event =>
      uncaught(
        'thrown',
        event,
        readOf(() => (event as ErrorEvent).error),
      ),
    )
    life.listen(window, 'unhandledrejection', event =>
      uncaught(
        'refused',
        undefined,
        readOf(() => (event as PromiseRejectionEvent).reason),
      ),
    )
  }

  #closeWindow(key: string, w: Window): void {
    this.#windows.delete(key)
    if (w.dropped) this.#add('log.dropped', { of: w.of, n: w.dropped, windowMs: w.cap.windowMs })
  }

  #counts(): void {
    if (!this.#held.size) return
    const kinds = [...this.#held].map(([of, n]) => ({ of, n }))
    this.#held.clear()
    let part: typeof kinds = []
    for (const one of kinds) {
      if (part.length && JSON.stringify({ windowMs: COUNTS_MS, kinds: [...part, one] }).length > MAX_EVENT_CHARS) {
        this.#add('log.counts', { windowMs: COUNTS_MS, kinds: part })
        part = []
      }
      part.push(one)
    }
    this.#add('log.counts', { windowMs: COUNTS_MS, kinds: part })
  }

  #trim(): void {
    const cutoff = Date.now() - this.#maxMs
    if (this.#events.some(e => e.t < cutoff)) this.#events = this.#events.filter(e => e.t >= cutoff)
  }

  #reached(key: string): void {
    if (!this.#awaiting.delete(key) || this.#awaiting.size > 0) return
    if (!this.#closingRetried && this.#share?.retry(Date.now())) this.#closingRetried = true
  }

  #tick(): void {
    if (this.#closing) {
      if (this.#over) return this.#life.end()
      if (
        (this.preset !== 'test' && !this.#ready) ||
        this.#writing ||
        !(this.#forcing || this.#quiet()) ||
        this.#share?.saving ||
        this.#life.ended
      )
        return
      const writing = this.preset !== 'test' && this.#unwritten() && this.#closingRefused < CLOSING_TRIES
      if (this.#forcing && writing) {
        const keys = this.#flush(true, true)
        if (keys.length) return void (this.#awaiting = new Set(keys))
      }
      if (!this.#closingRetried && this.#share?.retry(Date.now())) return void (this.#closingRetried = true)
      if (this.#forcing && writing) return
      if (writing) return void this.#flush(true, true)
      if (this.#share?.busy) return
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

  #flush(force: boolean, closing = false): string[] {
    if (this.preset === 'test' || !this.#ready || this.#over || (this.#closing && !closing)) return []
    if (this.#writing) {
      if (force) this.#urgent = true
      return []
    }
    if (!force && !this.#quiet()) return []
    const now = Date.now()
    const changed = this.#openDirty || this.#dirty.size > 0 || this.#ringDirty
    const due = force || this.#urgent || this.#more || now - this.#wroteAt >= WRITE_MS
    if (!(changed && due) && now - this.#aliveAt < ALIVE_MS) return []
    if (!force && !this.#closing && this.#share?.retry(now)) return []
    if (this.#share?.saving) return []
    const kept = [...this.#dirty].filter(([i]) => !(this.#openDirty && i === this.#open))
    kept.sort(([a], [b]) => Number(a >= this.#segments) - Number(b >= this.#segments))
    const writes = new Map<number, string>(changed && due && this.#openDirty ? [[this.#open, this.#lines.join('\n')]] : [])
    for (const [i, text] of changed && due ? (force ? kept : kept.slice(0, WRITES_AT_ONCE)) : []) writes.set(i, text)
    for (const i of writes.keys()) this.#dirty.delete(i)
    this.#openDirty = false
    this.#urgent = false
    this.#more = this.#dirty.size > 0
    this.#writing = true
    this.#aliveAt = now
    if (writes.size) this.#wroteAt = now
    const chars = [...writes.values()].reduce((n, text) => n + text.length, 0)
    const all = [...writes].map(([i, text]) => this.#store.set(`${SEGMENT_KEY}${i}`, text))
    all.push(this.#store.set(ALIVE_KEY, `${this.session}:${now}:${this.#g}`))
    const retiring = [...writes.keys(), ...this.#dirty.keys()].some(i => i >= this.#segments)
    const ringing = this.#ringDirty && !retiring
    if (ringing) all.push(this.#store.set(RING_KEY, String(this.#segments)))
    void Promise.allSettled(all).then(results => {
      if (results.every(result => result.status === 'fulfilled')) {
        this.#writing = false
        if (ringing) this.#ringDirty = false
        if (retiring && this.#ringDirty) this.#urgent = true
        if (this.#closing) this.#tick()
        else if (this.#urgent || this.#more) this.#flush(this.#forcing)
        this.#idle()
        const ms = Date.now() - now
        if (writes.size && ms > SLOW_WRITE_MS && !this.#closing) this.#add('log.slow', { ms, kb: Math.round(chars / 1024) })
        if (this.#unkept && !this.#closing) {
          this.#unkept = false
          this.#add('log.unkept', { kept: true })
        }
      } else {
        this.#writing = false
        if (this.#closing) this.#closingRefused++
        for (const [i, text] of writes) if (i !== this.#open && !this.#dirty.has(i)) this.#dirty.set(i, text)
        if (writes.has(this.#open)) this.#openDirty = true
        if (!this.#unkept && !this.#closing) {
          this.#unkept = true
          this.#add('log.unkept', { kept: false })
        }
        if (!this.#closing) {
          if (this.#urgent) this.#flush(this.#forcing)
        } else if (this.#forcing) this.#tick()
        this.#idle()
      }
    })
    return [...writes.keys()].map(slot => `${SEGMENT_KEY}${slot}`)
  }
}

export function createLog<K extends Kinds = {}>(options: LogOptions<K>): Log<K> {
  return new EventLog(options)
}

export const actionNameOf = (log: Log, id: string, earshots: boolean): Scrubbed | undefined =>
  (earshots ? OWN_ACTIONS.includes(id) : !OWN_ACTIONS.includes(id) && log instanceof EventLog && log.names(id))
    ? (id as Scrubbed)
    : undefined

export const inUse = (storage: object): boolean => users.get(storage)?.ended() === false

export const heldBy = (storage: object): boolean => users.has(storage)

export const loadedOf = (log: Log): Promise<void> => (log instanceof EventLog ? log.loaded : Promise.resolve())

export const quietWhen = (log: Log, quiet: () => boolean): void => (log instanceof EventLog ? log.quietWhen(quiet) : undefined)

export const wakeLog = (log: Log): void => (log instanceof EventLog ? log.wake() : undefined)

export const whenEnded = (log: Log, then: () => void): void => (log instanceof EventLog ? log.whenEnded(then) : then())
