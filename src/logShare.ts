import { Lifetime, LifetimeEnded } from './lifetime.js'
import type { LogEvent } from './log.js'
import { serve } from './serve.js'
import type { Store } from './store.js'

export const SHARE_EVERY_MS = 3 * 60_000
export const BATCH_BYTES = 60_000
export const SEND_MS = 30_000
const BATCH_EVENTS = 500
const KEY = 'earshot.log.share'

export interface LogTransport {
  send(install: string, lines: readonly string[], signal: AbortSignal): Promise<number>
  readonly takes?: { readonly pastMs: number; readonly aheadMs: number }
  readonly destination: string
}

export interface ShareStatus {
  sentAt: number | null
  problem: 'retrying' | 'refused' | null
}

export interface Share {
  readonly status: ShareStatus
  start(): void
  forget(): Promise<void>
  onChange(listen: () => void): () => void
}

export type ShareState = 'on' | 'off' | 'failing' | 'refused'

interface ShareSource {
  entries(): readonly LogEvent[]
  order(event: LogEvent): number
  readonly session: string
  seq(): number
  lift(g: number): void
  said(state: ShareState, status?: number, error?: unknown): void
  quiet(): Promise<void>
  readonly loaded: Promise<void>
}

interface Cutoff {
  session: string
  n: number
  after: string[]
}

interface Kept {
  install: string
  sent: Record<string, number>
  forgot: Cutoff | null
}

interface Forgetting {
  now: Promise<void> | null
  owed: string | null
}

const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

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

function parse(text: string | null): (Kept & { fresh: boolean }) | null {
  try {
    const o = JSON.parse(text ?? 'null') as { install?: unknown; sent?: unknown; forgot?: unknown } | null
    if (!o || typeof o !== 'object') return null
    const sent: Record<string, number> = {}
    if (o.sent && typeof o.sent === 'object')
      for (const [to, g] of Object.entries(o.sent as Record<string, unknown>))
        if (number(g)) Object.defineProperty(sent, to, { value: g, enumerable: true, writable: true })
    const f = o.forgot as Partial<Cutoff> | null | undefined
    const after = Array.isArray(f?.after) ? f.after.filter((s): s is string => typeof s === 'string') : []
    const forgot = f && typeof f.session === 'string' && number(f.n) ? { session: f.session, n: f.n, after } : null
    const kept = typeof o.install === 'string' && /^[0-9a-f]{32}$/.test(o.install)
    return { install: kept ? (o.install as string) : newInstall(), sent, forgot, fresh: !kept }
  } catch {
    return null
  }
}

const takenBy = (transport: LogTransport, now: number) => (e: LogEvent) =>
  !transport.takes || (e.t >= now - transport.takes.pastMs && e.t <= now + transport.takes.aheadMs)

export class LogShare implements Share {
  status: ShareStatus = { sentAt: null, problem: null }
  #life: Lifetime | null = null
  #sending: Promise<void> | null = null
  #retired = false
  readonly #writes = new Set<Promise<void>>()
  readonly #listeners = new Set<() => void>()

  constructor(
    private readonly transport: LogTransport,
    private readonly store: Store,
    private readonly source: ShareSource,
    private readonly online: EventTarget | null,
    private readonly everyMs: number,
    private readonly never: boolean,
    private readonly forgetting: Forgetting,
  ) {}

  get running(): boolean {
    return this.#life !== null
  }

  onChange(listen: () => void): () => void {
    this.#listeners.add(listen)
    return () => void this.#listeners.delete(listen)
  }

