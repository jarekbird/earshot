import { action } from './action.js'
import type { Lifetime } from './lifetime.js'
import type { Screen } from './router.js'
import type { Store } from './store.js'
import { text } from './view.js'

export interface Pairing {
  id: string
  secret: string
}

export interface PairingCode {
  pairing: Pairing
  code: string
  expiresAt: number
}

export type PairingState = 'waiting' | 'paired' | 'expired' | 'gone'

export interface Alerts {
  readonly service: string
  pair(life?: Lifetime): Promise<PairingCode>
  state(pairing: Pairing, life?: Lifetime): Promise<PairingState>
  test(pairing: Pairing, life?: Lifetime): Promise<boolean>
  unpair(pairing: Pairing, life?: Lifetime): Promise<void>
}

export interface AlertsWords {
  title: string
  waiting: string
  asking: string
  paired: string
  expired: string
  failed: string
  tested: string
  untested: string
}

export interface AlertsScreenOptions {
  alerts: Alerts
  store: Store
  redraw: () => void
  changed?: (id: string | null) => void
  key?: string
  words?: Partial<AlertsWords>
}

export const CHECK_MS = 3_000
const KEY = 'earshot.alerts'
const WORDS: AlertsWords = {
  title: 'Alerts',
  waiting: 'Open Earshot on your phone and type',
  asking: 'Getting a code…',
  paired: 'Alerts from this app reach your phone, whatever is in front.',
  expired: 'The code ran out.',
  failed: 'The alerts service did not answer.',
  tested: 'Sent a test to your phone.',
  untested: 'The test reached no phone.',
}

type Showing =
  | { kind: 'asking' }
  | { kind: 'waiting'; code: PairingCode }
  | { kind: 'paired'; pairing: Pairing; tested?: boolean }
  | { kind: 'expired' }
  | { kind: 'failed' }

const spaced = (code: string) => code.replace(/^(\d{4})(\d{4})$/, '$1 $2')

function kept(saved: string | null): Pairing | null {
  if (saved === null) return null
  try {
    const { id, secret } = JSON.parse(saved) as Partial<Pairing>
    return typeof id === 'string' && id && typeof secret === 'string' && secret ? { id, secret } : null
  } catch {
    return null
  }
}

