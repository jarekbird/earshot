import type { Alerts, PairingState } from '../alerts.js'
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

  const call = async (method: string, path: string, life: Lifetime | undefined, secret?: string, body?: unknown) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetcher(`${base}${path}`, {
      method,
      headers: {
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'manual',
      signal: life ? AbortSignal.any([life.signal, timeout]) : timeout,
    })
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

  return {
    async pair(life) {
      const { id, secret, code, expiresAt } = await call('POST', '/v1/pairings', life, undefined, { app })
      if (
        typeof id !== 'string' ||
        typeof secret !== 'string' ||
        typeof code !== 'string' ||
        !/^\d{8}$/.test(code) ||
        typeof expiresAt !== 'number'
      )
        throw new Error(UNREAD)
      return { pairing: { id, secret }, code, expiresAt }
    },
    async state(pairing, life) {
      try {
        const { state } = await call('GET', `/v1/pairings/${encodeURIComponent(pairing.id)}`, life, pairing.secret)
        if (!STATES.includes(state)) throw new Error(UNREAD)
        return state as PairingState
      } catch (error) {
        if (gone(error)) return 'gone'
        throw error
      }
    },
    async test(pairing, life) {
      const { sent } = await call('POST', `/v1/pairings/${encodeURIComponent(pairing.id)}/tests`, life, pairing.secret)
      if (sent !== 0 && sent !== 1) throw new Error(UNREAD)
      return sent === 1
    },
    async unpair(pairing, life) {
      try {
        await call('DELETE', `/v1/pairings/${encodeURIComponent(pairing.id)}`, life, pairing.secret)
      } catch (error) {
        if (!gone(error)) throw error
      }
    },
  }
}
