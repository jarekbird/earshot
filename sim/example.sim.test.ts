import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { build, type Plugin } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { LIST_ROW_WIDTH, textWidth } from '../src/index.js'
import { serve, settings } from '../relay/node.js'
import { command } from '../logs/command.js'
import { Simulator } from './simulator.js'

const SDK = '@evenrealities/even_hub_sdk'
const closesFail = (times: number): Plugin => ({
  name: 'glasses that fail to close the microphone',
  setup(bundler) {
    bundler.onResolve({ filter: /^@evenrealities\/even_hub_sdk$/ }, from =>
      from.namespace === 'unclosing' ? undefined : { path: SDK, namespace: 'unclosing' },
    )
    bundler.onLoad({ filter: /.*/, namespace: 'unclosing' }, () => ({
      resolveDir: process.cwd(),
      contents: `export * from '${SDK}'
import { waitForEvenAppBridge as real } from '${SDK}'
export const waitForEvenAppBridge = async () => {
  const bridge = await real()
  const control = bridge.audioControl.bind(bridge)
  let left = ${times}
  bridge.audioControl = (open, ...rest) =>
    !open && left-- > 0 ? Promise.reject(new Error('The close did not go through.')) : control(open, ...rest)
  return bridge
}`,
    }))
  },
})

const RECORDED = readFileSync('src/flux/recorded.jsonl', 'utf8').trim().split('\n')
const LIVE_KEY = 'live-developer'
const PHRASE = 'what only this phone was told'

