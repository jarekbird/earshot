import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { alertsScreen, CHECK_MS, scriptedAlerts, type Alerts, type Pairing, type PairingState } from './alerts.js'
import { Router } from './router.js'
import { createStore, memoryPlace } from './store.js'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const MINUTE = 60_000

function service() {
  const world = {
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
  const alerts: Alerts = {
    async pair() {
      failing()
      const n = ++world.codes
      const pairing = { id: `pair_${n}`, secret: `secret ${n}` }
      world.states.set(pairing.id, 'waiting')
      return { pairing, code: `1234567${n}`, expiresAt: Date.now() + 10 * MINUTE }
    },
    async state(pairing) {
      world.checks++
      failing()
      return world.states.get(pairing.id) ?? 'gone'
    },
    async test(pairing) {
      failing()
      world.tests.push(pairing.id)
      return world.sent
    },
    async unpair(pairing) {
      failing()
      world.dropped.push(pairing.id)
      world.states.delete(pairing.id)
    },
  }
  return { world, alerts }
}

function start(given?: ReturnType<typeof service>) {
  const { world, alerts } = given ?? service()
  const store = createStore([memoryPlace()])
  const told: Array<Pairing | null> = []
  let redraws = 0
  const router = new Router({ home: { id: 'home' } })
  const open = () => router.open(alertsScreen({ alerts, store, redraw: () => redraws++, changed: pairing => void told.push(pairing) }))
  const shown = () => {
    const view = router.current.view?.()
    return view?.kind === 'text' ? view.body : ''
  }
  const run = (id: string) => router.run(id)
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const check = () => vi.advanceTimersByTimeAsync(CHECK_MS)
  return { world, store, told, router, open, shown, run, settle, check, redraws: () => redraws }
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

it('keeps the pairing and gives it to the app, so its backend can send alerts to this user', async () => {
  const { world, open, settle, check, told, store } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(told).toEqual([{ id: 'pair_1', secret: 'secret 1' }])
  expect(JSON.parse((await store.get('earshot.alerts'))!)).toEqual({ id: 'pair_1', secret: 'secret 1' })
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

it('shows a kept pairing when opened again, and makes no new code', async () => {
  const { world, store, open, shown, settle } = start()
  world.states.set('pair_9', 'paired')
  await store.set('earshot.alerts', JSON.stringify({ id: 'pair_9', secret: 'secret 9' }))
  open()
  await settle()
  expect(shown()).toBe('Alerts from this app reach your phone, whatever is in front.')
  expect(world.codes).toBe(0)
})

it('forgets a kept pairing the phone has removed, tells the app, and shows a new code', async () => {
  const { store, open, shown, settle, told } = start()
  await store.set('earshot.alerts', JSON.stringify({ id: 'pair_9', secret: 'secret 9' }))
  open()
  await settle()
  expect(told).toEqual([null])
  expect(await store.get('earshot.alerts')).toBeNull()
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
  const { world, store, open, shown, settle, check, run, told, router } = start()
  open()
  await settle()
  world.states.set('pair_1', 'paired')
  await check()
  expect(router.actions().find(made => made.id === 'unpair')?.risk).toBe('confirm')
  await run('unpair')
  await settle()
  expect(world.dropped).toEqual(['pair_1'])
  expect(told).toEqual([{ id: 'pair_1', secret: 'secret 1' }, null])
  expect(await store.get('earshot.alerts')).toBeNull()
  expect(shown()).toBe('Open Earshot on your phone and type\n1234 5672')
})

it('stands in for the service in tests and demos: a code, then the states it was given, the last for good', async () => {
  const alerts = scriptedAlerts(['waiting', 'paired'])
  const { pairing, code } = await alerts.pair()
  expect(code).toBe('12345678')
  expect([await alerts.state(pairing), await alerts.state(pairing), await alerts.state(pairing)]).toEqual(['waiting', 'paired', 'paired'])
  expect(await alerts.test(pairing)).toBe(true)
})
