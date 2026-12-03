import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  alertsScreen,
  CHECK_MS,
  LONGEST_ADDRESS,
  scriptedAlerts,
  shownAddress,
  type Alerts,
  type Pairing,
  type PairingState,
} from './alerts.js'
import { SCREEN_WIDTH } from './glasses/limits.js'
import { cleanText } from './clean.js'
import { wrapText } from './glasses/text.js'
import { Router } from './router.js'
import { createStore, memoryPlace, type Store } from './store.js'

const kept = (saved: string | null) => (saved === null ? null : (JSON.parse(saved) as Pairing))
const unpairOf = (router: Router) => router.actions().find(made => made.id.startsWith('unpair'))!
const testOf = (router: Router) => router.actions().find(made => made.id.startsWith('test-alert'))!

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const MINUTE = 60_000

function deferred<T>() {
  let give!: (value: T) => void
  let fail!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    give = resolve
    fail = reject
  })
  return { promise, give, fail }
}

function service(name = 'cloud A') {
  const world = {
    held: {} as Partial<Record<'pair' | 'state' | 'drop' | 'test' | 'unpair', ReturnType<typeof deferred<void>>>>,
    dropFails: false,
    stateFails: false,
    stateAfterHold: false,
    unpaired: [] as string[],
    shortLived: false,
    unpairFails: false,
    secretsSeen: [] as string[],
    codes: 0,
    states: new Map<string, PairingState>(),
    down: false,
    tests: [] as string[],
    sent: true,
    dropped: [] as string[],
    checks: 0,
  }
  const failing = () => {
    if (world.down) throw new Error('The alerts service answered 503.')
  }
  const held = async (call: 'pair' | 'state' | 'drop' | 'test' | 'unpair') => {
    const hold = world.held[call]
    if (!hold) return
    delete world.held[call]
    await hold.promise
  }
  const alerts: Alerts = {
    service: name,
    phoneApp: 'Earshot',
    async pair() {
      failing()
      const n = ++world.codes
      const pairing = { id: `pair_${n}`, secret: `secret ${n}` }
      world.states.set(pairing.id, 'waiting')
      const expiresAt = Date.now() + (world.shortLived ? 10_000 : 10 * MINUTE)
      await held('pair')
      return { pairing, code: `1234567${n}`, display: `1234 567${n}`, expiresAt }
    },
    async state(pairing) {
      world.checks++
      world.secretsSeen.push(pairing.secret)
      failing()
      if (world.stateFails) throw new Error('The alerts service could not be reached.')
      const before = world.states.get(pairing.id) ?? 'gone'
      await held('state')
      return world.stateAfterHold ? (world.states.get(pairing.id) ?? 'gone') : before
    },
    async drop(pairing) {
      failing()
      if (world.dropFails) throw new Error('The alerts service could not be reached.')
      await held('drop')
      if (world.states.get(pairing.id) === 'paired') return 'paired'
      world.states.delete(pairing.id)
      world.dropped.push(pairing.id)
      return 'dropped'
    },
    async test(pairing) {
      failing()
      world.tests.push(pairing.id)
      await held('test')
      return world.sent
    },
    async unpair(pairing) {
      failing()
      await held('unpair')
      if (world.unpairFails) throw new Error(`The alerts service refused Bearer ${pairing.secret}`, { cause: pairing.secret })
      world.unpaired.push(pairing.id)
      world.states.delete(pairing.id)
    },
  }
  return { world, alerts }
}

function start(given?: ReturnType<typeof service>, store: Store = createStore([memoryPlace()])) {
  const { world, alerts } = given ?? service()
  const told: Array<string | null> = []
  let redraws = 0
  const router = new Router({ home: { id: 'home' } })
  const open = () => router.open(alertsScreen({ alerts, store, redraw: () => redraws++, changed: id => void told.push(id) }))
  const shown = () => {
    const view = router.current.view?.()
    return view?.kind === 'text' ? view.body : ''
  }
  const run = (id: string) => router.run(id === 'unpair' ? unpairOf(router).id : id === 'test-alert' ? testOf(router).id : id)
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const check = () => vi.advanceTimersByTimeAsync(CHECK_MS)
  const keep = (pairing: Pairing) => store.set(JSON.stringify(['earshot.alerts', alerts.service]), JSON.stringify(pairing))
  const saved = async () => kept(await store.get(JSON.stringify(['earshot.alerts', alerts.service])))
  return { world, store, told, router, open, shown, run, settle, check, keep, saved, redraws: () => redraws }
}

it('shows a code to type on the phone, and checks until a phone has typed it', async () => {
  const { world, open, shown, settle, check, told, redraws } = start()
  open()
  await settle()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5671')
  await check()
  expect(told).toEqual([])
  world.states.set('pair_1', 'paired')
  await check()
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(redraws()).toBeGreaterThanOrEqual(3)
})

