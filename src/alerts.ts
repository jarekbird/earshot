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
  readonly phoneApp: string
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
  unpairing: string
  unpairFailed: string
  context: string
}

export interface AlertsScreenOptions {
  alerts: Alerts
  store: Store
  redraw: () => void
  changed?: (id: string | null) => unknown
  key?: string
  words?: Partial<AlertsWords>
}

export const CHECK_MS = 3_000
const KEY = 'earshot.alerts'
const WORDS: Omit<AlertsWords, 'waiting'> = {
  title: 'Alerts',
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
  unpairing: 'Unpairing',
  unpairFailed: 'The alerts service did not unpair.',
  context: 'Pairs this app with the phone, so alerts from its server reach the glasses whatever is in front',
}

type Shown =
  | { kind: 'asking' }
  | { kind: 'waiting'; code: PairingCode }
  | { kind: 'paired'; pairing: Pairing; tested?: boolean }
  | { kind: 'expired' }
  | { kind: 'failed' }

interface Showing {
  life: Lifetime
  shown: Shown
  attempt?: Lifetime
  unpairing: boolean
}

interface Place {
  turn: Promise<unknown>
  told: Promise<unknown>
  rounds: number
  saved: number
}

const spaced = (code: string) => code.replace(/^(\d{4})(\d{4})$/, '$1 $2')
const PLACES = new WeakMap<Store, Map<string, Place>>()

