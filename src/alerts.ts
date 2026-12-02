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
  phoneAppAt?: string
  expiresAt: number
}

export type PairingState = 'waiting' | 'paired' | 'expired' | 'gone'

export interface Alerts {
  readonly service: string
  readonly phoneApp: string
  readonly checkMs?: number
  pair(life?: Lifetime): Promise<PairingCode>
  state(pairing: Pairing, life?: Lifetime): Promise<PairingState>
  drop(pairing: Pairing, life?: Lifetime): Promise<'dropped' | 'paired'>
  test(pairing: Pairing, life?: Lifetime): Promise<boolean>
  unpair(pairing: Pairing, life?: Lifetime): Promise<void>
}

export interface AlertsWords {
  title: string
  waiting: string | ((phoneApp: string) => string)
  noPhoneApp: string | ((phoneApp: string) => string)
  asking: string
  paired: string
  expired: string
  failed: string
  tested: string
  untested: string
  testUnknown: string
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
  words?: { readonly [Word in keyof AlertsWords]?: AlertsWords[Word] | undefined }
}

export const CHECK_MS = 3_000
const LONGEST_WAIT_MS = 2 ** 31 - 1
const KEY = 'earshot.alerts'
// Fact: the lens is 576 pixels wide, https:// takes 61 of them, and the widest letter an address may hold takes 16.
export const LONGEST_ADDRESS = 32
const ADDRESS = /^https:\/\/((?:[a-z\d-]+\.)+[a-z\d-]+)(?::443)?(\/[\w.~/-]*)?$/i

