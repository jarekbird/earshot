import { Lifetime, LifetimeEnded } from './lifetime.js'
import type { LogEvent } from './log.js'
import type { Store } from './store.js'

export const SHARE_EVERY_MS = 3 * 60_000
export const BATCH_BYTES = 60_000
export const SEND_MS = 30_000
const BATCH_EVENTS = 500
const KEY = 'earshot.log.share'

export interface LogTransport {
  send(install: string, lines: readonly string[], signal: AbortSignal): Promise<number>
  readonly takes?: { readonly pastMs: number; readonly aheadMs: number }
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
  said(state: ShareState, status?: number, error?: unknown): void
  readonly loaded: Promise<void>
}

type Floor = Record<string, number>

interface Kept {
  install: string
  sent: Floor
}

interface Forgetting {
  now: Promise<void> | null
  owed: string | null
}

export function unsent(events: readonly LogEvent[], sent: Floor): LogEvent[] {
  return events.filter(e => !(Object.hasOwn(sent, e.s) && sent[e.s] >= e.n))
}

function floorOf(events: readonly LogEvent[], from: Floor = {}): Floor {
  const floor: Floor = { ...from }
  for (const e of events) if (!(Object.hasOwn(floor, e.s) && floor[e.s] >= e.n)) floor[e.s] = e.n
  return floor
}

const within = (floor: Floor, events: readonly LogEvent[]): Floor => {
  const live = new Set(events.map(e => e.s))
  return Object.fromEntries(Object.entries(floor).filter(([session]) => live.has(session)))
}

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
    const o = JSON.parse(text ?? 'null') as { install?: unknown; sent?: unknown } | null
    if (!o || typeof o !== 'object') return null
    const given = o.sent && typeof o.sent === 'object' ? (o.sent as Record<string, unknown>) : {}
    const sent: Floor = {}
    for (const [session, n] of Object.entries(given)) if (typeof n === 'number' && Number.isInteger(n)) sent[session] = n
    const kept = typeof o.install === 'string' && /^[0-9a-f]{32}$/.test(o.install)
    return { install: kept ? (o.install as string) : newInstall(), sent, fresh: !kept }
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
  #stopped: Promise<void> | null = null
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
    this.#stopped = this.#sending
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
    this.stop()
    const seen = floorOf(this.source.entries())
    const forgetting = this.#erase(this.forgetting.now, seen).finally(() => {
      if (this.forgetting.now === forgetting) this.forgetting.now = null
    })
    this.forgetting.now = forgetting
    return forgetting
  }

  async #erase(before: Promise<void> | null, seen: Floor): Promise<void> {
    await Promise.allSettled([before, this.#stopped, this.#sending])
    await Promise.allSettled(this.#writes)
    const stored = parse(await this.store.get(KEY).catch(() => null))?.sent ?? {}
    const text = JSON.stringify({ sent: within(floorOf([], { ...stored, ...seen }), this.source.entries()) })
    this.forgetting.owed = text
    await this.store.set(KEY, text)
    if (this.forgetting.owed === text) this.forgetting.owed = null
  }

  #changed(): void {
    for (const listen of this.#listeners) listen()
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
    const owed = this.forgetting.owed
    if (owed !== null) {
      try {
        await life.guard(this.store.set(KEY, owed))
      } catch (error) {
        if (!life.ended) this.#failed(undefined, error)
        return
      }
      if (this.forgetting.owed === owed) this.forgetting.owed = null
    }
    const found = parse(await life.guard(this.store.get(KEY)))
    let kept: Kept = found ? { install: found.install, sent: found.sent } : { install: newInstall(), sent: {} }
    if (!found || found.fresh) await life.guard(this.#save(kept))
    for (const batch of batches(unsent(this.source.entries(), kept.sent).filter(takenBy(this.transport, Date.now())))) {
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
      const sent = batch.map(line => JSON.parse(line) as LogEvent)
      kept = { ...kept, sent: within(floorOf(sent, kept.sent), this.source.entries()) }
      await life.guard(this.#save(kept))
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
