import type { Alerts, Pairing, PairingState } from '../alerts.js'
import type { Lifetime } from '../lifetime.js'
import { relayAddress } from '../relayAddress.js'

export interface EarshotCloudOptions {
  host: string
  app: string
  fetch?: typeof fetch
}

const TIMEOUT_MS = 12_000
const STATES: readonly unknown[] = ['waiting', 'paired', 'expired'] satisfies PairingState[]
const UNREAD = 'The alerts service did not answer as it should.'
const UNREACHED = 'The alerts service could not be reached.'
const ID = /^[\w-]{1,128}$/
const APP = /^app_[\w-]{1,64}$/
const SECRET = /^[\x21-\x7e]{1,1024}$/
const LONGEST_ADDRESS = 64
const usable = (id: unknown, secret: unknown): boolean =>
  typeof id === 'string' && ID.test(id) && typeof secret === 'string' && SECRET.test(secret)

const SHOWN = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[\w.~%/-]*)?$/

function typed(address: unknown): string | null {
  if (typeof address !== 'string' || !SHOWN.test(address)) return null
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return null
  }
  const at = `${url.origin}${url.pathname === '/' ? '' : url.pathname}`
  return SHOWN.test(at) && at.length <= LONGEST_ADDRESS ? at : null
}

class Refused extends Error {
  constructor(readonly status: number) {
    super(`The alerts service answered ${status}.`)
  }
}

export function earshotCloud({ host, app, fetch: fetcher = globalThis.fetch }: EarshotCloudOptions): Alerts {
  const service = relayAddress(host, {
    alone: 'The alerts service is named by its address alone, with https: no query, no fragment, no name or password.',
    sealed: 'Alerts carry a pairing secret, so their service is named with https.',
  })
  const base = `${service.origin}${service.pathname.replace(/\/+$/, '')}`
  if (!APP.test(app)) throw new Error("earshotCloud takes the app's public id: app_ and up to 64 letters, digits, _ or -.")

  const call = async (method: string, path: string, life: Lifetime | undefined, secret?: string, body?: unknown) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    let response: Response
    try {
      response = await fetcher(`${base}${path}`, {
        method,
        headers: {
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: life ? AbortSignal.any([life.signal, timeout]) : timeout,
      })
    } catch {
      throw new Error(UNREACHED)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Refused(response.status)
    }
    try {
      return (await response.json()) as Record<string, unknown>
    } catch {
      throw new Error(UNREAD)
    }
  }
  const gone = (error: unknown) => error instanceof Refused && error.status === 401
  const of = (pairing: Pairing) => {
    if (!usable(pairing.id, pairing.secret)) throw new Error('This is not a pairing the alerts service gave.')
    return `/v1/pairings/${pairing.id}`
  }

  return {
    service: `${base} ${app}`,
    phoneApp: 'Earshot',
    async pair(life) {
      const { id, secret, code, expiresAt, phoneAppAt } = await call('POST', '/v1/pairings', life, undefined, { app })
      const at = phoneAppAt === undefined ? undefined : typed(phoneAppAt)
      if (
        !usable(id, secret) ||
        typeof code !== 'string' ||
        !/^\d{8}$/.test(code) ||
        typeof expiresAt !== 'number' ||
        !Number.isFinite(expiresAt) ||
        at === null
      )
        throw new Error(UNREAD)
      return {
        pairing: { id: id as string, secret: secret as string },
        code,
        display: `${code.slice(0, 4)} ${code.slice(4)}`,
        ...(at === undefined ? {} : { phoneAppAt: at }),
        expiresAt,
      }
    },
    async state(pairing, life) {
      if (!usable(pairing.id, pairing.secret)) return 'gone'
      try {
        const { state } = await call('GET', of(pairing), life, pairing.secret)
        if (!STATES.includes(state)) throw new Error(UNREAD)
        return state as PairingState
      } catch (error) {
        if (gone(error)) return 'gone'
        throw error
      }
    },
    async drop(pairing, life) {
      try {
        const { state } = await call('DELETE', `${of(pairing)}/code`, life, pairing.secret)
        if (state !== 'dropped' && state !== 'paired') throw new Error(UNREAD)
        return state
      } catch (error) {
        if (gone(error)) return 'dropped'
        throw error
      }
    },
    async test(pairing, life) {
      const { sent } = await call('POST', `${of(pairing)}/tests`, life, pairing.secret)
      if (sent !== 0 && sent !== 1) throw new Error(UNREAD)
      return sent === 1
    },
    async unpair(pairing, life) {
      let said: Record<string, unknown>
      try {
        said = await call('DELETE', of(pairing), life, pairing.secret)
      } catch (error) {
        if (gone(error)) return
        throw error
      }
      if (said.state !== 'removed') throw new Error(UNREAD)
    },
  }
}