export function shownAddress(address: unknown): string | null {
  const parts = typeof address === 'string' ? ADDRESS.exec(address) : null
  if (!parts) return null
  const path = parts[2] ?? '/'
  let url: URL
  try {
    url = new URL(parts[0])
  } catch {
    return null
  }
  if (url.pathname !== path) return null
  const rest = path === '/' ? '' : path
  return `${url.hostname}${rest}`.length <= LONGEST_ADDRESS ? `${url.origin}${rest}` : null
}
const WORDS: Omit<AlertsWords, 'waiting' | 'noPhoneApp'> = {
  title: 'Alerts',
  asking: 'Getting a code…',
  paired: 'Alerts from this app reach your phone, whatever is in front.',
  expired: 'The code ran out.',
  failed: 'The alerts service did not answer.',
  tested: 'Sent a test to your phone.',
  untested: 'The test reached no phone.',
  testUnknown: 'The alerts service did not say whether the test reached your phone.',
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
  | { kind: 'waiting'; code: PairingCode; phoneApp: string }
  | { kind: 'paired'; pairing: Pairing; tested?: boolean | 'unknown' }
  | { kind: 'expired' }
  | { kind: 'failed' }

interface Watcher {
  redraw: () => void
  alerts: Alerts
  changed?: (id: string | null) => unknown
}

const same = (one: Pairing | null, other: Pairing | null) => !!one && !!other && one.id === other.id && one.secret === other.secret

function kept(saved: string | null): Pairing | null {
  if (saved === null) return null
  try {
    const { id, secret } = JSON.parse(saved) as Partial<Pairing>
    return typeof id === 'string' && id && typeof secret === 'string' && secret ? { id, secret } : null
  } catch {
    return null
  }
}

let shownPairings = 0

class Place {
  shown: Shown = { kind: 'asking' }
  number = 0
  unpairing: Pairing | null = null
  readonly #watchers: Watcher[] = []
  #life: Lifetime | undefined
  #attempt: Lifetime | undefined
  #turn: Promise<unknown> = Promise.resolve()
  #told: Promise<unknown> = Promise.resolve()
  #saves = 0
  #last: Watcher
  #changed: ((id: string | null) => unknown) | undefined

  constructor(
    readonly store: Store,
    readonly where: string,
    first: Watcher,
  ) {
    this.#last = first
    this.#changed = first.changed
  }

  get alerts(): Alerts {
    return this.#last.alerts
  }

  get paired(): Pairing | null {
    return this.shown.kind === 'paired' ? this.shown.pairing : null
  }

  watch(life: Lifetime, watcher: Watcher): void {
    this.#watchers.push(watcher)
    this.#last = watcher
    if (watcher.changed) this.#changed = watcher.changed
    if (!this.#life) {
      this.#life = new Lifetime()
      this.#changed = watcher.changed
      this.shown = { kind: 'asking' }
      void this.load().catch(() => {})
    }
    life.own(() => {
      this.#watchers.splice(this.#watchers.indexOf(watcher), 1)
      this.#last = this.#watchers[this.#watchers.length - 1] ?? this.#last
      if (watcher.changed) this.#changed = watcher.changed
      if (this.#watchers.length) return
      this.#life?.end()
      this.#life = undefined
      this.#attempt = undefined
    })
  }

  #show(life: Lifetime | undefined, next: Shown): void {
    if (!life || life.ended) return
    if (next.kind === 'paired' && !same(this.paired, next.pairing)) this.number = ++shownPairings
    this.shown = next
    for (const watcher of [...this.#watchers]) {
      if (!this.#watchers.includes(watcher)) continue
      try {
        watcher.redraw()
      } catch {}
    }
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

  #heard(): ((id: string | null) => unknown) | undefined {
    if (!this.#watchers.length) return this.#changed
    for (let at = this.#watchers.length - 1; at >= 0; at--) if (this.#watchers[at].changed) return this.#watchers[at].changed
    return undefined
  }

  #tell(id: string | null, only?: Lifetime): void {
    this.#told = this.#told.then(() => (only?.ended ? undefined : this.#heard()?.(id))).catch(() => {})
  }

  #commit(pairing: Pairing, savesBefore: number | null): Promise<boolean> {
    return this.#inTurn(async () => {
      if (savesBefore !== null && this.#saves !== savesBefore) return false
      await this.store.set(this.where, JSON.stringify(pairing))
      this.#saves++
      this.#tell(pairing.id)
      return true
    }).then(
      saved => {
        if (saved) this.#adopt(pairing)
        return saved
      },
      () => false,
    )
  }

  #adopt(pairing: Pairing): void {
    if (!this.#life || same(this.paired, pairing)) return
    if (this.shown.kind !== 'waiting' || !same(this.shown.code.pairing, pairing)) {
      this.#attempt?.end()
      this.#attempt = undefined
    }
    this.#show(this.#life, { kind: 'paired', pairing })
  }

  #forget(pairing: Pairing): Promise<void> {
    return this.#inTurn(async () => {
      let now: Pairing | null
      try {
        now = kept(await this.store.get(this.where))
      } catch {
        return
      }
      if (!same(now, pairing)) return
      await this.store.remove(this.where).catch(() => {})
      this.#saves++
      this.#tell(null)
    })
  }

  async #abandon(code: PairingCode, savesBefore: number, alerts: Alerts): Promise<void> {
    if ((await alerts.drop(code.pairing).catch(() => null)) === 'paired') await this.#commit(code.pairing, savesBefore)
  }

  #waitFor(life: Lifetime, code: PairingCode, savesBefore: number, alerts: Alerts): void {
    this.#show(life, { kind: 'waiting', code, phoneApp: alerts.phoneApp })
    let settled = false
    let checking = false
    life.own(() => {
      if (!settled) void this.#abandon(code, savesBefore, alerts).catch(() => {})
    })
    const settle = () => {
      settled = true
      timer.cancel()
    }
    const expire = () => {
      if (settled) return
      settle()
      this.#show(life, { kind: 'expired' })
      void this.#abandon(code, savesBefore, alerts).catch(() => {})
    }
    const deadline = () => {
      const left = code.expiresAt - Date.now()
      if (left <= 0) return expire()
      life.timeout(deadline, Math.min(left, LONGEST_WAIT_MS))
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
      if (state !== 'paired') return this.#show(life, { kind: 'expired' })
      if (!(await this.#commit(code.pairing, null))) this.#show(life, { kind: 'failed' })
    }
    const timer = life.interval(() => void check(), alerts.checkMs ?? CHECK_MS)
    deadline()
  }

  async ask(): Promise<void> {
    const life = this.#begin()
    if (!life) return
    this.#show(life, { kind: 'asking' })
    if (life.ended) return
    const savesBefore = this.#saves
    const alerts = this.alerts
    let code: PairingCode
    try {
      code = await alerts.pair()
    } catch {
      return this.#show(life, { kind: 'failed' })
    }
    if (life.ended) return void this.#abandon(code, savesBefore, alerts).catch(() => {})
    this.#waitFor(life, code, savesBefore, alerts)
  }

  async load(): Promise<void> {
    const life = this.#begin()
    if (!life) return
    let pairing: Pairing | null
    try {
      pairing = kept(await life.guard(this.store.get(this.where)))
    } catch {
      return this.#show(life, { kind: 'failed' })
    }
    if (!pairing) return this.ask()
    this.#show(life, { kind: 'paired', pairing })
    if (life.ended) return
    const savesBefore = this.#saves
    let state: PairingState
    try {
      state = await life.guard(this.alerts.state(pairing, life))
    } catch {
      return
    }
    const found = pairing
    const still = await this.#inTurn(async () => {
      if (life.ended) return 'left' as const
      if (this.#saves !== savesBefore) return 'moved' as const
      let now: Pairing | null
      try {
        now = kept(await this.store.get(this.where))
      } catch {
        return 'unread' as const
      }
      if (life.ended) return 'left' as const
      if (!same(now, found)) return 'moved' as const
      if (state === 'paired') this.#tell(found.id, life)
      return 'held' as const
    })
    if (life.ended || still === 'left' || still === 'unread') return
    if (still === 'moved') return this.load()
    if (state === 'paired') return
    await this.#forget(found)
    if (!life.ended) await this.ask()
  }

  async test(pairing: Pairing): Promise<void> {
    const life = this.#life
    if (!same(this.paired, pairing) || !life) return
    let sent: boolean | 'unknown'
    try {
      sent = await life.guard(this.alerts.test(pairing, life))
    } catch {
      if (life.ended) return
      sent = 'unknown'
    }
    if (same(this.paired, pairing)) this.#show(life, { kind: 'paired', pairing, tested: sent })
  }

  async unpair(pairing: Pairing, failed: string): Promise<void> {
    if (this.unpairing || !same(this.paired, pairing)) return
    this.unpairing = pairing
    this.#attempt?.end()
    const opening = this.#life
    const starter = this.#watchers[this.#watchers.length - 1]
    try {
      await this.alerts.unpair(pairing)
    } catch {
      this.unpairing = null
      const open = opening && !opening.ended && this.#life === opening && this.#watchers.includes(starter)
      if (open && same(this.paired, pairing)) throw new Error(failed)
      return
    }
    await this.#forget(pairing)
    this.unpairing = null
    if (same(this.paired, pairing)) await this.ask()
  }
}