describe('the example app in the real Even Hub simulator', () => {
  let server: Server
  let relay: Server
  let flux: WebSocketServer
  let url: string
  const sharesNow = new Set<string>()
  beforeAll(async () => {
    flux = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: ({ req }: { req: { headers: Record<string, unknown> } }) =>
        req.headers['cf-aig-authorization'] === `Bearer ${LIVE_KEY}`,
    })
    await new Promise<void>(listening => flux.once('listening', listening))
    flux.on('connection', caller => {
      caller.send(RECORDED[0])
      caller.once('message', () => RECORDED.slice(1).forEach(message => caller.send(message)))
    })
    relay = await serve({
      key: 'sk-developer',
      upstream: 'https://upstream.example',
      live: {
        upstream: `ws://127.0.0.1:${(flux.address() as AddressInfo).port}/v1/account/gateway/workers-ai`,
        key: LIVE_KEY,
        secret: PHRASE,
      },
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (address, init) => {
        const { pathname } = new URL(String(address))
        if (pathname.endsWith('/transcriptions')) return Response.json({ text: HEARD })
        const criteria: Record<string, string> = JSON.parse(String(init?.body)).questions.pick.criteria
        const wanted = Object.keys(criteria).find(id => criteria[id].startsWith('Open note: Voice')) ?? 'none'
        return Response.json({ answers: { pick: { type: 'choice', choice: wanted, probabilities: { [wanted]: 0.95 } } } })
      },
    })
    const bundle = await build({
      entryPoints: ['example/main.ts'],
      tsconfig: 'tsconfig.json',
      bundle: true,
      format: 'esm',
      write: false,
      logLevel: 'silent',
      define: {
        EARSHOT_RELAY: JSON.stringify(`http://127.0.0.1:${(relay.address() as AddressInfo).port}`),
        EARSHOT_TRACE: 'true',
        EARSHOT_LOGS: 'true',
        EARSHOT_CLOUD: '""',
        EARSHOT_CLOUD_APP: '""',
      },
    })
    const script = bundle.outputFiles[0].text
    const page = readFileSync('example/index.html', 'utf8')
    const typed = (secret: string) => page.replace('id="secret"', `id="secret" value="${secret}"`)
    const later = `<script>
      const mine = '${TYPED_YET}' + location.search
      const asking = setInterval(async () => {
        const said = await (await fetch(mine)).text()
        if (!said) return
        clearInterval(asking)
        document.getElementById('secret').value = said
        await fetch(mine, { method: 'POST' })
      }, 200)
    </script>`
    const sharing = `<script>
      const asking = setInterval(async () => {
        if (!(await (await fetch('${SHARE_NOW}' + location.search)).text())) return
        clearInterval(asking)
        const revoke = URL.revokeObjectURL.bind(URL)
        URL.revokeObjectURL = address => (address && console.info('revoked: ' + address), revoke(address))
        const saved = document.getElementById('reported')
        document.getElementById('report').click()
        const again = setInterval(() => {
          if (!saved.href) return
          clearInterval(again)
          document.getElementById('report').click()
        }, 50)
        document.getElementById('share').click()
      }, 200)
    </script>`
    const pages: Record<string, string> = {
      [TYPED]: typed(PHRASE),
      [MISTYPED]: typed(`${PHRASE}, nearly`),
      [SHARE_LATER]: `${typed(PHRASE)}${sharing}`,
    }
    server = createServer((request, response) => {
      const address = request.url ?? ''
      if (address.startsWith(TYPED_YET)) {
        const typing = typings.get(address.slice(TYPED_YET.length))
        if (typing && request.method === 'POST') typing.done = true
        return void response.end(typing?.now ? PHRASE : '')
      }
      if (address.startsWith(SHARE_NOW)) return void response.end(sharesNow.has(address.slice(SHARE_NOW.length)) ? 'yes' : '')
      const wanted = address === '/main.js'
      response.setHeader('content-type', wanted ? 'text/javascript' : 'text/html')
      response.end(wanted ? script : address.startsWith(TYPED_LATER) ? `${page}${later}` : (pages[address.split('?')[0]] ?? page))
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.close()
    relay.closeAllConnections()
    relay.close()
    for (const caller of flux.clients) caller.terminate()
    flux.close()
  })

  const TYPED = '/with-the-secret-typed'
  const HEARD = 'the one about speaking'
  const MISTYPED = '/with-the-secret-mistyped'
  const TYPED_LATER = '/with-the-secret-typed-later'
  const TYPED_YET = '/is-the-secret-typed-yet'
  const SHARE_LATER = '/with-sharing-later'
  const SHARE_NOW = '/share-now'
  const ownLogs = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'earshot-example-logs-'))
    const server = await serve({ logs: settings({ EARSHOT_RELAY_LOGS: dir }).logs, calls: ['logs'], port: 0, hostname: '127.0.0.1' })
    onTestFinished(async () => {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
      rmSync(dir, { recursive: true, force: true })
    })
    const batches = (): string[] => {
      const found: string[] = []
      const walk = (at: string) => {
        for (const entry of readdirSync(at, { withFileTypes: true }))
          if (entry.isDirectory()) walk(join(at, entry.name))
          else found.push(readFileSync(join(at, entry.name), 'utf8'))
      }
      walk(dir)
      return found
    }
    return { dir, batches, flag: `logs=${encodeURIComponent(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)}` }
  }
  const typings = new Map<string, { now: boolean; done: boolean }>()
  const start = async (more = '', mic = false, path = '/') => {
    const sim = await Simulator.start({ url: `${url}${path}#${more}`, limitSeconds: 300, mic })
    onTestFinished(() => sim.stop())
    await sim.shows('Earshot example', 60_000)
    return sim
  }

  it('draws a list, moves the cursor, opens an item and comes back to it', async () => {
    const sim = await start()
    expect(sim.shown()).toEqual(['Earshot example', '> Welcome', 'Voice', 'A long note'])
    expect(sim.menu()).toEqual(['Delete note', 'Tap counter', 'Listen', 'Send', 'Share logs', 'Go back', 'Go home'])
    await sim.input('down')
    await sim.shows('> Voice')
    await sim.input('tap')
    await sim.shows('Hold the touchpad and say')
    await sim.input('double')
    expect(await sim.shows('> Voice')).toEqual(['Earshot example', 'Welcome', '> Voice', 'A long note'])
  })

  it('logs what Earshot and the app did, and nothing of what the glasses show', async () => {
    const sim = await start()
    await sim.input('tap')
    await sim.shows('Earshot draws this list')
    expect((await sim.event('notes.open')).d).toEqual({ notes: 3 })
    expect((await sim.event('app.action')).d).toMatchObject({ id: 'open', via: 'touch', risk: 'safe', outcome: 'done' })
    expect(sim.events().some(e => e.k === 'glasses.input' && e.d.kind === 'tap')).toBe(true)
    const kinds = sim.events().map(e => e.k)
    expect(kinds).toEqual(expect.arrayContaining(['app.boot', 'glasses.draw']))
    expect(JSON.stringify(sim.events())).not.toMatch(/Earshot draws|Welcome|welcome|Earshot example/)
  })

  it('sends its log to the relay only once the wearer turns sharing on, also a detail its group keeps in a shipped build, and nothing of what the glasses show', async () => {
    const { dir, batches, flag } = await ownLogs()
    const mine = `?${randomUUID()}`
    const sim = await start(`shipped&${flag}`, false, `${SHARE_LATER}${mine}`)
    await sim.input('tap')
    await sim.shows('Earshot draws this list')
    await new Promise(wait => setTimeout(wait, 2_000))
    expect(batches()).toEqual([])
    sharesNow.add(mine)
    onTestFinished(() => void sharesNow.delete(mine))
    await vi.waitFor(() => expect(batches().join('\n')).toContain('"k":"notes.open"'), { timeout: 20_000, interval: 250 })
    await vi.waitFor(() => expect(batches().join('\n')).toContain('"k":"notes.report"'), { timeout: 20_000, interval: 250 })
    const report = await sim.logged(/report: /, 10_000)
    expect(report.message).toMatch(/report: \{"k":"log\.report","t":\d+,"v":"example","preset":"production"\} with notes\.report/)
    expect((await sim.logged(/revoked: /, 10_000)).message).toMatch(/^revoked: blob:/)
    expect(batches().join('\n')).not.toMatch(/Earshot draws|Welcome|Earshot example/)
    const read = await command(['--dir', dir, '--jsonl'], { env: {} })
    expect(read.code).toBe(0)
    expect(read.out.map(line => JSON.parse(line).k)).toContain('notes.open')
  })

  it.runIf(process.platform === 'linux')(
    'offers no log sharing in a build whose relay keeps no logs, and still uses its relay for voice',
    async () => {
      const bundle = await build({
        entryPoints: ['example/main.ts'],
        tsconfig: 'tsconfig.json',
        bundle: true,
        format: 'esm',
        write: false,
        logLevel: 'silent',
        define: {
          EARSHOT_RELAY: JSON.stringify(`http://127.0.0.1:${(relay.address() as AddressInfo).port}`),
          EARSHOT_TRACE: 'true',
          EARSHOT_LOGS: 'false',
          EARSHOT_CLOUD: '""',
          EARSHOT_CLOUD_APP: '""',
        },
      })
      const page = readFileSync('example/index.html', 'utf8').replace('id="secret"', `id="secret" value="${PHRASE}"`)
      const server = createServer((request, response) => {
        const wanted = request.url === '/main.js'
        response.setHeader('content-type', wanted ? 'text/javascript' : 'text/html')
        response.end(wanted ? bundle.outputFiles[0].text : page)
      })
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
      onTestFinished(() => void server.close())
      const sim = await Simulator.start({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/#`,
        limitSeconds: 300,
        mic: true,
      })
      onTestFinished(() => sim.stop())
      await sim.shows('Earshot example', 60_000)
      await sim.hold(1_200)
      await sim.shows('Hold the touchpad and say')
      await sim.pick('Go back')
      await sim.shows('Earshot example')
      await sim.pick('Share logs')
      await sim.shows('This build shares no logs')
    },
  )

  it('turns sharing on and off from the glasses, asking first, and shows that it sent', async () => {
    const { flag } = await ownLogs()
    const sim = await start(`log&${flag}`, false, TYPED)
    await sim.pick('Share logs')
    await sim.shows('Share logs?')
    await sim.input('tap')
    await sim.logged(/shared: sent, [1-9]\d* events kept/, 20_000)
    await sim.pick('Stop sharing logs')
    await sim.shows('Stop sharing logs?')
    await sim.input('tap')
    await sim.logged(/shared: off/, 10_000)
  })

  it("runs actions from Even's menu: says why one cannot run, and asks before one that needs it", async () => {
    const sim = await start()
    await sim.pick('Send')
    await sim.shows('Nothing to send')
    await sim.pick('Delete note')
    expect(await sim.shows('Delete note')).toEqual(['Delete note', '> Welcome', 'Voice', 'A long note'])
    await sim.input('tap')
    await sim.shows('Tap to confirm')
    await sim.input('tap')
    expect(await sim.shows('> Voice')).toEqual(['Earshot example', '> Voice', 'A long note'])
  })

  it('pairs for alerts: shows a code, then says the phone is paired once the service says so', async () => {
    const sim = await start('&alerts=waiting|paired')
    await sim.pick('Alerts')
    expect(await sim.shows('1234 5678')).toEqual(['Alerts', 'Open Earshot on your phone and type', '1234 5678'])
    await sim.shows('Alerts from this app reach your phone')
    expect(sim.menu()).toContain('Send a test alert')
  })

  it('pairs through the alerts service it was built with, asking for its own app id', async () => {
    const asked: string[] = []
    let checks = 0
    const service = createServer((request, response) => {
      let body = ''
      request.on('data', part => (body += part))
      request.on('end', () => {
        response.setHeader('access-control-allow-origin', '*')
        response.setHeader('access-control-allow-headers', 'authorization, content-type')
        response.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE')
        response.setHeader('content-type', 'application/json')
        if (request.method === 'OPTIONS') return response.writeHead(204).end()
        if (request.method === 'POST' && request.url === '/v1/pairings') {
          asked.push(JSON.parse(body).app)
          return response.writeHead(201).end(
            JSON.stringify({
              id: 'pair_sim',
              secret: 'sim-secret',
              code: '87654321',
              expiresAt: Date.now() + 600_000,
              phoneAppAt: 'https://phone.example/',
            }),
          )
        }
        if (request.method === 'GET' && request.url === '/v1/pairings/pair_sim' && request.headers.authorization === 'Bearer sim-secret')
          return response.end(JSON.stringify({ state: ++checks > 1 ? 'paired' : 'waiting' }))
        response.writeHead(404).end('{}')
      })
    })
    await new Promise<void>(done => service.listen(0, '127.0.0.1', done))
    onTestFinished(() => void service.close())
    const bundle = await build({
      entryPoints: ['example/main.ts'],
      tsconfig: 'tsconfig.json',
      bundle: true,
      format: 'esm',
      write: false,
      logLevel: 'silent',
      define: {
        EARSHOT_RELAY: '""',
        EARSHOT_TRACE: 'true',
        EARSHOT_LOGS: 'true',
        EARSHOT_CLOUD: JSON.stringify(`http://127.0.0.1:${(service.address() as AddressInfo).port}`),
        EARSHOT_CLOUD_APP: '"app_example"',
      },
    })
    const page = readFileSync('example/index.html', 'utf8')
    const server = createServer((request, response) => {
      const wanted = request.url === '/main.js'
      response.setHeader('content-type', wanted ? 'text/javascript' : 'text/html')
      response.end(wanted ? bundle.outputFiles[0].text : page)
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    onTestFinished(() => void server.close())
    const sim = await Simulator.start({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/#`, limitSeconds: 300 })
    onTestFinished(() => sim.stop())
    await sim.shows('Earshot example', 60_000)
    await sim.pick('Alerts')
    expect(await sim.shows('https://phone.example')).toEqual([
      'Alerts',
      'Open Earshot on your phone and type',
      '8765 4321',
      'First time? Get Earshot at',
      'https://phone.example',
    ])
    await sim.shows('Alerts from this app reach your phone')
    expect(asked).toEqual(['app_example'])
    await sim.logged('paired: pair_sim')
  })

  it('scrolls a long text, and hands taps to a screen of boxes', async () => {
    const sim = await start()
    await sim.input('down')
    await sim.input('down')
    await sim.shows('> A long note')
    await sim.input('tap')
    await sim.shows('Line 9 of a long note.')
    await sim.input('down')
    await sim.shows('Line 11 of a long note.')
    await sim.input('double')
    await sim.shows('Earshot example')
    await sim.pick('Tap counter')
    await sim.shows('Taps: 0')
    await sim.input('tap')
    await sim.shows('Taps: 1')
  })

  it.runIf(process.platform === 'linux')("hears a hold: runs what the words ask for, and hands the rest to the app's agent", async () => {
    const sim = await start('&say=open%20voice|remember%20buy%20milk', true)
    await sim.hold(1_200)
    await sim.shows('Hold the touchpad and say')
    await sim.input('double')
    await sim.shows('Earshot example')
    await sim.hold(1_200)
    const lines = await sim.shows('Saved')
    expect(lines.slice(0, 5)).toEqual(['Earshot example', '> Welcome', 'Voice', 'A long note', 'buy milk'])
    expect(lines.slice(5).map(line => line.replace(/[╭╮╰╯─│]/g, '').trim())).toEqual(['', 'Saved', ''])
  })

  it.runIf(process.platform === 'linux')('names a long note that was said by the words that fit a row of the list', async () => {
    const words = 'the quarterly numbers for every region before the board meets on the first Thursday of next month'.split(' ')
    const sim = await start(`&say=${encodeURIComponent(`remember ${words.join(' ')}`)}`, true)
    await sim.hold(1_200)
    const row = (await sim.shows('Saved'))[4]
    const shown = row.split(' ')
    expect(shown).toEqual(words.slice(0, shown.length))
    expect(textWidth(row)).toBeLessThanOrEqual(LIST_ROW_WIDTH)
    expect(textWidth(words.slice(0, shown.length + 1).join(' '))).toBeGreaterThan(LIST_ROW_WIDTH)
  })

  it.runIf(process.platform === 'linux')(
    'notes for its developer what the model made of the words: the action, its target, and whether the navigator will be sure',
    async () => {
      const sim = await start('&say=open%20voice|note', true)
      await sim.hold(1_200)
      await sim.logged('decided: open voice')
      await sim.shows('Hold the touchpad and say')
      await sim.input('double')
      await sim.shows('Earshot example')
      await sim.hold(1_200)
      await sim.logged('decided: open (not sure)')
    },
  )

  it.runIf(process.platform === 'linux')('notes "choose this one" as the row it stands for, as the navigator will run it', async () => {
    const sim = await start('&say=choose%20this%20one%20please', true)
    await sim.hold(1_200)
    await sim.logged('decided: open welcome')
    await sim.shows('Earshot draws this list')
  })

  it.runIf(process.platform === 'linux')("turns the navigator's choice down at a swipe: the words go to the app's agent", async () => {
    const sim = await start('&say=remember%20to%20delete%20welcome', true)
    await sim.hold(1_200)
    await sim.shows('Swipe: Keep as a note')
    await sim.input('down')
    const lines = await sim.shows('Saved')
    expect(lines.slice(0, 5)).toEqual(['Earshot example', '> Welcome', 'Voice', 'A long note', 'to delete welcome'])
  })

  it.runIf(process.platform === 'linux')('listens for as long as a screen is open, and still takes a hold meanwhile', async () => {
    const sim = await start('&say=go%20back', true)
    await sim.pick('Listen')
    await sim.shows('Listening')
    const heardSome = () => (sim.shown().some(line => /: [1-9]\d* s$/.test(line)) ? true : undefined)
    await sim.until('a second of sound to be counted', heardSome, 30_000)
    expect((await sim.event(e => e.k === 'notes.mic' && e.d.open === true)).d).toEqual({ open: true })
    expect(sim.events().some(e => e.k === 'notes.break')).toBe(true)
    await sim.hold(1_200)
    await sim.shows('Earshot example')
  })

  it.runIf(process.platform === 'linux')(
    'says on its home screen that the microphone may still be on while the glasses fail to close it',
    async () => {
      const bundle = await build({
        entryPoints: ['example/main.ts'],
        tsconfig: 'tsconfig.json',
        bundle: true,
        format: 'esm',
        write: false,
        logLevel: 'silent',
        define: { EARSHOT_RELAY: '""', EARSHOT_TRACE: 'true', EARSHOT_LOGS: 'true', EARSHOT_CLOUD: '""', EARSHOT_CLOUD_APP: '""' },
        plugins: [closesFail(3)],
      })
      const page = readFileSync('example/index.html', 'utf8')
      const unclosing = createServer((request, response) => {
        const wanted = request.url === '/main.js'
        response.setHeader('content-type', wanted ? 'text/javascript' : 'text/html')
        response.end(wanted ? bundle.outputFiles[0].text : page)
      })
      await new Promise<void>(done => unclosing.listen(0, '127.0.0.1', done))
      onTestFinished(() => void unclosing.close())
      const sim = await Simulator.start({
        url: `http://127.0.0.1:${(unclosing.address() as AddressInfo).port}/`,
        limitSeconds: 300,
        mic: true,
      })
      onTestFinished(() => sim.stop())
      await sim.shows('Earshot example', 60_000)
      await sim.pick('Listen')
      await sim.shows('Listening')
      await sim.input('double')
      await sim.shows('The microphone may still be on')
      await sim.shows('Earshot example')
    },
  )

  it.runIf(process.platform === 'linux')('shows live speech turn by turn while a screen listens', async () => {
    const sim = await start('&live=hello%20there|how%20are%20you', true)
    await sim.pick('Listen')
    await sim.shows('Listening')
    await sim.logged(/Someone: hello \.\.\./, 30_000)
    await sim.shows('Someone: how are you', 30_000)
    await sim.until(
      'both turns to be shown as finished',
      () => (sim.shown().some(line => line.endsWith('how are you')) ? true : undefined),
      30_000,
    )
    expect(sim.shown().filter(line => line.startsWith('Someone:'))).toEqual(['Someone: hello there', 'Someone: how are you'])
  })

  it.runIf(process.platform === 'linux')("says that words are off when the secret typed on the phone is not the relay's", async () => {
    const sim = await start('', true, MISTYPED)
    await sim.pick('Listen')
    await sim.shows('Listening')
    await sim.shows('Words are off', 30_000)
  })

  it.runIf(process.platform === 'linux')('keeps the newest words on the glasses when what was said no longer fits', async () => {
    const long = Array.from({ length: 22 }, (_, at) => `word${at}`).join('%20')
    const sim = await start(`&live=${long}|${long}|${long}|and%20the%20last`, true)
    await sim.pick('Listen')
    await sim.shows('Listening')
    await sim.shows('Someone: and the last', 60_000)
  })

  it.runIf(process.platform === 'linux')('marks a turn that a hold cut off', async () => {
    const words = Array.from({ length: 80 }, (_, at) => `w${at}`).join('%20')
    const sim = await start(`&say=zzz%20qqq&live=${words}`, true)
    await sim.pick('Listen')
    await sim.shows('Listening')
    await sim.shows('Someone: w0', 30_000)
    await sim.hold(1_200)
    await sim.shows('(cut)', 30_000)
  })

  it.runIf(process.platform === 'linux')(
    "shows what Flux says through the developer's relay, once the secret is typed on the phone",
    async () => {
      const sim = await start('', true, TYPED)
      await sim.pick('Listen')
      await sim.shows('Listening')
      await sim.shows('Someone: Good morning.', 30_000)
    },
  )

  it.runIf(process.platform === 'linux')(
    "sends a hold through the developer's relay, once the secret is typed on the phone: speech to words, then Jev's pick",
    async () => {
      const sim = await start('', true, TYPED)
      await sim.hold(1_200)
      await sim.shows('Hold the touchpad and say')
    },
  )

  it.runIf(process.platform === 'linux')('says that voice is off at a hold with no secret typed', async () => {
    const sim = await start('', true)
    await sim.hold(1_200)
    await sim.shows('Voice is off for now')
    expect((await sim.event('notes.heard')).d).toMatchObject({ outcome: 'failed', err: expect.stringMatching(/Error$/) })
  })

  it.runIf(process.platform === 'linux')(
    'takes the secret that is typed while the app runs: the hold after it goes through, with no wait',
    async () => {
      const typing = { now: false, done: false }
      const mine = `?${randomUUID()}`
      typings.set(mine, typing)
      onTestFinished(() => void typings.delete(mine))
      const sim = await start('', true, `${TYPED_LATER}${mine}`)
      await sim.hold(1_200)
      await sim.shows('Voice is off for now')
      typing.now = true
      await vi.waitFor(() => expect(typing.done).toBe(true), { timeout: 10_000, interval: 100 })
      await sim.hold(1_200)
      await sim.shows('Hold the touchpad and say')
    },
  )
})

describe('the example app while its relay cannot reach the speech service', () => {
  const STALE_BYTES = 3 * 32_000
  const HELD_BYTES = 10 * 32_000

  async function site(gate: { down: boolean; firsts: number[] }) {
    const flux = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: ({ req }: { req: { headers: Record<string, unknown> } }) =>
        !gate.down && req.headers['cf-aig-authorization'] === `Bearer ${LIVE_KEY}`,
    })
    await new Promise<void>(listening => flux.once('listening', listening))
    flux.on('connection', caller => {
      let heard = 0
      caller.send(RECORDED[0])
      caller.on('message', (data: Buffer) => {
        if (heard === 0) RECORDED.slice(1).forEach(message => caller.send(message))
        heard += data.length
      })
      setTimeout(() => gate.firsts.push(heard), 300)
    })
    const relay = await serve({
      live: {
        upstream: `ws://127.0.0.1:${(flux.address() as AddressInfo).port}/v1/account/gateway/workers-ai`,
        key: LIVE_KEY,
        secret: PHRASE,
      },
      port: 0,
      hostname: '127.0.0.1',
    })
    const bundle = await build({
      entryPoints: ['example/main.ts'],
      tsconfig: 'tsconfig.json',
      bundle: true,
      format: 'esm',
      write: false,
      logLevel: 'silent',
      define: {
        EARSHOT_RELAY: JSON.stringify(`http://127.0.0.1:${(relay.address() as AddressInfo).port}`),
        EARSHOT_TRACE: 'true',
        EARSHOT_LOGS: 'true',
        EARSHOT_CLOUD: '""',
        EARSHOT_CLOUD_APP: '""',
      },
    })
    const page = readFileSync('example/index.html', 'utf8').replace('id="secret"', `id="secret" value="${PHRASE}"`)
    const server = createServer((request, response) => {
      const wanted = request.url === '/main.js'
      response.setHeader('content-type', wanted ? 'text/javascript' : 'text/html')
      response.end(wanted ? bundle.outputFiles[0].text : page)
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    onTestFinished(() => {
      server.close()
      relay.close()
      for (const caller of flux.clients) caller.terminate()
      flux.close()
    })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/#`
  }

  it.runIf(process.platform === 'linux')(
    'says no words are coming, takes them up again when it can, and sends only the last seconds it held',
    async () => {
      const gate = { down: true, firsts: [] as number[] }
      const sim = await Simulator.start({ url: await site(gate), limitSeconds: 300, mic: true })
      onTestFinished(() => sim.stop())
      await sim.shows('Earshot example', 60_000)
      await sim.pick('Listen')
      await sim.shows('Listening')
      await sim.shows('No words for now', 30_000)
      await new Promise(longer => setTimeout(longer, 12_000))
      gate.down = false
      await sim.shows('Someone: Good morning.', 40_000)
      expect(sim.shown().join(' ')).not.toContain('No words for now')
      await vi.waitFor(() => expect(gate.firsts).toHaveLength(1), { timeout: 5_000 })
      expect(gate.firsts[0]).toBeGreaterThan(0)
      expect(gate.firsts[0]).toBeLessThan((STALE_BYTES + HELD_BYTES) / 2)
    },
    120_000,
  )
})
