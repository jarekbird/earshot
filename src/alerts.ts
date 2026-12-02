import { action, type Action } from './action.js'
import { Lifetime } from './lifetime.js'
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
  display?: string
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

interface Loose extends Pairing {
  revoke: boolean
}

interface Kept {
  current: Pairing | null
  loose: Loose[]
}

interface Watcher {
  redraw: () => void
}

type Saved = 'saved' | 'stale' | 'failed'

function pairingOf(given: unknown): Pairing | null {
  const { id, secret } = (given ?? {}) as Partial<Pairing>
  return typeof id === 'string' && id && typeof secret === 'string' && secret ? { id, secret } : null
}

function read(saved: string | null): Kept {
  if (saved === null) return { current: null, loose: [] }
  try {
    const { current, loose } = JSON.parse(saved) as { current?: unknown; loose?: unknown }
    return {
      current: pairingOf(current),
      loose: Array.isArray(loose)
        ? loose.flatMap(one => {
            const pairing = pairingOf(one)
            return pairing ? [{ ...pairing, revoke: (one as Partial<Loose>).revoke !== false }] : []
          })
        : [],
    }
  } catch {
    return { current: null, loose: [] }
  }
}

class Place {
  shown: Shown = { kind: 'asking' }
  unpairing = false
  readonly #watchers = new Set<Watcher>()
  #life: Lifetime | undefined
  #attempt: Lifetime | undefined
  #turn: Promise<unknown> = Promise.resolve()
  #told: Promise<unknown> = Promise.resolve()
  #rounds = 0
  #saved = 0

  constructor(
    readonly store: Store,
    readonly where: string,
    public alerts: Alerts,
    public changed: (id: string | null) => unknown,
  ) {}

  watch(life: Lifetime, watcher: Watcher): void {
    this.#watchers.add(watcher)
    if (!this.#life) {
      this.#life = new Lifetime()
      this.shown = { kind: 'asking' }
      void this.load().catch(() => {})
    }
    life.own(() => {
      this.#watchers.delete(watcher)
      if (this.#watchers.size) return
      this.#life?.end()
      this.#life = undefined
      this.#attempt = undefined
    })
  }

  get paired(): Pairing | null {
    return this.shown.kind === 'paired' ? this.shown.pairing : null
  }

  show(life: Lifetime, next: Shown): void {
    if (life.ended) return
    this.shown = next
    for (const watcher of this.#watchers) watcher.redraw()
  }

  #begin(): Lifetime | undefined {
    this.#attempt?.end()
    this.#attempt = this.#life?.child()
    return this.#attempt
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(work, work)
    this.#turn = done.catch(() => {})
    return done
  }

  #tell(id: string | null): void {
    const changed = this.changed
    this.#told = this.#told.then(() => changed(id)).catch(() => {})
  }

