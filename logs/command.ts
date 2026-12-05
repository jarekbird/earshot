import { installOf, jsonLine, LEVELS, line, merger, printable, type Batch, type Filter, type Level } from './events.js'
import { bucket, folder, type Source } from './sources.js'

interface Io {
  env: Readonly<Record<string, string | undefined>>
  now?: number
}

interface CommandResult {
  code: number
  out: string[]
  err: string[]
}

export const USAGE =
  'Usage: earshot-logs (--dir <folder> | --bucket <name>) [--since 1d|6h|30m] [--install <id or prefix>] [--level info|warn|error] [--kind <prefix>] [--jsonl]'

const DAY_MS = 86_400_000
const RELAY_TAKES_AHEAD_MS = DAY_MS
const READING_AT_ONCE = 8
const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: DAY_MS }
const KEYS = ['EARSHOT_LOGS_ACCESS_KEY_ID', 'EARSHOT_LOGS_SECRET_ACCESS_KEY', 'EARSHOT_LOGS_ENDPOINT'] as const
const VALUED = ['dir', 'bucket', 'since', 'install', 'level', 'kind']
const VALID: Record<string, RegExp> = {
  bucket: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
  since: /^[1-9]\d*[mhd]$/,
  install: /^[0-9a-fA-F]{1,32}$/,
  level: new RegExp(`^(${LEVELS.join('|')})$`),
  kind: /^./,
}

export function days(from: number, to: number): string[] {
  const out: string[] = []
  for (let t = Math.floor((from - RELAY_TAKES_AHEAD_MS) / DAY_MS) * DAY_MS; t <= to; t += DAY_MS)
    out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

function options(argv: readonly string[]): Record<string, string> | undefined {
  const given: Record<string, string> = {}
  for (let at = 0; at < argv.length; at++) {
    const [flag, inline] = argv[at].split(/=(.*)/s)
    const name = flag.startsWith('--') ? flag.slice(2) : ''
    if (name in given) return undefined
    if (name === 'jsonl' && inline === undefined) given.jsonl = ''
    else if (VALUED.includes(name)) {
      const value = inline ?? argv[++at]
      if (value === undefined || (VALID[name] && !VALID[name].test(value))) return undefined
      given[name] = value
    } else return undefined
  }
  return 'dir' in given !== 'bucket' in given ? given : undefined
}

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export async function readAll(source: Source, keys: readonly string[], add: (batch: Batch, at: number) => void): Promise<void> {
  let next = 0
  let failure: { error: unknown } | undefined
  const reader = async () => {
    for (let at = next++; at < keys.length && !failure; at = next++)
      try {
        add({ install: installOf(keys[at]) ?? '', text: await source.read(keys[at]) }, at)
      } catch (error) {
        failure ??= { error }
      }
  }
  await Promise.all(Array.from({ length: READING_AT_ONCE }, reader))
  if (failure) throw failure.error
}

export async function command(argv: readonly string[], io: Io): Promise<CommandResult> {
  const given = options(argv)
  if (!given) return { code: 2, out: [], err: [USAGE] }
  let source: Source
  if (given.bucket !== undefined) {
    const missing = KEYS.filter(key => !io.env[key])
    if (missing.length)
      return { code: 2, out: [], err: [`--bucket reads its credentials from ${KEYS.join(', ')}. Not set: ${missing.join(', ')}.`] }
    if (!URL.canParse(io.env.EARSHOT_LOGS_ENDPOINT ?? '')) return { code: 2, out: [], err: ['EARSHOT_LOGS_ENDPOINT is not a URL.'] }
    source = bucket({
      name: given.bucket,
      keyId: io.env.EARSHOT_LOGS_ACCESS_KEY_ID ?? '',
      secret: io.env.EARSHOT_LOGS_SECRET_ACCESS_KEY ?? '',
      endpoint: io.env.EARSHOT_LOGS_ENDPOINT ?? '',
    })
  } else source = folder(given.dir)
  const since = given.since ?? '1d'
  const now = io.now ?? Date.now()
  const filter: Filter = {
    since: now - Number(since.slice(0, -1)) * UNITS[since.slice(-1)],
    install: given.install?.toLowerCase(),
    level: given.level as Level | undefined,
    kind: given.kind,
  }
  try {
    const keys: string[] = []
    for (const day of days(filter.since, now)) keys.push(...(await source.keys(day, filter.install ?? '')))
    const merged = merger(filter)
    await readAll(source, keys, merged.add)
    const events = merged.events()
    const installs = new Set(events.map(e => e.i)).size
    const summary = `${counted(events.length, 'event')} from ${counted(keys.length, 'batch', 'batches')}, ${counted(installs, 'install')}, since ${new Date(filter.since).toISOString()}.`
    return { code: 0, out: events.map('jsonl' in given ? jsonLine : line), err: [summary] }
  } catch (error) {
    return { code: 1, out: [], err: [printable(error instanceof Error ? error.message : String(error))] }
  }
}
