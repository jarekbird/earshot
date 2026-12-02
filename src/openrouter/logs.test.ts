import { describe, expect, it } from 'vitest'
import { relayLogs } from './logs.js'

const INSTALL = '0123456789abcdef0123456789abcdef'
const SECRET = 'a phrase of the developer'
const LINES = [
  JSON.stringify({ t: 1, s: 'k3f9', n: 1, k: 'glasses.slow', l: 'warn', d: { ms: 1840 } }),
  JSON.stringify({ t: 2, s: 'k3f9', n: 2, k: 'app.boot', l: 'info', d: {} }),
]

function relayed(...answers: (Response | Error)[]) {
  const sent: { url: string; init: RequestInit }[] = []
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} })
    const answer = answers.shift() ?? new Response(null, { status: 204 })
    if (answer instanceof Error) throw answer
    return answer
  }
  return { sent, fetcher }
}
const signal = () => new AbortController().signal

describe('the logs transport to a relay', () => {
  it('posts the lines as the events of one JSON object to the install, and says what the relay answered', async () => {
    const { sent, fetcher } = relayed(new Response(null, { status: 204 }), new Response('{"error":"Past the caps."}', { status: 429 }))
    const transport = relayLogs({ host: 'https://relay.example/base/', fetch: fetcher })
    expect([await transport.send(INSTALL, LINES, signal()), await transport.send(INSTALL, LINES, signal())]).toEqual([204, 429])
    expect(sent[0].url).toBe(`https://relay.example/base/v1/logs/${INSTALL}`)
    expect(sent[0].init.method).toBe('POST')
    expect(new Headers(sent[0].init.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(sent[0].init.body))).toEqual({ events: LINES.map(line => JSON.parse(line)) })
  })

  it('says the secret in the body, and in no header', async () => {
    const { sent, fetcher } = relayed()
    await relayLogs({ host: 'https://relay.example', secret: SECRET, fetch: fetcher }).send(INSTALL, LINES, signal())
    expect(JSON.parse(String(sent[0].init.body)).secret).toBe(SECRET)
    expect(JSON.stringify(sent[0].init.headers)).not.toContain(SECRET)
  })

  it('reads a secret given as a function at each send, so one typed later or changed is the one said', async () => {
    const { sent, fetcher } = relayed()
    let typed: string | undefined
    const transport = relayLogs({ host: 'https://relay.example', secret: () => typed, fetch: fetcher })
    await transport.send(INSTALL, LINES, signal())
    typed = SECRET
    await transport.send(INSTALL, LINES, signal())
    expect(sent.map(one => JSON.parse(String(one.init.body)).secret)).toEqual([undefined, SECRET])
    expect(new Set(sent.map(one => one.url)).size).toBe(1)
  })

  it('sends no cookie, keeps nothing in a cache, names no page it came from and follows no redirect', async () => {
    const { sent, fetcher } = relayed()
    await relayLogs({ host: 'https://relay.example', fetch: fetcher }).send(INSTALL, LINES, signal())
    expect(sent[0].init).toMatchObject({ redirect: 'manual', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' })
  })

  it("ends its request with the share's own signal", async () => {
    const { sent, fetcher } = relayed()
    const control = new AbortController()
    await relayLogs({ host: 'https://relay.example', fetch: fetcher }).send(INSTALL, LINES, control.signal)
    expect(sent[0].init.signal).toBe(control.signal)
  })

  it.each([
    ['a redirect a web view hides', new Response(null, { status: 200 }), 'opaqueredirect'],
    ['a redirect it shows', new Response(null, { status: 307, headers: { location: 'https://elsewhere.example' } }), 'default'],
  ])('fails at %s, so the batch is kept and sent again, and goes nowhere else', async (_what, answer, type) => {
    Object.defineProperty(answer, 'type', { value: type })
    const { fetcher } = relayed(answer)
    await expect(relayLogs({ host: 'https://relay.example', fetch: fetcher }).send(INSTALL, LINES, signal())).rejects.toThrow(
      'could not be reached',
    )
  })

  it('fails when the relay cannot be reached, and carries nothing of what was sent', async () => {
    const { fetcher } = relayed(new TypeError(`fetch failed: ${SECRET}`))
    const failure = await relayLogs({ host: 'https://relay.example', secret: SECRET, fetch: fetcher })
      .send(INSTALL, LINES, signal())
      .catch((error: Error) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(String((failure as Error).message)).not.toContain(SECRET)
    expect((failure as Error).cause).toBeUndefined()
  })

  it.each(['0123', `${INSTALL}/../keys`, INSTALL.toUpperCase()])(
    'sends nothing for the install %j, which no share makes',
    async install => {
      const { sent, fetcher } = relayed()
      await expect(relayLogs({ host: 'https://relay.example', fetch: fetcher }).send(install, LINES, signal())).rejects.toThrow('install')
      expect(sent).toEqual([])
    },
  )

  it.each([
    'http://relay.example',
    'ws://relay.example',
    'relay.example',
    '',
    'https://relay.example/?key=1',
    'https://name:pw@relay.example',
  ])('is not made for %j with a secret: a secret travels to it, so its address is whole, alone and with https', host => {
    expect(() => relayLogs({ host, secret: SECRET })).toThrow(/https|alone/)
  })

  it('is not made for a relay named with plain http elsewhere even with no secret: the log leaves the phone', () => {
    expect(() => relayLogs({ host: 'http://relay.example' })).toThrow(/https/)
  })

  it('takes a relay on this device with plain http, as the other calls do', () => {
    expect(() => relayLogs({ host: 'http://127.0.0.1:8787', secret: SECRET })).not.toThrow()
  })
})
