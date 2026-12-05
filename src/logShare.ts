import { Lifetime, LifetimeEnded } from './lifetime.js'
import type { LogEvent } from './log.js'
import { serve } from './serve.js'
import type { Store } from './store.js'

export const SHARE_EVERY_MS = 3 * 60_000
export const BATCH_BYTES = 60_000
export const SEND_MS = 30_000
const BATCH_EVENTS = 500
const KEY = 'earshot.log.share'
const CHOICE = 'earshot.log.sharing'
const NOBODY = '0000000000000000'
const RETRY_MS = 5_000

export interface LogTransport {
  send(install: string, lines: readonly string[], signal: AbortSignal): Promise<number>
  readonly takes?: { readonly pastMs: number; readonly aheadMs: number }
  readonly destination: string
}

export interface ShareStatus {
  on: boolean
  sentAt: number | null
  problem: 'retrying' | 'refused' | null
}

export type ShareState = 'on' | 'off' | 'failing' | 'refused'

interface ShareSource {
  entries(): readonly LogEvent[]
  order(event: LogEvent): number
  readonly session: string
  seq(): number
  first(): number
  idle(): void
  said(state: ShareState, status?: number, error?: unknown): void
  loaded(): Promise<void>
}

interface Cutoff {
  session: string
  n: number
  after: string[]
}

interface Kept {
  install: string | null
  sent: Record<string, number>
  forgot: Cutoff | null
}

interface Call {
  on: boolean
  cutoff: Cutoff
  done: () => void
  fail: (error: unknown) => void
}

const MAX_ORDER = 2 ** 52

export const SESSION = /^[0-9a-f]{8}([0-9a-f]{8})?$/

const isSession = (value: unknown): value is string => typeof value === 'string' && SESSION.test(value)

export const isOrder = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_ORDER

const allowed = (e: LogEvent, forgot: Cutoff | null) => !forgot || (e.s === forgot.session ? e.n > forgot.n : forgot.after.includes(e.s))

export function unsent(events: readonly LogEvent[], order: (e: LogEvent) => number, from: number, forgot: Cutoff | null): LogEvent[] {
  return events.filter(e => order(e) > from && allowed(e, forgot)).sort((a, b) => order(a) - order(b))
}

const fits = (e: LogEvent) => new TextEncoder().encode(JSON.stringify(e)).byteLength + 1 <= BATCH_BYTES

export function batches(events: readonly LogEvent[], maxBytes = BATCH_BYTES, maxEvents = BATCH_EVENTS): string[][] {
  const encoder = new TextEncoder()
  const out: string[][] = []
  let current: string[] = []
  let size = 0
  for (const event of events) {
    const line = JSON.stringify(event)
    const bytes = encoder.encode(line).byteLength + 1
    if (bytes > maxBytes) continue
    if (current.length && (size + bytes > maxBytes || current.length >= maxEvents)) {
      out.push(current)
      current = []
      size = 0
    }
    current.push(line)
    size += bytes
  }
  if (current.length) out.push(current)
  return out
}

