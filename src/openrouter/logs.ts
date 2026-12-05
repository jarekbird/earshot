import type { LogTransport } from '../logShare.js'
import { relayAddress } from '../relayAddress.js'

export interface RelayLogsOptions {
  host: string
  secret?: string | (() => string | undefined)
  fetch?: typeof fetch
}

const INSTALL = /^[0-9a-f]{32}$/
const HOUR_MS = 3_600_000
const TAKES = { pastMs: 4 * 24 * HOUR_MS - HOUR_MS, aheadMs: 24 * HOUR_MS - HOUR_MS }
const UNREACHED = 'The relay could not be reached.'

function sealed(host: string): string {
  const relay = relayAddress(host, {
    alone: "A log's relay is named by its address alone, with https: no query, no fragment, no name or password.",
    sealed: 'The log leaves the phone, so its relay is named with https.',
  })
  return `${relay.origin}${relay.pathname.replace(/\/+$/, '')}`
}

export function relayLogs({ host, secret, fetch: fetcher }: RelayLogsOptions): LogTransport {
  const base = sealed(host)
  return {
    takes: TAKES,
    destination: base,
    async send(install, lines, signal) {
      if (!INSTALL.test(install)) throw new Error('An install is 32 lowercase hex digits.')
      const events: unknown[] = lines.map(line => JSON.parse(line))
      const said = typeof secret === 'function' ? secret() : secret
      let response: Response
      try {
        response = await (fetcher ?? fetch)(`${base}/v1/logs/${install}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(said === undefined ? { events } : { secret: said, events }),
          // Fact: Cloudflare's runtime refuses redirect: 'error'. With 'manual' every runtime hands back the redirect itself.
          redirect: 'manual',
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal,
        })
      } catch {
        throw new Error(UNREACHED)
      }
      void response.body?.cancel().catch(() => {})
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) throw new Error(UNREACHED)
      return response.status
    },
  }
}
