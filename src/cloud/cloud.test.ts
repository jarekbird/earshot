import { expect, it } from 'vitest'
import { Lifetime } from '../lifetime.js'
import { earshotCloud } from './cloud.js'

interface Sent {
  method: string
  url: string
  key: string | null
  body: unknown
  redirect: RequestRedirect | undefined
  cache?: RequestCache
  credentials?: RequestCredentials
  referrerPolicy?: ReferrerPolicy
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
      ...(init?.cache ? { cache: init.cache } : {}),
      ...(init?.credentials ? { credentials: init.credentials } : {}),
      ...(init?.referrerPolicy ? { referrerPolicy: init.referrerPolicy } : {}),
    })
    const answer = answers.shift() ?? json({})
    if (answer instanceof Error) throw answer
    return answer
  }
  return { sent, cloud: earshotCloud({ host: 'https://alerts.example/', app: 'app_trader', fetch: fetcher }) }
}

const pairing = { id: 'pair_1', secret: 'the-pairing-secret' }
const asked = { id: 'pair_1', secret: 'the-pairing-secret', code: '12345678', expiresAt: 1_800_000_000_000 }

it('asks for a pairing for the app it names, and gives the code with the pairing it belongs to', async () => {
  const { sent, cloud } = service(json(asked, 201))
  expect(await cloud.pair()).toEqual({ pairing, code: '12345678', display: '1234 5678', expiresAt: asked.expiresAt })
  expect(sent).toEqual([
    {
      method: 'POST',
      url: 'https://alerts.example/v1/pairings',
      key: null,
      body: { app: 'app_trader' },
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    },
  ])
})

it('gives the address of the phone app the service names with a code, with its https and its path as given', async () => {
  const { cloud } = service(
    json({ ...asked, phoneAppAt: 'https://alerts.example/' }, 201),
    json({ ...asked, phoneAppAt: 'https://Phone.Example/earshot/' }, 201),
    json({ ...asked, phoneAppAt: 'https://phone.example/earshot' }, 201),
    json({ ...asked, phoneAppAt: 'https://tel:1234/' }, 201),
  )
  expect((await cloud.pair()).phoneAppAt).toBe('https://alerts.example')
  expect((await cloud.pair()).phoneAppAt).toBe('https://phone.example/earshot/')
  expect((await cloud.pair()).phoneAppAt).toBe('https://phone.example/earshot')
  expect((await cloud.pair()).phoneAppAt).toBe('https://tel:1234')
})

it('takes a code with no phone app address, as from a service that names none, and gives none', async () => {
  const { cloud } = service(json(asked, 201))
  expect(await cloud.pair()).not.toHaveProperty('phoneAppAt')
})

it('takes no phone app address that is not one a wearer can safely open from the lens (E14)', async () => {
  const wrong = [
    7,
    '',
    'http://alerts.example/',
    'https://name:password@alerts.example/',
    'https://alerts.example/?from=glasses',
    'https://alerts.example/#start',
    'https://alerts.example/?',
    'https:alerts.example/phone',
    'https://alerts`test.example/',
    'https://alerts.example/a(b)',
    'https://alerts.example/a b',
    'not an address',
    `https://alerts.example/${'a'.repeat(42)}`,
  ]
  const { cloud } = service(...wrong.map(phoneAppAt => json({ ...asked, phoneAppAt }, 201)))
  for (const _ of wrong) await expect(cloud.pair()).rejects.toThrow('did not answer')
})

it('asks after a pairing with its secret, in a header, and reads its state', async () => {
  const { sent, cloud } = service(json({ state: 'waiting' }), json({ state: 'paired' }), json({ state: 'expired' }))
  expect([await cloud.state(pairing), await cloud.state(pairing), await cloud.state(pairing)]).toEqual(['waiting', 'paired', 'expired'])
  expect(sent[0]).toMatchObject({ method: 'GET', url: 'https://alerts.example/v1/pairings/pair_1', key: 'Bearer the-pairing-secret' })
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
    key: 'Bearer the-pairing-secret',
  })
})