export function alertsScreen({ alerts, store, redraw, changed = () => {}, key = KEY, words: given }: AlertsScreenOptions): Screen {
  const words = { ...WORDS, ...given }
  const where = `${key} ${alerts.service}`
  let showing: Showing = { kind: 'asking' }
  let screen: Lifetime | undefined
  let attempt: Lifetime | undefined

  const show = (life: Lifetime, next: Showing) => {
    if (life.ended) return
    showing = next
    redraw()
  }
  const begin = () => {
    attempt?.end()
    attempt = screen?.child()
    return attempt
  }

  const commit = async (pairing: Pairing) => {
    await store.set(where, JSON.stringify(pairing))
    changed(pairing.id)
  }
  const forget = async () => {
    await store.remove(where)
    changed(null)
  }
  const abandon = async (code: PairingCode) => {
    const state = await alerts.state(code.pairing).catch(() => 'waiting' as const)
    if (state === 'paired') await commit(code.pairing)
    else if (state === 'waiting') await alerts.unpair(code.pairing)
  }

  const waitFor = (life: Lifetime, code: PairingCode) => {
    show(life, { kind: 'waiting', code })
    let settled = false
    let checking = false
    life.own(() => {
      if (!settled) abandon(code).catch(() => {})
    })
    const settle = () => {
      settled = true
      timer.cancel()
    }
    const check = async () => {
      if (checking || settled) return
      if (Date.now() >= code.expiresAt) {
        settle()
        return show(life, { kind: 'expired' })
      }
      checking = true
      let state: PairingState
      try {
        state = await life.guard(alerts.state(code.pairing, life))
      } catch {
        return
      } finally {
        checking = false
      }
      if (state === 'waiting' || settled) return
      settle()
      if (state !== 'paired') return show(life, { kind: 'expired' })
      try {
        await commit(code.pairing)
      } catch {
        alerts.unpair(code.pairing).catch(() => {})
        return show(life, { kind: 'failed' })
      }
      show(life, { kind: 'paired', pairing: code.pairing })
    }
    const timer = life.interval(() => void check(), CHECK_MS)
  }

  const ask = async () => {
    const life = begin()
    if (!life) return
    show(life, { kind: 'asking' })
    let code: PairingCode
    try {
      code = await alerts.pair(life)
    } catch {
      return show(life, { kind: 'failed' })
    }
    if (life.ended) return void abandon(code).catch(() => {})
    waitFor(life, code)
  }

  const load = async () => {
    const life = begin()
    if (!life) return
    let pairing: Pairing | null
    try {
      pairing = kept(await life.guard(store.get(where)))
    } catch {
      return show(life, { kind: 'failed' })
    }
    if (!pairing) return ask()
    show(life, { kind: 'paired', pairing })
    changed(pairing.id)
    let state: PairingState
    try {
      state = await life.guard(alerts.state(pairing, life))
    } catch {
      return
    }
    if (state === 'paired' || state === 'waiting') return
    await forget().catch(() => {})
    if (!life.ended) await ask()
  }

  const pairingOf = () => (showing.kind === 'paired' ? showing.pairing : null)

  const newCode = action({
    id: 'new-code',
    say: 'New code',
    risk: 'safe',
    hint: 'Shows a new code to type on the phone',
    blocked: () => (showing.kind === 'expired' || showing.kind === 'failed' ? null : 'The code on show is still good'),
    run: ask,
  })

  const test = action({
    id: 'test-alert',
    say: 'Send a test alert',
    risk: 'safe',
    hint: 'Sends an alert to the paired phone',
    blocked: () => (pairingOf() ? null : 'Not paired yet'),
    run: async () => {
      const pairing = pairingOf()
      const life = screen
      if (!pairing || !life) return
      let sent = false
      try {
        sent = await life.guard(alerts.test(pairing, life))
      } catch {
        if (life.ended) return
      }
      if (pairingOf() === pairing) show(life, { kind: 'paired', pairing, tested: sent })
    },
  })

  const unpair = action({
    id: 'unpair',
    say: 'Unpair',
    risk: 'confirm',
    hint: 'Stops alerts from this app reaching the phone',
    blocked: () => (pairingOf() ? null : 'Not paired yet'),
    run: async () => {
      const pairing = pairingOf()
      const life = screen
      if (!pairing || !life) return
      attempt?.end()
      await alerts.unpair(pairing)
      await forget()
      if (!life.ended) await ask()
    },
  })

  const body = (): string => {
    switch (showing.kind) {
      case 'asking':
        return words.asking
      case 'waiting':
        return `${words.waiting}\n${spaced(showing.code.code)}`
      case 'paired':
        return showing.tested === undefined ? words.paired : `${words.paired}\n${showing.tested ? words.tested : words.untested}`
      case 'expired':
        return words.expired
      case 'failed':
        return words.failed
    }
  }

  return {
    id: 'alerts',
    actions: () => [newCode, test, unpair],
    view: () => text({ title: words.title, body: body() }),
    context: () => 'Pairs this app with the phone, so alerts from its server reach the glasses whatever is in front',
    enter: life => {
      screen = life
      showing = { kind: 'asking' }
      life.own(() => {
        screen = undefined
        attempt = undefined
      })
      void load().catch(() => {})
    },
  }
}

export function scriptedAlerts(states: readonly PairingState[]): Alerts {
  let asked = 0
  return {
    service: 'scripted',
    async pair() {
      asked = 0
      return { pairing: { id: 'pair_scripted', secret: 'scripted' }, code: '12345678', expiresAt: Date.now() + 600_000 }
    },
    async state() {
      return states[Math.min(asked++, states.length - 1)] ?? 'gone'
    },
    async test() {
      return true
    },
    async unpair() {},
  }
}