it('keeps the pairing and gives the app its id alone, which is all its backend needs to send alerts', async () => {
  const { world, open, settle, check, told, saved } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(told).toEqual(['pair_1'])
  expect(await saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
})

it('asks the service nothing more once paired', async () => {
  const { world, open, settle, check } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  const checked = world.checks
  await check()
  await check()
  expect(world.checks).toBe(checked)
  expect(world.codes).toBe(1)
})

it('shows a kept pairing when opened again, makes no new code, and gives the app its id again', async () => {
  const { world, keep, open, shown, settle, told } = start()
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  open()
  await settle()
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(world.codes).toBe(0)
  expect(told).toEqual(['pair_9'])
})

it('forgets a kept pairing the phone has removed, tells the app, and shows a new code', async () => {
  const { keep, saved, open, shown, settle, told } = start()
  await keep({ id: 'pair_9', secret: 'secret 9' })
  open()
  await settle()
  expect(told).toEqual([null])
  expect(await saved()).toBeNull()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5671')
})

it('says a code ran out and stops checking; a new code is one tap away', async () => {
  const { world, open, shown, settle, check, run } = start()
  open()
  await settle()
  world.states.set('pair_1', 'expired')
  await check()
  expect(shown()).toBe('The code ran out.')
  world.states.set('pair_1', 'paired')
  await check()
  expect(shown()).toBe('The code ran out.')
  await run('new-code')
  await settle()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5672')
})

it('offers a new code only when the last one ran out or the service did not answer', async () => {
  const { open, settle, run } = start()
  open()
  await settle()
  expect(await run('new-code')).toEqual({ done: false, why: 'blocked', say: 'The code on show is still good' })
})

it('stops checking and drops the code when the screen is left before a phone typed it', async () => {
  const { world, open, settle, check, router } = start()
  open()
  await settle()
  router.back()
  await settle()
  expect(world.dropped).toEqual(['pair_1'])
  world.states.set('pair_1', 'paired')
  await check()
  expect(world.codes).toBe(1)
})

it('keeps waiting through a check that failed, since the next may reach the service', async () => {
  const { world, open, shown, settle, check } = start()
  open()
  await settle()
  world.down = true
  await check()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5671')
  world.down = false
  world.states.set('pair_1', 'paired')
  await check()
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
})

it('says the service did not answer when no code came, and tries again on a tap', async () => {
  const { world, open, shown, settle, run } = start()
  world.down = true
  open()
  await settle()
  expect(shown()).toBe('The alerts service did not answer.')
  world.down = false
  await run('new-code')
  await settle()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5671')
})

it('sends a test alert through the pairing and says whether it reached a phone', async () => {
  const { world, open, shown, settle, check, run } = start()
  open()
  await settle()
  expect(await run('test-alert')).toEqual({ done: false, why: 'blocked', say: 'Not paired yet' })
  world.states.set('pair_1', 'paired')
  await check()
  await run('test-alert')
  expect(world.tests).toEqual(['pair_1'])
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.\nSent a test to your phone.')
  world.sent = false
  await run('test-alert')
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.\nThe test reached no phone.')
})

it('unpairs only after asking, forgets the pairing, tells the app, and shows a new code', async () => {
  const { world, saved, open, shown, settle, check, run, told, router } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(unpairOf(router)?.risk).toBe('confirm')
  await run('unpair')
  await settle()
  expect(world.unpaired).toEqual(['pair_1'])
  expect(told).toEqual(['pair_1', null])
  expect(await saved()).toBeNull()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5672')
})

it('stands in for the service in tests and demos: a code, then the states it was given, the last for good', async () => {
  const alerts = scriptedAlerts(['waiting', 'paired'])
  const { pairing, code } = await alerts.pair()
  expect(code).toBe('12345678')
  expect([await alerts.state(pairing), await alerts.state(pairing), await alerts.state(pairing)]).toEqual(['waiting', 'paired', 'paired'])
  expect(await alerts.test(pairing)).toBe(true)
})

it('says a code ran out at the time the service gave, even while the service cannot be reached', async () => {
  const { world, open, shown, settle, run } = start()
  world.shortLived = true
  open()
  await settle()
  world.down = true
  await vi.advanceTimersByTimeAsync(12_000)
  expect(shown()).toBe('The code ran out.')
  world.down = false
  expect(await run('new-code')).toEqual({ done: true })
})

it('keeps a pairing the phone made just before the screen was left, and gives the app its id', async () => {
  const { world, open, settle, router, told, saved } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  router.back()
  await settle()
  expect(world.dropped).toEqual([])
  expect(told).toEqual(['pair_1'])
  expect(await saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
})

it('drops a code the service gave only after the screen was left, so nobody can pair with it', async () => {
  const { world, open, settle, router } = start()
  const late = deferred<void>()
  world.held.pair = late
  open()
  await settle()
  router.back()
  late.give()
  await settle()
  expect(world.dropped).toEqual(['pair_1'])
})

it('lets a late answer about an old pairing touch nothing of the one that replaced it', async () => {
  const { world, keep, saved, open, settle, check, run, told } = start()
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  const late = deferred<void>()
  world.held.state = late
  open()
  await settle()
  await run('unpair')
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  late.give()
  await settle()
  expect(await saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
  expect(told).toEqual([null, 'pair_1'])
  expect(world.codes).toBe(1)
})

it('gives the app the id of a pairing whose saving finished after the screen was left', async () => {
  const slow = deferred<void>()
  const memory = createStore([memoryPlace()])
  const store: Store = { ...memory, set: async (key, value) => (await slow.promise, memory.set(key, value)) }
  const { world, open, settle, check, router, told } = start(undefined, store)
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  router.back()
  slow.give()
  await settle()
  expect(told).toEqual(['pair_1'])
})

it('draws nothing for a test that answers after the screen was left', async () => {
  const { world, open, settle, check, run, router, redraws } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  const late = deferred<void>()
  world.held.test = late
  const testing = run('test-alert')
  await settle()
  router.back()
  const drawn = redraws()
  late.give()
  await testing
  expect(redraws()).toBe(drawn)
})

it('tells the app a pairing is gone only once the service has removed it, even when the screen is left meanwhile', async () => {
  const { world, open, settle, check, run, router, told } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  const late = deferred<void>()
  world.held.unpair = late
  const removing = run('unpair')
  await settle()
  router.back()
  expect(told).toEqual(['pair_1'])
  late.give()
  await removing
  expect(told).toEqual(['pair_1', null])
  expect(world.unpaired).toEqual(['pair_1'])
})

it('keeps the pairing of one service apart from another’s, so neither is sent the other’s secret', async () => {
  const store = createStore([memoryPlace()])
  const first = start(service('cloud A'), store)
  first.open()
  await first.settle()
  first.world.states.set('pair_1', 'paired')
  await first.check()
  first.router.back()
  const second = start(service('cloud B'), store)
  second.open()
  await second.settle()
  expect(second.world.secretsSeen).not.toContain('secret 1')
  expect(await first.saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
})

it('leaves quietly when the service cannot be told to drop a code; the code then runs out on its own', async () => {
  const { world, open, settle, router } = start()
  open()
  await settle()
  world.dropFails = true
  router.back()
  await settle()
  expect(world.dropped).toEqual([])
  expect(world.unpaired).toEqual([])
})

it('says a code ran out at its time even while a check of it is still waiting for an answer', async () => {
  const { world, open, shown, settle, run } = start()
  world.shortLived = true
  open()
  await settle()
  world.held.state = deferred<void>()
  await vi.advanceTimersByTimeAsync(12_000)
  expect(shown()).toBe('The code ran out.')
  expect(await run('new-code')).toEqual({ done: true })
})

it('keeps a pairing the phone made after the last check, when the code then runs out', async () => {
  const { world, open, shown, settle, told, saved } = start()
  world.shortLived = true
  open()
  await settle()
  await vi.advanceTimersByTimeAsync(9_000)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(3_000)
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(told).toEqual(['pair_1'])
  expect(await saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
})

it('keeps the pairing when the app’s own handling of it throws or rejects', async () => {
  for (const failing of [
    () => {
      throw new Error('the app failed')
    },
    () => Promise.reject(new Error('the app failed')),
  ]) {
    const { world, alerts } = service()
    const store = createStore([memoryPlace()])
    const router = new Router({ home: { id: 'home' } })
    router.open(alertsScreen({ alerts, store, redraw: () => {}, changed: failing }))
    await vi.advanceTimersByTimeAsync(0)
    world.states.set('pair_1', 'paired')
    await vi.advanceTimersByTimeAsync(CHECK_MS)
    expect(world.unpaired).toEqual([])
    expect(kept(await store.get(JSON.stringify(['earshot.alerts', 'cloud A'])))).toEqual({ id: 'pair_1', secret: 'secret 1' })
  }
})

it('says its labels, hints, reasons and context in the words the app gives, keeping its action ids and risks', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const words = {
    newCode: 'Código nuevo',
    test: 'Probar',
    unpair: 'Desvincular',
    notPaired: 'Aún no',
    context: 'Avisos',
    testHint: 'Envía una prueba',
  }
  router.open(alertsScreen({ alerts, store: createStore([memoryPlace()]), redraw: () => {}, words }))
  await vi.advanceTimersByTimeAsync(0)
  const made = router.current.actions!()
  expect(made.map(one => [one.id, one.say, one.risk])).toEqual([
    ['new-code', 'Código nuevo', 'safe'],
    ['test-alert', 'Probar', 'safe'],
    ['unpair', 'Desvincular', 'confirm'],
  ])
  expect(made[1].hint).toBe('Envía una prueba')
  expect(await router.run(testOf(router).id)).toEqual({ done: false, why: 'blocked', say: 'Aún no' })
  expect(router.current.context?.()).toBe('Avisos')
})

it('keeps apart two keys and services that would read the same when run together', async () => {
  const store = createStore([memoryPlace()])
  const pairOn = async (name: string, key: string) => {
    const { world, alerts } = service(name)
    const router = new Router({ home: { id: 'home' } })
    router.open(alertsScreen({ alerts, store, redraw: () => {}, key }))
    await vi.advanceTimersByTimeAsync(0)
    world.states.set('pair_1', 'paired')
    await vi.advanceTimersByTimeAsync(CHECK_MS)
    return world
  }
  await pairOn('alerts other', 'prefs')
  const second = await pairOn('other', 'prefs alerts')
  expect(second.secretsSeen.filter(secret => secret === 'secret 1')).toEqual(['secret 1'])
  expect(second.codes).toBe(1)
})

it('lets a late answer from a screen that was left touch nothing of a pairing made since, and unpair nothing', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  const late = deferred<void>()
  shared.world.held.drop = late
  first.router.back()
  await first.settle()
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  await second.check()
  late.give()
  await second.settle()
  expect(await second.saved()).toEqual({ id: 'pair_2', secret: 'secret 2' })
  expect(first.told.concat(second.told).at(-1)).toBe('pair_2')
  expect(shared.world.unpaired).toEqual([])
})

it('lets a late unpair of an old pairing remove nothing of the one that replaced it', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  const late = deferred<void>()
  shared.world.held.unpair = late
  const removing = first.run('unpair')
  await first.settle()
  first.router.back()
  shared.world.states.delete('pair_1')
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  await second.check()
  late.give()
  await removing
  await second.settle()
  expect(await second.saved()).toEqual({ id: 'pair_2', secret: 'secret 2' })
  expect(second.told.at(-1)).toBe('pair_2')
})

it('removes nothing when the service cannot say whether a code left behind was used', async () => {
  const { world, open, settle, router, saved } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  world.dropFails = true
  world.stateFails = true
  router.back()
  await settle()
  expect(world.unpaired).toEqual([])
  expect(world.states.get('pair_1')).toBe('paired')
  expect(await saved()).toBeNull()
})

it('says a failed unpair in its own words, carrying nothing of the failure, and nothing once the screen is gone', async () => {
  const { world, open, settle, check, run, router } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  world.unpairFails = true
  const failure: Error = await run('unpair').then(
    () => new Error('it did not fail'),
    (error: Error) => error,
  )
  expect(failure.message).toBe('The alerts service did not unpair.')
  expect(failure.cause).toBeUndefined()
  const late = deferred<void>()
  world.unpairFails = false
  world.held.unpair = late
  const removing = run('unpair')
  await settle()
  router.back()
  world.unpairFails = true
  late.give()
  await expect(removing).resolves.toEqual({ done: true })
})

it('names the phone app of the service it was given, so another service’s wearer is sent to the right app', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts: { ...alerts, phoneApp: 'Trailhead' }, store: createStore([memoryPlace()]), redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Open Trailhead on your phone and type\n1234 5671')
})

it('tells a wearer who has no phone app yet where to get it, at the address the service gave with the code', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const withAddress: Alerts = {
    ...alerts,
    pair: async life => ({ ...(await alerts.pair(life)), phoneAppAt: 'https://alerts.example/phone/' }),
  }
  router.open(alertsScreen({ alerts: withAddress, store: createStore([memoryPlace()]), redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe(
    'Open Earshot on your phone and type\n1234 5671\nNo Earshot yet? On your phone, open\nhttps://alerts.example/phone/',
  )
})

it('says where to get the phone app in the words the app gave, with the phone app and its address', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const withAddress: Alerts = { ...alerts, pair: async life => ({ ...(await alerts.pair(life)), phoneAppAt: 'https://alerts.example' }) }
  router.open(
    alertsScreen({
      alerts: withAddress,
      store: createStore([memoryPlace()]),
      redraw: () => {},
      words: { waiting: 'Tape le code dans Earshot', noPhoneApp: phoneApp => `Pas encore ${phoneApp} ? Ouvre` },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe(
    'Tape le code dans Earshot\n1234 5671\nPas encore Earshot ? Ouvre\nhttps://alerts.example',
  )
})

it('keeps its own words for a word the app left undefined, so the code is still shown', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const withAddress: Alerts = { ...alerts, pair: async life => ({ ...(await alerts.pair(life)), phoneAppAt: 'https://alerts.example' }) }
  router.open(
    alertsScreen({
      alerts: withAddress,
      store: createStore([memoryPlace()]),
      redraw: () => {},
      words: { noPhoneApp: undefined, title: undefined },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && [view.title, view.body]).toEqual([
    'Alerts',
    'Open Earshot on your phone and type\n1234 5671\nNo Earshot yet? On your phone, open\nhttps://alerts.example',
  ])
})

it('says where to get the phone app in its own words when the app translated only the others, until it adds noPhoneApp', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const withAddress: Alerts = { ...alerts, pair: async life => ({ ...(await alerts.pair(life)), phoneAppAt: 'https://alerts.example' }) }
  router.open(
    alertsScreen({
      alerts: withAddress,
      store: createStore([memoryPlace()]),
      redraw: () => {},
      words: { waiting: 'Tape le code dans Earshot' },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe(
    'Tape le code dans Earshot\n1234 5671\nNo Earshot yet? On your phone, open\nhttps://alerts.example',
  )
})

it('shows no address that the lens would draw as another, or that opens other than it reads, whatever transport gave it', async () => {
  for (const phoneAppAt of [
    'https://setup`test.example/',
    'https://phone.example/a/%2e%2E/phone/',
    'https://phone.example/a/../phone/',
    'https://tel:1234/',
    'https://localhost/',
    'http://phone.example/',
    'https:phone.example/app',
  ]) {
    const { alerts } = service()
    const router = new Router({ home: { id: 'home' } })
    router.open(
      alertsScreen({
        alerts: { ...alerts, pair: async life => ({ ...(await alerts.pair(life)), phoneAppAt }) },
        store: createStore([memoryPlace()]),
        redraw: () => {},
      }),
    )
    await vi.advanceTimersByTimeAsync(0)
    const view = router.current.view?.()
    expect(view?.kind === 'text' && view.body).toBe('Open Earshot on your phone and type\n1234 5671')
  }
})

it('shows any address it takes whole on one row of the lens, even in its widest letters, so no notice leaves a part of it', () => {
  const widest = `${'m'.repeat(LONGEST_ADDRESS - 4)}.com`
  expect(shownAddress(`https://${widest}`)).toBe(`https://${widest}`)
  expect(wrapText(cleanText(`https://${widest}`), SCREEN_WIDTH)).toEqual([`https://${widest}`])
  expect(shownAddress(`https://m${widest}`)).toBeNull()
  const path = `https://phone.example/${'W'.repeat(LONGEST_ADDRESS - 14)}`
  expect(shownAddress(path)).toBe(path)
  expect(wrapText(path, SCREEN_WIDTH)).toHaveLength(1)
})

it('shows an address with its https, and none with a port other than https’s own, since a browser opens some ports not at all', () => {
  expect(shownAddress('https://Phone.Example/pair')).toBe('https://phone.example/pair')
  expect(shownAddress('https://earshot.example-host.dev/')).toBe('https://earshot.example-host.dev')
  expect(shownAddress('https://phone.example:443/setup')).toBe('https://phone.example/setup')
  for (const port of ['https://phone.example:25/', 'https://phone.example:8443/pair', 'https://phone.example:0443/'])
    expect(shownAddress(port)).toBeNull()
})

it('gives an address with a hyphen a row of its own, so the lens does not break it there', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  router.open(
    alertsScreen({
      alerts: { ...alerts, pair: async life => ({ ...(await alerts.pair(life)), phoneAppAt: 'https://earshot-cloud.example-host.dev/' }) },
      store: createStore([memoryPlace()]),
      redraw: () => {},
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(wrapText(cleanText(view?.kind === 'text' ? view.body : ''), SCREEN_WIDTH)).toContain('https://earshot-cloud.example-host.dev')
})

it('says a code ran out at the very time the service gave, between two checks', async () => {
  const { world, open, shown, settle } = start()
  world.shortLived = true
  open()
  await settle()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(shown()).toBe('The code ran out.')
})

it('shows a pairing found late by a screen that was left, and drops the newer code nobody typed', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  const late = deferred<void>()
  shared.world.held.drop = late
  first.router.back()
  await first.settle()
  const second = start(shared, store)
  second.open()
  await second.settle()
  expect(second.shown()).toBe('Open Earshot on your phone and type\n1234 5672')
  late.give()
  await second.settle()
  expect(second.shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(await second.saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
  expect(shared.world.dropped).toEqual(['pair_2'])
  expect(first.told.concat(second.told)).toEqual(['pair_1'])
})

it('keeps the newer pairing, and leaves to the phone the one found late, when the wearer typed the newer code first', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  const late = deferred<void>()
  shared.world.held.drop = late
  first.router.back()
  await first.settle()
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  await second.check()
  late.give()
  await second.settle()
  expect(await second.saved()).toEqual({ id: 'pair_2', secret: 'secret 2' })
  expect(shared.world.unpaired).toEqual([])
  expect(first.told.concat(second.told).at(-1)).toBe('pair_2')
})

it('never brings back a pairing found late after the wearer paired again and unpaired that too', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  const late = deferred<void>()
  shared.world.held.drop = late
  first.router.back()
  await first.settle()
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  await second.check()
  await second.run('unpair')
  await second.settle()
  late.give()
  await second.settle()
  expect(await second.saved()).toBeNull()
  expect(shared.world.unpaired).toEqual(['pair_2'])
})

it('tells the app nothing of a pairing that was unpaired while a screen opened again was asking after it', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  const removal = deferred<void>()
  shared.world.held.unpair = removal
  const removing = first.run('unpair')
  await first.settle()
  first.router.back()
  const asking = deferred<void>()
  shared.world.held.state = asking
  const second = start(shared, store)
  second.open()
  await second.settle()
  removal.give()
  await removing
  await second.settle()
  asking.give()
  await second.settle()
  expect(first.told.concat(second.told)).toEqual(['pair_1', null])
  expect(second.shown()).toBe('Open Earshot on your phone and type\n1234 5672')
})

it('takes no second unpair while one is under way', async () => {
  const { world, open, settle, check, run } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  world.held.unpair = deferred<void>()
  void run('unpair')
  await settle()
  expect(await run('unpair')).toEqual({ done: false, why: 'blocked', say: 'Unpairing' })
})

it('keeps working under itself when the same screen is opened over it and left', async () => {
  const { world, alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const screen = alertsScreen({ alerts, store: createStore([memoryPlace()]), redraw: () => {} })
  router.open(screen)
  await vi.advanceTimersByTimeAsync(0)
  router.open(screen)
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  world.states.set('pair_2', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(await router.run(testOf(router).id)).toEqual({ done: true })
})

it('tells the app a pairing is gone when the service removed it, even if the store could not forget it', async () => {
  const memory = createStore([memoryPlace()])
  const store: Store = { ...memory, remove: async () => Promise.reject(new Error('the store failed')) }
  const { world, open, settle, check, run, told } = start(undefined, store)
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  await run('unpair')
  await settle()
  expect(world.unpaired).toEqual(['pair_1'])
  expect(told).toEqual(['pair_1', null])
})

it('tells the app each change in turn, waiting for what it returns, so its server hears them in order', async () => {
  const { world, alerts } = service()
  const heard: Array<string | null> = []
  const first = deferred<void>()
  const changed = async (id: string | null) => {
    if (id === 'pair_1') await first.promise
    heard.push(id)
  }
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts, store: createStore([memoryPlace()]), redraw: () => {}, changed }))
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  await router.run(unpairOf(router).id)
  await vi.advanceTimersByTimeAsync(0)
  expect(heard).toEqual([])
  first.give()
  await vi.advanceTimersByTimeAsync(0)
  expect(heard).toEqual(['pair_1', null])
})

it('stands in for a service that forgets what was unpaired, so a demo shows a removed pairing gone', async () => {
  const alerts = scriptedAlerts(['paired'])
  const { pairing } = await alerts.pair()
  expect(await alerts.state(pairing)).toBe('paired')
  await alerts.unpair(pairing)
  expect(await alerts.state(pairing)).toBe('gone')
  expect(await alerts.test(pairing)).toBe(false)
})

it('takes no unpair offered for one pairing as an unpair of the pairing that replaced it (E5)', async () => {
  const { world, keep, open, settle, check, router } = start()
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  const asking = deferred<void>()
  world.held.state = asking
  world.stateAfterHold = true
  open()
  await settle()
  const offered = unpairOf(router)!
  world.states.delete('pair_9')
  asking.give()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(await offered.run()).toEqual({ done: false, why: 'blocked', say: 'Not paired yet' })
  expect(world.unpaired).toEqual([])
})

it('drops a newer code, and checks it no more, when a code that ran out turns out to have been typed', async () => {
  const { world, open, shown, settle, run } = start()
  world.shortLived = true
  open()
  await settle()
  await vi.advanceTimersByTimeAsync(9_000)
  world.states.set('pair_1', 'paired')
  const late = deferred<void>()
  world.held.drop = late
  await vi.advanceTimersByTimeAsync(1_000)
  expect(shown()).toBe('The code ran out.')
  await run('new-code')
  await settle()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5672')
  late.give()
  await settle()
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(world.dropped).toEqual(['pair_2'])
  const checked = world.checks
  await vi.advanceTimersByTimeAsync(3 * CHECK_MS)
  expect(world.checks).toBe(checked)
})

it('shows what happened over it when the screen under comes back: a pairing unpaired above is gone below too', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const below = start(shared, store)
  below.open()
  await below.settle()
  shared.world.states.set('pair_1', 'paired')
  await below.check()
  below.open()
  await below.settle()
  await below.run('unpair')
  await below.settle()
  below.router.back()
  await below.settle()
  expect(below.shown()).toBe('Open Earshot on your phone and type\n1234 5672')
  expect(await below.run('test-alert')).toEqual({ done: false, why: 'blocked', say: 'Not paired yet' })
})

it('tells the app no id again after an unpair, when opened again with the store unable to forget and the service unreachable', async () => {
  const memory = createStore([memoryPlace()])
  const store: Store = { ...memory, remove: async () => Promise.reject(new Error('the store failed')), set: memory.set }
  const shared = service()
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  await first.run('unpair')
  await first.settle()
  first.router.back()
  shared.world.stateFails = true
  const second = start(shared, store)
  second.open()
  await second.settle()
  expect(first.told.concat(second.told)).toEqual(['pair_1', null])
})

it('leaves to the phone a pairing found by a screen that was left, when it cannot be saved', async () => {
  const memory = createStore([memoryPlace()])
  const store: Store = { ...memory, set: async () => Promise.reject(new Error('the store failed')) }
  const { world, open, settle, router, told } = start(undefined, store)
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  router.back()
  await settle()
  expect(world.unpaired).toEqual([])
  expect(told).toEqual([])
})

it('shows a code as the service gave it when the service gives no other form', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const plain: Alerts = { ...alerts, pair: async () => ({ ...(await alerts.pair()), display: undefined }) }
  router.open(alertsScreen({ alerts: plain, store: createStore([memoryPlace()]), redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Open Earshot on your phone and type\n12345671')
})

it('stands in for each pairing on its own, so a check of one moves no other along its script', async () => {
  const alerts = scriptedAlerts(['waiting', 'paired'])
  const a = (await alerts.pair()).pairing
  const b = (await alerts.pair()).pairing
  expect(await alerts.state(a)).toBe('waiting')
  expect(await alerts.drop(b)).toBe('dropped')
  expect(await alerts.state(a)).toBe('paired')
  expect(await alerts.test(a)).toBe(true)
  expect(await alerts.test(b)).toBe(false)
})

it('leaves to the phone a pairing whose end it could not learn, asking for a new code and removing nothing', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  shared.world.dropFails = true
  first.router.back()
  await first.settle()
  shared.world.dropFails = false
  const second = start(shared, store)
  second.open()
  await second.settle()
  expect(second.shown()).toBe('Open Earshot on your phone and type\n1234 5672')
  expect(shared.world.unpaired).toEqual([])
  expect(shared.world.states.get('pair_1')).toBe('paired')
})

it('tells the app through the screen still showing when one opened over it, with no callback, is left', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const heard: Array<string | null> = []
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts, store, redraw: () => {}, changed: id => void heard.push(id) }))
  await vi.advanceTimersByTimeAsync(0)
  router.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  expect(heard).toEqual(['pair_1'])
})

it('checks a code as often as its service asks, three seconds when it says nothing', async () => {
  const { world, alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts: { ...alerts, checkMs: 5_000 }, store: createStore([memoryPlace()]), redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(4_999)
  expect(world.checks).toBe(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(world.checks).toBe(1)
})

it('stands in for its own pairings only: one it never gave is gone, and each stand-in has a service of its own', async () => {
  const first = scriptedAlerts(['paired'])
  const second = scriptedAlerts(['paired'])
  const { pairing } = await first.pair()
  expect(await second.state(pairing)).toBe('gone')
  expect(await second.drop(pairing)).toBe('dropped')
  expect(await second.test(pairing)).toBe(false)
  expect(second.service).not.toBe(first.service)
  expect((await second.pair()).pairing.id).not.toBe(pairing.id)
})

it('shows a new code once an unpair begun before the screen was left and opened again has finished', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  const late = deferred<void>()
  shared.world.held.unpair = late
  const removing = first.run('unpair')
  await first.settle()
  first.router.back()
  const second = start(shared, store)
  second.open()
  await second.settle()
  late.give()
  await removing
  await second.settle()
  expect(second.shown()).toBe('Open Earshot on your phone and type\n1234 5672')
  expect(await second.run('test-alert')).toEqual({ done: false, why: 'blocked', say: 'Not paired yet' })
})

it('offers Unpair under a name of each pairing, so a choice made by voice for one cannot run on the next (E5)', async () => {
  const { world, keep, open, settle, check, router } = start()
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  const asking = deferred<void>()
  world.held.state = asking
  world.stateAfterHold = true
  open()
  await settle()
  const chosen = unpairOf(router).id
  world.states.delete('pair_9')
  asking.give()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(unpairOf(router).id).not.toBe(chosen)
  expect(await router.run(chosen)).toEqual({ done: false, why: 'unknown' })
  expect(world.unpaired).toEqual([])
})

it('waits for a code whose time is further off than a timer can count, instead of calling it run out', async () => {
  const { world, alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const far: Alerts = { ...alerts, pair: async () => ({ ...(await alerts.pair()), expiresAt: Date.now() + 2 ** 31 + 1_000 }) }
  router.open(alertsScreen({ alerts: far, store: createStore([memoryPlace()]), redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(10)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Open Earshot on your phone and type\n1234 5671')
  expect(world.dropped).toEqual([])
})

it('tells the app through the screen under when the screen on top has no callback, even while it is on top', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const heard: Array<string | null> = []
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts, store, redraw: () => {}, changed: id => void heard.push(id) }))
  await vi.advanceTimersByTimeAsync(0)
  router.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  expect(heard).toEqual(['pair_1'])
})

it('hands a change that waited its turn to the screen with a callback at the time it is told, not one that has left', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const heard: Array<string | null> = []
  const held = deferred<void>()
  const router = new Router({ home: { id: 'home' } })
  router.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {},
      changed: async id => {
        if (id === 'pair_1') await held.promise
        heard.push(id)
      },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  const upper = alertsScreen({ alerts, store, redraw: () => {}, changed: id => void heard.push(`upper ${id}`) })
  router.open(upper)
  await vi.advanceTimersByTimeAsync(0)
  await router.run(unpairOf(router).id)
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  held.give()
  await vi.advanceTimersByTimeAsync(0)
  expect(heard).toEqual(['pair_1', null])
})

it('removes nothing for a late unpair when the store cannot be read, since what it holds is unknown', async () => {
  const memory = createStore([memoryPlace()])
  let reading = true
  const store: Store = { ...memory, get: async key => (reading ? memory.get(key) : Promise.reject(new Error('the store failed'))) }
  const { world, open, settle, check, run, router, saved, told } = start(undefined, store)
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  const late = deferred<void>()
  world.held.unpair = late
  const removing = run('unpair')
  await settle()
  router.back()
  reading = false
  late.give()
  await removing
  reading = true
  expect(await saved()).toEqual({ id: 'pair_1', secret: 'secret 1' })
  expect(told).toEqual(['pair_1'])
})

it('leaves a pairing found late to the phone when a newer one was saved meanwhile, and asks again once the newer one is gone', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  const late = deferred<void>()
  shared.world.held.drop = late
  first.router.back()
  await first.settle()
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  await second.check()
  shared.world.states.set('pair_1', 'paired')
  shared.world.states.delete('pair_2')
  late.give()
  await second.settle()
  expect(await second.saved()).toEqual({ id: 'pair_2', secret: 'secret 2' })
  expect(shared.world.unpaired).toEqual([])
  second.router.back()
  const third = start(shared, store)
  third.open()
  await third.settle()
  expect(third.shown()).toBe('Open Earshot on your phone and type\n1234 5673')
})

it('asks for no code when the screen is left while it says it is getting one', async () => {
  const { world, alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  router.open(
    alertsScreen({
      alerts,
      store: createStore([memoryPlace()]),
      redraw: () => {
        const view = router.current.view?.()
        if (view?.kind === 'text' && view.body === 'Getting a code…') router.back()
      },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(world.codes).toBe(0)
})

it('unpairs nothing on its own: a late answer after the wearer unpaired and paired again leaves the newest pairing saved and live', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  const late = deferred<void>()
  shared.world.held.drop = late
  first.router.back()
  await first.settle()
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  await second.check()
  await second.run('unpair')
  await second.settle()
  shared.world.states.set('pair_3', 'paired')
  await second.check()
  late.give()
  await second.settle()
  expect(await second.saved()).toEqual({ id: 'pair_3', secret: 'secret 3' })
  expect(first.told.concat(second.told).at(-1)).toBe('pair_3')
  expect(shared.world.unpaired).toEqual(['pair_2'])
})

it('tells no screen that has left while a screen without a callback stays open', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const heard: Array<string | null> = []
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  router.open(alertsScreen({ alerts, store, redraw: () => {}, changed: id => void heard.push(id) }))
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  expect(heard).toEqual([])
})

it('offers the test under a name of each pairing, so a choice made for one sends nothing to the next (E5)', async () => {
  const { world, keep, open, settle, check, router } = start()
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  const asking = deferred<void>()
  world.held.state = asking
  world.stateAfterHold = true
  open()
  await settle()
  const chosen = testOf(router).id
  world.states.delete('pair_9')
  asking.give()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(await router.run(chosen)).toEqual({ done: false, why: 'unknown' })
  expect(world.tests).toEqual([])
})

it('asks after no kept pairing when the screen is left as it shows it', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  await store.set(JSON.stringify(['earshot.alerts', 'cloud A']), JSON.stringify({ id: 'pair_9', secret: 'secret 9' }))
  const router = new Router({ home: { id: 'home' } })
  router.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {
        const view = router.current.view?.()
        if (view?.kind === 'text' && view.body.startsWith('Alerts from this app')) router.back()
      },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(world.checks).toBe(0)
})

it('takes a pairing that comes back under the same id with a new secret as another pairing, with actions of its own', async () => {
  const { world, keep, open, settle, router } = start()
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'old' })
  open()
  await settle()
  const old = unpairOf(router)
  router.back()
  await settle()
  await keep({ id: 'pair_9', secret: 'new' })
  open()
  await settle()
  expect(unpairOf(router).id).not.toBe(old.id)
  expect(await old.run()).toEqual({ done: false, why: 'blocked', say: 'Not paired yet' })
  expect(world.unpaired).toEqual([])
})

it('tells the app no id again from a check that waited while an unpair finished, even when the store could not forget', async () => {
  const memory = createStore([memoryPlace()])
  const forgetting = deferred<void>()
  const store: Store = { ...memory, remove: () => forgetting.promise.then(() => Promise.reject(new Error('the store failed'))) }
  const shared = service()
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  const removal = deferred<void>()
  shared.world.held.unpair = removal
  const unpairing = first.run('unpair')
  await first.settle()
  first.router.back()
  const asking = deferred<void>()
  shared.world.held.state = asking
  const second = start(shared, store)
  second.open()
  await second.settle()
  removal.give()
  await second.settle()
  asking.give()
  await second.settle()
  forgetting.give()
  await unpairing
  await second.settle()
  const heard = first.told.concat(second.told)
  expect(heard.slice(heard.indexOf(null))).toEqual([null])
})

it('checks a kept pairing once when the store fails to read it a second time, instead of checking again and again', async () => {
  const memory = createStore([memoryPlace()])
  let reads = 0
  const store: Store = {
    ...memory,
    get: async key => (++reads > 20 || reads % 2 === 0 ? Promise.reject(new Error('the store failed')) : memory.get(key)),
  }
  const { world, keep, open, settle } = start(undefined, store)
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  open()
  await settle()
  await settle()
  expect(world.checks).toBe(1)
})

it('hands late work to no callback of an earlier opening that has finished', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const heard: Array<string | null> = []
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts, store, redraw: () => {}, changed: id => void heard.push(id) }))
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  await vi.advanceTimersByTimeAsync(0)
  router.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_2', 'paired')
  router.back()
  await vi.advanceTimersByTimeAsync(0)
  expect(heard).toEqual([])
})