it('removes a pairing, and takes one the service no longer knows as removed', async () => {
  const { sent, cloud } = service(json({ state: 'removed' }), json({ error: 'Not this pairing.' }, 401))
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

it('names its service by address and app, so a pairing kept for one is never shown to another', () => {
  const named = (host: string, app: string) => earshotCloud({ host, app, fetch: async () => json({}) }).service
  expect(named('https://alerts.example/', 'app_trader')).toBe('https://alerts.example app_trader')
  expect(named('https://alerts.example', 'app_other')).not.toBe(named('https://alerts.example', 'app_trader'))
  expect(named('https://other.example', 'app_trader')).not.toBe(named('https://alerts.example', 'app_trader'))
})

it('fails with words of its own when the request cannot be made, carrying nothing the failure held', async () => {
  const marker = 'secret-marker'
  const cloud = earshotCloud({
    host: 'https://alerts.example',
    app: 'app_trader',
    fetch: async () => {
      throw new TypeError(`Invalid header value: Bearer ${marker}`, { cause: marker })
    },
  })
  const failure: Error = await cloud.unpair({ id: 'pair_1', secret: marker }).then(
    () => new Error('it did not fail'),
    (error: Error) => error,
  )
  expect(failure.message).toBe('The alerts service could not be reached.')
  expect(failure.cause).toBeUndefined()
  expect(JSON.stringify({ ...failure, message: failure.message })).not.toContain(marker)
})

it.each([
  ['an id that leaves its path', { ...asked, id: '..' }],
  ['an empty id', { ...asked, id: '' }],
  ['an empty secret', { ...asked, secret: '' }],
  ['a secret no header can carry', { ...asked, secret: 'two\nlines' }],
  ['a time that never comes', { ...asked, expiresAt: 1e400 }],
])('takes no pairing with %s (E14)', async (_, answer) => {
  const { cloud } = service(new Response(JSON.stringify(answer).replace('"expiresAt":null', '"expiresAt":1e400'), { status: 201 }))
  await expect(cloud.pair()).rejects.toThrow('did not answer')
})

it('sends nothing for a pairing it could not have given, as one read back from a store, and calls such a pairing gone', async () => {
  const { sent, cloud } = service()
  expect(await cloud.state({ id: '../alerts', secret: 'x' })).toBe('gone')
  await expect(cloud.drop({ id: 'pair_1', secret: 'a b' })).rejects.toThrow('not a pairing')
  await expect(cloud.test({ id: 'pair_1', secret: '' })).rejects.toThrow('not a pairing')
  await expect(cloud.unpair({ id: 'pair 1', secret: 'x' })).rejects.toThrow('not a pairing')
  expect(sent).toEqual([])
})

it('drops a code only while no phone has typed it, and says whether it was dropped or is paired', async () => {
  const { sent, cloud } = service(
    json({ state: 'dropped' }),
    json({ state: 'paired' }),
    json({ error: 'Not this pairing.' }, 401),
    json({ state: 'maybe' }),
  )
  expect(await cloud.drop(pairing)).toBe('dropped')
  expect(await cloud.drop(pairing)).toBe('paired')
  expect(await cloud.drop(pairing)).toBe('dropped')
  await expect(cloud.drop(pairing)).rejects.toThrow('did not answer')
  expect(sent[0]).toMatchObject({
    method: 'DELETE',
    url: 'https://alerts.example/v1/pairings/pair_1/code',
    key: 'Bearer the-pairing-secret',
  })
})

it('takes a pairing as removed only when the service says removed (E14)', async () => {
  const { cloud } = service(json({ state: 'paired' }, 202), json({}))
  await expect(cloud.unpair(pairing)).rejects.toThrow('did not answer')
  await expect(cloud.unpair(pairing)).rejects.toThrow('did not answer')
})

it('names Earshot as the phone app a code is typed into', () => {
  expect(earshotCloud({ host: 'https://alerts.example', app: 'app_trader' }).phoneApp).toBe('Earshot')
})

it('takes only a public app id, and does not say back what it was given instead', () => {
  const made = (app: string) => () => earshotCloud({ host: 'https://alerts.example', app, fetch: async () => json({}) })
  expect(made('sk_server-key-marker')).toThrow("earshotCloud takes the app's public id")
  expect(made('sk_server-key-marker')).not.toThrow(/marker/)
  expect(made('app_x y')).toThrow('public id')
  expect(made('app_trader')).not.toThrow()
})

it('takes no answer from the browser’s cache, so a pairing removed on the phone is never read as paired', async () => {
  const { sent, cloud } = service(json({ state: 'paired' }), json({ sent: 1 }), json({ state: 'dropped' }), json({ state: 'removed' }))
  await cloud.state(pairing)
  await cloud.test(pairing)
  await cloud.drop(pairing)
  await cloud.unpair(pairing)
  expect(sent.map(call => call.cache)).toEqual(Array(4).fill('no-store'))
})

it('sends the service no cookie of the page and no address it was called from, since its bearer is all it needs', async () => {
  const { sent, cloud } = service(json({ state: 'paired' }), json({ sent: 1 }), json({ state: 'dropped' }), json({ state: 'removed' }))
  await cloud.state(pairing)
  await cloud.test(pairing)
  await cloud.drop(pairing)
  await cloud.unpair(pairing)
  expect(sent.map(call => [call.credentials, call.referrerPolicy])).toEqual(Array(4).fill(['omit', 'no-referrer']))
})