function placeOf(store: Store, where: string): Place {
  const places = PLACES.get(store) ?? new Map<string, Place>()
  PLACES.set(store, places)
  const place = places.get(where) ?? { turn: Promise.resolve(), told: Promise.resolve(), rounds: 0, saved: 0 }
  places.set(where, place)
  return place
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
  const words: AlertsWords = { ...WORDS, waiting: `Open ${alerts.phoneApp} on your phone and type`, ...given }
  const where = JSON.stringify([key, alerts.service])
  const place = placeOf(store, where)
  const showings: Showing[] = []
  const current = () => showings.at(-1)

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = place.turn.then(work, work)
    place.turn = done.catch(() => {})
    return done
  }
  const tell = (id: string | null) => {
    place.told = place.told.then(() => changed(id)).catch(() => {})
  }
  const held = async () => kept(await store.get(where))

  const show = (me: Showing, next: Shown) => {
    if (me.life.ended) return
    me.shown = next
    if (current() === me) redraw()
  }
  const begin = (me: Showing) => {
    me.attempt?.end()
    me.attempt = me.life.ended ? undefined : me.life.child()
    return me.attempt
  }

  const commit = (pairing: Pairing, round: number) =>
    inTurn(async () => {
      if (round < place.saved) {
        alerts.unpair(pairing).catch(() => {})
        return false
      }
      const before = await held()
      await store.set(where, JSON.stringify(pairing))
      place.saved = round
      tell(pairing.id)
      if (before && before.id !== pairing.id) alerts.unpair(before).catch(() => {})
      return true
    })
  const forget = (pairing: Pairing) =>
    inTurn(async () => {
      if ((await held())?.id !== pairing.id) return false
      await store.remove(where).catch(() => {})
      tell(null)
      return true
    })
  const abandon = async (code: PairingCode, round: number) => {
    const state = await alerts.drop(code.pairing).catch(() => null)
    return state === 'paired' && (await commit(code.pairing, round))
  }

  const waitFor = (me: Showing, life: Lifetime, code: PairingCode, round: number) => {
    show(me, { kind: 'waiting', code })
    let settled = false
    let checking = false
    life.own(() => {
      if (!settled) abandon(code, round).catch(() => {})
    })
    const settle = () => {
      settled = true
      timer.cancel()
      deadline.cancel()
    }
    const paired = (saved: boolean) => (saved ? show(me, { kind: 'paired', pairing: code.pairing }) : void load(me))
    const expire = async () => {
      if (settled) return
      settle()
      show(me, { kind: 'expired' })
      if (await abandon(code, round).catch(() => false)) paired(true)
    }
    const check = async () => {
      if (settled) return
      if (Date.now() >= code.expiresAt) return expire()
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
      if (state !== 'paired') return show(me, { kind: 'expired' })
      let saved: boolean
      try {
        saved = await commit(code.pairing, round)
      } catch {
        alerts.unpair(code.pairing).catch(() => {})
        return show(me, { kind: 'failed' })
      }
      paired(saved)
    }
    const timer = life.interval(() => void check(), CHECK_MS)
    const deadline = life.timeout(() => void expire(), Math.max(0, code.expiresAt - Date.now()))
  }

  const ask = async (me: Showing) => {
    const life = begin(me)
    if (!life) return
    const round = ++place.rounds
    show(me, { kind: 'asking' })
    let code: PairingCode
    try {
      code = await alerts.pair()
    } catch {
      return show(me, { kind: 'failed' })
    }
    if (life.ended) return void abandon(code, round).catch(() => {})
    waitFor(me, life, code, round)
  }

  const load = async (me: Showing): Promise<void> => {
    const life = begin(me)
    if (!life) return
    let pairing: Pairing | null
    try {
      pairing = await life.guard(held())
    } catch {
      return show(me, { kind: 'failed' })
    }
    if (!pairing) return ask(me)
    show(me, { kind: 'paired', pairing })
    let state: PairingState | null = null
    try {
      state = await life.guard(alerts.state(pairing, life))
    } catch {
      if (life.ended) return
    }
    const found = pairing
    const still = await inTurn(async () => {
      const now = await held().catch(() => null)
      if (now?.id !== found.id) return false
      if (state === 'paired' || state === null) tell(found.id)
      return true
    })
    if (life.ended) return
    if (!still) return load(me)
    if (state === 'paired' || state === null) return
    await forget(found).catch(() => {})
    if (!life.ended) await ask(me)
  }

  const pairingOf = (me: Showing | undefined) => (me?.shown.kind === 'paired' ? me.shown.pairing : null)

  const newCode = action({
    id: 'new-code',
    say: words.newCode,
    risk: 'safe',
    hint: words.newCodeHint,
    blocked: () => (current()?.shown.kind === 'expired' || current()?.shown.kind === 'failed' ? null : words.stillGood),
    run: async () => {
      const me = current()
      if (me) await ask(me)
    },
  })

  const test = action({
    id: 'test-alert',
    say: words.test,
    risk: 'safe',
    hint: words.testHint,
    blocked: () => (pairingOf(current()) ? null : words.notPaired),
    run: async () => {
      const me = current()
      const pairing = pairingOf(me)
      if (!me || !pairing) return
      let sent = false
      try {
        sent = await me.life.guard(alerts.test(pairing, me.life))
      } catch {
        if (me.life.ended) return
      }
      if (pairingOf(me) === pairing) show(me, { kind: 'paired', pairing, tested: sent })
    },
  })

  const unpair = action({
    id: 'unpair',
    say: words.unpair,
    risk: 'confirm',
    hint: words.unpairHint,
    blocked: () => (current()?.unpairing ? words.unpairing : pairingOf(current()) ? null : words.notPaired),
    run: async () => {
      const me = current()
      const pairing = pairingOf(me)
      if (!me || !pairing || me.unpairing) return
      me.unpairing = true
      me.attempt?.end()
      try {
        await alerts.unpair(pairing)
      } catch {
        me.unpairing = false
        if (me.life.ended) return
        throw new Error(words.unpairFailed)
      }
      await forget(pairing).catch(() => {})
      me.unpairing = false
      if (!me.life.ended && pairingOf(me) === pairing) await ask(me)
    },
  })

  const body = (shown: Shown): string => {
    switch (shown.kind) {
      case 'asking':
        return words.asking
      case 'waiting':
        return `${words.waiting}\n${spaced(shown.code.code)}`
      case 'paired':
        return shown.tested === undefined ? words.paired : `${words.paired}\n${shown.tested ? words.tested : words.untested}`
      case 'expired':
        return words.expired
      case 'failed':
        return words.failed
    }
  }

  return {
    id: 'alerts',
    actions: () => [newCode, test, unpair],
    view: () => text({ title: words.title, body: body(current()?.shown ?? { kind: 'asking' }) }),
    context: () => words.context,
    enter: life => {
      const me: Showing = { life, shown: { kind: 'asking' }, unpairing: false }
      showings.push(me)
      life.own(() => void showings.splice(showings.indexOf(me), 1))
      void load(me).catch(() => {})
    },
  }
}

export function scriptedAlerts(states: readonly PairingState[]): Alerts {
  let asked = 0
  const revoked = new Set<string>()
  let made = 0
  const now = () => states[Math.min(asked, states.length - 1)] ?? 'gone'
  return {
    service: 'scripted',
    phoneApp: 'Earshot',
    async pair() {
      asked = 0
      return { pairing: { id: `pair_scripted_${++made}`, secret: 'scripted' }, code: '12345678', expiresAt: Date.now() + 600_000 }
    },
    async state(pairing) {
      if (revoked.has(pairing.id)) return 'gone'
      const state = now()
      asked++
      return state
    },
    async drop(pairing) {
      if (now() === 'paired' && !revoked.has(pairing.id)) return 'paired'
      revoked.add(pairing.id)
      return 'dropped'
    },
    async test(pairing) {
      return !revoked.has(pairing.id) && now() === 'paired'
    },
    async unpair(pairing) {
      revoked.add(pairing.id)
    },
  }
}
