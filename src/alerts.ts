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
  changed?: (pairing: Pairing | null) => void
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
    return typeof id === 'string' && typeof secret === 'string' ? { id, secret } : null
  } catch {
    return null
  }
}

export function alertsScreen({ alerts, store, redraw, changed = () => {}, key = KEY, words: given }: AlertsScreenOptions): Screen {
  const words = { ...WORDS, ...given }
  let showing: Showing = { kind: 'asking' }
  let screen: Lifetime | undefined
  let attempt: Lifetime | undefined

  const show = (next: Showing) => {
    showing = next
    redraw()
  }
  const begin = () => {
    attempt?.end()
    attempt = screen?.child()
    return attempt
  }

  const paired = async (life: Lifetime, pairing: Pairing) => {
    await life.guard(store.set(key, JSON.stringify(pairing)))
    show({ kind: 'paired', pairing })
    changed(pairing)
  }

  const waitFor = (life: Lifetime, code: PairingCode) => {
    show({ kind: 'waiting', code })
    let used = false
    life.own(() => {
      if (!used) alerts.unpair(code.pairing).catch(() => {})
    })
    let checking = false
    const timer = life.interval(() => {
      if (checking) return
      checking = true
      life
        .guard(alerts.state(code.pairing, life))
        .then(
          async state => {
            if (state === 'waiting') return
            used = true
            timer.cancel()
            if (state === 'paired') await paired(life, code.pairing)
            else show({ kind: 'expired' })
          },
          () => {},
        )
        .catch(() => void (life.ended || show({ kind: 'failed' })))
        .finally(() => (checking = false))
    }, CHECK_MS)
  }

  const ask = async () => {
    const life = begin()
    if (!life) return
    show({ kind: 'asking' })
    try {
      waitFor(life, await life.guard(alerts.pair(life)))
    } catch {
      if (!life.ended) show({ kind: 'failed' })
    }
  }

  const load = async (life: Lifetime) => {
    let pairing: Pairing | null
    try {
      pairing = kept(await life.guard(store.get(key)))
    } catch {
      return void (life.ended || show({ kind: 'failed' }))
    }
    if (!pairing) return ask()
    show({ kind: 'paired', pairing })
    const state = await life.guard(alerts.state(pairing, life)).catch(() => 'paired' as const)
    if (state === 'paired' || state === 'waiting') return
    await life.guard(store.remove(key)).catch(() => {})
    changed(null)
    await ask()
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
      if (!pairing || !screen) return
      const sent = await screen.guard(alerts.test(pairing, screen)).catch(() => false)
      if (pairingOf() === pairing) show({ kind: 'paired', pairing, tested: sent })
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
      if (!pairing || !screen) return
      await screen.guard(alerts.unpair(pairing, screen))
      await screen.guard(store.remove(key))
      changed(null)
      await ask()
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
      void load(life).catch(() => {})
    },
  }
}

export function scriptedAlerts(states: readonly PairingState[]): Alerts {
  let asked = 0
  return {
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