  async #kept(): Promise<Kept> {
    return read(await this.store.get(this.where))
  }

  async #keep(kept: Kept): Promise<void> {
    if (!kept.current && !kept.loose.length) await this.store.remove(this.where)
    else await this.store.set(this.where, JSON.stringify(kept))
  }

  #loosen(pairing: Pairing, revoke: boolean): Promise<void> {
    return this.#inTurn(async () => {
      const kept = await this.#kept()
      if (kept.current?.id === pairing.id || kept.loose.some(one => one.id === pairing.id)) return
      await this.#keep({ ...kept, loose: [...kept.loose, { id: pairing.id, secret: pairing.secret, revoke }] })
    })
  }

  #settle(pairing: Pairing): Promise<void> {
    return this.#inTurn(async () => {
      const kept = await this.#kept()
      await this.#keep({ ...kept, loose: kept.loose.filter(one => one.id !== pairing.id) })
    })
  }

  async #revoke(pairing: Pairing): Promise<void> {
    await this.#loosen(pairing, true).catch(() => {})
    try {
      await this.alerts.unpair(pairing)
    } catch {
      return
    }
    await this.#settle(pairing).catch(() => {})
  }

  #commit(pairing: Pairing, round: number): Promise<Saved> {
    return this.#inTurn(async () => {
      if (round < this.#saved) return 'stale' as const
      let before: Pairing | null
      try {
        const kept = await this.#kept()
        before = kept.current
        const loose = kept.loose.filter(one => one.id !== pairing.id)
        await this.#keep({
          current: pairing,
          loose: before && before.id !== pairing.id ? [...loose, { id: before.id, secret: before.secret, revoke: true }] : loose,
        })
      } catch {
        return 'failed' as const
      }
      this.#saved = round
      this.#tell(pairing.id)
      if (before && before.id !== pairing.id) void this.#unpairLoose(before)
      return 'saved' as const
    }).then(saved => {
      if (saved !== 'saved') void this.#revoke(pairing)
      else this.#adopt(pairing)
      return saved
    })
  }

  async #unpairLoose(pairing: Pairing): Promise<void> {
    try {
      await this.alerts.unpair(pairing)
    } catch {
      return
    }
    await this.#settle(pairing).catch(() => {})
  }

  #adopt(pairing: Pairing): void {
    const life = this.#life
    if (!life || this.paired?.id === pairing.id) return
    if (this.shown.kind === 'waiting' && this.shown.code.pairing.id === pairing.id) return this.show(life, { kind: 'paired', pairing })
    this.#attempt?.end()
    this.#attempt = undefined
    this.show(life, { kind: 'paired', pairing })
  }

  #forget(pairing: Pairing): Promise<boolean> {
    return this.#inTurn(async () => {
      const kept = await this.#kept().catch(() => null)
      if (kept && kept.current?.id !== pairing.id) return false
      if (kept) await this.#keep({ ...kept, current: null }).catch(() => {})
      this.#tell(null)
      return true
    })
  }

  async #abandon(code: PairingCode, round: number): Promise<void> {
    const state = await this.alerts.drop(code.pairing).catch(() => null)
    if (state === null) await this.#loosen(code.pairing, false).catch(() => {})
    else if (state === 'paired') await this.#commit(code.pairing, round)
  }

  async #reconcile(kept: Kept): Promise<void> {
    for (const { revoke, ...pairing } of kept.loose) {
      if (revoke) {
        await this.#unpairLoose(pairing)
        continue
      }
      const state = await this.alerts.state(pairing).catch(() => null)
      if (state === null) continue
      if (state !== 'paired') {
        await this.#settle(pairing).catch(() => {})
        continue
      }
      const now = await this.#kept().catch(() => null)
      if (now && !now.current) await this.#commit(pairing, this.#saved)
      else await this.#unpairLoose(pairing)
    }
  }

  #waitFor(life: Lifetime, code: PairingCode, round: number): void {
    this.show(life, { kind: 'waiting', code })
    let settled = false
    let checking = false
    life.own(() => {
      if (!settled) void this.#abandon(code, round).catch(() => {})
    })
    const settle = () => {
      settled = true
      timer.cancel()
      deadline.cancel()
    }
    const expire = () => {
      if (settled) return
      settle()
      this.show(life, { kind: 'expired' })
      void this.#abandon(code, round).catch(() => {})
    }
    const check = async () => {
      if (settled) return
      if (Date.now() >= code.expiresAt) return expire()
      if (checking) return
      checking = true
      let state: PairingState
      try {
        state = await life.guard(this.alerts.state(code.pairing, life))
      } catch {
        return
      } finally {
        checking = false
      }
      if (state === 'waiting' || settled) return
      settle()
      if (state !== 'paired') return this.show(life, { kind: 'expired' })
      const saved = await this.#commit(code.pairing, round)
      if (saved === 'failed') this.show(life, { kind: 'failed' })
      else if (saved === 'stale') void this.load()
    }
    const timer = life.interval(() => void check(), CHECK_MS)
    const deadline = life.timeout(expire, Math.max(0, code.expiresAt - Date.now()))
  }

  async ask(): Promise<void> {
    const life = this.#begin()
    if (!life) return
    const round = ++this.#rounds
    this.show(life, { kind: 'asking' })
    let code: PairingCode
    try {
      code = await this.alerts.pair()
    } catch {
      return this.show(life, { kind: 'failed' })
    }
    if (life.ended) return void this.#abandon(code, round).catch(() => {})
    this.#waitFor(life, code, round)
  }

  async load(): Promise<void> {
    const life = this.#begin()
    if (!life) return
    let kept: Kept
    try {
      kept = await life.guard(this.#kept())
    } catch {
      return this.show(life, { kind: 'failed' })
    }
    void this.#reconcile(kept).catch(() => {})
    const pairing = kept.current
    if (!pairing) return this.ask()
    this.show(life, { kind: 'paired', pairing })
    let state: PairingState | null = null
    try {
      state = await life.guard(this.alerts.state(pairing, life))
    } catch {
      return
    }
    if (state === 'paired') {
      const still = await this.#inTurn(async () => {
        const now = await this.#kept().catch(() => null)
        if (now?.current?.id !== pairing.id) return false
        this.#tell(pairing.id)
        return true
      })
      if (!still && !life.ended) await this.load()
      return
    }
    await this.#forget(pairing).catch(() => false)
    if (!life.ended) await this.ask()
  }

  async test(): Promise<void> {
    const pairing = this.paired
    const life = this.#life
    if (!pairing || !life) return
    let sent = false
    try {
      sent = await life.guard(this.alerts.test(pairing, life))
    } catch {
      if (life.ended) return
    }
    if (this.paired?.id === pairing.id) this.show(life, { kind: 'paired', pairing, tested: sent })
  }

  async unpair(pairing: Pairing, failed: string): Promise<void> {
    const life = this.#life
    if (!life || this.unpairing || this.paired?.id !== pairing.id) return
    this.unpairing = true
    this.#attempt?.end()
    try {
      await this.alerts.unpair(pairing)
    } catch {
      this.unpairing = false
      if (life.ended) return
      throw new Error(failed)
    }
    await this.#forget(pairing).catch(() => false)
    this.unpairing = false
    if (!life.ended && this.paired?.id === pairing.id) await this.ask()
  }
}

