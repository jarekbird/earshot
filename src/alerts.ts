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
  drop(pairing: Pairing, life?: Lifetime): Promise<'dropped' | 'paired'>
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
  newCode: string
  newCodeHint: string
  test: string
  testHint: string
  unpair: string
  unpairHint: string
  stillGood: string
  notPaired: string
  unpairFailed: string
  context: string
}

export interface AlertsScreenOptions {
  alerts: Alerts
  store: Store
  redraw: () => void
  changed?: (id: string | null) => void | Promise<void>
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
  newCode: 'New code',
  newCodeHint: 'Shows a new code to type on the phone',
  test: 'Send a test alert',
  testHint: 'Sends an alert to the paired phone',
  unpair: 'Unpair',
  unpairHint: 'Stops alerts from this app reaching the phone',
  stillGood: 'The code on show is still good',
  notPaired: 'Not paired yet',
  unpairFailed: 'The alerts service did not unpair.',
  context: 'Pairs this app with the phone, so alerts from its server reach the glasses whatever is in front',
}

type Showing =
  | { kind: 'asking' }
  | { kind: 'waiting'; code: PairingCode }
  | { kind: 'paired'; pairing: Pairing; tested?: boolean }
  | { kind: 'expired' }
  | { kind: 'failed' }

const spaced = (code: string) => code.replace(/^(\d{4})(\d{4})$/, '$1 $2')
const QUEUES = new WeakMap<Store, Map<string, Promise<unknown>>>()

function inTurn<T>(store: Store, where: string, work: () => Promise<T>): Promise<T> {
  const queues = QUEUES.get(store) ?? new Map<string, Promise<unknown>>()
  QUEUES.set(store, queues)
  const done = (queues.get(where) ?? Promise.resolve()).then(work, work)
  queues.set(
    where,
    done.catch(() => {}),
  )
  return done
}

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
  const where = JSON.stringify([key, alerts.service])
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
  const tell = (id: string | null) => {
    try {
      void Promise.resolve(changed(id)).catch(() => {})
    } catch {}
  }

  const commit = async (pairing: Pairing, current: boolean) => {
    const saved = await inTurn(store, where, async () => {
      const held = kept(await store.get(where))
      if (!current && held && held.id !== pairing.id) return false
      await store.set(where, JSON.stringify(pairing))
      return true
    })
    if (saved) tell(pairing.id)
    else alerts.unpair(pairing).catch(() => {})
    return saved
  }
  const forget = async (pairing: Pairing) => {
    const removed = await inTurn(store, where, async () => {
      if (kept(await store.get(where))?.id !== pairing.id) return false
      await store.remove(where)
      return true
    })
    if (removed) tell(null)
  }
  const abandon = async (code: PairingCode) => {
    const state = await alerts.drop(code.pairing).catch(() => null)
    return state === 'paired' && (await commit(code.pairing, false))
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
      if (settled) return
      if (Date.now() >= code.expiresAt) {
        settle()
        show(life, { kind: 'expired' })
        if (await abandon(code).catch(() => false)) show(life, { kind: 'paired', pairing: code.pairing })
        return
      }
      if (checking) return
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
        await commit(code.pairing, true)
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
      code = await alerts.pair()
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
    let state: PairingState | null = null
    try {
      state = await life.guard(alerts.state(pairing, life))
    } catch {
      if (life.ended) return
    }
    if (state !== 'gone' && state !== 'expired') return tell(pairing.id)
    await forget(pairing).catch(() => {})
    if (!life.ended) await ask()
  }

  const pairingOf = () => (showing.kind === 'paired' ? showing.pairing : null)

  const newCode = action({
    id: 'new-code',
    say: words.newCode,
    risk: 'safe',
    hint: words.newCodeHint,
    blocked: () => (showing.kind === 'expired' || showing.kind === 'failed' ? null : words.stillGood),
    run: ask,
  })

  const test = action({
    id: 'test-alert',
    say: words.test,
    risk: 'safe',
    hint: words.testHint,
    blocked: () => (pairingOf() ? null : words.notPaired),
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
    say: words.unpair,
    risk: 'confirm',
    hint: words.unpairHint,
    blocked: () => (pairingOf() ? null : words.notPaired),
    run: async () => {
      const pairing = pairingOf()
      const life = screen
      if (!pairing || !life) return
      attempt?.end()
      try {
        await alerts.unpair(pairing)
      } catch {
        if (life.ended) return
        throw new Error(words.unpairFailed)
      }
      await forget(pairing).catch(() => {})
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
    context: () => words.context,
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
    async drop() {
      return states[Math.min(asked, states.length - 1)] === 'paired' ? 'paired' : 'dropped'
    },
    async test() {
      return true
    },
    async unpair() {},
  }
}