it('names the phone app of the service that gave the code on show, whichever screen shows it', async () => {
  const { alerts } = service()
  const store = createStore([memoryPlace()])
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts: { ...alerts, phoneApp: 'Dispatch' }, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  router.open(alertsScreen({ alerts: { ...alerts, phoneApp: 'Other' }, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Open Dispatch on your phone and type\n1234 5671')
})

it('tells the app nothing from the check on opening when the screen is left while the store is read', async () => {
  const memory = createStore([memoryPlace()])
  let reads = 0
  const second = deferred<void>()
  const store: Store = { ...memory, get: async key => (++reads === 2 ? second.promise.then(() => memory.get(key)) : memory.get(key)) }
  const { world, keep, open, settle, router, told } = start(undefined, store)
  world.states.set('pair_9', 'paired')
  await keep({ id: 'pair_9', secret: 'secret 9' })
  open()
  await settle()
  router.back()
  second.give()
  await settle()
  expect(told).toEqual([])
})

it('names the phone app of the service that asked for the code, though another screen opened while it was asked for', async () => {
  const { alerts } = service()
  const store = createStore([memoryPlace()])
  const asked = deferred<void>()
  const slow: Alerts = { ...alerts, phoneApp: 'Dispatch', pair: async () => (await asked.promise, alerts.pair()) }
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts: slow, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  router.open(alertsScreen({ alerts: { ...alerts, phoneApp: 'Other' }, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  asked.give()
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Open Dispatch on your phone and type\n1234 5671')
})

it('lets the app word its instruction around the phone app that gave the code', async () => {
  const { alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const words = { waiting: (phoneApp: string) => `Ouvrez ${phoneApp} sur votre téléphone et saisissez` }
  router.open(alertsScreen({ alerts: { ...alerts, phoneApp: 'Dispatch' }, store: createStore([memoryPlace()]), redraw: () => {}, words }))
  await vi.advanceTimersByTimeAsync(0)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe('Ouvrez Dispatch sur votre téléphone et saisissez\n1234 5671')
})

it('redraws every screen that stays open when another leaves as it is redrawn', async () => {
  const { alerts } = service()
  const store = createStore([memoryPlace()])
  const first = new Router({ home: { id: 'home' } })
  const second = new Router({ home: { id: 'home' } })
  let drawn = ''
  first.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {
        const view = first.current.view?.()
        if (view?.kind === 'text' && view.body.startsWith('Open')) first.back()
      },
    }),
  )
  second.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {
        const view = second.current.view?.()
        drawn = view?.kind === 'text' ? view.body : ''
      },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(drawn).toBe('Open Earshot on your phone and type\n1234 5671')
})

it('names the actions of a pairing when it comes on show, not when the menu is read', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const one = new Router({ home: { id: 'home' } })
  const other = new Router({ home: { id: 'home' } })
  one.open(alertsScreen({ alerts, store, redraw: () => {} }))
  other.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  const fromOther = unpairOf(other).id
  expect(unpairOf(one).id).toBe(fromOther)
  expect(unpairOf(other).id).toBe(fromOther)
})

it('keeps a pairing found as the screen was left when a late unpair of an older one found nothing to remove', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  const reply = deferred<void>()
  shared.world.held.unpair = reply
  const unpairing = first.run('unpair')
  await first.settle()
  first.router.back()
  shared.world.states.delete('pair_1')
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.states.set('pair_2', 'paired')
  reply.give()
  await unpairing
  second.router.back()
  await second.settle()
  expect(await second.saved()).toEqual({ id: 'pair_2', secret: 'secret 2' })
  expect(first.told.concat(second.told).at(-1)).toBe('pair_2')
})

it('says nothing of an unpair that failed after its opening ended, though the screen was opened again', async () => {
  const shared = service()
  const store = createStore([memoryPlace()])
  const first = start(shared, store)
  first.open()
  await first.settle()
  shared.world.states.set('pair_1', 'paired')
  await first.check()
  const reply = deferred<void>()
  shared.world.held.unpair = reply
  const unpairing = first.run('unpair')
  await first.settle()
  first.router.back()
  const second = start(shared, store)
  second.open()
  await second.settle()
  shared.world.unpairFails = true
  reply.give()
  await expect(unpairing).resolves.toEqual({ done: true })
})

it('drops a re-telling of a kept pairing whose opening ended before it was told', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  await store.set(JSON.stringify(['earshot.alerts', 'cloud A']), JSON.stringify({ id: 'pair_9', secret: 'secret 9' }))
  world.states.set('pair_9', 'paired')
  const heard: Array<string | null> = []
  const earlier = deferred<void>()
  const router = new Router({ home: { id: 'home' } })
  router.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {},
      changed: async id => {
        if (!heard.length) await earlier.promise
        heard.push(id)
      },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  router.open(alertsScreen({ alerts, store, redraw: () => {}, changed: id => void heard.push(id) }))
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  earlier.give()
  await vi.advanceTimersByTimeAsync(0)
  expect(heard).toEqual(['pair_9'])
})

it('redraws no screen that closed while the others were redrawn', async () => {
  const { alerts } = service()
  const store = createStore([memoryPlace()])
  const first = new Router({ home: { id: 'home' } })
  const second = new Router({ home: { id: 'home' } })
  let lateDraws = 0
  let closed = false
  first.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {
        const view = first.current.view?.()
        if (!closed && view?.kind === 'text' && view.body.startsWith('Open')) {
          closed = true
          second.back()
        }
      },
    }),
  )
  second.open(alertsScreen({ alerts, store, redraw: () => void (closed && lateDraws++) }))
  await vi.advanceTimersByTimeAsync(0)
  expect(closed).toBe(true)
  expect(lateDraws).toBe(0)
})