const PLACES = new WeakMap<Store, Map<string, Place>>()

function placeOf(store: Store, where: string, alerts: Alerts, changed: (id: string | null) => unknown): Place {
  const places = PLACES.get(store) ?? new Map<string, Place>()
  PLACES.set(store, places)
  const place = places.get(where) ?? new Place(store, where, alerts, changed)
  places.set(where, place)
  return place
}

export function alertsScreen({ alerts, store, redraw, changed = () => {}, key = KEY, words: given }: AlertsScreenOptions): Screen {
  const words: AlertsWords = { ...WORDS, waiting: `Open ${alerts.phoneApp} on your phone and type`, ...given }
  const place = placeOf(store, JSON.stringify([key, alerts.service]), alerts, changed)

  const newCode = action({
    id: 'new-code',
    say: words.newCode,
    risk: 'safe',
    hint: words.newCodeHint,
    blocked: () => (place.shown.kind === 'expired' || place.shown.kind === 'failed' ? null : words.stillGood),
    run: () => place.ask(),
  })

  const test = action({
    id: 'test-alert',
    say: words.test,
    risk: 'safe',
    hint: words.testHint,
    blocked: () => (place.paired ? null : words.notPaired),
    run: () => place.test(),
  })

  const unpairs = new Map<string, Action>()
  const unpairOf = (pairing: Pairing | null): Action => {
    const id = pairing?.id ?? ''
    const made =
      unpairs.get(id) ??
      action({
        id: 'unpair',
        say: words.unpair,
        risk: 'confirm',
        hint: words.unpairHint,
        blocked: () => (!pairing || place.paired?.id !== pairing.id ? words.notPaired : place.unpairing ? words.unpairing : null),
        run: async () => {
          if (pairing) await place.unpair(pairing, words.unpairFailed)
        },
      })
    unpairs.set(id, made)
    return made
  }

  const body = (shown: Shown): string => {
    switch (shown.kind) {
      case 'asking':
        return words.asking
      case 'waiting':
        return `${words.waiting}\n${shown.code.display ?? shown.code.code}`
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
    actions: () => [newCode, test, unpairOf(place.paired)],
    view: () => text({ title: words.title, body: body(place.shown) }),
    context: () => words.context,
    enter: life => {
      place.alerts = alerts
      place.changed = changed
      place.watch(life, { redraw })
    },
  }
}

export function scriptedAlerts(states: readonly PairingState[]): Alerts {
  const asked = new Map<string, number>()
  const revoked = new Set<string>()
  let made = 0
  const at = (id: string) => states[Math.min(asked.get(id) ?? 0, states.length - 1)] ?? 'gone'
  return {
    service: 'scripted',
    phoneApp: 'Earshot',
    async pair() {
      const id = `pair_scripted_${++made}`
      return { pairing: { id, secret: 'scripted' }, code: '12345678', display: '1234 5678', expiresAt: Date.now() + 600_000 }
    },
    async state({ id }) {
      if (revoked.has(id)) return 'gone'
      const state = at(id)
      asked.set(id, (asked.get(id) ?? 0) + 1)
      return state
    },
    async drop({ id }) {
      if (!revoked.has(id) && at(id) === 'paired') return 'paired'
      revoked.add(id)
      return 'dropped'
    },
    async test({ id }) {
      return !revoked.has(id) && at(id) === 'paired'
    },
    async unpair({ id }) {
      revoked.add(id)
    },
  }
}