const PLACES = new WeakMap<Store, Map<string, Place>>()

function placeOf(store: Store, where: string, first: Watcher): Place {
  const places = PLACES.get(store) ?? new Map<string, Place>()
  PLACES.set(store, places)
  const place = places.get(where) ?? new Place(store, where, first)
  places.set(where, place)
  return place
}

export function alertsScreen({ alerts, store, redraw, changed, key = KEY, words: given }: AlertsScreenOptions): Screen {
  const words = { ...WORDS, ...Object.fromEntries(Object.entries(given ?? {}).filter(([, word]) => word !== undefined)) }
  const said = (told: string | ((phoneApp: string) => string) | undefined, phoneApp: string, otherwise: string) =>
    typeof told === 'function' ? told(phoneApp) : (told ?? otherwise)
  const waiting = (phoneApp: string) => said(given?.waiting, phoneApp, `Open ${phoneApp} on your phone and type`)
  const noPhoneApp = (phoneApp: string) => said(given?.noPhoneApp, phoneApp, `No ${phoneApp} yet? On your phone, open`)
  const place = placeOf(store, JSON.stringify([key, alerts.service]), { redraw, alerts, changed })

  const newCode = action({
    id: 'new-code',
    say: words.newCode,
    risk: 'safe',
    hint: words.newCodeHint,
    blocked: () => (place.shown.kind === 'expired' || place.shown.kind === 'failed' ? null : words.stillGood),
    run: () => place.ask(),
  })

  let current: { number: number; test: Action; unpair: Action } | undefined
  const none = {
    test: action({ id: 'test-alert', say: words.test, risk: 'safe', hint: words.testHint, blocked: () => words.notPaired, run: () => {} }),
    unpair: action({
      id: 'unpair',
      say: words.unpair,
      risk: 'confirm',
      hint: words.unpairHint,
      blocked: () => words.notPaired,
      run: () => {},
    }),
  }
  const actionsOf = (pairing: Pairing | null) => {
    if (!pairing) return none
    if (current?.number === place.number) return current
    const n = place.number
    const fresh = {
      number: n,
      test: action({
        id: `test-alert-${n}`,
        say: words.test,
        risk: 'safe',
        hint: words.testHint,
        blocked: () => (same(place.paired, pairing) ? null : words.notPaired),
        run: () => place.test(pairing),
      }),
      unpair: action({
        id: `unpair-${n}`,
        say: words.unpair,
        risk: 'confirm',
        hint: words.unpairHint,
        blocked: () => (!same(place.paired, pairing) ? words.notPaired : place.unpairing ? words.unpairing : null),
        run: () => place.unpair(pairing, words.unpairFailed),
      }),
    }
    current = fresh
    return fresh
  }

  const body = (shown: Shown): string => {
    switch (shown.kind) {
      case 'asking':
        return words.asking
      case 'waiting': {
        const at = shownAddress(shown.code.phoneAppAt)
        return [waiting(shown.phoneApp), shown.code.display ?? shown.code.code, ...(at ? [noPhoneApp(shown.phoneApp), at] : [])].join('\n')
      }
      case 'paired':
        return shown.tested === undefined
          ? words.paired
          : `${words.paired}\n${shown.tested === 'unknown' ? words.testUnknown : shown.tested ? words.tested : words.untested}`
      case 'expired':
        return words.expired
      case 'failed':
        return words.failed
    }
  }

  return {
    id: 'alerts',
    actions: () => {
      const { test, unpair } = actionsOf(place.paired)
      return [newCode, test, unpair]
    },
    view: () => text({ title: words.title, body: body(place.shown) }),
    context: () => words.context,
    enter: life => place.watch(life, { redraw, alerts, changed }),
  }
}