it('stands in with a test that follows the state it last said, not the next one in its script', async () => {
  const alerts = scriptedAlerts(['waiting', 'paired', 'gone'])
  const { pairing } = await alerts.pair()
  await alerts.state(pairing)
  expect(await alerts.state(pairing)).toBe('paired')
  expect(await alerts.test(pairing)).toBe(true)
})

it('goes on checking, redrawing the others and dropping the code when one screen’s redraw throws', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const first = new Router({ home: { id: 'home' } })
  const second = new Router({ home: { id: 'home' } })
  let drawn = ''
  first.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {
        throw new Error('the app failed')
      },
    }),
  )
  second.open(
    alertsScreen({
      alerts,
      store,
      redraw: () => {
        const view = second.current.view?.()
        drawn = view?.kind === 'text' ? view.body : ''
      },
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(drawn).toBe('Open Earshot on your phone and type\n1234 5671')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  expect(world.checks).toBe(1)
  first.back()
  second.back()
  await vi.advanceTimersByTimeAsync(0)
  expect(world.dropped).toEqual(['pair_1'])
})

it('says it does not know whether a test arrived when the service’s answer could not be read (E14)', async () => {
  const { world, alerts } = service()
  const router = new Router({ home: { id: 'home' } })
  const unread: Alerts = { ...alerts, test: async () => Promise.reject(new Error('The alerts service did not answer as it should.')) }
  router.open(alertsScreen({ alerts: unread, store: createStore([memoryPlace()]), redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  await router.run(testOf(router).id)
  const view = router.current.view?.()
  expect(view?.kind === 'text' && view.body).toBe(
    'Alerts from this app reach your phone, whatever is in front.\nThe alerts service did not say whether the test reached your phone.',
  )
})

it('says nothing of a failed unpair once the screen that asked for it has closed, though one under it stays open', async () => {
  const { world, alerts } = service()
  const store = createStore([memoryPlace()])
  const router = new Router({ home: { id: 'home' } })
  router.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  world.states.set('pair_1', 'paired')
  await vi.advanceTimersByTimeAsync(CHECK_MS)
  router.open(alertsScreen({ alerts, store, redraw: () => {} }))
  await vi.advanceTimersByTimeAsync(0)
  const reply = deferred<void>()
  world.held.unpair = reply
  const unpairing = router.run(unpairOf(router).id)
  await vi.advanceTimersByTimeAsync(0)
  router.back()
  world.unpairFails = true
  reply.give()
  await expect(unpairing).resolves.toEqual({ done: true })
})

it('stands in with a test that reaches the phone after a drop it answered paired', async () => {
  const alerts = scriptedAlerts(['waiting', 'paired'])
  const { pairing } = await alerts.pair()
  expect(await alerts.state(pairing)).toBe('waiting')
  expect(await alerts.drop(pairing)).toBe('paired')
  expect(await alerts.test(pairing)).toBe(true)
})
