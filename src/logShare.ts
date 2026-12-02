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
}

export interface ShareStatus {
  sentAt: number | null
  problem: 'retrying' | 'refused' | null
}

export interface Share {
  readonly running: boolean
  readonly status: ShareStatus
  start(): void
  stop(): void
  forget(): Promise<void>
  onChange(listen: () => void): () => void
}

export type ShareState = 'on' | 'off' | 'failing' | 'refused'

interface ShareSource {
  entries(): readonly LogEvent[]
  said(state: ShareState, status?: number, error?: unknown): void
}

interface Mark {
  t: number
  s: string
  n: number
}

interface Kept {
  install: string
  sent: Mark | null
}

const same = (e: LogEvent, mark: Mark) => e.t === mark.t && e.s === mark.s && e.n === mark.n

export function unsent(events: readonly LogEvent[], sent: Mark | null): LogEvent[] {
  if (!sent) return [...events]
  const at = events.findIndex(e => same(e, sent))
  return at >= 0 ? events.slice(at + 1) : events.filter(e => e.t > sent.t)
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

function parse(text: string | null): Kept | null {
  try {
    const o = JSON.parse(text ?? 'null') as Partial<Kept> | null
    if (!o || typeof o.install !== 'string' || !/^[0-9a-f]{32}$/.test(o.install)) return null
    const s = o.sent
    const sent = s && typeof s.t === 'number' && typeof s.s === 'string' && typeof s.n === 'number' ? { t: s.t, s: s.s, n: s.n } : null
    return { install: o.install, sent }
  } catch {
    return null
  }
}

export class LogShare implements Share {
  status: ShareStatus = { sentAt: null, problem: null }
  #life: Lifetime | null = null
  #sending: Promise<void> | null = null
  #forgetting: Promise<void> | null = null
  readonly #writes = new Set<Promise<void>>()
  readonly #listeners = new Set<() => void>()

  constructor(
    private readonly transport: LogTransport,
    private readonly store: Store,
    private readonly source: ShareSource,
    private readonly online: EventTarget | null,
    private readonly everyMs: number,
    private readonly never: boolean,
  ) {}

  get running(): boolean {
    return this.#life !== null
  }

  onChange(listen: () => void): () => void {
    this.#listeners.add(listen)
    return () => void this.#listeners.delete(listen)
  }

  start(): void {
    if (this.#life || this.never) return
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
    this.status = { sentAt: null, problem: null }
    this.source.said('off')
    this.#changed()
  }

  forget(): Promise<void> {
    this.stop()
    const forgetting = this.#erase().finally(() => {
      if (this.#forgetting === forgetting) this.#forgetting = null
    })
    this.#forgetting = forgetting
    return forgetting
  }

  async #erase(): Promise<void> {
    await Promise.allSettled([this.#forgetting, this.#sending])
    await Promise.allSettled(this.#writes)
    await this.store.remove(KEY)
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
    await life.guard(Promise.allSettled([this.#forgetting]))
    let kept = parse(await life.guard(this.store.get(KEY)))
    if (!kept) {
      kept = { install: newInstall(), sent: null }
      await life.guard(this.#save(kept))
    }
    for (const batch of batches(unsent(this.source.entries(), kept.sent))) {
      const control = new AbortController()
      const timer = life.timeout(() => control.abort(), SEND_MS)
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
      }
      if (status === 429 || status >= 500) return this.#failed(status)
      const last = JSON.parse(batch[batch.length - 1]) as LogEvent
      kept = { ...kept, sent: { t: last.t, s: last.s, n: last.n } }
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