let scripts = 0

export function scriptedAlerts(states: readonly PairingState[]): Alerts {
  const script = ++scripts
  const asked = new Map<string, number>()
  const revoked = new Set<string>()
  const reported = new Map<string, PairingState>()
  let made = 0
  const at = (id: string) => (asked.has(id) ? (states[Math.min(asked.get(id)!, states.length - 1)] ?? 'gone') : 'gone')
  return {
    service: `scripted ${script}`,
    phoneApp: 'Earshot',
    async pair() {
      const id = `pair_scripted_${script}_${++made}`
      asked.set(id, 0)
      return { pairing: { id, secret: 'scripted' }, code: '12345678', display: '1234 5678', expiresAt: Date.now() + 600_000 }
    },
    async state({ id }) {
      if (revoked.has(id) || !asked.has(id)) return 'gone'
      const state = at(id)
      asked.set(id, asked.get(id)! + 1)
      reported.set(id, state)
      return state
    },
    async drop({ id }) {
      if (!revoked.has(id) && at(id) === 'paired') {
        reported.set(id, 'paired')
        return 'paired'
      }
      revoked.add(id)
      return 'dropped'
    },
    async test({ id }) {
      return !revoked.has(id) && reported.get(id) === 'paired'
    },
    async unpair({ id }) {
      revoked.add(id)
    },
  }
}
