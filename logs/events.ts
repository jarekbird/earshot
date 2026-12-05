export type Level = 'info' | 'warn' | 'error'

interface LogEvent {
  t: number
  s: string
  n: number
  k: string
  l?: Level
  d: Record<string, unknown>
}

interface ReadEvent extends LogEvent {
  i: string
}

export interface Batch {
  install: string
  text: string
}

export interface Filter {
  since: number
  install?: string
  level?: Level
  kind?: string
}

export const LEVELS: readonly Level[] = ['info', 'warn', 'error']
const DEEPEST = 8
const KEY = /^d\/\d{4}-\d{2}-\d{2}\/([0-9a-f]{32})\/[^/]+\.jsonl$/
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

export const installOf = (key: string): string | undefined => KEY.exec(key)?.[1]

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function shallow(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return true
  if (depth >= DEEPEST) return false
  return Object.values(value).every(inner => shallow(inner, depth + 1))
}

function eventOf(value: unknown, i: string): ReadEvent | undefined {
  if (!isRecord(value)) return undefined
  const { t, s, n, k, l, d } = value
  if (typeof t !== 'number' || Number.isNaN(new Date(t).getTime())) return undefined
  if (typeof s !== 'string' || typeof k !== 'string' || !Number.isInteger(n)) return undefined
  if (('l' in value && !LEVELS.includes(l as Level)) || !isRecord(d) || !shallow(d, 1)) return undefined
  return { t, s, n: n as number, k, ...(l === undefined ? {} : { l: l as Level }), d, i }
}

function eventsOf({ install, text }: Batch): ReadEvent[] {
  return text.split('\n').flatMap(line => {
    try {
      const event = eventOf(JSON.parse(line), install)
      return event ? [event] : []
    } catch {
      return []
    }
  })
}

const byTime = (a: ReadEvent, b: ReadEvent) => a.t - b.t || cmp(a.i, b.i) || cmp(a.s, b.s) || a.n - b.n
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function merger(filter: Filter): { add: (batch: Batch, at: number) => void; events: () => ReadEvent[] } {
  const least = filter.level === undefined ? -1 : LEVELS.indexOf(filter.level)
  const kept = (e: ReadEvent) =>
    e.t >= filter.since &&
    e.i.startsWith(filter.install ?? '') &&
    (least < 0 || (e.l !== undefined && LEVELS.indexOf(e.l) >= least)) &&
    e.k.startsWith(filter.kind ?? '')
  const copies = new Map<string, { at: number; event: ReadEvent }>()
  const add = (batch: Batch, at: number) => {
    for (const event of eventsOf(batch)) {
      const id = JSON.stringify([event.i, event.s, event.n])
      const first = copies.get(id)
      if (kept(event) && (!first || at < first.at)) copies.set(id, { at, event })
    }
  }
  return { add, events: () => [...copies.values()].map(one => one.event).sort(byTime) }
}

const escaped = (char: string) =>
  Array.from({ length: char.length }, (_, at) => `\\u${char.charCodeAt(at).toString(16).padStart(4, '0')}`).join('')

export const printable = (text: string): string => text.replace(UNPRINTABLE, escaped)

export function line(e: ReadEvent): string {
  const time = new Date(e.t).toISOString().replace('T', ' ').slice(0, -1)
  return printable(`${time}  ${e.i.slice(0, 6)} ${e.s}#${e.n}  ${(e.l ?? '-').padEnd(5)}  ${e.k}  ${JSON.stringify(e.d)}`)
}

export function jsonLine(e: ReadEvent): string {
  return printable(JSON.stringify({ t: e.t, s: e.s, n: e.n, k: e.k, l: e.l, d: e.d, i: e.i }))
}
