import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Miniflare } from '../workerd/runtime.js'
import { serve, settings } from './node.js'

const KEY = 'sk-developer'
const BUSY = 'typesafe/jev-1.14'

const ROOT = join(import.meta.dirname, '..')
let worker = ''
beforeAll(async () => {
  const built = await build({
    entryPoints: [join(ROOT, 'example/worker.ts')],
    tsconfig: join(ROOT, 'tsconfig.json'),
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  worker = built.outputFiles[0].text
})

const closing: (() => unknown)[] = []
afterAll(async () => void (await Promise.all(closing.splice(0).map(close => close()))))

async function upstream(): Promise<string> {
  const server = createServer((incoming, outgoing) => {
    const parts: Buffer[] = []
    incoming.on('data', part => parts.push(part))
    incoming.on('end', () => {
      const body = Buffer.concat(parts).toString()
      const busy = body.includes(BUSY)
      outgoing.writeHead(busy ? 429 : 200, { 'content-type': 'application/json', 'x-upstream': 'secret' })
      outgoing.end(JSON.stringify({ path: incoming.url, key: incoming.headers.authorization, body }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  closing.push(() => server.close())
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

type Host = (path: string, init: RequestInit, asksFirst?: boolean) => Promise<Response>

// Fact: a runtime with no proxy before it gives up on an upload it was not going to read, and the caller may see that before the answer.
const askingFirst = (address: string, init: RequestInit): Promise<Response> =>
  new Promise((resolve, reject) => {
    const body = Buffer.from(String(init.body))
    const call = request(address, {
      method: init.method,
      headers: { ...(init.headers as Record<string, string>), 'content-length': body.length, expect: '100-continue' },
    })
    call.on('continue', () => call.end(body))
    call.on('error', reject)
    call.on('response', answer => {
      const parts: Buffer[] = []
      answer.on('data', part => parts.push(part))
      answer.on('end', () => {
        call.destroy()
        const headers = Object.entries(answer.headers).flatMap(([name, value]) =>
          typeof value === 'string' ? [[name, value] as [string, string]] : [],
        )
        resolve(new Response(Buffer.concat(parts), { status: answer.statusCode, headers }))
      })
    })
    call.flushHeaders()
  })

async function inWorkerd(to: string, models?: string, secret?: string, calls?: string): Promise<string> {
  const runtime = new Miniflare({
    modules: true,
    script: worker,
    compatibilityDate: '2026-07-01',
    bindings: {
      OPENROUTER_KEY: KEY,
      UPSTREAM: to,
      ...(models ? { MODELS: models } : {}),
      ...(secret ? { SECRET: secret } : {}),
      ...(calls ? { CALLS: calls } : {}),
    },
  })
  closing.push(() => runtime.dispose())
  return (await runtime.ready).href.replace(/\/$/, '')
}

async function start(to: string, models?: string, secret?: string, calls?: string): Promise<Record<string, Host>> {
  const server = await serve({
    ...settings({
      EARSHOT_RELAY_KEY: KEY,
      EARSHOT_RELAY_UPSTREAM: to,
      ...(models ? { EARSHOT_RELAY_MODELS: models } : {}),
      ...(secret ? { EARSHOT_RELAY_SECRET: secret } : {}),
      ...(calls ? { EARSHOT_RELAY_CALLS: calls } : {}),
    }),
    port: 0,
    hostname: '127.0.0.1',
  })
  closing.push(() => server.close())
  const node = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const edge = await inWorkerd(to, models, secret, calls)
  return {
    'the Node server': (path, init, asks) => (asks ? askingFirst : fetch)(`${node}${path}`, init),
    "the Worker, in Cloudflare's own runtime": (path, init, asks) => (asks ? askingFirst : fetch)(`${edge}${path}`, init),
  }
}

const started = new Map<string, Promise<Record<string, Host>>>()
const hosts = (models = '', secret = '', calls = ''): Promise<Record<string, Host>> => {
  const set = `${models}|${secret}|${calls}`
  if (!started.has(set))
    started.set(
      set,
      upstream().then(to => start(to, models || undefined, secret || undefined, calls || undefined)),
    )
  return started.get(set)!
}

const SEEN = ['content-type', 'access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers', 'x-upstream']

async function seen(response: Response) {
  return {
    status: response.status,
    headers: Object.fromEntries(SEEN.map(name => [name, response.headers.get(name)])),
    body: await response.text(),
  }
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})
const SPEECH = '/api/v1/audio/transcriptions'
const WHISPER = 'openai/whisper-large-v3-turbo'

const PHRASE = 'a phrase of the developer'
const CALLS: {
  name: string
  models?: string
  secret?: string
  calls?: string
  path: string
  init: RequestInit
  status: number
  asksFirst?: boolean
  says?: string
}[] = [
  { name: 'forward a call with the key', path: SPEECH, init: post({ model: WHISPER, input_audio: 'UklGR', stream: true }), status: 200 },
  { name: "answer a browser's first check", path: '/api/alpha/decisions', init: { method: 'OPTIONS' }, status: 204 },
  { name: 'refuse a path Earshot never calls', path: '/api/v1/keys', init: post({ model: WHISPER }), status: 404 },
  { name: 'refuse another method', path: SPEECH, init: { method: 'GET' }, status: 405 },
  { name: 'refuse a body that is not a JSON object', path: SPEECH, init: post('[1]'), status: 400 },
  {
    name: 'refuse a body over the limit, before a caller that asks first has sent it',
    path: SPEECH,
    init: post({ model: WHISPER, input_audio: 'a'.repeat(4_000_001) }),
    status: 413,
    asksFirst: true,
  },
  { name: 'refuse a model nobody listed', path: SPEECH, init: post({ model: 'other/model' }), status: 400 },
  {
    name: "answer the upstream's refusal by its status and with none of its words",
    path: '/api/alpha/decisions',
    init: post({ model: BUSY, state: 'what the user said' }),
    status: 429,
    says: '{"error":"The upstream answered 429."}',
  },
  { name: 'forward a model the developer listed', models: 'a/one, b/two', path: SPEECH, init: post({ model: 'b/two' }), status: 200 },
  {
    name: 'turn away a call that does not say the secret they were given, with no live speech set up',
    secret: PHRASE,
    path: SPEECH,
    init: post({ model: WHISPER, input_audio: 'UklGR' }),
    status: 401,
  },
  {
    name: 'forward a call that says the secret, and keep the secret to themselves',
    secret: PHRASE,
    path: SPEECH,
    init: post({ model: WHISPER, input_audio: 'UklGR', secret: PHRASE }),
    status: 200,
  },
  {
    name: 'forward a call the developer named',
    models: 'a/one',
    calls: 'decide',
    path: '/api/alpha/decisions',
    init: post({ model: 'a/one' }),
    status: 200,
  },
  { name: 'refuse a call the developer did not name', calls: 'decide', path: SPEECH, init: post({ model: WHISPER }), status: 404 },
  {
    name: 'refuse the logs call when they were given no log store',
    path: '/v1/logs/0123456789abcdef0123456789abcdef',
    init: post({ events: [{ t: Date.now(), s: 'a', n: 1, k: 'app.boot', l: 'info', d: {} }] }),
    status: 404,
  },
  {
    name: "refuse Earshot's own model once the developer lists others",
    models: 'a/one',
    path: SPEECH,
    init: post({ model: WHISPER }),
    status: 400,
  },
]

describe('the Node server and the Worker follow the upstream of a call nowhere else', () => {
  it('both answer that the upstream could not be reached, and the other address hears nothing', async () => {
    const heard: string[] = []
    const elsewhere = createServer((incoming, outgoing) => {
      heard.push(`${incoming.method} ${incoming.headers.authorization}`)
      outgoing.end('{}')
    })
    await new Promise<void>(resolve => elsewhere.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => void elsewhere.close())
    const moved = createServer((_incoming, outgoing) => {
      outgoing
        .writeHead(307, { location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/api/v1/audio/transcriptions` })
        .end()
    })
    await new Promise<void>(resolve => moved.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => void moved.close())
    const to = `http://127.0.0.1:${(moved.address() as AddressInfo).port}`
    const init = post({ model: WHISPER, input_audio: 'UklGR' })
    const answers = await Promise.all(Object.values(await start(to)).map(async host => seen(await host(SPEECH, init))))
    expect(answers.map(answer => answer.status)).toEqual([502, 502])
    expect(heard).toEqual([])
  })
})

describe('settings that make no relay', () => {
  it.each([
    ['no key for the calls', {}, {}],
    [
      'a call the relay does not know',
      { OPENROUTER_KEY: KEY, CALLS: 'decisions' },
      { EARSHOT_RELAY_KEY: KEY, EARSHOT_RELAY_CALLS: 'decisions' },
    ],
  ])(
    'with %s: the Node server does not start, and the Worker, which cannot refuse to start, says so in a way any page can read',
    async (_what, bindings, env) => {
      const to = 'https://upstream.example'
      expect(() => serve({ ...settings({ ...env, EARSHOT_RELAY_UPSTREAM: to }), port: 0, hostname: '127.0.0.1' })).toThrow()
      const runtime = new Miniflare({
        modules: true,
        script: worker,
        compatibilityDate: '2026-07-01',
        bindings: { ...bindings, UPSTREAM: to },
      })
      onTestFinished(() => runtime.dispose())
      const at = (await runtime.ready).href.replace(/\/$/, '')
      const [first, call] = [
        await seen(await fetch(`${at}${SPEECH}`, { method: 'OPTIONS' })),
        await seen(await fetch(`${at}${SPEECH}`, post({ model: WHISPER }))),
      ]
      expect([first.status, first.headers['access-control-allow-origin'], first.headers['access-control-allow-methods']]).toEqual([
        204,
        '*',
        'POST',
      ])
      expect([call.status, call.headers['access-control-allow-origin'], call.body]).toEqual([
        501,
        '*',
        '{"error":"This relay is not set up."}',
      ])
    },
  )
})

describe('the Node server and the Worker are one relay', () => {
  it.each(CALLS)('both $name', async ({ models, secret, calls, path, init, status, asksFirst, says }) => {
    const answers = await Promise.all(
      Object.values(await hosts(models, secret, calls)).map(async host => seen(await host(path, init, asksFirst))),
    )
    for (const answer of answers) expect(answer.status).toBe(status)
    if (says !== undefined) expect(answers[0].body).toBe(says)
    expect(answers[1]).toEqual(answers[0])
    if (secret && status === 200) expect(answers[0].body).not.toContain(secret)
  })

  it('read their settings through one function, whose type names every setting a host must pass', () => {
    for (const file of ['example/worker.ts', 'relay/node.ts']) {
      const text = readFileSync(join(import.meta.dirname, '..', file), 'utf8')
      expect(text, file).toMatch(/\brelayOptions\(\{/)
      expect(text.match(/\brelay\(/g)?.length, file).toBe(1)
    }
  })
})

describe('the caller Earshot ships, where a Worker makes the calls', () => {
  const CALLER = `
    import { openRouter } from './src/openrouter/openrouter.js'
    import { SayError } from './src/say.js'
    export default {
      async fetch(request: Request, env: { DIRECT: string; MOVED: string; SECRET: string }) {
        const host = new URL(request.url).pathname === '/moved' ? env.MOVED : env.DIRECT
        try {
          return Response.json({ text: await openRouter({ host, secret: env.SECRET }).compact('shift notes', 40) })
        } catch (error) {
          return Response.json({ failed: error instanceof SayError ? error.say : String(error) })
        }
      },
    }`

  it("reaches a relay that asks for a secret from Cloudflare's own runtime, and follows it to no other address", async () => {
    const listening = async (answer: Parameters<typeof createServer>[1]) => {
      const server = createServer(answer)
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      onTestFinished(() => void server.close())
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }
    const heard: string[] = []
    const said: string[] = []
    const elsewhere = await listening((incoming, outgoing) => {
      heard.push(`${incoming.method} ${incoming.url}`)
      outgoing.end('{}')
    })
    const direct = await listening((incoming, outgoing) => {
      const parts: Buffer[] = []
      incoming.on('data', part => parts.push(part))
      incoming.on('end', () => {
        said.push(JSON.parse(Buffer.concat(parts).toString()).secret)
        outgoing
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ choices: [{ message: { content: 'short' } }] }))
      })
    })
    const moved = await listening(
      (_incoming, outgoing) => void outgoing.writeHead(307, { location: `${elsewhere}/api/v1/chat/completions` }).end(),
    )
    const built = await build({
      stdin: { contents: CALLER, resolveDir: ROOT, loader: 'ts' },
      tsconfig: join(ROOT, 'tsconfig.json'),
      bundle: true,
      format: 'esm',
      write: false,
      logLevel: 'silent',
    })
    const runtime = new Miniflare({
      modules: true,
      script: built.outputFiles[0].text,
      compatibilityDate: '2026-07-01',
      bindings: { DIRECT: direct, MOVED: moved, SECRET: PHRASE },
    })
    onTestFinished(() => runtime.dispose())
    const at = (await runtime.ready).href.replace(/\/$/, '')
    const answers = [await (await fetch(`${at}/direct`)).json(), await (await fetch(`${at}/moved`)).json()]
    expect(answers).toEqual([{ text: 'short' }, { failed: 'No connection' }])
    expect([said, heard]).toEqual([[PHRASE], []])
  })
})

describe('the Node server and the Worker keep logs alike', () => {
  const DAY_MS = 86_400_000
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const install = () => [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('')
  const event = (n = 1) => ({ t: Date.now(), s: 'k3f9', n, k: 'glasses.slow', l: 'warn', d: { ms: 1840 } })
  const KEY = /^d\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{32}\/\d{9}-[0-9a-f]{8}\.jsonl$/

  interface Keeper {
    post(install: string, body: unknown): Promise<Response>
    kept(): Promise<Record<string, string>>
    keys(): Promise<string[]>
    plant(key: string, body: string): Promise<void>
  }

  async function keepers(secret?: string): Promise<Keeper[]> {
    const root = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const server = await serve({
      ...settings({ EARSHOT_RELAY_LOGS: root, ...(secret ? { EARSHOT_RELAY_SECRET: secret } : {}) }),
      port: 0,
      hostname: '127.0.0.1',
    })
    onTestFinished(() => void server.close())
    const node = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const runtime = new Miniflare({
      modules: true,
      script: worker,
      compatibilityDate: '2026-07-01',
      bindings: secret ? { SECRET: secret } : {},
      r2Buckets: ['LOGS'],
      durableObjects: { LOG_COUNTS: { className: 'LogCounts', useSQLite: true } },
    })
    onTestFinished(() => runtime.dispose())
    const edge = (await runtime.ready).href.replace(/\/$/, '')
    const bucket = (await runtime.getR2Bucket('LOGS')) as unknown as {
      put(key: string, body: string): Promise<unknown>
      get(key: string): Promise<{ text(): Promise<string> } | null>
      list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>
    }
    const sent = (at: string) => (to: string, body: unknown) => fetch(`${at}/v1/logs/${to}`, post(body))
    return [
      {
        post: sent(node),
        async kept() {
          return Object.fromEntries((await this.keys()).map(key => [key, readFileSync(join(root, key), 'utf8')]))
        },
        async keys() {
          return readdirSync(root, { recursive: true, encoding: 'utf8' })
            .filter(file => file.endsWith('.jsonl'))
            .map(file => file.replaceAll('\\', '/'))
        },
        async plant(key, body) {
          mkdirSync(dirname(join(root, key)), { recursive: true })
          writeFileSync(join(root, key), body)
        },
      },
      {
        post: sent(edge),
        async kept() {
          const keys = await this.keys()
          return Object.fromEntries(await Promise.all(keys.map(async key => [key, (await (await bucket.get(key))?.text()) ?? ''])))
        },
        async keys() {
          const keys: string[] = []
          let cursor: string | undefined
          do {
            const page = await bucket.list({ prefix: 'd/', ...(cursor ? { cursor } : {}) })
            keys.push(...page.objects.map(({ key }) => key))
            cursor = page.truncated ? page.cursor : undefined
          } while (cursor)
          return keys
        },
        async plant(key, body) {
          await bucket.put(key, body)
        },
      },
    ]
  }

  it('both keep a batch under its day and its install, as the same lines, and answer 204 with nothing else', async () => {
    const to = install()
    const events = [event(1), event(2)]
    const answers = await Promise.all(
      (await keepers()).map(async host => ({ ...(await seen(await host.post(to, { events }))), kept: await host.kept() })),
    )
    for (const { status, body, headers, kept } of answers) {
      expect([status, body, headers['access-control-allow-origin']]).toEqual([204, '', '*'])
      expect(Object.keys(kept)).toEqual([expect.stringMatching(KEY)])
      expect(Object.keys(kept)[0]).toContain(`/${to}/`)
      expect(Object.values(kept)).toEqual([`${events.map(one => JSON.stringify(one)).join('\n')}\n`])
    }
  })

  it('both refuse a batch with one wrong event whole, and keep nothing of it', async () => {
    const events = [event(1), { ...event(2), k: 'forged\nline' }]
    const hosts = await keepers()
    const answers = await Promise.all(
      hosts.map(async host => ({ status: (await host.post(install(), { events })).status, kept: await host.kept() })),
    )
    expect(answers).toEqual([
      { status: 400, kept: {} },
      { status: 400, kept: {} },
    ])
  })

  it('both ask for the secret they were given, and keep none of it', async () => {
    const hosts = await keepers(PHRASE)
    const to = install()
    const answers = await Promise.all(
      hosts.map(async host => [
        (await host.post(to, { events: [event()] })).status,
        (await host.post(to, { secret: 'not the phrase of the developer', events: [event()] })).status,
        (await host.post(to, { secret: PHRASE, events: [event()] })).status,
        Object.values(await host.kept()),
      ]),
    )
    for (const [first, wrong, right, kept] of answers as [number, number, number, string[]][]) {
      expect([first, wrong, right, kept.length]).toEqual([401, 401, 204, 1])
      expect(kept[0]).not.toContain(PHRASE)
    }
  })

  it('both refuse an install its 601st batch of the day, and keep nothing more of it, while another install still sends', async () => {
    const hosts = await keepers()
    const answers = await Promise.all(
      hosts.map(async host => {
        const to = install()
        const statuses: number[] = []
        for (let sent = 0; sent < 600; sent += 50)
          statuses.push(
            ...(await Promise.all(
              Array.from({ length: 50 }, (_, n) => host.post(to, { events: [event(sent + n)] }).then(answer => answer.status)),
            )),
          )
        const past = (await host.post(to, { events: [event(600)] })).status
        const other = (await host.post(install(), { events: [event()] })).status
        return { stored: statuses.filter(status => status === 204).length, past, other, kept: (await host.keys()).length }
      }),
    )
    expect(answers).toEqual(Array(2).fill({ stored: 600, past: 429, other: 204, kept: 601 }))
  }, 60_000)

  it('both delete the batches of days older than they keep at the first batch of a day, and only those', async () => {
    const hosts = await keepers()
    const old = `d/${day(Date.now() - 40 * DAY_MS)}/${install()}/000000000-00000000.jsonl`
    const recent = `d/${day(Date.now() - 2 * DAY_MS)}/${install()}/000000000-00000000.jsonl`
    const answers = await Promise.all(
      hosts.map(async host => {
        await host.plant(old, '{}\n')
        await host.plant(recent, '{}\n')
        const status = (await host.post(install(), { events: [event()] })).status
        const kept = await host.keys()
        return { status, old: kept.includes(old), recent: kept.includes(recent), count: kept.length }
      }),
    )
    expect(answers).toEqual(Array(2).fill({ status: 204, old: false, recent: true, count: 2 }))
  })

  it('both delete the days older than they keep while no batch comes: the Worker on its schedule, the Node server as it starts and every hour', async () => {
    const old = (ago: number) => `d/${day(Date.now() - ago * DAY_MS)}/${install()}/000000000-00000000.jsonl`
    const recent = `d/${day(Date.now() - 2 * DAY_MS)}/${install()}/000000000-00000000.jsonl`
    const [first, later] = [old(40), old(9)]
    const root = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const files = () =>
      readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.jsonl'))
        .map(file => file.split(sep).join('/'))
    const plant = (key: string) => {
      mkdirSync(dirname(join(root, key)), { recursive: true })
      writeFileSync(join(root, key), '{}\n')
    }
    plant(first)
    plant(recent)
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    onTestFinished(() => void vi.useRealTimers())
    const server = await serve({ ...settings({ EARSHOT_RELAY_LOGS: root, EARSHOT_RELAY_LOG_DAYS: '7' }), port: 0, hostname: '127.0.0.1' })
    onTestFinished(() => void server.close())
    await expect.poll(files).toEqual([recent])
    plant(later)
    await vi.advanceTimersByTimeAsync(3_600_000)
    await expect.poll(files).toEqual([recent])

    const runtime = new Miniflare({
      modules: true,
      script: worker,
      compatibilityDate: '2026-07-01',
      bindings: { LOG_DAYS: '7' },
      r2Buckets: ['LOGS'],
      durableObjects: { LOG_COUNTS: { className: 'LogCounts', useSQLite: true } },
    })
    onTestFinished(() => runtime.dispose())
    await runtime.ready
    const bucket = (await runtime.getR2Bucket('LOGS')) as unknown as {
      put(key: string, body: string): Promise<unknown>
      list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>
    }
    for (const key of [first, later, recent]) await bucket.put(key, '{}\n')
    const ran = await ((await runtime.getWorker()) as unknown as { scheduled(options: object): Promise<{ outcome: string }> }).scheduled({})
    const kept = (await bucket.list({ prefix: 'd/' })).objects.map(({ key }) => key)
    expect([ran.outcome, kept]).toEqual(['ok', [recent]])
  })

  it('make no relay from a number of days that is not one, and the Worker none from a bucket without its counts', async () => {
    expect(() => settings({ EARSHOT_RELAY_LOGS: tmpdir(), EARSHOT_RELAY_LOG_DAYS: 'thirty' })).toThrow('whole number of days')
    const counts = { LOG_COUNTS: { className: 'LogCounts', useSQLite: true } }
    const made: [Record<string, unknown>, number][] = [
      [{ bindings: { LOG_DAYS: 'thirty' }, r2Buckets: ['LOGS'], durableObjects: counts }, 501],
      [{ bindings: {}, r2Buckets: ['LOGS'] }, 501],
      [{ bindings: {}, durableObjects: counts }, 501],
      [{ bindings: { LOG_DAYS: '7' }, r2Buckets: ['LOGS'], durableObjects: counts }, 204],
    ]
    const statuses = []
    for (const [more] of made) {
      const runtime = new Miniflare({ modules: true, script: worker, compatibilityDate: '2026-07-01', ...more })
      onTestFinished(() => runtime.dispose())
      const at = (await runtime.ready).href.replace(/\/$/, '')
      statuses.push((await fetch(`${at}/v1/logs/${install()}`, post({ events: [event()] }))).status)
    }
    expect(statuses).toEqual(made.map(([, status]) => status))
  })
})
