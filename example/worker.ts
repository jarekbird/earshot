import {
  count,
  notSetUp,
  pruneLogs,
  relay,
  relayOptions,
  type Admission,
  type CountStorage,
  type Line,
  type LogStore,
  type Sockets,
} from 'earshot/relay'

interface Bucket {
  put(key: string, body: string): Promise<unknown>
  list(options: { prefix: string; delimiter?: string; cursor?: string }): Promise<{
    objects: { key: string }[]
    delimitedPrefixes: string[]
    truncated: boolean
    cursor?: string
  }>
  delete(keys: string[]): Promise<void>
}

interface Counts {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(request: Request): Promise<Response> }
}

interface Env {
  OPENROUTER_KEY?: string
  UPSTREAM?: string
  MODELS?: string
  LIVE_UPSTREAM?: string
  LIVE_KEY?: string
  LIVE_MODELS?: string
  SECRET?: string
  CALLS?: string
  LOGS?: Bucket
  LOG_COUNTS?: Counts
  LOG_DAYS?: string
}

type Accepted = Line & { accept(): void }
declare const WebSocketPair: new () => { 0: WebSocket; 1: Accepted }

const sockets: Sockets = {
  async accept() {
    const { 0: caller, 1: line } = new WebSocketPair()
    line.accept()
    return { line, response: new Response(null, { status: 101, webSocket: caller } as ResponseInit) }
  },
  // Fact: a Worker opens a WebSocket with its own headers through fetch, which would follow a redirect unless told not to.
  async dial(url, headers, signal, opened) {
    const { webSocket: line } = (await fetch(url.replace(/^ws/, 'http'), {
      headers: { ...headers, upgrade: 'websocket' },
      redirect: 'manual',
      signal,
    })) as Response & { webSocket: Accepted | null }
    if (!line) throw new Error('The upstream refused.')
    line.accept()
    opened(line)
  },
}

const DAY = /^d\/(\d{4}-\d{2}-\d{2})\/$/

async function days(bucket: Bucket): Promise<string[]> {
  const found: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: 'd/', delimiter: '/', ...(cursor ? { cursor } : {}) })
    found.push(...page.delimitedPrefixes)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return found
}

async function empty(bucket: Bucket, prefix: string): Promise<void> {
  for (;;) {
    const page = await bucket.list({ prefix })
    if (page.objects.length) await bucket.delete(page.objects.map(({ key }) => key))
    if (!page.truncated) return
  }
}

function bucketLogs(bucket: Bucket | undefined, counts: Counts | undefined): LogStore | undefined {
  if (!bucket && !counts) return undefined
  if (!bucket || !counts) throw new Error('A log store needs the bucket LOGS and the counts LOG_COUNTS.')
  return {
    async put(key, body) {
      await bucket.put(key, body)
    },
    async admit(install, bytes, day) {
      const answer = await counts
        .get(counts.idFromName('day'))
        .fetch(new Request('https://counts/', { method: 'POST', body: JSON.stringify({ install, bytes, day }) }))
      if (!answer.ok) throw new Error('The counts did not answer.')
      return (await answer.json()) as Admission
    },
    async prune(keepFrom) {
      for (const prefix of await days(bucket)) {
        const day = DAY.exec(prefix)?.[1]
        if (day && day < keepFrom) await empty(bucket, prefix)
      }
    },
  }
}

export class LogCounts {
  constructor(private readonly state: { storage: CountStorage }) {}

  // Fact: a Durable Object takes no other request while it waits on its own storage, so a day's counts are read and written as one.
  async fetch(request: Request): Promise<Response> {
    const { install, bytes, day } = (await request.json()) as { install: string; bytes: number; day: string }
    return Response.json(await count(this.state.storage, install, bytes, day))
  }
}

const optionsOf = (env: Env) =>
  relayOptions({
    key: env.OPENROUTER_KEY,
    upstream: env.UPSTREAM,
    models: env.MODELS,
    liveUpstream: env.LIVE_UPSTREAM,
    liveKey: env.LIVE_KEY,
    liveModels: env.LIVE_MODELS,
    secret: env.SECRET,
    calls: env.CALLS,
    logs: bucketLogs(env.LOGS, env.LOG_COUNTS),
    logDays: env.LOG_DAYS,
  })

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    try {
      return relay(optionsOf(env), sockets)(request)
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'The settings make no relay.')
      return notSetUp(request)
    }
  },
  scheduled(_: unknown, env: Env): Promise<void> {
    return pruneLogs(optionsOf(env))
  },
}