  start(): void {
    if (this.#life || this.never || this.#retired) return
    const life = (this.#life = new Lifetime())
    this.source.said('on')
    life.interval(() => this.#send(life), this.everyMs)
    if (this.online) life.listen(this.online, 'online', () => this.#send(life))
    this.#send(life)
  }

  stop(): void {
    if (!this.#life) return
    this.#life.end()
    this.#life = null
    this.#sending = null
    this.status = { sentAt: null, problem: null }
    this.source.said('off')
    this.#changed()
  }

  retire(): void {
    this.#retired = true
    this.stop()
  }

  forget(): Promise<void> {
    const retired = this.#retired
    if (this.never || retired) {
      this.stop()
      return Promise.resolve()
    }
    const cutoff: Cutoff = { session: this.source.session, n: this.source.seq(), after: [] }
    const before = this.forgetting.now
    let release = () => {}
    const gate = new Promise<void>(done => (release = done))
    this.forgetting.now = gate
    const sending = this.#sending
    const forgetting = this.#erase(before, sending, cutoff).finally(() => {
      release()
      if (this.forgetting.now === gate) this.forgetting.now = null
    })
    this.stop()
    return forgetting
  }

  async #erase(before: Promise<void> | null, sending: Promise<void> | null, cutoff: Cutoff): Promise<void> {
    await Promise.allSettled([before, sending])
    await Promise.allSettled(this.#writes)
    const text = JSON.stringify({ sent: {}, forgot: cutoff })
    this.forgetting.owed = text
    await this.source.quiet()
    await this.store.set(KEY, text)
    if (this.forgetting.owed === text) this.forgetting.owed = null
  }

  #changed(): void {
    for (const listen of [...this.#listeners]) serve(listen, 'log share')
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
    await life.guard(Promise.allSettled([this.forgetting.now, this.source.loaded]))
    const to = this.transport.destination
    let kept: Kept
    try {
      await life.guard(this.source.quiet())
      const owed = this.forgetting.owed
      if (owed !== null) {
        await life.guard(this.store.set(KEY, owed))
        if (this.forgetting.owed === owed) this.forgetting.owed = null
        await life.guard(this.source.quiet())
      }
      const found = parse(await life.guard(this.store.get(KEY)))
      kept = found ? { install: found.install, sent: found.sent, forgot: found.forgot } : { install: newInstall(), sent: {}, forgot: null }
      this.source.lift(Math.max(0, ...Object.values(kept.sent)))
      const forgot = kept.forgot
      const joining = forgot && this.source.session !== forgot.session && !forgot.after.includes(this.source.session)
      if (joining) kept = { ...kept, forgot: { ...forgot, after: [...forgot.after, this.source.session] } }
      if (!found || found.fresh || joining) {
        await life.guard(this.source.quiet())
        await life.guard(this.#save(kept))
      }
    } catch (error) {
      if (error instanceof LifetimeEnded) throw error
      return this.#failed(undefined, error)
    }
    const now = Date.now()
    const order = (e: LogEvent) => this.source.order(e)
    const pending = unsent(this.source.entries(), order, Object.hasOwn(kept.sent, to) ? kept.sent[to] : 0, kept.forgot)
    const sendable = (e: LogEvent) => takenBy(this.transport, now)(e) && fits(e)
    const acked = new Set<number>()
    for (const batch of batches(pending.filter(sendable))) {
      if (life.ended) return
      const control = new AbortController()
      const timer = life.timeout(() => control.abort(), SEND_MS)
      const stop = life.own(() => control.abort())
      let status: number
      try {
        status = await life.guard(
          Promise.race([
            this.transport.send(kept.install, batch, control.signal),
            new Promise<never>((_, fail) => control.signal.addEventListener('abort', () => fail(new Error('No answer in time.')))),
          ]),
        )
      } catch (error) {
        if (!life.ended) this.#failed(undefined, error)
        return
      } finally {
        timer.cancel()
        stop()
      }
      if (status === 429 || status >= 500) return this.#failed(status)
      const lines = new Set(batch)
      for (const e of pending) if (lines.has(JSON.stringify(e))) acked.add(order(e))
      let reached = Object.hasOwn(kept.sent, to) ? kept.sent[to] : 0
      for (const e of pending) {
        if (!acked.has(order(e)) && sendable(e)) break
        reached = order(e)
      }
      kept = { ...kept, sent: { ...kept.sent, [to]: reached } }
      try {
        await life.guard(this.source.quiet())
        await life.guard(this.#save(kept))
      } catch (error) {
        if (error instanceof LifetimeEnded) throw error
        return this.#failed(undefined, error)
      }
      if (status >= 200 && status < 300) {
        this.status = { sentAt: Date.now(), problem: null }
      } else {
        this.source.said('refused', status)
        this.status = { ...this.status, problem: 'refused' }
      }
      this.#changed()
    }
  }

  #save(kept: Kept): Promise<void> {
    const write = this.store.set(KEY, JSON.stringify(kept))
    this.#writes.add(write)
    const done = () => void this.#writes.delete(write)
    write.then(done, done)
    return write
  }

  #failed(status?: number, error?: unknown): void {
    if (this.status.problem !== 'retrying') this.source.said('failing', status, error)
    this.status = { ...this.status, problem: 'retrying' }
    this.#changed()
  }
}
