import { expect, it } from 'vitest'
import { Lifetime } from '../lifetime.js'
import { earshotCloud } from './cloud.js'

interface Sent {
  method: string
  url: string
  key: string | null
  body: unknown
  redirect: RequestRedirect | undefined
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function service(...answers: Array<Response | Error>) {
  const sent: Sent[] = []
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? 'GET',
      url: String(url),
      key: new Headers(init?.headers).get('authorization'),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      redirect: init?.redirect,
    })
    const answer = answers.shift() ?? json({})
    if (answer instanceof Error) throw answer
    return answer
  }
  return { sent, cloud: earshotCloud({ host: 'https://alerts.example/', app: 'app_trader', fetch: fetcher }) }
}

const pairing = { id: 'pair_1', secret: 'the pairing secret' }
const asked = { id: 'pair_1', secret: 'the pairing secret', code: '12345678', expiresAt: 1_800_000_000_000 }

it('asks for a pairing for the app it names, and gives the code with the pairing it belongs to', async () => {
  const { sent, cloud } = service(json(asked, 201))
  expect(await cloud.pair()).toEqual({ pairing, code: '12345678', expiresAt: asked.expiresAt })
  expect(sent).toEqual([
    { method: 'POST', url: 'https://alerts.example/v1/pairings', key: null, body: { app: 'app_trader' }, redirect: 'manual' },
  ])
})

it('asks after a pairing with its secret, in a header, and reads its state', async () => {
  const { sent, cloud } = service(json({ state: 'waiting' }), json({ state: 'paired' }), json({ state: 'expired' }))
  expect([await cloud.state(pairing), await cloud.state(pairing), await cloud.state(pairing)]).toEqual(['waiting', 'paired', 'expired'])
  expect(sent[0]).toMatchObject({ method: 'GET', url: 'https://alerts.example/v1/pairings/pair_1', key: 'Bearer the pairing secret' })
})

it('calls a pairing gone once the service no longer knows its secret, as when the phone removed it', async () => {
  const { cloud } = service(json({ error: 'Not this pairing.' }, 401))
  expect(await cloud.state(pairing)).toBe('gone')
})

it('takes no state it does not know, and no pairing that is not whole (E14)', async () => {
  const { cloud } = service(json({ state: 'maybe' }), json({ ...asked, code: '1234' }, 201), json({ ...asked, secret: 7 }, 201))
  await expect(cloud.state(pairing)).rejects.toThrow('did not answer')
  await expect(cloud.pair()).rejects.toThrow('did not answer')
  await expect(cloud.pair()).rejects.toThrow('did not answer')
})

it('sends a test through the pairing and says whether it reached a phone', async () => {
  const { sent, cloud } = service(json({ sent: 1 }), json({ sent: 0 }))
  expect(await cloud.test(pairing)).toBe(true)
  expect(await cloud.test(pairing)).toBe(false)
  expect(sent[0]).toMatchObject({
    method: 'POST',
    url: 'https://alerts.example/v1/pairings/pair_1/tests',
    key: 'Bearer the pairing secret',
  })
})

it('removes a pairing, and takes one the service no longer knows as removed', async () => {
  const { sent, cloud } = service(json({}), json({ error: 'Not this pairing.' }, 401))
  await cloud.unpair(pairing)
  await cloud.unpair(pairing)
  expect(sent.map(call => `${call.method} ${call.url}`)).toEqual(Array(2).fill('DELETE https://alerts.example/v1/pairings/pair_1'))
})

it('fails with the status alone when the service refuses, and follows no redirect', async () => {
  const { cloud } = service(
    json({ error: 'Too many from this address.' }, 429),
    new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }),
  )
  await expect(cloud.pair()).rejects.toThrow('The alerts service answered 429.')
  await expect(cloud.test(pairing)).rejects.toThrow('The alerts service answered 302.')
})

it('ends a call with the lifetime it was given', async () => {
  let aborted = false
  const cloud = earshotCloud({
    host: 'https://alerts.example',
    app: 'app_trader',
    fetch: (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        }),
      ),
  })
  const life = new Lifetime()
  const asking = cloud.state(pairing, life)
  life.end()
  await expect(asking).rejects.toThrow()
  expect(aborted).toBe(true)
})

it('carries a pairing secret only to a service named with https, plain only on this device', () => {
  expect(() => earshotCloud({ host: 'http://alerts.example', app: 'app_trader' })).toThrow('https')
  expect(() => earshotCloud({ host: 'https://alerts.example/?x=1', app: 'app_trader' })).toThrow('address alone')
  expect(() => earshotCloud({ host: 'http://127.0.0.1:8787', app: 'app_trader' })).not.toThrow()
})