function newInstall(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('')
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function parse(text: string | null): Kept | null {
  if (!text) return { install: null, sent: {}, forgot: null }
  let o: unknown
  try {
    o = JSON.parse(text)
  } catch {
    return null
  }
  if (!plain(o) || !Object.hasOwn(o, 'sent') || !Object.hasOwn(o, 'forgot') || !plain(o.sent)) return null
  const sent: Record<string, number> = {}
  for (const [to, g] of Object.entries(o.sent)) {
    if (!isOrder(g)) return null
    Object.defineProperty(sent, to, { value: g, enumerable: true, writable: true })
  }
  const f = o.forgot
  let forgot: Cutoff | null = null
  if (f !== null) {
    if (!plain(f) || !isSession(f.session) || !Number.isSafeInteger(f.n) || (f.n as number) < 0 || !Array.isArray(f.after)) return null
    if (!f.after.every(isSession)) return null
    forgot = { session: f.session, n: f.n as number, after: [...f.after] }
  }
  if (Object.hasOwn(o, 'install') && !(typeof o.install === 'string' && /^[0-9a-f]{32}$/.test(o.install))) return null
  const install = typeof o.install === 'string' ? o.install : null
  return { install, sent, forgot }
}

export const sentOrders = (text: string | null): number[] => Object.values(parse(text)?.sent ?? {})

const sentTo = (kept: Kept, to: string) => (Object.hasOwn(kept.sent, to) ? kept.sent[to] : 0)

const takenBy = (transport: LogTransport, now: number) => (e: LogEvent) =>
  !transport.takes || (e.t >= now - transport.takes.pastMs && e.t <= now + transport.takes.aheadMs)

export class LogShare {
  #saving = 0
  #flying = 0
  #retried = -Infinity
  #most = BATCH_EVENTS
  #reading = false
  #recovering = false
  #owed = false
  #guessed = false
  #status: ShareStatus = { on: false, sentAt: null, problem: null }
  #life: Lifetime | null = null
  #sending: Promise<void> | null = null
  #ended = false
  #wanted = false
  #state: Kept | null = null
  #dirty = false
  #version = 0
  #busy = false
  #noticing = false
  #called = false
  #chosen: string | null | undefined
  #onSaved = false
  readonly #calls: Call[] = []
  readonly #listeners = new Set<() => void>()

  constructor(
    private readonly transport: LogTransport | null,
    private readonly store: Store,
    private readonly source: ShareSource,
    private readonly online: EventTarget | null,
    private readonly everyMs: number,
  ) {}

  get status(): ShareStatus {
    return { ...this.#status }
  }

  onChange(listen: () => void): () => void {
    this.#listeners.add(listen)
    return () => void this.#listeners.delete(listen)
  }

  sharing(on: boolean): Promise<void> {
    if (this.#ended || !this.transport) return Promise.resolve()
    this.#called = true
    return new Promise((done, fail) => {
      this.#calls.push({ on, cutoff: { session: this.source.session, n: this.source.seq(), after: [] }, done, fail })
      if (!this.#busy) void this.#take()
    })
  }

  get shares(): boolean {
    return !!this.transport && !this.#ended
  }

  get saving(): boolean {
    return this.#saving > 0 || this.#reading || this.#recovering
  }

  get busy(): boolean {
    return this.#busy || this.#saving > 0 || this.#reading || this.#recovering || this.#flying > 0
  }

  chose(choice: string | null | undefined): void {
    this.#chosen = choice
  }

  boot(text: string | null, stored: ReadonlySet<string> | null, earlier: boolean): void {
    if (this.#adopt(text, stored, earlier)) this.#save().catch(() => {})
    this.#restore()
  }

  #settled(): void {
    if (!this.#recovering) return
    this.#recovering = false
    this.source.idle()
  }

  retry(now: number): boolean {
    if (this.#saving > 0 || this.#reading || now - this.#retried < RETRY_MS) return false
    if (this.#state && !this.#dirty) return false
    this.#retried = now
    if (this.#state) return (this.#save().catch(() => {}), true)
    this.#reading = true
    this.store
      .get(KEY)
      .then(
        text => {
          if (this.#adopt(text, null)) this.#save().catch(() => {})
          this.#restore()
        },
        () => {},
      )
      .finally(() => {
        this.#reading = false
        this.source.idle()
      })
    return true
  }

  end(): void {
    this.#ended = true
    this.#stop()
  }

  async #take(): Promise<void> {
    this.#busy = true
    for (let call = this.#calls.shift(); call; call = this.#calls.shift()) {
      if (call.on) {
        this.#wanted = true
        this.#start()
        call.done()
        continue
      }
      try {
        await this.#forget(call.cutoff)
        call.done()
      } catch (error) {
        call.fail(error)
      }
    }
    this.#busy = false
    this.source.idle()
  }

  #restore(): void {
    if (!this.#called && this.#chosen === 'on' && this.#state?.install) void this.sharing(true)
    this.#chosen = null
  }

  #choose(choice: 'on' | 'off'): Promise<boolean> {
    this.#saving++
    return this.store
      .set(CHOICE, choice)
      .then(
        () => true,
        () => false,
      )
      .finally(() => {
        this.#saving--
        this.source.idle()
      })
  }

  #start(): void {
    if (this.#life || this.#ended) return
    const life = (this.#life = new Lifetime())
    this.#status = { on: true, sentAt: null, problem: null }
    this.source.said('on')
    this.#changed()
    life.interval(() => this.#send(life), this.everyMs)
    if (this.online) life.listen(this.online, 'online', () => this.#send(life))
    this.#send(life)
  }

  #stop(): void {
    if (!this.#life) return
    this.#life.end()
    this.#life = null
    this.#sending = null
    this.#status = { on: false, sentAt: null, problem: null }
    this.source.said('off')
    this.#changed()
  }

  async #forget(cutoff: Cutoff): Promise<void> {
    const wanted = this.#wanted
    this.#wanted = false
    if (!wanted) {
      if (!this.#state) await Promise.allSettled([this.source.loaded()])
      if (!this.#state)
        try {
          this.#adopt(await this.store.get(KEY), null)
        } catch {}
      const found = this.#state
      if (found && found.install === null && !this.#owed && !this.#guessed) return
    }
    this.#onSaved = false
    this.#choose('off')
    this.#stop()
    this.#state = { install: null, sent: {}, forgot: cutoff }
    this.#guessed = false
    this.#owed = true
    await this.#save()
  }

  #adopt(text: string | null, stored: ReadonlySet<string> | null, earlier = true): boolean {
    if (this.#state) return false
    const missing = !text && earlier
    const kept = missing ? null : parse(text)
    const first = this.source.first()
    const behind = kept && Object.values(kept.sent).some(g => g >= first)
    if (kept && behind) for (const to of Object.keys(kept.sent)) kept.sent[to] = Math.min(kept.sent[to], first - 1)
    this.#guessed = !kept
    this.#state = kept ?? { install: null, sent: {}, forgot: { session: NOBODY, n: 0, after: [] } }
    const on = !!kept?.install
    if (this.#chosen === null ? !on && kept?.forgot?.after.length === 0 : this.#chosen !== 'on' || !on) {
      this.#chosen = null
      this.#state = { install: null, sent: {}, forgot: { session: NOBODY, n: 0, after: [] } }
      this.#guessed = false
      this.#owed = true
      return true
    }
    return this.#join(stored, this.#chosen === 'on' && !!this.#state.install) || !kept || !!behind || !text
  }

  #join(stored: ReadonlySet<string> | null, me: boolean): boolean {
    const forgot = this.#state?.forgot
    if (!forgot) return false
    const session = this.source.session
    const after = stored ? forgot.after.filter(s => stored.has(s)) : [...forgot.after]
    if (me && session !== forgot.session && !after.includes(session)) after.push(session)
    if (after.length === forgot.after.length && after.every((s, i) => s === forgot.after[i])) return false
    this.#state = { ...this.#state!, forgot: { ...forgot, after } }
    return true
  }

  #save(): Promise<void> {
    const version = ++this.#version
    const { install, sent, forgot } = this.#state!
    this.#dirty = true
    this.#saving++
    const text = JSON.stringify(install ? { install, sent, forgot } : { sent, forgot })
    return this.store
      .set(KEY, text)
      .then(() => {
        if (this.#version === version) this.#dirty = this.#owed = false
      })
      .finally(() => {
        this.#saving--
        this.source.idle()
      })
  }

  #changed(): void {
    if (this.#noticing) return
    this.#noticing = true
    setTimeout(() => {
      this.#noticing = false
      for (const listen of [...this.#listeners]) serve(listen, 'log share')
    }, 0)
  }

  #send(life: Lifetime): void {
    if (this.#sending || life.ended) return
    const sending = this.#round(life)
      .catch(error => {
        if (!(error instanceof LifetimeEnded)) throw error
      })
      .finally(() => {
        if (this.#sending === sending) this.#sending = null
      })
    this.#sending = sending
  }

  async #round(life: Lifetime): Promise<void> {
    await life.guard(Promise.allSettled([this.source.loaded()]))
    this.#recovering = !this.#state
    try {
      const text = this.#state ? null : await life.guard(this.store.get(KEY))
      if (life.ended) return
      const adopted = this.#adopt(text, null)
      let changed = this.#join(null, true) || adopted
      if (this.#state!.install === null) {
        this.#state = { ...this.#state!, install: newInstall() }
        changed = true
      }
      const saving = changed || this.#dirty ? this.#save() : undefined
      this.#settled()
      if (saving) await life.guard(saving)
      if (life.ended) return
      if (!this.#onSaved) {
        this.#onSaved = true
        void this.#choose('on').then(saved => void (this.#onSaved &&= saved))
      }
    } catch (error) {
      if (error instanceof LifetimeEnded) throw error
      return this.#failed(undefined, error)
    } finally {
      this.#settled()
    }
    if (life.ended) return
    const transport = this.transport!
    const to = transport.destination
    const install = this.#state!.install!
    const order = (e: LogEvent) => this.source.order(e)
    const upTo = this.source.entries().reduce((top, e) => Math.max(top, order(e)), 0)
    for (;;) {
      if (life.ended) return
      const now = Date.now()
      const pending = unsent(this.source.entries(), order, sentTo(this.#state!, to), this.#state!.forgot).filter(e => order(e) <= upTo)
      const sendable = (e: LogEvent) => takenBy(transport, now)(e) && fits(e)
      const batch = batches(pending.filter(sendable), BATCH_BYTES, this.#most)[0]
      if (!batch) return
      const acked = new Set<number>()
      this.#flying++
      try {
        const control = new AbortController()
        let lapse: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<never>((_, fail) => {
          const give = () => fail(new Error('No answer in time.'))
          control.signal.addEventListener('abort', () => void (this.#ended ? (lapse = setTimeout(give, SEND_MS)) : give()))
        })
        const timer = life.timeout(() => control.abort(), SEND_MS)
        const stop = life.own(() => control.abort())
        let status: number
        try {
          status = await Promise.race([transport.send(install, batch, control.signal), late])
        } catch (error) {
          if (!life.ended) this.#failed(undefined, error)
          return
        } finally {
          timer.cancel()
          stop()
          clearTimeout(lapse)
        }
        const ended = life.ended
        if (ended && this.#state?.install !== install) return
        const took = status >= 200 && status < 300
        if (ended && !took && status !== 400 && !(status === 413 && batch.length === 1)) return
        if (status === 413 && batch.length > 1) {
          this.#most = Math.max(1, Math.floor(batch.length / 2))
          return this.#failed(status)
        }
        if (!took && status !== 400 && status !== 413) return this.#failed(status)
        const lines = new Set(batch)
        for (const e of pending) if (lines.has(JSON.stringify(e))) acked.add(order(e))
        let reached = sentTo(this.#state!, to)
        for (const e of pending) {
          if (!acked.has(order(e)) && sendable(e)) break
          reached = order(e)
        }
        this.#state = { ...this.#state!, sent: { ...this.#state!.sent, [to]: reached } }
        if (ended) return void this.#save().catch(() => {})
        try {
          await life.guard(this.#save())
        } catch (error) {
          if (error instanceof LifetimeEnded) throw error
          return this.#failed(undefined, error)
        }
        if (life.ended) return
        if (took) {
          this.#status = { ...this.#status, sentAt: Date.now(), problem: null }
        } else {
          this.source.said('refused', status)
          this.#status = { ...this.#status, problem: 'refused' }
        }
        this.#changed()
      } finally {
        this.#flying--
        this.source.idle()
      }
    }
  }

  #failed(status?: number, error?: unknown): void {
    if (this.#status.problem !== 'retrying') this.source.said('failing', status, error)
    this.#status = { ...this.#status, problem: 'retrying' }
    this.#changed()
  }
}
