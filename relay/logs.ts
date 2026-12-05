export interface Admission {
  admitted: boolean
  newDay: boolean
}

export interface LogStore {
  put(key: string, body: string): Promise<void>
  admit(install: string, bytes: number, day: string): Promise<Admission>
  prune(keepFrom: string): Promise<void>
}

export interface CountStorage {
  get(key: string): Promise<unknown>
  put(entries: Record<string, unknown>): Promise<void>
  deleteAll(): Promise<void>
}

interface Usage {
  batches: number
  bytes: number
}

const MIB = 1_048_576
export const LOG_CAPS = {
  install: { batches: 600, bytes: 8 * MIB },
  all: { batches: 5_000, bytes: 50 * MIB },
}
export const LOG_BYTES = 65_536
const LOG_DAYS = 30
export const LOGS_PATH = /^\/v1\/logs\/([0-9a-f]{32})$/
export const DAY_MS = 86_400_000

const MAX_EVENTS = 1_000
const PAST_MS = 4 * DAY_MS
const AHEAD_MS = DAY_MS
const MAX_DEPTH = 4
const WORD = /^[^\p{Cc}]{1,64}$/u
const LEVELS: readonly unknown[] = ['info', 'warn', 'error']
const FIELDS = ['t', 's', 'n', 'k', 'l', 'd']
const ZERO: Usage = { batches: 0, bytes: 0 }

const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const shallow = (value: unknown, left: number): boolean =>
  typeof value !== 'object' || value === null || (left > 0 && Object.values(value).every(child => shallow(child, left - 1)))
const word = (value: unknown) => typeof value === 'string' && WORD.test(value)
const only = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).every(name => names.includes(name))

function line(event: unknown, now: number): string | null {
  if (!plain(event) || !only(event, FIELDS) || !FIELDS.every(name => Object.hasOwn(event, name))) return null
  const { t, s, n, k, l, d } = event
  if (typeof t !== 'number' || !Number.isFinite(t) || t < now - PAST_MS || t > now + AHEAD_MS) return null
  if (!Number.isInteger(n) || !word(s) || !word(k) || !LEVELS.includes(l)) return null
  if (!plain(d) || !shallow(d, MAX_DEPTH)) return null
  return JSON.stringify({ t, s, n, k, l, d })
}

export function batchOf(body: Record<string, unknown>, now: number): string | null {
  const { events } = body
  if (!only(body, ['secret', 'events']) || !Array.isArray(events) || !events.length || events.length > MAX_EVENTS) return null
  const lines: string[] = []
  for (const event of events) {
    const one = line(event, now)
    if (one === null) return null
    lines.push(one)
  }
  return `${lines.join('\n')}\n`
}

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

export function logKey(install: string, now: number): string {
  const time = new Date(now).toISOString().slice(11, 23).replace(/[:.]/g, '')
  const nonce = [...crypto.getRandomValues(new Uint8Array(4))].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `d/${dayOf(now)}/${install}/${time}-${nonce}.jsonl`
}

const over = (usage: Usage, bytes: number, cap: Usage) => usage.batches + 1 > cap.batches || usage.bytes + bytes > cap.bytes
const plus = (usage: Usage, bytes: number): Usage => ({ batches: usage.batches + 1, bytes: usage.bytes + bytes })

export async function count(storage: CountStorage, install: string, bytes: number, day: string): Promise<Admission> {
  const counted = (await storage.get('day')) as string | undefined
  const newDay = counted === undefined || day > counted
  if (newDay) {
    await storage.deleteAll()
    await storage.put({ day })
  }
  const all = ((await storage.get('all')) as Usage | undefined) ?? ZERO
  const mine = ((await storage.get(`i:${install}`)) as Usage | undefined) ?? ZERO
  if (over(all, bytes, LOG_CAPS.all) || over(mine, bytes, LOG_CAPS.install)) return { admitted: false, newDay }
  await storage.put({ all: plus(all, bytes), [`i:${install}`]: plus(mine, bytes) })
  return { admitted: true, newDay }
}

const MAX_LOG_DAYS = 36_500

export function logDaysOf(days: number | undefined): number {
  if (days === undefined) return LOG_DAYS
  if (!Number.isInteger(days) || days < 1 || days > MAX_LOG_DAYS)
    throw new Error("The relay keeps logs for a whole number of days, from one to a hundred years' worth.")
  return days
}
